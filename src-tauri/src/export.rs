//! Image inlining for HTML and Word export (DOCOS-1E). The webview names a picture by its notebook and its path from
//! the notebook's root; the file is read here, inside the notebook, so an export never reads a path the page could not
//! show a picture from.
use crate::files::guard::Protected;
use crate::{assets, files, studio, AppState};
use std::path::{Path, PathBuf};
use tauri::ipc::Response;
use tauri::State;

/// The largest picture inlined. An exported page holds every picture as text, so this is below the 50 MB `hmfile` cap.
const MAX_IMAGE: u64 = 20 * 1024 * 1024;

/// The bytes of the picture at `full` (already resolved inside its notebook). The type is judged on the file the path
/// leads to, not on its name, so a link named `x.png` to a text file reads nothing, and only picture types pass.
fn read_image(full: &Path) -> Result<Vec<u8>, String> {
    let real = std::fs::canonicalize(full).map_err(|e| format!("Could not open {}: {e}", full.display()))?;
    let ext = real.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    if !assets::content_type(&ext).is_some_and(|t| t.starts_with("image/")) {
        return Err(format!("{} is not a picture type that can be inlined", full.display()));
    }
    let meta = std::fs::metadata(&real).map_err(|e| format!("Could not open {}: {e}", full.display()))?;
    if !meta.is_file() {
        return Err(format!("{} is not a file", full.display()));
    }
    if meta.len() > MAX_IMAGE {
        return Err(format!("{} is over the 20 MB limit for an inlined picture", full.display()));
    }
    files::read_bytes(&real).map(|(bytes, _, _)| bytes)
}

/// The picture `rel` beside the loose file `file`, which is what `hmfile` serves for its grant: inside the file's folder,
/// outside the protected places, with no hidden part, as for a notebook.
fn beside(file: &Path, protected: &Protected, rel: &str) -> Result<PathBuf, String> {
    let folder = file.parent().ok_or("This file has no folder")?;
    studio::inside(folder, protected, rel, false)
}

