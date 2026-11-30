//! Importing OneNote desktop section exports into a folder notebook (DOCOS-1F, `docs/notes-studio/phase-9b-importers.md`).
//! Rust picks and reads the files; `.mht` files are split into their parts here, and the webview turns the HTML into
//! Markdown pages. The pictures stay here until the webview attaches them, so their bytes cross only once.
pub mod mht;

use crate::files::{self, Stamp};
use crate::{blocking, AppState};
use serde::Serialize;
use std::sync::Mutex;
use tauri::ipc::Response;
use tauri::{AppHandle, Manager, State};

/// The most input one import reads, across all its files.
pub const MAX_INPUT: u64 = 2 * 1024 * 1024 * 1024;
/// Imports whose parts are kept at once; the oldest goes first.
const KEEP_SESSIONS: usize = 4;

#[derive(Default, Debug)]
struct Session {
    parts: Vec<mht::Part>,
    docx: Vec<Vec<u8>>,
}

/// Files picked for an import, by session id, until the import ends (`import_close`).
#[derive(Default)]
pub struct Sessions(Mutex<Vec<(String, Session)>>);

impl Sessions {
    fn keep(&self, id: String, session: Session) {
        let mut all = self.0.lock().unwrap_or_else(|e| e.into_inner());
        all.push((id, session));
        while all.len() > KEEP_SESSIONS {
            all.remove(0);
        }
    }

    fn with<T>(&self, id: &str, f: impl FnOnce(&Session) -> Result<T, String>) -> Result<T, String> {
        let all = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let (_, session) = all.iter().find(|(i, _)| i == id).ok_or("This import has ended; pick the files again")?;
        f(session)
    }

    fn close(&self, id: &str) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).retain(|(i, _)| i != id);
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct HtmlPart {
    location: Option<String>,
    cid: Option<String>,
    html: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PartInfo {
    /// The part's index in the import, for `import_attach`.
    index: usize,
    location: Option<String>,
    cid: Option<String>,
    mime: String,
    size: u64,
}

/// One picked file: a OneNote section.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Section {
    /// The file name without its extension.
    name: String,
    /// `.mht`: every HTML part, and the index of the one the file opens with.
    html: Vec<HtmlPart>,
    root: usize,
    parts: Vec<PartInfo>,
    warnings: Vec<String>,
    /// `.docx`: the index for `import_docx`.
    docx: Option<usize>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Picked {
    session: String,
    sections: Vec<Section>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Attached {
    path: String,
    stamp: Stamp,
}

fn stem(path: &std::path::Path) -> String {
    path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "Section".into())
}

fn too_much() -> String {
    format!("These files hold more than {} GB; import fewer at a time", MAX_INPUT / (1024 * 1024 * 1024))
}

/// A whole file, counted against what is left of the import's budget. Not `files::read_bytes`: that is the editor's
/// reader and stops at 64 MB, which a section with many photos passes (Codex review of DOCOS-1F, P2).
fn read_counted(path: &std::path::Path, used: &mut u64) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let left = MAX_INPUT.saturating_sub(*used);
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .and_then(|f| f.take(left + 1).read_to_end(&mut bytes))
        .map_err(|e| format!("{} cannot be read: {e}", path.display()))?;
    *used += bytes.len() as u64;
    if *used > MAX_INPUT {
        return Err(too_much());
    }
    Ok(bytes)
}

/// Count what a `.docx` expands to, as its entries declare, against the budget: mammoth unpacks it in the webview
/// (Codex review of DOCOS-1F, P1).
fn count_expanded(name: &str, bytes: &[u8], used: &mut u64) -> Result<(), String> {
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|e| format!("{name} is not a Word document: {e}"))?;
    for i in 0..archive.len() {
        let size = archive.by_index_raw(i).map_err(|e| format!("{name} is damaged: {e}"))?.size();
        *used = used.saturating_add(size);
        if *used > MAX_INPUT {
            return Err(too_much());
        }
    }
    Ok(())
}

/// Read the picked files into a session. `.mht` files are parsed; `.docx` files are kept whole.
fn read_picked(paths: &[std::path::PathBuf], docx: bool) -> Result<(Session, Vec<Section>), String> {
    let mut total = 0u64;
    for path in paths {
        total += std::fs::metadata(path).map_err(|e| format!("{} cannot be read: {e}", path.display()))?.len();
        if total > MAX_INPUT {
            return Err(too_much());
        }
    }
    let mut session = Session::default();
    let mut sections = Vec::new();
    let mut used = 0u64;
    for path in paths {
        let bytes = read_counted(path, &mut used)?;
        let name = stem(path);
        if docx {
            count_expanded(&name, &bytes, &mut used)?;
            sections.push(Section { name, html: Vec::new(), root: 0, parts: Vec::new(), warnings: Vec::new(), docx: Some(session.docx.len()) });
            session.docx.push(bytes);
            continue;
        }
        let parsed = mht::parse(&bytes).map_err(|e| format!("{name}: {e}"))?;
        let parts = parsed
            .parts
            .into_iter()
            .map(|p| {
                let info = PartInfo { index: session.parts.len(), location: p.location.clone(), cid: p.content_id.clone(), mime: p.mime.clone(), size: p.bytes.len() as u64 };
                session.parts.push(p);
                info
            })
            .collect();
        let html = parsed.html.into_iter().map(|h| HtmlPart { location: h.location, cid: h.content_id, html: h.text }).collect();
        sections.push(Section { name, html, root: parsed.root, parts, warnings: parsed.warnings, docx: None });
    }
    Ok((session, sections))
}

