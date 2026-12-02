//! Tauri commands for binary `.pdf` metadata, raw bytes, atomic saving, page extraction creation, and merge picker.
use crate::files::{self, SaveOutcome, Stamp, MAX_READ};
use crate::history;
use crate::studio;
use crate::{blocking, AppState};
use serde::Serialize;
use std::io::{Read, Seek, SeekFrom};
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, State};

/// Maximum bytes returned by a single `pdf_range` read request (4 MB).
const MAX_RANGE_CHUNK: u64 = 4 * 1024 * 1024;

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PdfMeta {
    #[serde(flatten)]
    pub stamp: Stamp,
    pub read_only: Option<String>,
    pub too_large: bool,
    /// The file has a digital signature (`/ByteRange`): only an incremental append may change it.
    pub signed: bool,
}

fn header_decoded(req: &Request<'_>, name: &str) -> Result<String, String> {
    let raw = req
        .headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| format!("Missing header {name}"))?;
    percent_decode(raw)
}

fn percent_decode(input: &str) -> Result<String, String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).map_err(|_| "Invalid header encoding")?;
            let val = u8::from_str_radix(hex, 16).map_err(|_| "Invalid percent escape")?;
            out.push(val);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "Header is not valid UTF-8".into())
}

fn body_bytes(req: Request<'_>) -> Result<Vec<u8>, String> {
    match req.body() {
        InvokeBody::Raw(bytes) => {
            if bytes.len() as u64 > MAX_READ {
                return Err("PDF exceeds the 64 MB save limit".into());
            }
            Ok(bytes.clone())
        }
        InvokeBody::Json(_) => Err("Expected raw binary PDF bytes".into()),
    }
}

#[tauri::command]
pub async fn pdf_meta(state: State<'_, AppState>, notebook: String, path: String) -> Result<PdfMeta, String> {
    let (full, locked) = studio::resolve_file(&state, &notebook, &path, false)?;
    blocking(move || {
        let meta = std::fs::metadata(&full).map_err(|e| format!("Could not open {}: {e}", full.display()))?;
        if meta.is_dir() {
            return Err(format!("{} is a folder", full.display()));
        }
        let mtime_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        if meta.len() > MAX_READ {
            return Ok(PdfMeta {
                stamp: Stamp { sha256: String::new(), size: meta.len(), mtime_ms },
                read_only: Some("This PDF is larger than 64 MB, so editing is disabled".into()),
                too_large: true,
                signed: false,
            });
        }
        let (bytes, stamp, ro_attr) = files::read_bytes(&full)?;
        let read_only = locked.or_else(|| ro_attr.then(|| "This file is read-only on disk".into()));
        let signed = crate::pdf_annots::is_signed(&bytes);
        Ok(PdfMeta { stamp, read_only, too_large: false, signed })
    })
    .await
}

#[tauri::command]
pub async fn pdf_bytes(state: State<'_, AppState>, notebook: String, path: String) -> Result<Response, String> {
    let (full, _) = studio::resolve_file(&state, &notebook, &path, false)?;
    let bytes = blocking(move || files::read_bytes(&full).map(|(b, _, _)| b)).await?;
    Ok(Response::new(bytes))
}

/// Bounded byte-range reader for large (>64 MB) read-only PDFs via PDF.js `PDFDataRangeTransport`.
pub(crate) fn read_pdf_range(full: &std::path::Path, offset: u64, length: u64) -> Result<Vec<u8>, String> {
    if length == 0 {
        return Ok(Vec::new());
    }
    let want = length.min(MAX_RANGE_CHUNK) as usize;
    let mut f = std::fs::File::open(full).map_err(|e| format!("Could not open {}: {e}", full.display()))?;
    let total = f.metadata().map_err(|e| format!("Could not read metadata for {}: {e}", full.display()))?.len();
    if offset >= total {
        return Ok(Vec::new());
    }
    f.seek(SeekFrom::Start(offset)).map_err(|e| format!("Could not seek {}: {e}", full.display()))?;
    let to_read = (total - offset).min(want as u64) as usize;
    let mut buf = vec![0u8; to_read];
    f.read_exact(&mut buf).map_err(|e| format!("Could not read range from {}: {e}", full.display()))?;
    Ok(buf)
}

#[tauri::command]
pub async fn pdf_range(state: State<'_, AppState>, notebook: String, path: String, offset: u64, length: u64) -> Result<Response, String> {
    let (full, _) = studio::resolve_file(&state, &notebook, &path, false)?;
    let bytes = blocking(move || read_pdf_range(&full, offset, length)).await?;
    Ok(Response::new(bytes))
}

#[tauri::command]
pub async fn pdf_save(state: State<'_, AppState>, req: Request<'_>) -> Result<SaveOutcome, String> {
    let notebook = header_decoded(&req, "notebook")?;
    let path = header_decoded(&req, "path")?;
    let sha256 = header_decoded(&req, "sha256")?;
    let size: u64 = header_decoded(&req, "size")?.parse().map_err(|_| "Invalid size header")?;
    let mtime_ms: i64 = header_decoded(&req, "mtimems").or_else(|_| header_decoded(&req, "mtimeMs"))?.parse().map_err(|_| "Invalid mtime header")?;
    let source = header_decoded(&req, "source").unwrap_or_else(|_| "you".into());
    let bytes = body_bytes(req)?;
    let pre = Stamp { sha256, size, mtime_ms };

    let (full, locked) = studio::resolve_file(&state, &notebook, &path, true)?;
    if let Some(why) = locked {
        return Err(why);
    }
    let history = state.history_dir.clone();
    blocking(move || {
        refuse_rewrite_of_signed(&full, &bytes)?;
        studio::save_bytes_kept(&history, &full, &bytes, &pre, &source)
    })
    .await
}