/// A picture as raw bytes, for HTML and Word export. `path` is from the notebook's root; for a file opened from outside
/// any notebook (`notebook` is `@<grant>`), it is from the file's folder and `page` names the file, as `asset_base` does.
#[tauri::command]
pub async fn page_inline_image(state: State<'_, AppState>, notebook: String, path: String, page: Option<String>) -> Result<Response, String> {
    let full = if notebook.starts_with(studio::LOOSE) {
        let (file, _) = studio::resolve_file(&state, &notebook, page.as_deref().unwrap_or_default(), false)?;
        beside(&file, &studio::protected(&state), &path)?
    } else {
        studio::resolve_file(&state, &notebook, &path, false)?.0
    };
    let bytes = crate::blocking(move || read_image(&full)).await?;
    Ok(Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("hm-export-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(dir.join("img")).unwrap();
        std::fs::create_dir_all(dir.join(".private")).unwrap();
        std::fs::write(dir.join("img/a.png"), b"png-bytes").unwrap();
        std::fs::write(dir.join("img/notes.txt"), b"text").unwrap();
        std::fs::write(dir.join("img/doc.pdf"), b"%PDF").unwrap();
        std::fs::write(dir.join(".private/scan.png"), b"secret").unwrap();
        dir.canonicalize().unwrap()
    }

    /// What the command reads: the path resolved the way every file command does, then the picture itself.
    fn inline(root: &Path, rel: &str) -> Result<Vec<u8>, String> {
        read_image(&studio::inside(root, &Protected::new(None), rel, false)?)
    }

    #[test]
    fn reads_a_picture_inside_the_notebook() {
        let dir = scratch();
        assert_eq!(inline(&dir, "img/a.png").unwrap(), b"png-bytes");
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn refuses_a_path_outside_the_notebook_a_hidden_part_and_a_type_that_is_not_a_picture() {
        let dir = scratch();
        assert!(inline(&dir, "../a.png").is_err(), "climbs out of the root");
        assert!(inline(&dir, "img/../../a.png").is_err());
        assert!(inline(&dir, ".private/scan.png").is_err(), "a hidden folder");
        assert!(inline(&dir, "img/notes.txt").unwrap_err().contains("not a picture"));
        assert!(inline(&dir, "img/doc.pdf").unwrap_err().contains("not a picture"), "a PDF is served to the webview but not inlined");
        assert!(inline(&dir, "img/missing.png").is_err());
        assert!(inline(&dir, "img").is_err(), "a folder");
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn refuses_a_picture_over_the_size_limit() {
        let dir = scratch();
        std::fs::write(dir.join("img/big.png"), vec![0u8; MAX_IMAGE as usize + 1]).unwrap();
        assert!(inline(&dir, "img/big.png").unwrap_err().contains("20 MB"));
        std::fs::remove_dir_all(dir).ok();
    }

    /// A loose file's picture, resolved the way the command does: the grant's file first, then its folder.
    fn beside_grant(grants: &crate::opens::Grants, id: &str, page: &str, rel: &str) -> Result<Vec<u8>, String> {
        let none = Protected::new(None);
        let (file, _) = studio::loose_in(grants, &none, id, page)?;
        read_image(&beside(&file, &none, rel)?)
    }

    #[test]
    fn a_file_opened_from_outside_a_notebook_reads_the_pictures_beside_it() {
        let dir = scratch();
        std::fs::write(dir.join("page.md"), "![a](img/a.png)").unwrap();
        let grants = crate::opens::Grants::new(dir.join("open-files.json"));
        let id = grants.add(&dir.join("page.md"), "t").unwrap().id;
        assert_eq!(beside_grant(&grants, &id, "page.md", "img/a.png").unwrap(), b"png-bytes");
        assert!(beside_grant(&grants, &id, "other.md", "img/a.png").is_err(), "not the file the grant names");
        assert!(beside_grant(&grants, &id, "page.md", "../a.png").is_err(), "climbs out of the file's folder");
        assert!(beside_grant(&grants, &id, "page.md", ".private/scan.png").is_err(), "a hidden folder");
        assert!(beside_grant(&grants, &id, "page.md", "img/notes.txt").unwrap_err().contains("not a picture"));
        assert!(beside_grant(&grants, &id, "page.md", "missing.png").is_err());
        assert!(beside_grant(&crate::opens::Grants::new(dir.join("none.json")), &id, "page.md", "img/a.png").is_err(), "no grant");
        std::fs::remove_dir_all(dir).ok();
    }

    #[cfg(windows)]
    #[test]
    fn a_junction_beside_a_loose_file_does_not_lead_out_of_its_folder() {
        let junction = |link: &Path, target: &Path| {
            let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(link).arg(target).output().unwrap();
            assert!(made.status.success(), "mklink /J needs no admin rights: {}", String::from_utf8_lossy(&made.stderr));
        };
        let dir = scratch();
        let outside = std::env::temp_dir().join(format!("hm-export-out-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("x.png"), b"elsewhere").unwrap();
        std::fs::write(dir.join("page.md"), "x").unwrap();
        junction(&dir.join("away"), &outside);
        junction(&dir.join("pics"), &dir.join(".private"));
        let grants = crate::opens::Grants::new(dir.join("open-files.json"));
        let id = grants.add(&dir.join("page.md"), "t").unwrap().id;
        assert!(beside_grant(&grants, &id, "page.md", "away/x.png").is_err(), "a junction to a folder outside");
        assert!(beside_grant(&grants, &id, "page.md", "pics/scan.png").is_err(), "a visible alias of a hidden folder");
        std::fs::remove_dir(dir.join("away")).unwrap();
        std::fs::remove_dir(dir.join("pics")).unwrap();
        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&outside).ok();
    }

    #[cfg(windows)]
    #[test]
    fn a_junction_does_not_lead_out_of_the_notebook_or_into_a_hidden_folder() {
        let junction = |link: &Path, target: &Path| {
            let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(link).arg(target).output().unwrap();
            assert!(made.status.success(), "mklink /J needs no admin rights: {}", String::from_utf8_lossy(&made.stderr));
        };
        let dir = scratch();
        let outside = std::env::temp_dir().join(format!("hm-export-out-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("x.png"), b"elsewhere").unwrap();
        junction(&dir.join("away"), &outside);
        junction(&dir.join("pics"), &dir.join(".private"));
        assert!(inline(&dir, "away/x.png").is_err(), "a junction to a folder outside the notebook");
        assert!(inline(&dir, "pics/scan.png").is_err(), "a visible alias of a hidden folder");
        std::fs::remove_dir(dir.join("away")).unwrap();
        std::fs::remove_dir(dir.join("pics")).unwrap();
        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&outside).ok();
    }
}
