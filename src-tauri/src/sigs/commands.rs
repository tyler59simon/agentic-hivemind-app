//! The Tauri command of signature verification: reads the file as it is on disk and checks each signature in it.
use super::{system, verify_pdf, Report};
use crate::{blocking, files, studio, AppState};
use tauri::State;

#[tauri::command]
pub async fn pdf_signatures(state: State<'_, AppState>, notebook: String, path: String) -> Result<Report, String> {
    let (full, _) = studio::resolve_file(&state, &notebook, &path, false)?;
    blocking(move || {
        let size = std::fs::metadata(&full).map_err(|e| format!("Could not open {}: {e}", full.display()))?.len();
        if size > files::MAX_READ {
            return Err("This PDF is larger than 64 MB, so its signatures are not checked".into());
        }
        let (bytes, _, _) = files::read_bytes(&full)?;
        Ok(verify_pdf(&bytes, system().as_ref()))
    })
    .await
}
