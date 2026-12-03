//! Writing the index: reading a notebook's files, comparing them with what the index holds, and replacing the rows of
//! the pages that changed. Only the writer thread of `Index` calls into here.
use super::extract::{self, kind_of, READ_CAP};
use super::matrix::to_blob;
use super::semantic::{Identity, Semantic, Unavailable, MAX_VECTORS};
use super::units::{self, Unit};
use crate::files::watch::Root;
use crate::files::guard::Protected;
use crate::files::{contain, guard, MAX_READ};
use crate::notebooks;
use rusqlite::{params, Connection};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};

/// A walk goes this deep and stops at this many files, so a folder of something else registered as a notebook cannot
/// run the index out of memory.
const MAX_DEPTH: usize = 24;
const MAX_FILES: usize = 200_000;
/// Pages written in one transaction, and so between two progress reports.
const BATCH: usize = 250;
/// Pages embedded in one transaction by the pass that runs when the model appears.
const PASS_BATCH: usize = 50;

pub struct Known {
    pub id: i64,
    pub size: i64,
    pub mtime_ms: i64,
}

struct Found {
    rel: String,
    kind: &'static str,
    size: u64,
    mtime_ms: i64,
}

/// Where the index may read: one notebook's folder, minus the places no file command may touch. Every page is opened
/// through `file`, which is the containment the editor uses (`studio::inside`): no hidden part, nothing that leads outside
/// the folder once links are followed, nothing in the store, a managed vault or Hivemind's own data.
pub struct Reach<'a> {
    root: &'a Path,
    protected: &'a Protected,
    /// Where OCR results are kept (stage C): the app's folder once it is set, so a PDF read again gets its recognised pages.
    ocr: Option<PathBuf>,
}

impl<'a> Reach<'a> {
    pub fn new(root: &'a Path, protected: &'a Protected) -> Self {
        Reach { root, protected, ocr: crate::ocr::store::dir() }
    }

    #[cfg(test)]
    fn with_ocr(mut self, dir: &Path) -> Self {
        self.ocr = Some(dir.to_path_buf());
        self
    }

    pub fn file(&self, rel: &str) -> Result<PathBuf, String> {
        crate::studio::inside(self.root, self.protected, rel, false)
    }
}

/// The protected places, for the store the meaning search is set to.
fn protected_for(sem: &Semantic) -> Protected {
    Protected::new(sem.root().as_deref())
}

