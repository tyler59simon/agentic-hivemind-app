//! The Tauri command of redaction. The request is the marks and options as JSON followed by the PDF, like `pdf_save`'s markup body.
//! The result is built and checked in memory first; only a result that passed is written, and the written file is read back and
//! checked again. A new file (Save as) is the normal way out: the original is replaced only when the caller asks for `replace`, which the
//! tab does after the user confirms, and the old version then goes to History as any save does.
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
pub fn write_checked(engine: &dyn Engine, original: &[u8], bytes: &[u8], context: &Context, path: &Path, write: impl FnOnce(&Path, &[u8]) -> Result<(), String>) -> Result<(), String> {
    write(path, bytes)?;
    let back = std::fs::read(path).map_err(|e| format!("The redacted file could not be read back to check it: {e}"));
    let verdict = match back {
        Ok(back) => recheck(engine, original, &back, context).map_err(|problems| format!("The written file did not pass the checks and was deleted: {}", problems.join("; "))),
        Err(e) => Err(e),
    };
    if let Err(why) = verdict {
        let _ = std::fs::remove_file(path);
        return Err(why);
    }
    Ok(())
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
        let done = redact(engine, &original, &params.marks, &params.options).map_err(|e| e.to_string())?;
        let state = app.state::<AppState>();
        let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        if mode == "replace" {
            let pre = pre.ok_or("Missing the version the marks were made on")?;
            let (full, locked) = studio::resolve_file(&state, &notebook, &path, true)?;
            if let Some(why) = locked {
                return Err(why);
            }
            match studio::save_bytes_kept(&state.history_dir, &full, &done.bytes, &pre, "you")? {
                SaveOutcome::Saved(_) => {}
                SaveOutcome::Stale { .. } => return Err("The PDF changed on disk since the marks were made, so nothing was replaced. Open it again and redo the marks.".into()),
                SaveOutcome::Gone => return Err("The PDF is gone from disk, so nothing was replaced.".into()),
            }
            let (back, _, _) = files::read_bytes(&full)?;
            if let Err(problems) = recheck(engine, &original, &back, &done.context) {
                return Err(format!("The replaced file did not pass the checks; the previous version is in History: {}", problems.join("; ")));
            }
            let opened = studio::ref_for(&state, &full, &now)?;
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
