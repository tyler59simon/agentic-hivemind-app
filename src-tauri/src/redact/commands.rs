//! The Tauri command of redaction. The request is the marks and options as JSON followed by the PDF, like `pdf_save`'s markup body.
//! The result is built and checked in memory first; only a result that passed is written, and the written file is read back and
//! checked again. A new file (Save as) is the normal way out: the original is replaced only when the caller asks for `replace`, which the
//! tab does after the user confirms. A replace needs the exact old bytes kept in History first, refuses a signed file, and tells the
//! search index.
use super::{recheck, redact, Context, Mark, Options, Report};
use crate::files::{self, SaveOutcome, Stamp};
use crate::notes_index::pdftext::{self, Engine};
use crate::studio::{self, OpenRef};
use crate::{blocking, AppState};
use serde::{Deserialize, Serialize};
use std::path::Path;
use tauri::{AppHandle, Manager};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Params {
    marks: Vec<Mark>,
    #[serde(default)]
    options: Options,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    /// The redacted file, as the webview names it; None when the user cancelled Save as.
    pub saved: Option<OpenRef>,
    pub replaced: bool,
    pub report: Report,
}

/// Write `bytes` to `path` with `write`, read the file back and check it again. When the check fails the file is deleted, so no
/// unchecked output stays on disk.
/// A file the user chose to overwrite is put back as it was, not deleted.
pub fn write_checked(engine: &dyn Engine, original: &[u8], bytes: &[u8], context: &Context, path: &Path, write: impl FnOnce(&Path, &[u8]) -> Result<(), String>) -> Result<(), String> {
    let before = std::fs::read(path).ok();
    if let Err(e) = write(path, bytes) {
        // A write that failed half way must not leave a partial file behind either.
        match &before {
            Some(old) if std::fs::read(path).ok().as_deref() != Some(old.as_slice()) => {
                let _ = std::fs::write(path, old);
            }
            _ => {}
        }
        return Err(e);
    }
    let back = std::fs::read(path).map_err(|e| format!("The redacted file could not be read back to check it: {e}"));
    let verdict = match back {
        Ok(back) => recheck(engine, original, &back, context).map_err(|problems| format!("The written file did not pass the checks and was discarded: {}", problems.join("; "))),
        Err(e) => Err(e),
    };
    if let Err(why) = verdict {
        match before {
            Some(old) => {
                let _ = std::fs::write(path, old);
            }
            None => {
                let _ = std::fs::remove_file(path);
            }
        }
        return Err(why);
    }
    Ok(())
}

/// Replace the file at `full` with the redacted bytes, or change nothing. Every way it can go wrong is checked first: the redacted result
/// is within the size limit, the file on disk is the version the marks were made on, it is not signed (a signed file is saved as a copy
/// only), and the exact bytes about to be replaced are kept in History, which is read back before the write. After the write the file
/// is read and checked again; if that fails the original bytes are put back. `after` runs only when everything held (the caller tells
/// the search index there).
#[allow(clippy::too_many_arguments)]
pub fn replace_checked(engine: &dyn Engine, history_dir: &Path, full: &Path, original: &[u8], done: &super::Redacted, pre: &Stamp, limit: u64, after: impl FnOnce()) -> Result<(), String> {
    if done.bytes.len() as u64 > limit {
        return Err("The redacted file is over the 64 MB limit for saving, so it was not written. Save a copy elsewhere instead.".into());
    }
    let (current, current_stamp, _) = files::read_bytes(full)?;
    if current_stamp.sha256 != pre.sha256 || files::sha256(original) != pre.sha256 {
        return Err("The PDF changed on disk since the marks were made, so nothing was replaced. Open it again and redo the marks.".into());
    }
    if crate::pdf_annots::security(&current).signed {
        return Err("This PDF is digitally signed, so it can only be redacted as a copy. The original is not replaced.".into());
    }
    if current.len() as u64 > crate::history::MAX_SNAPSHOT {
        return Err("This PDF is over 16 MB, too large for History to keep a copy of it, so it cannot be replaced. Save a copy instead.".into());
    }
    crate::history::snapshot(history_dir, full, &current, "disk", crate::history::now_ms())?;
    if !crate::history::list(history_dir, full).iter().any(|e| e.sha256 == current_stamp.sha256) {
        return Err("The current version could not be kept in History, so nothing was replaced. Save a copy instead.".into());
    }
    match files::save_bytes(full, &done.bytes, &current_stamp)? {
        SaveOutcome::Saved(_) => {}
        SaveOutcome::Stale { .. } => return Err("The PDF changed on disk while it was being redacted, so nothing was replaced.".into()),
        SaveOutcome::Gone => return Err("The PDF is gone from disk, so nothing was replaced.".into()),
    }
    let verdict = files::read_bytes(full).and_then(|(back, stamp, _)| recheck(engine, original, &back, &done.context).map(|_| back).map_err(|problems| format!("{}|{}", stamp.sha256, problems.join("; "))));
    match verdict {
        Ok(back) => {
            let _ = crate::history::snapshot(history_dir, full, &back, "you", crate::history::now_ms());
            after();
            Ok(())
        }
        Err(why) => {
            // The unchecked file goes and the original comes back.
            let (stamp_sha, problems) = why.split_once('|').map(|(a, b)| (a.to_string(), b.to_string())).unwrap_or((String::new(), why.clone()));
            let now = files::read_bytes(full).map(|(_, s, _)| s).unwrap_or(Stamp { sha256: stamp_sha, size: 0, mtime_ms: 0 });
            let restored = matches!(files::save_bytes(full, &current, &now), Ok(SaveOutcome::Saved(_)));
            Err(if restored {
                format!("The replaced file did not pass the checks, so the original was put back: {problems}")
            } else {
                format!("The replaced file did not pass the checks and the original could not be put back; the original is in History: {problems}")
            })
        }
    }
}