fn mtime_of(meta: &std::fs::Metadata) -> i64 {
    meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// When the file was made, in milliseconds. A file system that does not say (some Linux ones) gives the modified time.
fn ctime_of(path: &Path, mtime_ms: i64) -> i64 {
    std::fs::metadata(path).ok().and_then(|m| m.created().ok()).and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64).unwrap_or(mtime_ms)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// The indexed files under `dir` (at `rel` below the notebook's root): what the notebook tree shows, so hidden names,
/// links and vaults Living Memory manages are left out.
fn walk(dir: &Path, rel: &str, out: &mut Vec<Found>) {
    let mut stack = vec![(dir.to_path_buf(), rel.to_string(), 0usize)];
    while let Some((dir, rel, depth)) = stack.pop() {
        let Ok(read) = std::fs::read_dir(&dir) else { continue };
        for entry in read.flatten() {
            if out.len() >= MAX_FILES {
                return;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if notebooks::hidden(&name) {
                continue;
            }
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_symlink() {
                continue;
            }
            let child = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            if kind.is_dir() {
                if depth + 1 < MAX_DEPTH && !guard::is_marked_vault(&entry.path()) {
                    stack.push((entry.path(), child, depth + 1));
                }
            } else if let Some(page_kind) = kind_of(&name)
                && let Ok(meta) = entry.metadata()
            {
                out.push(Found { rel: child, kind: page_kind, size: meta.len(), mtime_ms: mtime_of(&meta) });
            }
        }
    }
}

pub fn known_page(conn: &Connection, notebook: &str, path: &str) -> Option<Known> {
    conn.query_row("SELECT id, size, mtime_ms FROM pages WHERE notebook = ?1 AND path = ?2", params![notebook, path], |r| Ok(Known { id: r.get(0)?, size: r.get(1)?, mtime_ms: r.get(2)? })).ok()
}

pub fn known(conn: &Connection, notebook: &str) -> rusqlite::Result<HashMap<String, Known>> {
    let mut stmt = conn.prepare("SELECT path, id, size, mtime_ms FROM pages WHERE notebook = ?1")?;
    let rows = stmt.query_map([notebook], |r| Ok((r.get::<_, String>(0)?, Known { id: r.get(1)?, size: r.get(2)?, mtime_ms: r.get(3)? })))?;
    rows.collect()
}

pub fn remove_page(conn: &Connection, sem: &Semantic, id: i64) -> rusqlite::Result<()> {
    let vectors = conn.prepare_cached("DELETE FROM vectors WHERE unit IN (SELECT id FROM units WHERE page = ?1)")?.execute([id])?;
    sem.adjust_vectors(-(vectors as i64));
    conn.prepare_cached("DELETE FROM units WHERE page = ?1")?.execute([id])?;
    sem.matrix.stage(id);
    conn.prepare_cached("DELETE FROM fts WHERE rowid = ?1")?.execute([id])?;
    conn.prepare_cached("DELETE FROM links WHERE page = ?1")?.execute([id])?;
    conn.prepare_cached("DELETE FROM tags WHERE page = ?1")?.execute([id])?;
    conn.prepare_cached("DELETE FROM tasks WHERE page = ?1")?.execute([id])?;
    conn.prepare_cached("DELETE FROM props WHERE page = ?1")?.execute([id])?;
    conn.prepare_cached("DELETE FROM fields WHERE page = ?1")?.execute([id])?;
    conn.prepare_cached("DELETE FROM aliases WHERE page = ?1")?.execute([id])?;
    conn.prepare_cached("DELETE FROM heads WHERE page = ?1")?.execute([id])?;
    clear_pdf(conn, id)?;
    conn.prepare_cached("DELETE FROM pages WHERE id = ?1")?.execute([id])?;
    Ok(())
}

/// Drop the text rows of PDF `id`. The `pdf_fts` rows go first: they are found through the `pdf_pages` rows.
fn clear_pdf(conn: &Connection, id: i64) -> rusqlite::Result<()> {
    conn.prepare_cached("DELETE FROM pdf_fts WHERE rowid IN (SELECT rowid FROM pdf_pages WHERE page = ?1)")?.execute([id])?;
    conn.prepare_cached("DELETE FROM pdf_pages WHERE page = ?1")?.execute([id])?;
    conn.prepare_cached("DELETE FROM pdf_docs WHERE page = ?1")?.execute([id])?;
    Ok(())
}

fn like_escape(text: &str) -> String {
    text.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")
}

/// The page at `rel` and, when `rel` was a folder, every page under it.
pub fn remove_under(conn: &Connection, sem: &Semantic, notebook: &str, rel: &str) -> rusqlite::Result<usize> {
    let mut stmt = conn.prepare("SELECT id FROM pages WHERE notebook = ?1 AND (path = ?2 OR path LIKE ?3 ESCAPE '\\')")?;
    let ids: Vec<i64> = stmt.query_map(params![notebook, rel, format!("{}/%", like_escape(rel))], |r| r.get(0))?.collect::<Result<_, _>>()?;
    for id in &ids {
        remove_page(conn, sem, *id)?;
    }
    Ok(ids.len())
}

pub fn remove_notebook(conn: &Connection, sem: &Semantic, notebook: &str) -> rusqlite::Result<()> {
    let ids: Vec<i64> = conn.prepare("SELECT id FROM pages WHERE notebook = ?1")?.query_map([notebook], |r| r.get(0))?.collect::<Result<_, _>>()?;
    for id in ids {
        remove_page(conn, sem, id)?;
    }
    Ok(())
}

/// The bytes to index (at most `READ_CAP`) and the hash of the whole file, as the editor's save
/// precondition has it. A file over 64 MB is indexed by its name only. A PDF is read whole (its text is far into the file).
fn read_for_index(full: &Path, kind: &str) -> std::io::Result<(Vec<u8>, String)> {
    let mut file = std::fs::File::open(full)?;
    let mut bytes = Vec::new();
    file.by_ref().take(MAX_READ + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_READ {
        return Ok((Vec::new(), String::new()));
    }
    let hash = crate::files::sha256(&bytes);
    if kind != "pdf" {
        bytes.truncate(READ_CAP);
    }
    Ok((bytes, hash))
}

/// The words to ask Living Memory for notes related to a page with: its title and the start of its first unit of text.
/// Empty when the page cannot be read, or is not one the editor would open.
pub fn related_text(reach: &Reach, rel: &str) -> String {
    const CHARS: usize = 300;
    let Ok(full) = reach.file(rel) else { return String::new() };
    let name = rel.rsplit('/').next().unwrap_or(rel);
    let Some(kind) = kind_of(name) else { return String::new() };
    if kind == "pdf" {
        return String::new();
    }
    let Ok((bytes, _)) = read_for_index(&full, kind) else { return String::new() };
    let page = extract::extract(kind, name, &bytes);
    let first = units::cut(&page.title, &page.lines).into_iter().find(|u| u.text != page.title.trim()).and_then(|u| u.text.split_once('\n').map(|(_, text)| text.split_whitespace().collect::<Vec<_>>().join(" ")));
    let text = match first {
        Some(text) => format!("{} {text}", page.title.trim()),
        None => page.title.trim().to_string(),
    };
    text.chars().take(CHARS).collect()
}

/// How far `index_file` trusts what the index holds.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Mode {
    /// A file with the size and time the index has is left alone (the startup scan).
    Scan,
    /// The bytes are always read and compared with the hash the index has (a change reported to the index).
    Compare,
    /// The page is always extracted again (Rebuild index).
    Force,
}

#[derive(Debug, PartialEq)]
pub enum Outcome {
    Unchanged,
    /// Only the size or the time differed: the bytes are the same, so the rows stay.
    Stamped,
    Indexed,
}

/// Index the file at `rel`; `mode` says what an existing row is trusted for.
#[allow(clippy::too_many_arguments)]
pub fn index_file(conn: &Connection, sem: &Semantic, reach: &Reach, notebook: &str, rel: &str, kind: &str, size: u64, mtime_ms: i64, known: Option<&Known>, mode: Mode) -> Result<Outcome, String> {
    let engine = if kind == "pdf" { super::pdftext::engine() } else { Err("not a PDF") };
    index_file_with(conn, sem, reach, notebook, rel, kind, size, mtime_ms, known, mode, engine)
}

/// A PDF whose text was skipped for want of PDFium, and PDFium is there now: the file is read again although it did not change.
fn pdf_waits_for_engine(conn: &Connection, id: i64, engine_ready: bool) -> bool {
    engine_ready && conn.query_row("SELECT status FROM pdf_docs WHERE page = ?1", [id], |r| r.get::<_, String>(0)).is_ok_and(|s| s == super::pdftext::Status::NoEngine.as_str())
}

/// As `index_file`, with the PDF text engine given (or why there is none), so a test needs no PDFium.
#[allow(clippy::too_many_arguments)]
pub fn index_file_with(conn: &Connection, sem: &Semantic, reach: &Reach, notebook: &str, rel: &str, kind: &str, size: u64, mtime_ms: i64, known: Option<&Known>, mode: Mode, engine: Result<&dyn super::pdftext::Engine, &str>) -> Result<Outcome, String> {
    let retry = kind == "pdf" && known.is_some_and(|k| pdf_waits_for_engine(conn, k.id, engine.is_ok()));
    if mode == Mode::Scan && !retry && known.is_some_and(|k| k.size == size as i64 && k.mtime_ms == mtime_ms) {
        return Ok(Outcome::Unchanged);
    }
    let sql = |e: rusqlite::Error| e.to_string();
    // A page the editor would not open is not read, and what the index held of it goes.
    let full = match reach.file(rel) {
        Ok(full) => full,
        Err(why) => {
            if let Some(k) = known {
                remove_page(conn, sem, k.id).map_err(sql)?;
            }
            return Err(format!("{rel} was not indexed: {why}"));
        }
    };
    let (bytes, hash) = read_for_index(&full, kind).map_err(|e| format!("Could not read {}: {e}", full.display()))?;
    if mode != Mode::Force && !retry && let Some(k) = known {
        let same: Option<String> = conn.query_row("SELECT sha256 FROM pages WHERE id = ?1", [k.id], |r| r.get(0)).ok();
        if same.as_deref() == Some(hash.as_str()) && !hash.is_empty() {
            conn.execute("UPDATE pages SET size = ?1, mtime_ms = ?2 WHERE id = ?3", params![size as i64, mtime_ms, k.id]).map_err(sql)?;
            return Ok(Outcome::Stamped);
        }
    }
    let name = rel.rsplit('/').next().unwrap_or(rel);
    let mut page = extract::extract(kind, name, &bytes);
    let pdf = (kind == "pdf").then(|| super::pdftext::read(engine, &bytes, size, hash.is_empty()));
    if let Some(pdf) = &pdf {
        page.body = pdf.texts.iter().map(|(_, text)| text.as_str()).collect::<Vec<_>>().join("\n");
    }
    conn.execute(
        "INSERT INTO pages (notebook, path, kind, title, sha256, size, mtime_ms, ctime_ms, indexed_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) \
         ON CONFLICT (notebook, path) DO UPDATE SET kind = ?3, title = ?4, sha256 = ?5, size = ?6, mtime_ms = ?7, ctime_ms = ?8, indexed_at = ?9",
        params![notebook, rel, kind, page.title, hash, size as i64, mtime_ms, ctime_of(&full, mtime_ms), now_ms()],
    )
    .map_err(sql)?;
    let id: i64 = conn.query_row("SELECT id FROM pages WHERE notebook = ?1 AND path = ?2", params![notebook, rel], |r| r.get(0)).map_err(sql)?;
    conn.prepare_cached("DELETE FROM fts WHERE rowid = ?1").map_err(sql)?.execute([id]).map_err(sql)?;
    conn.prepare_cached("INSERT INTO fts (rowid, title, headings, body, tags) VALUES (?1, ?2, ?3, ?4, ?5)")
        .map_err(sql)?
        .execute(params![id, page.title, page.headings, page.body, page.tags.join(" ")])
        .map_err(sql)?;
    conn.prepare_cached("DELETE FROM links WHERE page = ?1").map_err(sql)?.execute([id]).map_err(sql)?;
    {
        let mut insert = conn.prepare_cached("INSERT INTO links (page, target_raw, target_kind, target_name, embed, line, context) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)").map_err(sql)?;
        for link in &page.links {
            insert.execute(params![id, link.raw, link.kind, super::links::name_key(&link.raw), link.embed, link.line, link.context]).map_err(sql)?;
        }
    }
    conn.prepare_cached("DELETE FROM tags WHERE page = ?1").map_err(sql)?.execute([id]).map_err(sql)?;
    {
        let mut insert = conn.prepare_cached("INSERT INTO tags (page, tag) VALUES (?1, ?2)").map_err(sql)?;
        for tag in &page.tags {
            insert.execute(params![id, tag]).map_err(sql)?;
        }
    }
    conn.prepare_cached("DELETE FROM tasks WHERE page = ?1").map_err(sql)?.execute([id]).map_err(sql)?;
    {
        let mut insert = conn.prepare_cached("INSERT INTO tasks (page, line, done, text, due, owner, priority, status, status_type, scheduled, start_date, created, done_date, cancelled, recurrence, heading) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)").map_err(sql)?;
        for task in &page.tasks {
            insert.execute(params![id, task.line, task.done, task.text, task.due, task.owner, task.priority, task.status.to_string(), task.status_type, task.scheduled, task.start, task.created, task.done_date, task.cancelled, task.recurrence, task.heading]).map_err(sql)?;
        }
    }
    conn.prepare_cached("DELETE FROM props WHERE page = ?1").map_err(sql)?.execute([id]).map_err(sql)?;
    {
        let mut insert = conn.prepare_cached("INSERT INTO props (page, key, value, list) VALUES (?1, ?2, ?3, ?4)").map_err(sql)?;
        for prop in &page.props {
            insert.execute(params![id, prop.key, prop.value, prop.list]).map_err(sql)?;
        }
    }
    conn.prepare_cached("DELETE FROM fields WHERE page = ?1").map_err(sql)?.execute([id]).map_err(sql)?;
    {
        let mut insert = conn.prepare_cached("INSERT INTO fields (page, line, item, key, value) VALUES (?1, ?2, ?3, ?4, ?5)").map_err(sql)?;
        for field in &page.fields {
            insert.execute(params![id, field.line, field.item, field.key, field.value]).map_err(sql)?;
        }
    }
    conn.prepare_cached("DELETE FROM heads WHERE page = ?1").map_err(sql)?.execute([id]).map_err(sql)?;
    {
        let mut insert = conn.prepare_cached("INSERT INTO heads (page, line) VALUES (?1, ?2)").map_err(sql)?;
        for line in &page.heading_lines {
            insert.execute(params![id, line]).map_err(sql)?;
        }
    }
    conn.prepare_cached("DELETE FROM aliases WHERE page = ?1").map_err(sql)?.execute([id]).map_err(sql)?;
    {
        let mut insert = conn.prepare_cached("INSERT INTO aliases (page, alias, key) VALUES (?1, ?2, ?3)").map_err(sql)?;
        for alias in &page.aliases {
            insert.execute(params![id, alias, super::query::alias_key(alias)]).map_err(sql)?;
        }
    }
    clear_pdf(conn, id).map_err(sql)?;
    if let Some(pdf) = &pdf {
        conn.prepare_cached("INSERT INTO pdf_docs (page, pages, indexed, status, note) VALUES (?1, ?2, ?3, ?4, ?5)").map_err(sql)?.execute(params![id, pdf.pages, pdf.indexed, pdf.status.as_str(), pdf.note]).map_err(sql)?;
        let mut insert = conn.prepare_cached("INSERT INTO pdf_pages (page, n, source, text) VALUES (?1, ?2, 'text', ?3)").map_err(sql)?;
        let mut insert_fts = conn.prepare_cached("INSERT INTO pdf_fts (rowid, body) VALUES (?1, ?2)").map_err(sql)?;
        for (n, text) in &pdf.texts {
            insert.execute(params![id, n, text]).map_err(sql)?;
            insert_fts.execute(params![conn.last_insert_rowid(), text]).map_err(sql)?;
        }
    }
    if pdf.is_some() && !hash.is_empty() && let Some(dir) = &reach.ocr {
        merge_ocr(conn, id, dir, &hash)?;
    }
    // A PDF has no structure to cut and its title is a file name: no meaning-search units (and no re-reading to embed one).
    let cut = if kind == "pdf" { Vec::new() } else { units::cut(&page.title, &page.lines) };
    store_units(conn, sem, id, &cut)?;
    Ok(Outcome::Indexed)
}

/// Put the recognised pages kept for a PDF with this hash into its text rows (`source = 'ocr'`): only for pages that have no text
/// of their own, inside the document's page count and the file's text budget. The `ocr` rows made before go first, so a result
/// that changed or was removed is followed. The file's `fts` body is made again from all the page rows, and a scan that had
/// no text (`empty`) becomes `ok` when OCR gave it some (and the other way when the OCR rows are gone).
/// The start of the `pdf_docs.note` that says recognition read pages and found no text on them (the tab reads it).
const OCR_BLANK: &str = "OCR found no text";

fn merge_ocr(conn: &Connection, id: i64, dir: &Path, hash: &str) -> Result<(), String> {
    let sql = |e: rusqlite::Error| e.to_string();
    conn.prepare_cached("DELETE FROM pdf_fts WHERE rowid IN (SELECT rowid FROM pdf_pages WHERE page = ?1 AND source = 'ocr')").map_err(sql)?.execute([id]).map_err(sql)?;
    let removed = conn.prepare_cached("DELETE FROM pdf_pages WHERE page = ?1 AND source = 'ocr'").map_err(sql)?.execute([id]).map_err(sql)?;
    let mut added = 0usize;
    let mut blank = 0usize;
    // A note from an earlier run that found nothing is made again below when it still holds.
    conn.prepare_cached("UPDATE pdf_docs SET note = CASE WHEN status = 'empty' THEN 'no page has text' ELSE '' END WHERE page = ?1 AND note LIKE ?2").map_err(sql)?.execute(params![id, format!("{OCR_BLANK}%")]).map_err(sql)?;
    if let Some(record) = crate::ocr::store::load(dir, hash) {
        let pages: i64 = conn.query_row("SELECT pages FROM pdf_docs WHERE page = ?1", [id], |r| r.get(0)).unwrap_or(0);
        let (have, mut used): (std::collections::HashSet<i64>, usize) = {
            let mut stmt = conn.prepare_cached("SELECT n, length(text) FROM pdf_pages WHERE page = ?1").map_err(sql)?;
            let rows: Vec<(i64, i64)> = stmt.query_map([id], |r| Ok((r.get(0)?, r.get(1)?))).map_err(sql)?.collect::<Result<_, _>>().map_err(sql)?;
            (rows.iter().map(|r| r.0).collect(), rows.iter().map(|r| r.1 as usize).sum())
        };
        let mut insert = conn.prepare_cached("INSERT INTO pdf_pages (page, n, source, text) VALUES (?1, ?2, 'ocr', ?3)").map_err(sql)?;
        let mut insert_fts = conn.prepare_cached("INSERT INTO pdf_fts (rowid, body) VALUES (?1, ?2)").map_err(sql)?;
        for (n, page) in &record.pages {
            let n = *n as i64;
            if n < 1 || (pages > 0 && n > pages) || have.contains(&n) {
                continue;
            }
            let mut text = page.text();
            if text.is_empty() {
                blank += 1;
                continue;
            }
            let room = super::pdftext::MAX_PAGE_TEXT.min(super::pdftext::MAX_TEXT.saturating_sub(used));
            if room == 0 {
                break;
            }
            if text.len() > room {
                let mut at = room;
                while !text.is_char_boundary(at) {
                    at -= 1;
                }
                text.truncate(at);
            }
            used += text.len();
            insert.execute(params![id, n, text]).map_err(sql)?;
            insert_fts.execute(params![conn.last_insert_rowid(), text]).map_err(sql)?;
            added += 1;
        }
    }
    // Pages that were recognised and found empty: say so in the note, so the tab does not offer them again and again.
    if added == 0 && blank > 0 {
        let note = format!("{OCR_BLANK} on {blank} {}", if blank == 1 { "page" } else { "pages" });
        conn.prepare_cached("UPDATE pdf_docs SET note = ?1 WHERE page = ?2 AND (note = '' OR note = 'no page has text') AND status IN ('empty', 'ok')").map_err(sql)?.execute(params![note, id]).map_err(sql)?;
    }
    if added == 0 && removed == 0 {
        return Ok(());
    }
    let texts: Vec<String> = conn.prepare_cached("SELECT text FROM pdf_pages WHERE page = ?1 ORDER BY n").map_err(sql)?.query_map([id], |r| r.get(0)).map_err(sql)?.collect::<Result<_, _>>().map_err(sql)?;
    conn.prepare_cached("UPDATE fts SET body = ?1 WHERE rowid = ?2").map_err(sql)?.execute(params![texts.join("\n"), id]).map_err(sql)?;
    let (empty, ok) = (super::pdftext::Status::Empty.as_str(), super::pdftext::Status::Ok.as_str());
    if added > 0 {
        conn.prepare_cached("UPDATE pdf_docs SET status = ?1, note = '' WHERE page = ?2 AND status = ?3").map_err(sql)?.execute(params![ok, id, empty]).map_err(sql)?;
    } else if texts.is_empty() {
        conn.prepare_cached("UPDATE pdf_docs SET status = ?1, note = 'no page has text' WHERE page = ?2 AND status = ?3").map_err(sql)?.execute(params![empty, id, ok]).map_err(sql)?;
    }
    Ok(())
}

/// A recognition just finished for the PDF at `rel`: bring its text rows up to date from the kept result without reading the
/// file again. Nothing happens when the index has no row for it.
pub fn apply_ocr(conn: &Connection, notebook: &str, rel: &str, dir: &Path) -> Result<(), String> {
    let sql = |e: rusqlite::Error| e.to_string();
    let row: Option<(i64, String)> = conn.query_row("SELECT id, sha256 FROM pages WHERE notebook = ?1 AND path = ?2 AND kind = 'pdf'", params![notebook, rel], |r| Ok((r.get(0)?, r.get(1)?))).ok();
    let Some((id, hash)) = row else { return Ok(()) };
    let tx = conn.unchecked_transaction().map_err(sql)?;
    merge_ocr(&tx, id, dir, &hash)?;
    tx.commit().map_err(sql)
}

/// Make the units of page `id` what `cut` says. A unit whose text is the same as before keeps its row and its vector; the
/// others are embedded, when the model is there. Units without a vector wait for the pass that runs when the model appears.
fn store_units(conn: &Connection, sem: &Semantic, id: i64, cut: &[Unit]) -> Result<(), String> {
    let sql = |e: rusqlite::Error| e.to_string();
    let mut old: HashMap<String, Vec<(i64, bool)>> = HashMap::new();
    {
        let mut stmt = conn.prepare_cached("SELECT u.id, u.sha, v.unit IS NOT NULL FROM units u LEFT JOIN vectors v ON v.unit = u.id WHERE u.page = ?1 ORDER BY u.ord").map_err(sql)?;
        let rows = stmt.query_map([id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, bool>(2)?))).map_err(sql)?;
        for row in rows {
            let (unit, sha, has) = row.map_err(sql)?;
            old.entry(sha).or_default().push((unit, has));
        }
    }
    let mut need: Vec<(i64, usize)> = Vec::new();
    for (ord, unit) in cut.iter().enumerate() {
        match old.get_mut(&unit.sha).filter(|same| !same.is_empty()).map(|same| same.remove(0)) {
            Some((unit_id, has)) => {
                conn.prepare_cached("UPDATE units SET ord = ?1, heading = ?2, first_line = ?3 WHERE id = ?4").map_err(sql)?.execute(params![ord as i64, unit.heading, unit.first_line, unit_id]).map_err(sql)?;
                if !has {
                    need.push((unit_id, ord));
                }
            }
            None => {
                conn.prepare_cached("INSERT INTO units (page, ord, heading, first_line, sha) VALUES (?1, ?2, ?3, ?4, ?5)")
                    .map_err(sql)?
                    .execute(params![id, ord as i64, unit.heading, unit.first_line, unit.sha])
                    .map_err(sql)?;
                need.push((conn.last_insert_rowid(), ord));
            }
        }
    }
    for (unit_id, has) in old.into_values().flatten() {
        conn.prepare_cached("DELETE FROM units WHERE id = ?1").map_err(sql)?.execute([unit_id]).map_err(sql)?;
        if has {
            conn.prepare_cached("DELETE FROM vectors WHERE unit = ?1").map_err(sql)?.execute([unit_id]).map_err(sql)?;
            sem.adjust_vectors(-1);
        }
    }
    embed_units(conn, sem, &need, cut)?;
    sem.matrix.stage(id);
    Ok(())
}

/// Another model than the one the vectors in the index came from: they are not comparable, so every one goes.
fn use_model(conn: &Connection, sem: &Semantic, identity: &Identity) -> Result<(), String> {
    let sql = |e: rusqlite::Error| e.to_string();
    let key = identity.key();
    let held: Option<String> = conn.query_row("SELECT value FROM meta WHERE key = 'model'", [], |r| r.get(0)).ok();
    if held.as_deref() != Some(key.as_str()) {
        conn.execute("DELETE FROM vectors", []).map_err(sql)?;
        conn.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('model', ?1)", [&key]).map_err(sql)?;
        sem.vectors.store(0, std::sync::atomic::Ordering::Relaxed);
        sem.full.store(false, std::sync::atomic::Ordering::Relaxed);
        sem.matrix.stage_reset();
        sem.forget_pass();
    }
    Ok(())
}

/// Embed the units `need` names (a unit row and the index of its text in `cut`) and store the vectors. A unit the model
/// knows nothing of gets an empty vector, so it is not tried again. Without the model, or past the vector budget, the
/// units are left as they are.
fn embed_units(conn: &Connection, sem: &Semantic, need: &[(i64, usize)], cut: &[Unit]) -> Result<(), String> {
    use std::sync::atomic::Ordering;
    if need.is_empty() {
        return Ok(());
    }
    let sql = |e: rusqlite::Error| e.to_string();
    let texts: Vec<&str> = need.iter().map(|(_, i)| cut[*i].text.as_str()).collect();
    if sem.identity().is_none() {
        sem.forget_pass();
        return Ok(());
    }
    if sem.vector_count(conn).map_err(sql)? + need.len() as i64 > MAX_VECTORS {
        sem.full.store(true, Ordering::Relaxed);
        return Ok(());
    }
    match sem.embed(&texts) {
        Ok(done) => {
            use_model(conn, sem, &done.identity)?;
            let mut insert = conn.prepare_cached("INSERT OR REPLACE INTO vectors (unit, vec) VALUES (?1, ?2)").map_err(sql)?;
            for ((unit_id, _), vector) in need.iter().zip(&done.vectors) {
                let blob = vector.as_deref().map(to_blob).unwrap_or_default();
                insert.execute(params![unit_id, blob]).map_err(sql)?;
                sem.adjust_vectors(1);
            }
        }
        // The marker went between the two checks: the pass that runs when the model is back fills the gap.
        Err(Unavailable::Absent) => sem.forget_pass(),
        // A model that cannot be read is reported by `Semantic::status`; the pages stay lexical.
        Err(Unavailable::Broken(_)) => {}
    }
    Ok(())
}

/// What a pass over files did, for the progress line.
#[derive(Default)]
pub struct Pass {
    pub error: Option<String>,
}

/// Bring the rows of `notebook` below `under` (a folder, or "" for the whole notebook) in line with `found`: index what
/// changed, drop what is gone. `tick` is called after each batch with the number of files handled.
#[allow(clippy::too_many_arguments)]
fn reconcile(conn: &mut Connection, sem: &Semantic, reach: &Reach, notebook: &str, under: &str, found: Vec<Found>, mode: Mode, pass: &mut Pass, tick: &mut dyn FnMut(usize)) -> Result<(), String> {
    let sql = |e: rusqlite::Error| e.to_string();
    let mut known = known(conn, notebook).map_err(sql)?;
    if !under.is_empty() {
        let prefix = format!("{under}/");
        known.retain(|path, _| path.starts_with(&prefix));
    }
    let mut seen: HashSet<String> = HashSet::with_capacity(found.len());
    for chunk in found.chunks(BATCH) {
        let tx = conn.transaction().map_err(sql)?;
        for file in chunk {
            seen.insert(file.rel.clone());
            if let Err(e) = index_file(&tx, sem, reach, notebook, &file.rel, file.kind, file.size, file.mtime_ms, known.get(&file.rel), mode) {
                pass.error = Some(e);
            }
        }
        tx.commit().map_err(sql)?;
        sem.matrix.publish();
        tick(chunk.len());
    }
    let gone: Vec<i64> = known.iter().filter(|(path, _)| !seen.contains(*path)).map(|(_, k)| k.id).collect();
    if !gone.is_empty() {
        let tx = conn.transaction().map_err(sql)?;
        for id in gone {
            remove_page(&tx, sem, id).map_err(sql)?;
        }
        tx.commit().map_err(sql)?;
        sem.matrix.publish();
    }
    Ok(())
}

/// Index every notebook in `roots`. With `prune`, notebooks the index holds that are not in `roots` are dropped. A
/// notebook whose folder is missing (an unplugged drive) keeps its rows.
pub fn scan(conn: &mut Connection, sem: &Semantic, roots: &[Root], mode: Mode, prune: bool, progress: &mut dyn FnMut(u64, u64)) -> Result<Pass, String> {
    let mut pass = Pass::default();
    let protected = protected_for(sem);
    let mut walked: Vec<(&Root, Vec<Found>)> = Vec::new();
    for root in roots {
        if !root.path.is_dir() {
            pass.error = Some(format!("The notebook folder {} is missing, so its pages were left as they were", root.path.display()));
            continue;
        }
        let mut found = Vec::new();
        walk(&root.path, "", &mut found);
        walked.push((root, found));
    }
    let total: usize = walked.iter().map(|(_, f)| f.len()).sum();
    let mut done = 0usize;
    progress(0, total as u64);
    for (root, found) in walked {
        reconcile(conn, sem, &Reach::new(&root.path, &protected), &root.id, "", found, mode, &mut pass, &mut |n| {
            done += n;
            progress(done as u64, total as u64);
        })?;
    }
    if prune {
        let keep: HashSet<&str> = roots.iter().map(|r| r.id.as_str()).collect();
        let held: Vec<String> = conn
            .prepare("SELECT DISTINCT notebook FROM pages")
            .and_then(|mut s| s.query_map([], |r| r.get(0))?.collect::<Result<_, _>>())
            .map_err(|e| e.to_string())?;
        for notebook in held.iter().filter(|n| !keep.contains(n.as_str())) {
            let tx = conn.transaction().map_err(|e| e.to_string())?;
            remove_notebook(&tx, sem, notebook).map_err(|e| e.to_string())?;
            tx.commit().map_err(|e| e.to_string())?;
            sem.matrix.publish();
        }
    }
    Ok(pass)
}

/// Bring the pages at `rels` (paths below the notebook's root, files or folders, present or gone) up to date. This is
/// how a change the watcher saw and a change one of Hivemind's own commands made reach the index.
pub fn update(conn: &mut Connection, sem: &Semantic, root: &Root, rels: &[String]) -> Result<Pass, String> {
    let mut pass = Pass::default();
    let protected = protected_for(sem);
    let reach = Reach::new(&root.path, &protected);
    let sql = |e: rusqlite::Error| e.to_string();
    for rel in rels {
        let Ok(parts) = contain::check_rel(rel) else { continue };
        if parts.iter().any(|p| notebooks::hidden(p)) {
            continue;
        }
        let full = parts.iter().fold(root.path.clone(), |path, part| path.join(part));
        let meta = std::fs::symlink_metadata(&full);
        // The path as the disk spells it: a rename that changed only letter case names the file by either spelling.
        let spelled = match &meta {
            Ok(_) => match contain::resolved_rel(&root.path, &full) {
                Some(real) if real.to_lowercase() == rel.to_lowercase() => real,
                // Not the file the path names: a link inside the notebook leads somewhere else.
                Some(_) | None => continue,
            },
            Err(_) => rel.clone(),
        };
        if spelled != *rel {
            remove_under(conn, sem, &root.id, rel).map_err(sql)?;
            sem.matrix.publish();
        }
        match meta {
            Ok(m) if m.file_type().is_symlink() => continue,
            Ok(m) if m.is_dir() => {
                let mut found = Vec::new();
                walk(&full, &spelled, &mut found);
                reconcile(conn, sem, &reach, &root.id, &spelled, found, Mode::Scan, &mut pass, &mut |_| {})?;
            }
            Ok(m) => {
                let name = spelled.rsplit('/').next().unwrap_or(&spelled);
                let tx = conn.transaction().map_err(sql)?;
                match kind_of(name) {
                    Some(kind) => {
                        let known = known_page(&tx, &root.id, &spelled);
                        // A change the watcher or a command reports may keep the size and the time (a quick second
                        // save), so the bytes are always compared.
                        if let Err(e) = index_file(&tx, sem, &reach, &root.id, &spelled, kind, m.len(), mtime_of(&m), known.as_ref(), Mode::Compare) {
                            pass.error = Some(e);
                        }
                    }
                    None => {
                        remove_under(&tx, sem, &root.id, &spelled).map_err(sql)?;
                    }
                }
                tx.commit().map_err(sql)?;
                sem.matrix.publish();
            }
            Err(_) => {
                let tx = conn.transaction().map_err(sql)?;
                remove_under(&tx, sem, &root.id, rel).map_err(sql)?;
                tx.commit().map_err(sql)?;
                sem.matrix.publish();
            }
        }
    }
    Ok(pass)
}

/// Give every page that has units without a vector its vectors, with the model installed now. This is the pass that runs
/// when the model appears or changes: a page is read from its file again (the units are not kept as text), and a page that
/// no longer matches the index is indexed afresh, which embeds it too. `progress` is told how many pages are done.
pub fn embed_pass(conn: &mut Connection, sem: &Semantic, roots: &[Root], progress: &mut dyn FnMut(u64, u64)) -> Result<Pass, String> {
    use std::sync::atomic::Ordering;
    let mut pass = Pass::default();
    let sql = |e: rusqlite::Error| e.to_string();
    let Some(identity) = sem.identity() else {
        sem.forget_pass();
        return Ok(pass);
    };
    if sem.failure(&identity).is_some() {
        return Ok(pass);
    }
    // A model that cannot be read is found out here, before any page is read.
    match sem.embed(&[]) {
        Ok(_) => {}
        Err(Unavailable::Broken(why)) => {
            pass.error = Some(format!("Meaning search cannot read the model: {why}"));
            return Ok(pass);
        }
        Err(Unavailable::Absent) => return Ok(pass),
    }
    // A model the index has not seen drops the old vectors first.
    {
        let tx = conn.transaction().map_err(sql)?;
        use_model(&tx, sem, &identity)?;
        tx.commit().map_err(sql)?;
        sem.matrix.publish();
    }
    let todo: Vec<(i64, String, String, String, String)> = conn
        .prepare(
            "SELECT p.id, p.notebook, p.path, p.kind, p.sha256 FROM pages p WHERE EXISTS \
             (SELECT 1 FROM units u WHERE u.page = p.id AND NOT EXISTS (SELECT 1 FROM vectors v WHERE v.unit = u.id)) ORDER BY p.id",
        )
        .and_then(|mut s| s.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?.collect::<Result<_, _>>())
        .map_err(sql)?;
    let protected = protected_for(sem);
    let total = todo.len() as u64;
    progress(0, total);
    let mut done = 0u64;
    'pages: for chunk in todo.chunks(PASS_BATCH) {
        let tx = conn.transaction().map_err(sql)?;
        for (id, notebook, rel, kind, sha) in chunk {
            if sem.identity().as_ref() != Some(&identity) {
                // The model changed or went away under the pass: stop, and the next pass starts from the new marker.
                tx.commit().map_err(sql)?;
                sem.matrix.publish();
                return Ok(pass);
            }
            if sem.vector_count(&tx).map_err(sql)? >= MAX_VECTORS {
                sem.full.store(true, Ordering::Relaxed);
                tx.commit().map_err(sql)?;
                sem.matrix.publish();
                break 'pages;
            }
            let Some(root) = roots.iter().find(|r| r.id == *notebook) else { continue };
            // The same containment as every other read: a page that now leads out of its notebook is dropped, not embedded.
            let Ok(full) = Reach::new(&root.path, &protected).file(rel) else {
                remove_page(&tx, sem, *id).map_err(sql)?;
                continue;
            };
            let Ok(meta) = std::fs::metadata(&full) else { continue };
            let result = read_for_index(&full, kind).map_err(|e| format!("Could not read {}: {e}", full.display())).and_then(|(bytes, hash)| {
                if hash == *sha {
                    let name = rel.rsplit('/').next().unwrap_or(rel);
                    let page = extract::extract(kind, name, &bytes);
                    store_units(&tx, sem, *id, &units::cut(&page.title, &page.lines))
                } else {
                    // The file is not what the index read: index it afresh, which embeds it as well.
                    let known = known_page(&tx, notebook, rel);
                    index_file(&tx, sem, &Reach::new(&root.path, &protected), notebook, rel, kind, meta.len(), mtime_of(&meta), known.as_ref(), Mode::Compare).map(|_| ())
                }
            });
            if let Err(e) = result {
                pass.error = Some(e);
            }
        }
        tx.commit().map_err(sql)?;
        sem.matrix.publish();
        done += chunk.len() as u64;
        progress(done, total);
    }
    if sem.identity().as_ref() == Some(&identity) {
        *sem.pass.lock().unwrap_or_else(|e| e.into_inner()) = Some(identity.key());
    }
    Ok(pass)
}

