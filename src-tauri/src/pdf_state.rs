//! The last-read place of each PDF (page, how far down it, zoom), one small JSON file per PDF in the app's data folder.
//! Operational state, never in the Living Memory store. Written atomically like drafts; only the newest `KEEP` files stay.
use serde_json::Value;
use std::path::Path;

/// A place is a few numbers; anything larger is not one.
pub const MAX_BYTES: usize = 4096;
/// How many PDFs keep a place; the least recently written go first at startup.
pub const KEEP: usize = 500;

pub fn put(dir: &Path, key: &str, value: &Value) -> Result<(), String> {
    let bytes = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    if bytes.len() > MAX_BYTES {
        return Err("A reading place is larger than 4 KB, so it is not kept".into());
    }
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let path = crate::drafts::file_for(dir, key)?;
    let temp = path.with_extension("json.tmp");
    std::fs::write(&temp, bytes).map_err(|e| e.to_string())?;
    std::fs::rename(&temp, &path).map_err(|e| e.to_string())
}

/// The place kept for `key`. A damaged file is the same as none: a reading place is never worth an error.
pub fn get(dir: &Path, key: &str) -> Result<Option<Value>, String> {
    let path = crate::drafts::file_for(dir, key)?;
    match std::fs::read(&path) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes).ok()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// Keep the `keep` newest places and remove the rest (and any temp file a crash left).
pub fn prune(dir: &Path, keep: usize) {
    let Ok(read) = std::fs::read_dir(dir) else { return };
    let mut files: Vec<(std::time::SystemTime, std::path::PathBuf)> = Vec::new();
    for entry in read.filter_map(Result::ok) {
        let path = entry.path();
        if path.extension().is_some_and(|x| x == "tmp") {
            let _ = std::fs::remove_file(&path);
        } else if path.extension().is_some_and(|x| x == "json") {
            let time = entry.metadata().and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH);
            files.push((time, path));
        }
    }
    files.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, path) in files.into_iter().skip(keep) {
        let _ = std::fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp(name: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("hivemind-pdf-state-{name}-{}", uuid::Uuid::new_v4().simple()))
    }

    #[test]
    fn a_place_is_kept_and_read_back() {
        let dir = temp("round");
        assert_eq!(get(&dir, "file-a").unwrap(), None);
        let place = json!({ "page": 3, "frac": 0.25, "zoom": 1.5, "at": 1 });
        put(&dir, "file-a", &place).unwrap();
        put(&dir, "file-a", &json!({ "page": 4 })).unwrap();
        assert_eq!(get(&dir, "file-a").unwrap(), Some(json!({ "page": 4 })));
        assert!(get(&dir, "").is_err());
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn a_damaged_place_reads_as_none_and_a_large_one_is_refused() {
        let dir = temp("bad");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(crate::drafts::file_for(&dir, "file-a").unwrap(), b"{\"page\": ").unwrap();
        assert_eq!(get(&dir, "file-a").unwrap(), None);
        assert!(put(&dir, "file-b", &json!({ "pad": "x".repeat(MAX_BYTES) })).unwrap_err().contains("4 KB"));
        assert_eq!(get(&dir, "file-b").unwrap(), None);
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn only_the_newest_places_stay() {
        let dir = temp("prune");
        for i in 0..5 {
            put(&dir, &format!("file-{i}"), &json!({ "page": i })).unwrap();
            let file = crate::drafts::file_for(&dir, &format!("file-{i}")).unwrap();
            let when = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000 + i as u64);
            std::fs::File::options().write(true).open(file).unwrap().set_modified(when).unwrap();
        }
        std::fs::write(dir.join("file-x.json.tmp"), b"{}").unwrap();
        prune(&dir, 2);
        assert_eq!(get(&dir, "file-3").unwrap(), Some(json!({ "page": 3 })));
        assert_eq!(get(&dir, "file-4").unwrap(), Some(json!({ "page": 4 })));
        for gone in ["file-0", "file-1", "file-2"] {
            assert_eq!(get(&dir, gone).unwrap(), None);
        }
        assert!(!dir.join("file-x.json.tmp").exists());
        std::fs::remove_dir_all(dir).ok();
    }
}
