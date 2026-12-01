//! CSS snippets (DOCOS-1H D): `.css` files in `app_data/snippets/` that the user switches on in Settings > Appearance. Rust
//! lists and reads them; the webview injects the enabled ones as inline `<style>` elements. Which files are on is the
//! `css_snippets` appearance setting.
use crate::blocking;
use serde::Serialize;
use std::io::Read;
use std::path::Path;
use tauri::{AppHandle, Manager};

/// The largest snippet read, in bytes.
pub const MAX_BYTES: u64 = 256 * 1024;
/// The most snippets listed.
pub const MAX_FILES: usize = 100;

#[derive(Serialize, Debug, PartialEq)]
pub struct Snippet {
    pub name: String,
    pub size: u64,
    /// Milliseconds since the Unix epoch; 0 when the file system does not say.
    pub modified: u64,
}

/// Whether `name` is a plain file name ending in `.css`: no separators, no `..`, not hidden, and not a name Windows reserves
/// for a device (`NUL.css`).
pub fn valid_name(name: &str) -> bool {
    name.len() > ".css".len() && name.len() <= 200 && name.ends_with(".css") && !name.starts_with('.')
        && !name.contains(['/', '\\', ':', '\0']) && !name.contains("..") && crate::files::contain::check_part(name).is_ok()
}

/// A saved list as it is used: valid names only, each once, the first `MAX_FILES` kept. The setter accepts the same lists.
pub fn normalize(names: &[String]) -> Vec<String> {
    let mut kept: Vec<String> = Vec::new();
    for name in names {
        if kept.len() < MAX_FILES && valid_name(name) && !kept.contains(name) {
            kept.push(name.clone());
        }
    }
    kept
}

/// The snippet files in `dir`, by name; the folder is made when it is missing. Only the first `MAX_FILES` are listed.
pub fn list(dir: &Path) -> Result<Vec<Snippet>, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("Could not open the snippets folder: {e}"))?;
    let mut found = Vec::new();
    for entry in std::fs::read_dir(dir).map_err(|e| e.to_string())?.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        let Some(name) = entry.file_name().to_str().map(String::from) else { continue };
        if meta.file_type().is_symlink() || !meta.is_file() || !valid_name(&name) {
            continue;
        }
        let modified = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as u64);
        found.push(Snippet { name, size: meta.len(), modified });
    }
    found.sort_by_key(|s| s.name.to_lowercase());
    found.truncate(MAX_FILES);
    Ok(found)
}

/// The text of one snippet. A name that is not a plain `.css` file name, a missing file and a file over `MAX_BYTES` are errors.
pub fn read(dir: &Path, name: &str) -> Result<String, String> {
    if !valid_name(name) {
        return Err(format!("{name} is not a snippet file name"));
    }
    let path = dir.join(name);
    // A link (or junction) in the folder could point anywhere, so it is refused, and the file must really sit in the folder.
    let meta = std::fs::symlink_metadata(&path).map_err(|e| format!("Could not read {name}: {e}"))?;
    if meta.file_type().is_symlink() {
        return Err(format!("{name} is a link, which snippets do not follow"));
    }
    if !meta.is_file() {
        return Err(format!("{name} is not a file"));
    }
    let inside = path.canonicalize().ok().and_then(|p| p.parent().map(Path::to_path_buf)).zip(dir.canonicalize().ok()).is_some_and(|(parent, root)| parent == root);
    if !inside {
        return Err(format!("{name} is not inside the snippets folder"));
    }
    if meta.len() > MAX_BYTES {
        return Err(format!("{name} is larger than {} KB", MAX_BYTES / 1024));
    }
    // Read one byte past the cap, so a file that grew since the check is still refused without being read whole.
    let mut bytes = Vec::new();
    std::fs::File::open(&path).and_then(|f| f.take(MAX_BYTES + 1).read_to_end(&mut bytes)).map_err(|e| format!("Could not read {name}: {e}"))?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(format!("{name} is larger than {} KB", MAX_BYTES / 1024));
    }
    String::from_utf8(bytes).map_err(|_| format!("{name} is not UTF-8 text"))
}

fn folder(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("snippets"))
}

#[tauri::command]
pub async fn snippets_list(app: AppHandle) -> Result<Vec<Snippet>, String> {
    let dir = folder(&app)?;
    blocking(move || list(&dir)).await
}

#[tauri::command]
pub async fn snippet_read(app: AppHandle, name: String) -> Result<String, String> {
    let dir = folder(&app)?;
    blocking(move || read(&dir, &name)).await
}