#[cfg(test)]
mod tests {
    use super::super::pdftext::{tests::Fake, Engine, Extracted, Limits, Status};
    use super::super::{query, schema};
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    /// The fake engine, counting how often it was asked to read a file.
    struct Counting(AtomicUsize);

    impl Engine for Counting {
        fn extract(&self, bytes: &[u8], limits: &Limits) -> Extracted {
            self.0.fetch_add(1, Ordering::SeqCst);
            Fake.extract(bytes, limits)
        }
    }

    struct Setup {
        dir: PathBuf,
        conn: Connection,
        sem: Semantic,
        protected: Protected,
    }

    fn setup() -> Setup {
        let dir = std::env::temp_dir().join(format!("hm-pdf-index-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("nb")).unwrap();
        let (conn, _) = schema::open(&dir.join("index.sqlite3")).unwrap();
        Setup { dir, conn, sem: Semantic::new(Duration::from_secs(30)), protected: Protected::new(None) }
    }

    impl Setup {
        fn put(&self, bytes: &[u8]) {
            std::fs::write(self.dir.join("nb").join("a.pdf"), bytes).unwrap();
        }

        fn index(&self, mode: Mode, engine: Result<&dyn Engine, &str>) -> Outcome {
            let root = self.dir.join("nb");
            let meta = std::fs::metadata(root.join("a.pdf")).unwrap();
            let known = known_page(&self.conn, "nb", "a.pdf");
            index_file_with(&self.conn, &self.sem, &Reach::new(&root, &self.protected), "nb", "a.pdf", "pdf", meta.len(), mtime_of(&meta), known.as_ref(), mode, engine).unwrap()
        }

        fn rows(&self) -> Vec<(i64, String)> {
            let mut stmt = self.conn.prepare("SELECT n, text FROM pdf_pages ORDER BY n").unwrap();
            stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(Result::unwrap).collect()
        }

        fn status(&self) -> (String, i64, i64) {
            self.conn.query_row("SELECT status, pages, indexed FROM pdf_docs", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap()
        }

        fn found(&self, text: &str) -> Vec<String> {
            query::search(&self.conn, text, &query::Filters::default(), 10).unwrap().into_iter().map(|h| format!("{}:{}", h.kind, h.path)).collect()
        }
    }

    impl Drop for Setup {
        fn drop(&mut self) {
            // The database files stay locked on Windows while a connection is open.
            drop(std::mem::replace(&mut self.conn, Connection::open_in_memory().unwrap()));
            for _ in 0..100 {
                if std::fs::remove_dir_all(&self.dir).is_ok() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }

    #[test]
    fn a_pdf_is_a_page_of_the_index_with_one_row_per_page_of_text() {
        let s = setup();
        s.put(b"alpha one\x0cbeta two\x0c\x0cgamma three");
        assert_eq!(s.index(Mode::Scan, Ok(&Fake)), Outcome::Indexed);
        assert_eq!(s.rows(), [(1, "alpha one".to_string()), (2, "beta two".to_string()), (4, "gamma three".to_string())]);
        assert_eq!(s.status(), ("ok".to_string(), 4, 4));
        assert_eq!(s.found("beta"), ["pdf:a.pdf"]);
        assert_eq!(s.found("a"), ["pdf:a.pdf"], "the file is found by its name too");
        assert!(s.found("delta").is_empty());
        let kind: String = s.conn.query_row("SELECT kind FROM pages", [], |r| r.get(0)).unwrap();
        assert_eq!(kind, "pdf");
    }

    #[test]
    fn a_pdf_is_read_again_only_when_its_hash_changed() {
        let s = setup();
        let counting = Counting(AtomicUsize::new(0));
        s.put(b"first text");
        assert_eq!(s.index(Mode::Compare, Ok(&counting)), Outcome::Indexed);
        assert_eq!(counting.0.load(Ordering::SeqCst), 1);
        // The same bytes: stamped, not read.
        assert_eq!(s.index(Mode::Compare, Ok(&counting)), Outcome::Stamped);
        assert_eq!(counting.0.load(Ordering::SeqCst), 1);
        s.put(b"second words");
        assert_eq!(s.index(Mode::Compare, Ok(&counting)), Outcome::Indexed);
        assert_eq!(counting.0.load(Ordering::SeqCst), 2);
        assert_eq!(s.rows(), [(1, "second words".to_string())]);
        assert!(s.found("first").is_empty());
        assert_eq!(s.found("second"), ["pdf:a.pdf"]);
        // Rebuild index reads it again.
        assert_eq!(s.index(Mode::Force, Ok(&counting)), Outcome::Indexed);
        assert_eq!(counting.0.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn without_pdfium_the_pdf_is_listed_by_name_and_read_once_the_engine_appears() {
        let s = setup();
        s.put(b"hidden words");
        assert_eq!(s.index(Mode::Scan, Err("no PDFium library found")), Outcome::Indexed);
        assert_eq!(s.status().0, "no-engine");
        let note: String = s.conn.query_row("SELECT note FROM pdf_docs", [], |r| r.get(0)).unwrap();
        assert!(note.contains("no PDFium library"));
        assert!(s.rows().is_empty());
        assert_eq!(s.found("a"), ["pdf:a.pdf"]);
        assert!(s.found("hidden").is_empty());
        // Still no engine: left alone.
        assert_eq!(s.index(Mode::Scan, Err("no PDFium library found")), Outcome::Unchanged);
        // The engine appears: the unchanged file is read.
        assert_eq!(s.index(Mode::Scan, Ok(&Fake)), Outcome::Indexed);
        assert_eq!(s.status().0, "ok");
        assert_eq!(s.found("hidden"), ["pdf:a.pdf"]);
        assert_eq!(s.index(Mode::Scan, Ok(&Fake)), Outcome::Unchanged);
    }

    #[test]
    fn a_page_break_is_a_line_break_and_a_pdf_has_no_meaning_search_units() {
        use super::super::{scan::Post, syntax::parse};
        let s = setup();
        s.put(b"alpha\x0cbeta");
        s.index(Mode::Scan, Ok(&Fake));
        let body: String = s.conn.query_row("SELECT body FROM fts", [], |r| r.get(0)).unwrap();
        assert!(Post::compile(&parse("line:(alpha beta)").unwrap()).find(&body, "").is_none(), "alpha and beta are on different pages");
        assert!(Post::compile(&parse("line:alpha").unwrap()).find(&body, "").is_some());
        assert_eq!(body.lines().count(), 2);
        let units: i64 = s.conn.query_row("SELECT count(*) FROM units", [], |r| r.get(0)).unwrap();
        assert_eq!(units, 0);
    }

    #[test]
    fn the_test_folder_is_removed_when_the_setup_is_dropped() {
        let s = setup();
        s.put(b"text");
        s.index(Mode::Scan, Ok(&Fake));
        let dir = s.dir.clone();
        drop(s);
        assert!(!dir.exists(), "{} is left behind", dir.display());
    }

    #[test]
    fn a_pdf_without_text_and_a_removed_pdf_leave_no_rows() {
        let s = setup();
        s.put(b"  \x0c \x0c");
        s.index(Mode::Scan, Ok(&Fake));
        assert_eq!(s.status(), ("empty".to_string(), 3, 3));
        assert!(s.rows().is_empty());
        s.put(b"some words");
        s.index(Mode::Compare, Ok(&Fake));
        let id = known_page(&s.conn, "nb", "a.pdf").unwrap().id;
        remove_page(&s.conn, &s.sem, id).unwrap();
        for table in ["pages", "pdf_docs", "pdf_pages", "pdf_fts"] {
            assert_eq!(s.conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get::<_, i64>(0)).unwrap(), 0, "{table}");
        }
    }

    impl Setup {
        fn hits(&self, text: &str) -> Vec<query::Hit> {
            query::search(&self.conn, text, &query::Filters::default(), 10).unwrap()
        }

        /// The single hit for `text`, as `(page, snippet)`.
        fn place(&self, text: &str) -> (Option<u32>, String) {
            let hits = self.hits(text);
            assert_eq!(hits.len(), 1, "{text}: {hits:?}");
            (hits[0].page, hits[0].snippet.replace([query::MARK_OPEN, query::MARK_CLOSE], "*"))
        }
    }

    const BOOK: &[u8] = b"alpha one\x0cbeta two\x0cgamma zebra here";

    #[test]
    fn a_pdf_hit_names_its_page_and_the_snippet_comes_from_that_page() {
        let s = setup();
        s.put(BOOK);
        s.index(Mode::Scan, Ok(&Fake));
        let (page, snippet) = s.place("zebra");
        assert_eq!(page, Some(3));
        assert_eq!(snippet, "gamma *zebra* here");
        assert_eq!(s.place("beta"), (Some(2), "*beta* two".to_string()));
        // The page is the one in the file, counting pages without text.
        s.put(b"alpha\x0c\x0c\x0cdelta zebra");
        s.index(Mode::Compare, Ok(&Fake));
        assert_eq!(s.place("delta").0, Some(4));
        // Other kinds of page carry no page.
        let hit = &s.hits("delta")[0];
        assert_eq!((hit.kind.as_str(), hit.title.as_str()), ("pdf", "a"));
    }

    #[test]
    fn several_pages_matching_make_one_hit_with_the_best_page() {
        let s = setup();
        s.put(b"zebra and quite a few other words that make this first page longer\x0czebra\x0cnothing");
        s.index(Mode::Scan, Ok(&Fake));
        let hits = s.hits("zebra");
        assert_eq!(hits.len(), 1);
        // The short page where the word is the whole page ranks first.
        assert_eq!(hits[0].page, Some(2));
        assert_eq!(hits[0].snippet, format!("{}zebra{}", query::MARK_OPEN, query::MARK_CLOSE));
        // Words that never share a page still find the file; the page is one that has one of them.
        s.put(BOOK);
        s.index(Mode::Compare, Ok(&Fake));
        let (page, _) = s.place("alpha zebra");
        assert!(matches!(page, Some(1) | Some(3)), "{page:?}");
        // A phrase and a prefix are placed too.
        assert_eq!(s.place("\"gamma zebra\"").0, Some(3));
        assert_eq!(s.place("zeb").0, Some(3));
    }

    #[test]
    fn a_page_is_found_by_the_operators_of_the_search() {
        let s = setup();
        s.put(BOOK);
        s.index(Mode::Scan, Ok(&Fake));
        // `line:` and a regex name the page of the line they matched, and the line is shown.
        let hits = s.hits("line:zebra");
        assert_eq!((hits.len(), hits[0].page), (1, Some(3)));
        assert_eq!(hits[0].matches.len(), 1);
        assert_eq!(s.hits("/ze.ra/")[0].page, Some(3));
        assert_eq!(s.hits("section:beta")[0].page, Some(2));
        // `line:` does not join two pages: a page break is a line break.
        assert!(s.hits("line:(alpha beta)").is_empty());
        // Operators beside words: the words decide the snippet, the operator the file.
        assert_eq!(s.place("file:a.pdf zebra"), (Some(3), "gamma *zebra* here".to_string()));
        assert_eq!(s.place("path:a.pdf zebra").0, Some(3));
        assert_eq!(s.place("content:zebra").0, Some(3));
        assert!(s.place("zebra OR beta").0.is_some());
        // A word and a `line:` on different pages: the page of the line.
        let both = s.hits("alpha line:zebra");
        assert_eq!((both.len(), both[0].page), (1, Some(3)));
        // An exclusion drops the file, as for any page.
        assert!(s.hits("zebra -beta").is_empty());
        assert_eq!(s.place("zebra -omega").0, Some(3));
        // A match in the file name only has no page.
        assert_eq!(s.hits("file:a.pdf")[0].page, None);
    }

    #[test]
    fn a_line_match_past_the_clip_length_still_names_its_page() {
        let s = setup();
        // Page 2 has a line of well over 160 bytes with the word far in, so the result shows a clipped line.
        let long = format!("{} needle {}", "filler ".repeat(40), "tail ".repeat(40));
        s.put(format!("first page\x0c{long}\x0cthird page").as_bytes());
        s.index(Mode::Scan, Ok(&Fake));
        for q in ["line:needle", "/needle/", "section:needle"] {
            let hits = s.hits(q);
            assert_eq!(hits.len(), 1, "{q}");
            assert!(hits[0].matches[0].text.contains('…'), "{q}: the shown line is clipped: {}", hits[0].matches[0].text);
            assert_eq!(hits[0].page, Some(2), "{q}");
        }
        // The same when pages before it have several lines.
        s.put(format!("a one\na two\x0cb one\n{long}\nb three\x0cthird").as_bytes());
        s.index(Mode::Compare, Ok(&Fake));
        assert_eq!(s.hits("line:needle")[0].page, Some(2));
    }

    #[test]
    fn a_snippet_is_built_once_per_file_not_once_per_matching_page() {
        let s = setup();
        let root = s.dir.join("nb");
        for name in ["a.pdf", "b.pdf", "c.pdf"] {
            std::fs::write(root.join(name), (0..30).map(|i| format!("common word page {i}")).collect::<Vec<_>>().join("\x0c")).unwrap();
            let meta = std::fs::metadata(root.join(name)).unwrap();
            index_file_with(&s.conn, &s.sem, &Reach::new(&root, &s.protected), "nb", name, "pdf", meta.len(), mtime_of(&meta), None, Mode::Scan, Ok(&Fake)).unwrap();
        }
        query::SNIPPETS_BUILT.with(|c| c.set(0));
        let hits = s.hits("common");
        assert_eq!(hits.len(), 3);
        assert!(hits.iter().all(|h| h.page.is_some() && h.snippet.contains(query::MARK_OPEN)));
        assert_eq!(query::SNIPPETS_BUILT.with(|c| c.get()), 3, "30 pages match in each of 3 files");
    }

    #[test]
    fn a_pdf_and_a_markdown_page_with_one_name_are_told_apart_by_kind_and_path() {
        let s = setup();
        s.put(BOOK);
        s.index(Mode::Scan, Ok(&Fake));
        let root = s.dir.join("nb");
        std::fs::write(root.join("a.md"), "A page about the zebra\n").unwrap();
        let meta = std::fs::metadata(root.join("a.md")).unwrap();
        index_file_with(&s.conn, &s.sem, &Reach::new(&root, &s.protected), "nb", "a.md", "md", meta.len(), mtime_of(&meta), None, Mode::Scan, Err("not a PDF")).unwrap();
        let hits = s.hits("zebra");
        assert_eq!(hits.len(), 2);
        let pdf = hits.iter().find(|h| h.kind == "pdf").unwrap();
        let md = hits.iter().find(|h| h.kind == "md").unwrap();
        assert_eq!((pdf.title.as_str(), md.title.as_str()), ("a", "a"));
        assert_eq!((pdf.path.as_str(), md.path.as_str()), ("a.pdf", "a.md"));
        assert_eq!((pdf.page, md.page), (Some(3), None));
        // The kind filter keeps either.
        let only = query::Filters { kind: Some("pdf".into()), ..Default::default() };
        assert_eq!(query::search(&s.conn, "zebra", &only, 10).unwrap().len(), 1);
    }

    #[test]
    fn the_page_text_follows_the_file_when_it_changes_or_goes() {
        let s = setup();
        s.put(BOOK);
        s.index(Mode::Scan, Ok(&Fake));
        let count = |s: &Setup| s.conn.query_row("SELECT count(*) FROM pdf_fts", [], |r| r.get::<_, i64>(0)).unwrap();
        assert_eq!(count(&s), 3);
        s.put(b"only one page about kiwi");
        s.index(Mode::Compare, Ok(&Fake));
        assert_eq!(count(&s), 1);
        assert!(s.hits("zebra").is_empty());
        assert_eq!(s.place("kiwi").0, Some(1));
    }

    /// An engine that answers every file with the same result.
    struct Said(Status, u32, u32, &'static str);

    impl Engine for Said {
        fn extract(&self, _: &[u8], _: &Limits) -> Extracted {
            let texts = if matches!(self.0, Status::Ok | Status::Truncated) { (1..=self.2).map(|n| (n, format!("page {n}"))).collect() } else { Vec::new() };
            Extracted { pages: self.1, indexed: self.2, texts, status: self.0, note: self.3.to_string() }
        }
    }

    #[test]
    fn the_status_of_a_pdf_says_what_the_index_holds_for_each_outcome() {
        let s = setup();
        let status = |s: &Setup| query::pdf_text_status(&s.conn, "nb", "a.pdf").unwrap();
        assert_eq!(status(&s), None, "not read yet");
        s.put(BOOK);
        s.index(Mode::Scan, Ok(&Fake));
        let ok = status(&s).unwrap();
        assert_eq!((ok.status.as_str(), ok.pages, ok.indexed, ok.text_pages, ok.note.as_str()), ("ok", 3, 3, 3, ""));
        let cases: [(Said, &str, u32, u32, u32); 5] = [
            (Said(Status::Truncated, 40, 10, "only the first 10 pages are read"), "truncated", 40, 10, 10),
            (Said(Status::Empty, 7, 7, "no page has text"), "empty", 7, 7, 0),
            (Said(Status::Encrypted, 0, 0, "needs a password"), "encrypted", 0, 0, 0),
            (Said(Status::Error, 0, 0, "page 1: broken"), "error", 0, 0, 0),
            (Said(Status::NoEngine, 0, 0, "no PDFium library found"), "no-engine", 0, 0, 0),
        ];
        for (engine, name, pages, indexed, text_pages) in cases {
            s.put(name.as_bytes());
            s.index(Mode::Force, Ok(&engine));
            let got = status(&s).unwrap();
            assert_eq!((got.status.as_str(), got.pages, got.indexed, got.text_pages), (name, pages, indexed, text_pages));
            assert_eq!(got.note, engine.3);
        }
        assert_eq!(query::pdf_text_status(&s.conn, "nb", "other.pdf").unwrap(), None);
    }

    // ---- stage C: OCR pages in the index -------------------------------------------------------------------------------

    use crate::ocr::store::{self, Record};
    use crate::ocr::{OcrLine, OcrPage};

    fn ocr_page(text: &str) -> OcrPage {
        OcrPage { width: 100, height: 100, lines: text.lines().map(|l| OcrLine { text: l.to_string(), words: vec![] }).collect() }
    }

    fn ocr_record(pages: &[(u32, &str)]) -> Record {
        Record { lang: "en-US".into(), engine: "fake".into(), pages: pages.iter().map(|(n, t)| (*n, ocr_page(t))).collect() }
    }

    impl Setup {
        fn ocr_dir(&self) -> PathBuf {
            self.dir.join("ocr")
        }

        fn hash(&self) -> String {
            self.conn.query_row("SELECT sha256 FROM pages", [], |r| r.get(0)).unwrap()
        }

        fn index_ocr(&self, mode: Mode, engine: Result<&dyn Engine, &str>) -> Outcome {
            let root = self.dir.join("nb");
            let meta = std::fs::metadata(root.join("a.pdf")).unwrap();
            let known = known_page(&self.conn, "nb", "a.pdf");
            let reach = Reach::new(&root, &self.protected).with_ocr(&self.ocr_dir());
            index_file_with(&self.conn, &self.sem, &reach, "nb", "a.pdf", "pdf", meta.len(), mtime_of(&meta), known.as_ref(), mode, engine).unwrap()
        }

        fn sources(&self) -> Vec<(i64, String)> {
            let mut stmt = self.conn.prepare("SELECT n, source FROM pdf_pages ORDER BY n").unwrap();
            stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(Result::unwrap).collect()
        }
    }

    #[test]
    fn a_scan_read_with_a_kept_ocr_result_has_ocr_pages_and_search_opens_it_at_the_page() {
        let s = setup();
        // Three pages, none with a text layer.
        s.put(b"\x0c\x0c");
        s.index_ocr(Mode::Scan, Ok(&Fake));
        assert_eq!(s.status().0, "empty");
        assert!(s.hits("zebra").is_empty());
        // The result is kept by the file's hash, and the file is read again (Rebuild index).
        store::save(&s.ocr_dir(), &s.hash(), &ocr_record(&[(1, "cover sheet"), (3, "scanned ledger\nzebra totals")])).unwrap();
        s.index_ocr(Mode::Force, Ok(&Fake));
        assert_eq!(s.sources(), [(1, "ocr".to_string()), (3, "ocr".to_string())]);
        assert_eq!(s.status().0, "ok");
        assert_eq!(s.place("zebra"), (Some(3), "scanned ledger\n*zebra* totals".to_string()));
        assert_eq!(s.found("ledger"), ["pdf:a.pdf"], "the file's own search sees the text too");
        let st = query::pdf_text_status(&s.conn, "nb", "a.pdf").unwrap().unwrap();
        assert_eq!((st.pages, st.text_pages, st.ocr_pages), (3, 2, 2));
    }

    #[test]
    fn a_page_with_a_text_layer_keeps_its_own_text_and_ocr_fills_the_others() {
        let s = setup();
        s.put(b"typed words\x0c\x0cthird");
        store::save(&s.ocr_dir(), &crate::files::sha256(b"typed words\x0c\x0cthird"), &ocr_record(&[(1, "ocr should not replace"), (2, "scanned middle"), (9, "beyond the end")])).unwrap();
        s.index_ocr(Mode::Scan, Ok(&Fake));
        assert_eq!(s.sources(), [(1, "text".to_string()), (2, "ocr".to_string()), (3, "text".to_string())]);
        assert_eq!(s.rows()[0].1, "typed words");
        assert!(s.hits("beyond").is_empty(), "a page past the document is ignored");
        assert_eq!(s.place("middle").0, Some(2));
    }

    #[test]
    fn applying_a_new_result_follows_it_without_reading_the_file_and_a_removed_one_goes() {
        let s = setup();
        let counting = Counting(AtomicUsize::new(0));
        s.put(b"\x0c");
        s.index_ocr(Mode::Scan, Ok(&counting));
        assert_eq!(counting.0.load(Ordering::SeqCst), 1);
        let hash = s.hash();
        store::save(&s.ocr_dir(), &hash, &ocr_record(&[(2, "kiwi harvest")])).unwrap();
        apply_ocr(&s.conn, "nb", "a.pdf", &s.ocr_dir()).unwrap();
        assert_eq!(counting.0.load(Ordering::SeqCst), 1, "the PDF engine was not asked again");
        assert_eq!(s.place("kiwi").0, Some(2));
        assert_eq!(s.status().0, "ok");
        // A second run replaces the page's text.
        store::save(&s.ocr_dir(), &hash, &ocr_record(&[(2, "mango harvest")])).unwrap();
        apply_ocr(&s.conn, "nb", "a.pdf", &s.ocr_dir()).unwrap();
        assert!(s.hits("kiwi").is_empty());
        assert_eq!(s.place("mango").0, Some(2));
        // Without the result the scan has no text again.
        std::fs::remove_file(s.ocr_dir().join(format!("{hash}.json"))).unwrap();
        apply_ocr(&s.conn, "nb", "a.pdf", &s.ocr_dir()).unwrap();
        assert!(s.hits("mango").is_empty());
        assert_eq!(s.status().0, "empty");
        assert_eq!(s.conn.query_row("SELECT count(*) FROM pdf_fts", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        // A file the index does not know is left alone.
        apply_ocr(&s.conn, "nb", "other.pdf", &s.ocr_dir()).unwrap();
    }

    #[test]
    fn a_changed_file_does_not_get_the_old_result() {
        let s = setup();
        s.put(b"\x0c");
        s.index_ocr(Mode::Scan, Ok(&Fake));
        store::save(&s.ocr_dir(), &s.hash(), &ocr_record(&[(2, "kiwi harvest")])).unwrap();
        apply_ocr(&s.conn, "nb", "a.pdf", &s.ocr_dir()).unwrap();
        assert_eq!(s.place("kiwi").0, Some(2));
        // The bytes change: a new hash has no result, so the OCR text is gone.
        s.put(b"\x0c\x0c");
        s.index_ocr(Mode::Compare, Ok(&Fake));
        assert!(s.hits("kiwi").is_empty());
        assert_eq!(s.status().0, "empty");
        // A copy with the first bytes back gets it again: the result follows the content, not the name.
        s.put(b"\x0c");
        s.index_ocr(Mode::Compare, Ok(&Fake));
        assert_eq!(s.place("kiwi").0, Some(2));
    }

    /// The whole path with the real engines: a generated scan is empty for the index, Windows reads its pages, the result is kept by
    /// hash, and search finds the file at the right page. Skipped without PDFium or without an OCR language.
    #[cfg(windows)]
    #[test]
    fn a_scanned_pdf_is_found_by_search_after_recognition_at_the_page_that_has_the_word() {
        let Some(pdf) = crate::ocr::tests::scanned_pdf(&["Quarterly budget review", "Appendix zebra"]) else {
            eprintln!("skipped: PDFium is not fetched");
            return;
        };
        let ocr = crate::ocr::system();
        if ocr.languages().is_empty() {
            eprintln!("skipped: no Windows OCR language is installed");
            return;
        }
        let engine = super::super::pdftext::engine().unwrap();
        let s = setup();
        s.put(&pdf);
        s.index_ocr(Mode::Scan, Ok(engine));
        assert_eq!(s.status(), ("empty".to_string(), 2, 2));
        assert!(s.hits("zebra").is_empty(), "a scan has no text before recognition");
        let todo = crate::ocr::job::select(2, &query::pdf_layer_pages(&s.conn, "nb", "a.pdf").unwrap(), None);
        assert_eq!(todo, [1, 2]);
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let out = crate::ocr::job::run(engine, &pdf, &todo, &*ocr, "", &cancel, &mut |_, _| {}).unwrap();
        store::save(&s.ocr_dir(), &s.hash(), &out.record).unwrap();
        apply_ocr(&s.conn, "nb", "a.pdf", &s.ocr_dir()).unwrap();
        let hit = &s.hits("zebra")[0];
        assert_eq!((hit.path.as_str(), hit.page), ("a.pdf", Some(2)));
        assert_eq!(s.place("budget").0, Some(1));
        let st = query::pdf_text_status(&s.conn, "nb", "a.pdf").unwrap().unwrap();
        assert_eq!((st.status.as_str(), st.pages, st.text_pages, st.ocr_pages), ("ok", 2, 2, 2));
        // Rebuild index reads the PDF again and keeps the recognised text (same hash).
        s.index_ocr(Mode::Force, Ok(engine));
        assert_eq!(s.place("zebra").0, Some(2));
    }

    #[test]
    fn pages_recognised_with_no_text_are_noted_so_the_tab_does_not_offer_them_again() {
        let s = setup();
        let note = |s: &Setup| query::pdf_text_status(&s.conn, "nb", "a.pdf").unwrap().unwrap();
        s.put(b"\x0c");
        s.index_ocr(Mode::Scan, Ok(&Fake));
        assert_eq!(note(&s).note, "no page has text");
        store::save(&s.ocr_dir(), &s.hash(), &ocr_record(&[(1, ""), (2, "")])).unwrap();
        apply_ocr(&s.conn, "nb", "a.pdf", &s.ocr_dir()).unwrap();
        let got = note(&s);
        assert_eq!((got.status.as_str(), got.ocr_pages, got.note.as_str()), ("empty", 0, "OCR found no text on 2 pages"));
        // Applying again does not pile notes up, and a result with text replaces the note.
        apply_ocr(&s.conn, "nb", "a.pdf", &s.ocr_dir()).unwrap();
        assert_eq!(note(&s).note, "OCR found no text on 2 pages");
        store::save(&s.ocr_dir(), &s.hash(), &ocr_record(&[(1, "kiwi"), (2, "")])).unwrap();
        apply_ocr(&s.conn, "nb", "a.pdf", &s.ocr_dir()).unwrap();
        let got = note(&s);
        assert_eq!((got.status.as_str(), got.ocr_pages, got.note.as_str()), ("ok", 1, ""));
        // Without the result the note goes and the plain text applies again.
        std::fs::remove_file(s.ocr_dir().join(format!("{}.json", s.hash()))).unwrap();
        apply_ocr(&s.conn, "nb", "a.pdf", &s.ocr_dir()).unwrap();
        assert_eq!((note(&s).status.as_str(), note(&s).note.as_str()), ("empty", "no page has text"));
    }

    #[test]
    fn the_text_limit_of_a_page_applies_to_ocr_pages() {
        let s = setup();
        s.put(b"\x0c");
        s.index_ocr(Mode::Scan, Ok(&Fake));
        let long = "word ".repeat(super::super::pdftext::MAX_PAGE_TEXT / 5 + 100);
        store::save(&s.ocr_dir(), &s.hash(), &ocr_record(&[(1, long.trim_end()), (2, "second page words")])).unwrap();
        apply_ocr(&s.conn, "nb", "a.pdf", &s.ocr_dir()).unwrap();
        let first: i64 = s.conn.query_row("SELECT length(text) FROM pdf_pages WHERE n = 1", [], |r| r.get(0)).unwrap();
        assert_eq!(first as usize, super::super::pdftext::MAX_PAGE_TEXT);
        assert_eq!(s.place("second").0, Some(2));
    }
}
