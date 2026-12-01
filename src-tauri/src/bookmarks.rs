//! Bookmarks that live in the app, not in a notebook (DOCOS-1H B): memory notes, memory searches and loose files.
//! Bookmarks of notebook items live in that notebook's sidecar instead. The webview owns the shape of an item; Rust
//! keeps the list as it was given, so a newer webview's extra fields survive.
use crate::{blocking, AppState};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::State;

/// The largest list kept, as saved: the same cap as a notebook's sidecar.
const MAX_BYTES: usize = 1024 * 1024;

#[derive(Serialize, Deserialize, Default)]
struct File {
    version: u32,
    items: Vec<Value>,
}

/// The app's bookmarks, persisted in `app_data/bookmarks.json`.
pub struct Bookmarks {
    path: PathBuf,
    lock: Mutex<()>,
}

impl Bookmarks {
    pub fn new(path: PathBuf) -> Self {
        Bookmarks { path, lock: Mutex::new(()) }
    }

    /// The saved items. A missing or unreadable file is an empty list and is left as it is: nothing is written until the
    /// next explicit `set`, as the recent files list does.
    pub fn list(&self) -> Vec<Value> {
        let _held = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        std::fs::read(&self.path).ok().and_then(|b| serde_json::from_slice::<File>(&b).ok()).map(|f| f.items).unwrap_or_default()
    }

    /// Replace the whole list. Every item must be an object.
    pub fn set(&self, items: Vec<Value>) -> Result<(), String> {
        if items.iter().any(|i| !i.is_object()) {
            return Err("Bookmarks must be objects".into());
        }
        let text = serde_json::to_vec_pretty(&File { version: 1, items }).map_err(|e| e.to_string())?;
        if text.len() > MAX_BYTES {
            return Err("There are too many bookmarks to save".into());
        }
        let _held = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        crate::files::atomic::replace(&self.path, &text)
    }
}

#[tauri::command]
pub async fn bookmarks_get(state: State<'_, AppState>) -> Result<Vec<Value>, String> {
    let list = state.bookmarks.list();
    blocking(move || Ok(list)).await
}

#[tauri::command]
pub async fn bookmarks_set(state: State<'_, AppState>, items: Vec<Value>) -> Result<(), String> {
    state.bookmarks.set(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn scratch() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("hm-bookmarks-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_list_round_trips_with_its_extra_fields() {
        let dir = scratch();
        let store = Bookmarks::new(dir.join("bookmarks.json"));
        let items = vec![json!({"kind": "note", "title": "A", "ref": "d:1", "later": 7}), json!({"kind": "search", "title": "q", "query": "q"})];
        store.set(items.clone()).unwrap();
        assert_eq!(store.list(), items);
        let saved: Value = serde_json::from_slice(&std::fs::read(dir.join("bookmarks.json")).unwrap()).unwrap();
        assert_eq!(saved["version"], 1);
        store.set(vec![]).unwrap();
        assert!(store.list().is_empty());
    }

    #[test]
    fn a_missing_file_is_an_empty_list_and_nothing_is_created() {
        let dir = scratch();
        let store = Bookmarks::new(dir.join("bookmarks.json"));
        assert!(store.list().is_empty());
        assert!(!dir.join("bookmarks.json").exists());
    }

    #[test]
    fn a_corrupt_file_reads_as_empty_and_is_kept_until_the_next_set() {
        let dir = scratch();
        let path = dir.join("bookmarks.json");
        std::fs::write(&path, b"{ not json").unwrap();
        let store = Bookmarks::new(path.clone());
        assert!(store.list().is_empty());
        assert_eq!(std::fs::read(&path).unwrap(), b"{ not json", "reading does not overwrite it");
        store.set(vec![json!({"kind": "note", "title": "A", "ref": "d:1"})]).unwrap();
        assert_eq!(store.list().len(), 1);
    }

    #[test]
    fn a_list_that_is_not_objects_or_is_too_large_is_refused() {
        let dir = scratch();
        let store = Bookmarks::new(dir.join("bookmarks.json"));
        assert!(store.set(vec![json!("text")]).is_err());
        let big = vec![json!({"kind": "note", "title": "x".repeat(MAX_BYTES)})];
        assert!(store.set(big).is_err());
        assert!(!dir.join("bookmarks.json").exists());
    }
}