/// Pick OneNote section exports (`kind` is `mht` or `docx`) and read them. Nothing when the user cancels.
#[tauri::command]
pub async fn import_pick(app: AppHandle, kind: String) -> Result<Option<Picked>, String> {
    use tauri_plugin_dialog::DialogExt;
    let docx = match kind.as_str() {
        "mht" => false,
        "docx" => true,
        _ => return Err(format!("Hivemind does not import {kind} files")),
    };
    let handle = app.clone();
    let read = blocking(move || {
        let dialog = handle.dialog().file();
        let dialog = if docx { dialog.add_filter("Word document", &["docx"]) } else { dialog.add_filter("Single file web page", &["mht", "mhtml"]) };
        let Some(picked) = dialog.blocking_pick_files() else { return Ok(None) };
        let paths = picked.into_iter().map(|p| p.into_path().map_err(|e| e.to_string())).collect::<Result<Vec<_>, _>>()?;
        if paths.is_empty() {
            return Ok(None);
        }
        read_picked(&paths, docx).map(Some)
    })
    .await?;
    let Some((session, sections)) = read else { return Ok(None) };
    let id = uuid::Uuid::new_v4().to_string();
    app.state::<AppState>().imports.keep(id.clone(), session);
    Ok(Some(Picked { session: id, sections }))
}

/// The bytes of a picked `.docx`.
#[tauri::command]
pub fn import_docx(state: State<'_, AppState>, session: String, index: usize) -> Result<Response, String> {
    state.imports.with(&session, |s| s.docx.get(index).cloned().ok_or_else(|| "That file is not part of this import".into())).map(Response::new)
}

/// Attach a picture part of a `.mht` to `page` (whose file need not exist yet), as a pasted picture is attached. Returns
/// its path from the notebook's root and its stamp, for Undo import.
#[tauri::command]
pub async fn import_attach(state: State<'_, AppState>, session: String, part: usize, notebook: String, page: String, name: String) -> Result<Attached, String> {
    let bytes = state.imports.with(&session, |s| s.parts.get(part).map(|p| p.bytes.clone()).ok_or_else(|| "That picture is not part of this import".into()))?;
    crate::attach::check_size(bytes.len() as u64)?;
    let stamp = Stamp { sha256: files::sha256(&bytes), size: bytes.len() as u64, mtime_ms: 0 };
    let path = crate::studio::attach_picture(&state, notebook, page, name, bytes).await?;
    Ok(Attached { path, stamp })
}

/// Forget the picked files.
#[tauri::command]
pub fn import_close(state: State<'_, AppState>, session: String) {
    state.imports.close(&session);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sessions_len(s: &Sessions) -> usize {
        s.0.lock().map(|a| a.len()).unwrap_or(0)
    }

    fn zipped(entries: &[(&str, &[u8])]) -> Vec<u8> {
        use std::io::Write;
        let mut out = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (name, bytes) in entries {
            out.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
            out.write_all(bytes).unwrap();
        }
        out.finish().unwrap().into_inner()
    }

    fn scratch() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("hm-import-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn reads_mht_and_docx_files_into_a_session() {
        let dir = scratch();
        let mht = dir.join("Meetings.mht");
        std::fs::write(&mht, "Content-Type: multipart/related; boundary=b\n\n--b\nContent-Type: text/html\n\n<p>x</p>\n--b\nContent-Type: image/png\nContent-Location: a.png\n\npng\n--b--\n").unwrap();
        let docx = dir.join("Plans.docx");
        let word = zipped(&[("word/document.xml", b"<w:document/>")]);
        std::fs::write(&docx, &word).unwrap();
        let (session, sections) = read_picked(std::slice::from_ref(&mht), false).unwrap();
        assert_eq!(sections[0].name, "Meetings");
        assert_eq!(sections[0].parts[0].index, 0);
        assert_eq!(sections[0].parts[0].size, 3);
        assert_eq!(session.parts[0].bytes, b"png");
        let (session, sections) = read_picked(&[docx], true).unwrap();
        assert_eq!(sections[0].docx, Some(0));
        assert_eq!(session.docx[0], word);
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn a_docx_counts_what_it_expands_to() {
        let word = zipped(&[("word/document.xml", &[b'x'; 100])]);
        let mut used = MAX_INPUT - 99;
        assert!(count_expanded("Plans", &word, &mut used).unwrap_err().contains("more than 2 GB"));
        let mut used = 0;
        count_expanded("Plans", &word, &mut used).unwrap();
        assert_eq!(used, 100);
        assert!(count_expanded("Plans", b"PK", &mut used).unwrap_err().starts_with("Plans is not a Word document"));
    }

    #[test]
    fn reads_files_over_the_editor_limit() {
        let dir = scratch();
        let big = dir.join("Photos.mht");
        let head = "Content-Type: text/html\n\n";
        let mut file = format!("{head}<p>").into_bytes();
        file.resize(65 * 1024 * 1024, b'a');
        std::fs::write(&big, &file).unwrap();
        let (_, sections) = read_picked(&[big], false).unwrap();
        assert_eq!(sections[0].html[0].html.len(), file.len() - head.len());
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn a_bad_mht_names_its_file() {
        let dir = scratch();
        let bad = dir.join("Broken.mht");
        std::fs::write(&bad, "Content-Type: image/png\n\nx").unwrap();
        assert!(read_picked(&[bad], false).unwrap_err().starts_with("Broken: "));
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn sessions_keep_only_the_newest() {
        let s = Sessions::default();
        for n in 0..6 {
            s.keep(n.to_string(), Session::default());
        }
        assert_eq!(sessions_len(&s), KEEP_SESSIONS);
        assert!(s.with("0", |_| Ok(())).is_err());
        assert!(s.with("5", |_| Ok(())).is_ok());
        s.close("5");
        assert!(s.with("5", |_| Ok(())).is_err());
    }
}
