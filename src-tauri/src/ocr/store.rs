//! Where OCR results are kept: one JSON file per PDF content hash in the app's data folder (`<app data>/ocr/<sha256>.json`),
//! written atomically. The PDF is not changed. A renamed or moved file keeps its text (same hash); a changed file has a new
//! hash, so the old result does not apply. Operational data: never in the notebook and never in Living Memory.
use super::OcrPage;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// Results kept; the least recently used are removed past this.
pub const KEEP: usize = 200;

/// What was read from one PDF: the language and engine, and the pages (numbered from 1) that were recognised.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Record {
    pub lang: String,
    pub engine: String,
    pub pages: BTreeMap<u32, OcrPage>,
}

static DIR: OnceLock<PathBuf> = OnceLock::new();

/// Set once at start: the folder the index and the command read and write. Without it nothing is read.
pub fn set_dir(dir: PathBuf) {
    let _ = DIR.set(dir);
}

pub fn dir() -> Option<PathBuf> {
    DIR.get().cloned()
}

/// A SHA-256 as `files::sha256` writes it: 64 lower case hex digits. Anything else is refused, so a name never leaves the folder.
pub fn valid_hash(hash: &str) -> bool {
    hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn file(dir: &Path, hash: &str) -> Option<PathBuf> {
    valid_hash(hash).then(|| dir.join(format!("{hash}.json")))
}

/// The result kept for the PDF with this hash, or None when there is none or it is damaged. A hit counts as a use.
pub fn load(dir: &Path, hash: &str) -> Option<Record> {
    let path = file(dir, hash)?;
    let bytes = std::fs::read(&path).ok()?;
    match serde_json::from_slice::<Record>(&bytes) {
        Ok(record) => {
            if let Ok(f) = std::fs::OpenOptions::new().write(true).open(&path) {
                let _ = f.set_modified(std::time::SystemTime::now());
            }
            Some(record)
        }
        Err(e) => {
            log::warn!("OCR result {} is damaged and is ignored: {e}", path.display());
            None
        }
    }
}

/// Keep `record` for the PDF with this hash (atomic: written beside it, then moved over), then drop the oldest past `KEEP`.
pub fn save(dir: &Path, hash: &str, record: &Record) -> Result<(), String> {
    let path = file(dir, hash).ok_or("That is not a file hash")?;
    let bytes = serde_json::to_vec(record).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let temp = path.with_extension("json.tmp");
    std::fs::write(&temp, bytes).map_err(|e| e.to_string())?;
    std::fs::rename(&temp, &path).map_err(|e| e.to_string())?;
    prune(dir, KEEP);
    Ok(())
}

/// Remove the least recently used results beyond `keep`, and results that did not finish being written.
pub fn prune(dir: &Path, keep: usize) {
    let Ok(read) = std::fs::read_dir(dir) else { return };
    let mut kept: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    for entry in read.flatten() {
        let path = entry.path();
        match path.extension().and_then(|e| e.to_str()) {
            Some("json") => kept.push((entry.metadata().and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH), path)),
            Some("tmp") => {
                let _ = std::fs::remove_file(&path);
            }
            _ => {}
        }
    }
    kept.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, path) in kept.into_iter().skip(keep) {
        let _ = std::fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ocr::{OcrLine, OcrWord};

    fn scratch() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("hm-ocr-store-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn record(text: &str) -> Record {
        let line = OcrLine { text: text.into(), words: vec![OcrWord { text: text.into(), x: 1.0, y: 2.0, w: 3.0, h: 4.0 }] };
        Record { lang: "en-US".into(), engine: "fake".into(), pages: BTreeMap::from([(2, OcrPage { width: 10, height: 20, lines: vec![line] })]) }
    }

    fn hash(c: char) -> String {
        c.to_string().repeat(64)
    }

    #[test]
    fn a_result_is_kept_by_the_hash_of_the_file_and_read_back() {
        let dir = scratch();
        let h = crate::files::sha256(b"the pdf bytes");
        assert!(load(&dir, &h).is_none());
        save(&dir, &h, &record("alpha")).unwrap();
        assert_eq!(load(&dir, &h), Some(record("alpha")));
        // The file is named by the hash, and the page numbers are JSON keys.
        let text = std::fs::read_to_string(dir.join(format!("{h}.json"))).unwrap();
        assert!(text.contains("\"pages\":{\"2\":"), "{text}");
        // Another hash (the file changed) has no result.
        assert!(load(&dir, &crate::files::sha256(b"the pdf bytes, edited")).is_none());
        // A save replaces the result.
        save(&dir, &h, &record("beta")).unwrap();
        assert_eq!(load(&dir, &h), Some(record("beta")));
        assert!(!dir.join(format!("{h}.json.tmp")).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_a_sha256_names_a_file() {
        let dir = scratch();
        for bad in ["", "abc", "../../etc/passwd", &"A".repeat(64), &format!("{}/x", "a".repeat(62))] {
            assert!(!valid_hash(bad), "{bad}");
            assert!(save(&dir, bad, &record("x")).is_err());
            assert!(load(&dir, bad).is_none());
        }
        assert!(valid_hash(&hash('a')));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_damaged_result_is_ignored_and_the_oldest_are_pruned() {
        let dir = scratch();
        std::fs::write(dir.join(format!("{}.json", hash('b'))), b"{not json").unwrap();
        assert!(load(&dir, &hash('b')).is_none());
        for (i, c) in ['c', 'd', 'e'].into_iter().enumerate() {
            save(&dir, &hash(c), &record("x")).unwrap();
            let f = std::fs::OpenOptions::new().write(true).open(dir.join(format!("{}.json", hash(c)))).unwrap();
            f.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1000 + i as u64)).unwrap();
        }
        std::fs::write(dir.join(format!("{}.json.tmp", hash('f'))), b"half").unwrap();
        prune(&dir, 2);
        let mut left: Vec<String> = std::fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().chars().next().unwrap().to_string()).collect();
        left.sort();
        // `b` (damaged, oldest of all by its own time is newer than 1000s, so it is among the newest) stays with `e`; `c` and `d` go.
        assert_eq!(left, ["b", "e"]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
