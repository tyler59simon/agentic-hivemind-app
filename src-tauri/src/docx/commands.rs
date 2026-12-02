//! Tauri commands for `.docx` reading, raw layout bytes, and shared binary history restore.
use super::{read, DocxLoaded};
use crate::files::{self, SaveOutcome, Stamp};
use crate::history;
use crate::studio;
use crate::{blocking, AppState};
use tauri::ipc::Response;
use tauri::State;

#[tauri::command]
pub async fn docx_read(state: State<'_, AppState>, notebook: String, path: String) -> Result<DocxLoaded, String> {
    let (full, locked) = studio::resolve_file(&state, &notebook, &path, false)?;
    blocking(move || {
        let (bytes, stamp, ro_attr) = files::read_bytes(&full)?;
        let parsed = read::read_docx_bytes(&bytes)?;
        let read_only = locked.or_else(|| ro_attr.then(|| "This file is read-only on disk".into()));
        Ok(DocxLoaded {
            doc: parsed.doc,
            media: parsed.media,
            stamp,
            read_only,
            warnings: parsed.warnings,
            has_headers_footers: parsed.has_headers_footers,
        })
    })
    .await
}

#[tauri::command]
pub async fn docx_raw(state: State<'_, AppState>, notebook: String, path: String) -> Result<Response, String> {
    let (full, _) = studio::resolve_file(&state, &notebook, &path, false)?;
    let bytes = blocking(move || files::read_bytes(&full).map(|(b, _, _)| b)).await?;
    Ok(Response::new(bytes))
}

/// Restore any binary file snapshot (`.docx` or `.pdf`) from Hivemind's version history by snapshot id.
#[tauri::command]
pub async fn binary_restore(state: State<'_, AppState>, notebook: String, path: String, id: u64, pre: Stamp) -> Result<SaveOutcome, String> {
    let (full, locked) = studio::resolve_file(&state, &notebook, &path, true)?;
    if let Some(why) = locked {
        return Err(why);
    }
    let history = state.history_dir.clone();
    blocking(move || {
        let bytes = history::read(&history, &full, id)?;
        studio::save_bytes_kept(&history, &full, &bytes, &pre, "restore")
    })
    .await
}
