//! Named workspaces (DOCOS-1H C): the main window's arrangement of tabs and panes, saved under a name in
//! `app_data/workspaces.json`. The webview owns the shape of an item (`{ name, saved, state }`); Rust keeps the list as it was
//! given, so a newer webview's extra fields survive. Written like `bookmarks.json`.
use crate::{blocking, AppState};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::State;

/// The largest list kept, as saved: the same cap as the bookmarks.
const MAX_BYTES: usize = 1024 * 1024;

#[derive(Serialize, Deserialize, Default)]
struct File {
    version: u32,
    items: Vec<Value>,
}

/// The saved workspaces, persisted in `app_data/workspaces.json`.
pub struct Workspaces {
    path: PathBuf,
    lock: Mutex<()>,
}

impl Workspaces {
    pub fn new(path: PathBuf) -> Self {
        Workspaces { path, lock: Mutex::new(()) }
    }

    /// The saved items. A missing or unreadable file is an empty list and is left as it is: nothing is written until the
    /// next explicit `set`.
    pub fn list(&self) -> Vec<Value> {
        let _held = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        std::fs::read(&self.path).ok().and_then(|b| serde_json::from_slice::<File>(&b).ok()).map(|f| f.items).unwrap_or_default()
    }

    /// Replace the whole list. Every item must be an object with a non-empty `name` and a `state`.
    pub fn set(&self, items: Vec<Value>) -> Result<(), String> {
        let named = |i: &Value| i.is_object() && i["name"].as_str().is_some_and(|n| !n.trim().is_empty()) && i.get("state").is_some();
        if !items.iter().all(named) {
            return Err("Workspaces must be objects with a name and a state".into());
        }
        let text = serde_json::to_vec_pretty(&File { version: 1, items }).map_err(|e| e.to_string())?;
        if text.len() > MAX_BYTES {
            return Err("There are too many workspaces to save".into());
        }
        let _held = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        crate::files::atomic::replace(&self.path, &text)
    }
}

#[tauri::command]
pub async fn workspaces_get(state: State<'_, AppState>) -> Result<Vec<Value>, String> {
    let list = state.workspaces.list();
    blocking(move || Ok(list)).await
}

#[tauri::command]
pub async fn workspaces_set(state: State<'_, AppState>, items: Vec<Value>) -> Result<(), String> {
    state.workspaces.set(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn scratch() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("hm-workspaces-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn item(name: &str) -> Value {
        json!({"name": name, "saved": "2026-12-01T10:00:00Z", "state": {"panes": [], "later": 7}})
    }

    #[test]
    fn a_list_round_trips_with_its_extra_fields() {
        let dir = scratch();
        let store = Workspaces::new(dir.join("workspaces.json"));
        let items = vec![item("Writing"), item("Review")];
        store.set(items.clone()).unwrap();
        assert_eq!(store.list(), items);
        let saved: Value = serde_json::from_slice(&std::fs::read(dir.join("workspaces.json")).unwrap()).unwrap();
        assert_eq!(saved["version"], 1);
        store.set(vec![]).unwrap();
        assert!(store.list().is_empty());
    }

    #[test]
    fn a_missing_file_is_an_empty_list_and_nothing_is_created() {
        let dir = scratch();
        let store = Workspaces::new(dir.join("workspaces.json"));
        assert!(store.list().is_empty());
        assert!(!dir.join("workspaces.json").exists());
    }

    #[test]
    fn a_corrupt_file_reads_as_empty_and_is_kept_until_the_next_set() {
        let dir = scratch();
        let path = dir.join("workspaces.json");
        std::fs::write(&path, b"{ not json").unwrap();
        let store = Workspaces::new(path.clone());
        assert!(store.list().is_empty());
        assert_eq!(std::fs::read(&path).unwrap(), b"{ not json", "reading does not overwrite it");
        store.set(vec![item("Writing")]).unwrap();
        assert_eq!(store.list().len(), 1);
    }

    #[test]
    fn a_bad_or_too_large_list_is_refused() {
        let dir = scratch();
        let store = Workspaces::new(dir.join("workspaces.json"));
        assert!(store.set(vec![json!("text")]).is_err());
        assert!(store.set(vec![json!({"name": " ", "state": {}})]).is_err());
        assert!(store.set(vec![json!({"name": "A"})]).is_err());
        let big = vec![json!({"name": "A", "state": {"x": "y".repeat(MAX_BYTES)}})];
        assert!(store.set(big).is_err());
        assert!(!dir.join("workspaces.json").exists());
    }
}