/// A full rewrite of a signed PDF breaks the signature's byte range: only bytes that start with the current file (an append) pass.
fn refuse_rewrite_of_signed(full: &std::path::Path, new_bytes: &[u8]) -> Result<(), String> {
    let Ok((current, _, _)) = files::read_bytes(full) else { return Ok(()) };
    if crate::pdf_annots::is_signed(&current) && !new_bytes.starts_with(&current) {
        return Err("This PDF has a digital signature. Changing pages or adding flattened content would invalidate it. Annotations can still be added.".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn pdf_create(state: State<'_, AppState>, req: Request<'_>) -> Result<Stamp, String> {
    let notebook = header_decoded(&req, "notebook")?;
    let path = header_decoded(&req, "path")?;
    let bytes = body_bytes(req)?;
    let (root, protected) = studio::root_of(&state, &notebook)?;
    let history = state.history_dir.clone();
    blocking(move || {
        let full = studio::inside(&root, &protected, &path, true)?;
        let stamp = files::create_bytes(&full, &bytes)?;
        let _ = history::snapshot(&history, &full, &bytes, "you", history::now_ms());
        Ok(stamp)
    })
    .await
}

/// Native file picker for selecting a second PDF to merge into the open PDF; returns raw bytes (or empty if cancelled).
#[tauri::command]
pub async fn pdf_pick_merge(app: AppHandle) -> Result<Response, String> {
    use tauri_plugin_dialog::DialogExt;
    let handle = app.clone();
    let bytes = blocking(move || {
        let Some(picked) = handle.dialog().file().add_filter("PDF document", &["pdf"]).blocking_pick_file() else {
            return Ok(Vec::new());
        };
        let path = picked.into_path().map_err(|e| e.to_string())?;
        files::read_bytes(&path).map(|(b, _, _)| b)
    })
    .await?;
    Ok(Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn scratch() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("hm-pdf-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn binary_save_and_create_enforce_preconditions_and_keep_history() {
        let dir = scratch();
        let hist = dir.join("history");
        let file = dir.join("doc.pdf");
        let v1 = b"%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n";
        let v2 = b"%PDF-1.4\n1 0 obj<< /V 2 >>endobj\n%%EOF\n";

        let st1 = files::create_bytes(&file, v1).unwrap();
        // create_bytes never overwrites existing files
        assert!(files::create_bytes(&file, v2).unwrap_err().contains("already exists"));

        // Save with matching hash succeeds and snapshots both v1 (disk) and v2 (you)
        let saved = studio::save_bytes_kept(&hist, &file, v2, &st1, "you").unwrap();
        assert!(matches!(saved, SaveOutcome::Saved(_)));
        assert_eq!(std::fs::read(&file).unwrap(), v2);
        let versions = history::list(&hist, &file);
        assert_eq!(versions.len(), 2);

        // Saving again with stale stamp returns Stale and leaves v2 untouched
        let stale = studio::save_bytes_kept(&hist, &file, v1, &st1, "you").unwrap();
        assert!(matches!(stale, SaveOutcome::Stale { .. }));
        assert_eq!(std::fs::read(&file).unwrap(), v2);

        // Restoring v1 from history writes exact original bytes back
        let orig_entry = versions.iter().find(|e| e.sha256 == st1.sha256).unwrap();
        let restored_bytes = history::read(&hist, &file, orig_entry.id).unwrap();
        assert_eq!(restored_bytes, v1);

        // Bounded range reader returns exact slices
        assert_eq!(read_pdf_range(&file, 0, 8).unwrap(), &v2[0..8]);
        assert_eq!(read_pdf_range(&file, 8, 5).unwrap(), &v2[8..13]);
        assert!(read_pdf_range(&file, 9999, 10).unwrap().is_empty());

        // Restore refuses to overwrite a >16 MB file whose current bytes cannot be snapshotted
        let big = dir.join("huge.pdf");
        let big_bytes = vec![b'A'; 17 * 1024 * 1024];
        let big_stamp = files::create_bytes(&big, &big_bytes).unwrap();
        let err = studio::save_bytes_kept(&hist, &big, v1, &big_stamp, "restore").unwrap_err();
        assert!(err.contains("16 MB"));
        assert_eq!(std::fs::metadata(&big).unwrap().len(), big_bytes.len() as u64);

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_full_rewrite_of_a_signed_pdf_is_refused_but_an_append_is_not() {
        let dir = scratch();
        let file = dir.join("signed.pdf");
        let signed = b"%PDF-1.4
1 0 obj<< /Type /Sig /ByteRange [0 10 20 30] >>endobj
%%EOF
";
        std::fs::write(&file, signed).unwrap();
        let err = refuse_rewrite_of_signed(&file, b"%PDF-1.4
rewritten
").unwrap_err();
        assert!(err.contains("digital signature"));
        let mut appended = signed.to_vec();
        appended.extend(b"2 0 obj<<>>endobj
");
        assert!(refuse_rewrite_of_signed(&file, &appended).is_ok());
        let plain = dir.join("plain.pdf");
        std::fs::write(&plain, b"%PDF-1.4
%%EOF
").unwrap();
        assert!(refuse_rewrite_of_signed(&plain, b"anything").is_ok());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