/// Open the snippets folder in the file manager. Done here so the webview's opener scope stays as narrow as it is.
#[tauri::command]
pub fn snippets_open_folder(app: AppHandle) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let dir = folder(&app)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    app.opener().open_path(dir.display().to_string(), None::<&str>).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(tag: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("hivemind-snippets-{tag}-{}", std::process::id()))
    }

    #[test]
    fn names_must_be_plain_css_file_names() {
        for ok in ["a.css", "my snippet.css", "dark-2.css"] {
            assert!(valid_name(ok), "{ok}");
        }
        for bad in ["", ".css", "a.txt", "a.CSS.bak", "../a.css", "a/b.css", "a\\b.css", ".hidden.css", "a..b.css", "c:a.css", "a\0.css"] {
            assert!(!valid_name(bad), "{bad:?}");
        }
    }

    #[test]
    fn windows_device_names_are_refused() {   // D10
        for bad in ["NUL.css", "con.css", "COM1.css", "Lpt9.css", "aux.css"] {
            assert!(!valid_name(bad), "{bad}");
        }
        assert!(valid_name("console.css") && valid_name("com10.css"));
    }

    #[test]
    fn normalize_keeps_valid_names_once_up_to_the_cap() {   // D04
        let names: Vec<String> = ["a.css", "../x.css", "a.css", "NUL.css", "b.css"].iter().map(|s| s.to_string()).collect();
        assert_eq!(normalize(&names), vec!["a.css".to_string(), "b.css".to_string()]);
        let many: Vec<String> = (0..MAX_FILES + 20).map(|i| format!("s{i:03}.css")).collect();
        let kept = normalize(&many);
        assert_eq!((kept.len(), kept[0].as_str(), kept[MAX_FILES - 1].as_str()), (MAX_FILES, "s000.css", "s099.css"));
    }

    /// Make a file link if this account may; None when it may not (Windows needs developer mode or admin).
    fn link(target: &Path, at: &Path) -> Option<()> {
        #[cfg(windows)]
        let made = std::os::windows::fs::symlink_file(target, at);
        #[cfg(unix)]
        let made = std::os::unix::fs::symlink(target, at);
        made.ok()
    }

    #[test]
    fn a_link_is_neither_listed_nor_read() {   // D01
        let dir = temp("link");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("snippets")).unwrap();
        std::fs::write(dir.join("secret.css"), "p{}").unwrap();
        if link(&dir.join("secret.css"), &dir.join("snippets").join("l.css")).is_none() {
            eprintln!("symlinks are not allowed here; skipped");
        } else {
            assert!(list(&dir.join("snippets")).unwrap().is_empty());
            assert!(read(&dir.join("snippets"), "l.css").unwrap_err().contains("link"));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_missing_folder_is_made_and_listed_empty() {
        let dir = temp("missing").join("snippets");
        let _ = std::fs::remove_dir_all(dir.parent().unwrap());
        assert_eq!(list(&dir).unwrap(), vec![]);
        assert!(dir.is_dir());
        let _ = std::fs::remove_dir_all(dir.parent().unwrap());
    }

    #[test]
    fn listing_keeps_only_css_files_by_name() {
        let dir = temp("list");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("folder.css")).unwrap();
        for (name, text) in [("b.css", "b{}"), ("A.css", "a{color:red}"), ("notes.txt", "x"), (".hid.css", "x")] {
            std::fs::write(dir.join(name), text).unwrap();
        }
        let found = list(&dir).unwrap();
        assert_eq!(found.iter().map(|s| (s.name.as_str(), s.size)).collect::<Vec<_>>(), vec![("A.css", 12), ("b.css", 3)]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn listing_stops_at_the_cap() {
        let dir = temp("cap");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        for i in 0..MAX_FILES + 5 {
            std::fs::write(dir.join(format!("s{i:03}.css")), "").unwrap();
        }
        assert_eq!(list(&dir).unwrap().len(), MAX_FILES);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_returns_text_and_refuses_bad_names_big_and_missing_files() {
        let dir = temp("read");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("ok.css"), "p { color: red }").unwrap();
        std::fs::write(dir.join("big.css"), vec![b'a'; MAX_BYTES as usize + 1]).unwrap();
        std::fs::write(dir.join("edge.css"), vec![b'a'; MAX_BYTES as usize]).unwrap();
        std::fs::write(dir.join("bin.css"), [0xff, 0xfe]).unwrap();
        assert_eq!(read(&dir, "ok.css").unwrap(), "p { color: red }");
        assert_eq!(read(&dir, "edge.css").unwrap().len(), MAX_BYTES as usize);
        assert!(read(&dir, "big.css").unwrap_err().contains("256 KB"));
        assert!(read(&dir, "bin.css").is_err());
        assert!(read(&dir, "missing.css").is_err());
        assert!(read(&dir, "../ok.css").is_err());
        assert!(read(&dir, "ok.txt").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