fn suggested_name(path: &str) -> String {
    let name = path.rsplit(['/', '\\']).next().unwrap_or(path);
    let stem = name.strip_suffix(".pdf").or_else(|| name.strip_suffix(".PDF")).unwrap_or(name);
    format!("{stem} (redacted).pdf")
}

/// Redact marked areas of a PDF. `mode` is `copy` (a Save as dialog, the default) or `replace` (over the original, with `sha256`, `size`
/// and `mtimeMs` of the version the marks were made on).
#[tauri::command]
pub async fn pdf_redact(app: AppHandle, req: tauri::ipc::Request<'_>) -> Result<Outcome, String> {
    use crate::pdf::{body_bytes, header_decoded};
    let notebook = header_decoded(&req, "notebook")?;
    let path = header_decoded(&req, "path")?;
    let mode = header_decoded(&req, "mode").unwrap_or_else(|_| "copy".into());
    let json_len: usize = header_decoded(&req, "jsonlen")?.parse().map_err(|_| "Invalid request length")?;
    let pre = if mode == "replace" {
        let sha256 = header_decoded(&req, "sha256")?;
        let size: u64 = header_decoded(&req, "size")?.parse().map_err(|_| "Invalid size header")?;
        let mtime_ms: i64 = header_decoded(&req, "mtimems").or_else(|_| header_decoded(&req, "mtimeMs"))?.parse().map_err(|_| "Invalid mtime header")?;
        Some(Stamp { sha256, size, mtime_ms })
    } else {
        None
    };
    let body = body_bytes(req)?;
    if json_len > body.len() {
        return Err("The request is shorter than its marks".into());
    }
    let params: Params = serde_json::from_slice(&body[..json_len]).map_err(|e| format!("The marks could not be read: {e}"))?;
    let original = body[json_len..].to_vec();
    blocking(move || {
        let engine = pdftext::engine().map_err(|why| super::Error::NoEngine(why.to_string()).to_string())?;
        let state = app.state::<AppState>();
        let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        let replacing = if mode == "replace" {
            let pre = pre.ok_or("Missing the version the marks were made on")?;
            let (full, locked) = studio::resolve_file(&state, &notebook, &path, true)?;
            if let Some(why) = locked {
                return Err(why);
            }
            // A signed file is a copy-only job: said before the work starts, not after it.
            if files::read_bytes(&full).is_ok_and(|(b, _, _)| crate::pdf_annots::security(&b).signed) {
                return Err("This PDF is digitally signed, so it can only be redacted as a copy. The original is not replaced.".into());
            }
            Some((pre, full))
        } else {
            None
        };
        let done = redact(engine, &original, &params.marks, &params.options).map_err(|e| e.to_string())?;
        if let Some((pre, full)) = replacing {
            let opened = studio::ref_for(&state, &full, &now)?;
            replace_checked(engine, &state.history_dir, &full, &original, &done, &pre, files::MAX_READ, || studio::indexed(&state, &opened))?;
            return Ok(Outcome { saved: Some(opened), replaced: true, report: done.report });
        }
        use tauri_plugin_dialog::DialogExt;
        let (full, _) = studio::resolve_file(&state, &notebook, &path, false).unwrap_or_default();
        let mut dialog = app.dialog().file().add_filter("PDF", &["pdf"]).set_file_name(suggested_name(&path));
        if let Some(dir) = full.parent().filter(|d| d.is_dir()) {
            dialog = dialog.set_directory(dir);
        }
        let Some(picked) = dialog.blocking_save_file() else { return Ok(Outcome { saved: None, replaced: false, report: done.report }) };
        let target = picked.into_path().map_err(|e| e.to_string())?;
        if std::fs::canonicalize(&target).ok().zip(std::fs::canonicalize(&full).ok()).is_some_and(|(a, b)| a == b) {
            return Err("That is the original file. Choose another name, or use Replace the original.".into());
        }
        let protected = studio::protected(&state);
        write_checked(engine, &original, &done.bytes, &done.context, &target, |p, b| crate::opens::write_bytes_as_checked(&protected, &state.history_dir, p, b))?;
        let opened = studio::ref_for(&state, &target, &now)?;
        studio::indexed(&state, &opened);
        Ok(Outcome { saved: Some(opened), replaced: false, report: done.report })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_copy_is_named_after_the_original() {
        assert_eq!(suggested_name("Reports/Q3 budget.pdf"), "Q3 budget (redacted).pdf");
        assert_eq!(suggested_name("a\\b\\Scan.PDF"), "Scan (redacted).pdf");
        assert_eq!(suggested_name("noext"), "noext (redacted).pdf");
    }
}
