//! Reading the index: search, backlinks and outgoing links, unlinked mentions, the page list and the tags, and (NS-4B)
//! search by meaning and related pages.
use super::links::page_key;
use super::matrix::{ranked, Best};
use super::scan::{self, LineMatch, Post};
use super::semantic::{Semantic, MIN_SIMILARITY};
use super::syntax::{self, Node};
use rusqlite::types::Value as Sql;
use rusqlite::functions::FunctionFlags;
use rusqlite::{params, params_from_iter, Connection};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

/// Around a match in a title or a snippet; the webview splits on them, so page text never becomes markup.
pub const MARK_OPEN: char = '\u{1}';
pub const MARK_CLOSE: char = '\u{2}';

/// The FTS5 expression for what the user typed, or None when it holds nothing a search can use. Every word and every
/// quoted phrase becomes one quoted string, so `-`, `*`, `NEAR`, `AND`, parentheses and a stray quote are only text; the
/// last bare word also matches as a prefix, so results follow the typing.
pub fn fts_query(input: &str) -> Option<String> {
    let mut terms: Vec<(String, bool)> = Vec::new();
    let mut word = String::new();
    let mut quoted = false;
    let flush = |word: &mut String, phrase: bool, terms: &mut Vec<(String, bool)>| {
        if word.chars().any(char::is_alphanumeric) {
            terms.push((std::mem::take(word), phrase));
        } else {
            word.clear();
        }
    };
    for ch in input.chars() {
        match ch {
            '"' => {
                flush(&mut word, quoted, &mut terms);
                quoted = !quoted;
            }
            c if c.is_whitespace() && !quoted => flush(&mut word, false, &mut terms),
            c => word.push(c),
        }
    }
    flush(&mut word, quoted, &mut terms);
    let last = terms.len().checked_sub(1)?;
    let parts: Vec<String> = terms
        .iter()
        .enumerate()
        .map(|(i, (text, phrase))| {
            let star = !phrase && (i == last || text.ends_with('*'));
            let text = text.trim_end_matches('*');
            format!("\"{text}\"{}", if star { "*" } else { "" })
        })
        .collect();
    Some(parts.join(" "))
}

#[derive(Deserialize, Default, Debug, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct Filters {
    pub notebook: Option<String>,
    /// Every notebook but this one (the "Other notebooks" group).
    pub exclude_notebook: Option<String>,
    /// A folder of the notebook: its pages and those of its subfolders.
    pub folder: Option<String>,
    pub tag: Option<String>,
    /// `md`, `canvas` or `txt`.
    pub kind: Option<String>,
    pub modified_after_ms: Option<i64>,
}

impl Filters {
    fn is_empty(&self) -> bool {
        self.notebook.is_none()
            && self.exclude_notebook.is_none()
            && self.folder.as_deref().is_none_or(|f| f.trim_matches('/').is_empty())
            && self.tag.is_none()
            && self.kind.is_none()
            && self.modified_after_ms.is_none()
    }
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    pub notebook: String,
    pub path: String,
    pub kind: String,
    pub title: String,
    /// The title with the matches between `MARK_OPEN` and `MARK_CLOSE`.
    pub title_marked: String,
    pub mtime_ms: i64,
    /// A few words of the page around the match, marked the same way; empty without a query.
    pub snippet: String,
    /// Where `line:`, `section:` or a `/regex/` of the query matched in the page (at most three), for the results.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub matches: Vec<LineMatch>,
    /// For a PDF, the page (from 1) that matched best, which is also where `snippet` is taken from. A PDF is one hit however
    /// many of its pages match. Not set for other pages, nor for a PDF whose pages the query did not match (a title match).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page: Option<u32>,
}

/// The tag as the index keeps it: no `#`, lowercase.
fn tag_key(tag: &str) -> String {
    tag.trim().trim_start_matches('#').trim_end_matches('/').to_lowercase()
}

/// A tag row (`t.tag`) is the tag in the one `?` argument or one below it: `a` finds `a` and `a/b`, not `ab`. Every `?` in it
/// is the same argument (`apply_filters` and `Build::arg` number them alike).
const TAG_MATCH: &str = "(t.tag = ? OR substr(t.tag, 1, length(?) + 1) = ? || '/')";

fn like_escape(text: &str) -> String {
    text.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")
}

/// Add the clauses of `filters` to a statement over `pages p`, numbering their arguments after those in `args`.
fn apply_filters(filters: &Filters, sql: &mut String, args: &mut Vec<Sql>) {
    let mut add = |clause: &str, value: Sql| {
        args.push(value);
        sql.push_str(&clause.replace('?', &format!("?{}", args.len())));
    };
    if let Some(v) = &filters.notebook {
        add(" AND p.notebook = ?", Sql::Text(v.clone()));
    }
    if let Some(v) = &filters.exclude_notebook {
        add(" AND p.notebook <> ?", Sql::Text(v.clone()));
    }
    if let Some(v) = filters.folder.as_deref().map(|f| f.trim_matches('/')).filter(|f| !f.is_empty()) {
        add(" AND p.path LIKE ? ESCAPE '\\'", Sql::Text(format!("{}/%", like_escape(v))));
    }
    if let Some(v) = &filters.tag {
        add(&format!(" AND EXISTS (SELECT 1 FROM tags t WHERE t.page = p.id AND {})", TAG_MATCH), Sql::Text(tag_key(v)));
    }
    if let Some(v) = &filters.kind {
        add(" AND p.kind = ?", Sql::Text(v.clone()));
    }
    if let Some(v) = filters.modified_after_ms {
        add(" AND p.mtime_ms >= ?", Sql::Integer(v));
    }
}

/// What a search found.
pub struct Found {
    pub hits: Vec<Hit>,
    /// Set (to the cap) when `line:`, `section:` or a `/regex/` needed to read more pages than `scan::MAX_SCANNED`. The pages
    /// it did not read are left out of the results.
    pub scan_capped: Option<usize>,
    /// How many times the text of a page was read for `line:`, `section:` or a regex (tests).
    pub text_reads: usize,
}

/// True when `input` uses anything beyond plain words and phrases.
pub fn uses_operators(input: &str) -> bool {
    syntax::parse(input).is_some_and(|n| syntax::has_operators(&n))
}

/// The SQL of one search: its arguments, and the `line:`, `section:` and regex tests its `hm_post` calls run.
struct Build {
    args: Vec<Sql>,
    posts: Vec<Post>,
}

impl Build {
    /// Add an argument; the result is its placeholder.
    fn arg(&mut self, value: impl Into<String>) -> String {
        self.args.push(Sql::Text(value.into()));
        format!("?{}", self.args.len())
    }

    /// An SQL condition that is true for the pages `node` matches. Words and phrases go to the full-text index, one lookup for
    /// each run of them joined by AND and OR; path, file, tag and property tests are SQL; `line:`, `section:` and regexes call
    /// `hm_post`, which reads the page's text.
    fn predicate(&mut self, node: &Node) -> String {
        if syntax::fts_pure(node) {
            let a = self.arg(syntax::fts_expr(node));
            return format!("p.id IN (SELECT rowid FROM fts WHERE fts MATCH {a})");
        }
        match node {
            Node::Not(inner) => format!("NOT ({})", self.predicate(inner)),
            Node::And(v) | Node::Or(v) => {
                let mut kids: Vec<&Node> = v.iter().collect();
                // The pages are read only by the tests that come last, so they read the pages the others let through.
                kids.sort_by_key(|n| syntax::needs_scan(n));
                let joiner = if matches!(node, Node::And(_)) { " AND " } else { " OR " };
                format!("({})", kids.into_iter().map(|n| self.predicate(n)).collect::<Vec<_>>().join(joiner))
            }
            Node::Path(text) => {
                let a = self.arg(format!("%{}%", like_escape(&text.replace('\\', "/"))));
                format!("p.path LIKE {a} ESCAPE '\\'")
            }
            Node::File(text) => {
                let a = self.arg(format!("%{}%", like_escape(text)));
                format!("replace(p.path, rtrim(p.path, replace(p.path, '/', '')), '') LIKE {a} ESCAPE '\\'")
            }
            Node::Tag(text) => {
                let key = tag_key(text);
                if key.is_empty() {
                    return "1".into();
                }
                let a = self.arg(key);
                format!("EXISTS (SELECT 1 FROM tags t WHERE t.page = p.id AND {})", TAG_MATCH.replace('?', &a))
            }
            Node::Prop { key, value } => {
                let k = self.arg(key.trim());
                let mut sql = format!("EXISTS (SELECT 1 FROM props r WHERE r.page = p.id AND r.key = {k} COLLATE NOCASE");
                if let Some(v) = value {
                    let v = self.arg(format!("%{}%", like_escape(v)));
                    sql.push_str(&format!(" AND r.value LIKE {v} ESCAPE '\\'"));
                }
                sql.push(')');
                sql
            }
            Node::Regex(_) | Node::Line(_) | Node::Section(_) => {
                self.posts.push(Post::compile(node));
                // NULL (not false) for a page past the cap, so neither the test nor its negation lets it through, and the text is
                // fetched only for a page that was admitted.
                format!(
                    "CASE WHEN hm_admit(p.id) THEN hm_post(p.id, {}, (SELECT body FROM fts WHERE rowid = p.id), (SELECT group_concat(line) FROM heads WHERE page = p.id)) END",
                    self.posts.len() - 1
                )
            }
            Node::Word { .. } | Node::Phrase { .. } => "1".into(),
        }
    }
}

/// Pages matching `input` (best first) under `filters`; with no query, the pages the filters keep, newest first.
pub fn search(conn: &Connection, input: &str, filters: &Filters, limit: usize) -> rusqlite::Result<Vec<Hit>> {
    Ok(search_found(conn, input, filters, limit)?.hits)
}

const HIT_FIELDS: &str = "p.id, p.notebook, p.path, p.kind, p.title, p.mtime_ms";

fn hit_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<(i64, Hit)> {
    Ok((
        row.get(0)?,
        Hit { notebook: row.get(1)?, path: row.get(2)?, kind: row.get(3)?, title: row.get(4)?, mtime_ms: row.get(5)?, title_marked: row.get(6)?, snippet: row.get(7)?, matches: Vec::new(), page: None },
    ))
}

/// `search`, and whether the scan of page text hit its cap. `input` is read with the syntax of `syntax.rs`; whatever it holds
/// that is not valid syntax is read as words, so a query is never an error.
pub fn search_found(conn: &Connection, input: &str, filters: &Filters, limit: usize) -> rusqlite::Result<Found> {
    search_capped(conn, input, filters, limit, scan::MAX_SCANNED)
}

/// `search_found` reading the text of at most `cap` pages for `line:`, `section:` and regexes.
pub fn search_capped(conn: &Connection, input: &str, filters: &Filters, limit: usize, cap: usize) -> rusqlite::Result<Found> {
    let limit = limit.clamp(1, 200);
    let mut b = Build { args: Vec::new(), posts: Vec::new() };
    let mut sql;
    let mut order = " ORDER BY p.mtime_ms DESC, p.path";
    let mut joined = false;
    let mut root = None;
    let mut and_expr = None;
    if input.trim().is_empty() {
        sql = format!("SELECT {HIT_FIELDS}, p.title, '' FROM pages p WHERE 1 = 1");
        apply_filters(filters, &mut sql, &mut b.args);
    } else {
        let Some(node) = syntax::parse(input) else { return Ok(Found { hits: Vec::new(), scan_capped: None, text_reads: 0 }) };
        let kids: Vec<&Node> = match &node {
            Node::And(v) => v.iter().collect(),
            n => vec![n],
        };
        // Words and phrases joined by AND (and by OR inside parentheses) are one MATCH on the joined index: that is what ranks
        // the results and marks the words. Everything else is a condition on the pages it finds.
        let (pure, mut rest): (Vec<&Node>, Vec<&Node>) = kids.into_iter().partition(|n| syntax::fts_pure(n));
        if pure.is_empty() {
            sql = format!("SELECT {HIT_FIELDS}, p.title, '' FROM pages p WHERE 1 = 1");
        } else {
            let words = pure.iter().map(|n| syntax::fts_expr(n)).collect::<Vec<_>>().join(" AND ");
            and_expr = Some(words.clone());
            let a = b.arg(words);
            sql = format!(
                "SELECT {HIT_FIELDS}, highlight(fts, 0, '{MARK_OPEN}', '{MARK_CLOSE}'), snippet(fts, 2, '{MARK_OPEN}', '{MARK_CLOSE}', '…', 24) \
                 FROM fts JOIN pages p ON p.id = fts.rowid WHERE fts MATCH {a}"
            );
            order = " ORDER BY bm25(fts, 8.0, 3.0, 1.0, 4.0), p.path";
            joined = true;
        }
        apply_filters(filters, &mut sql, &mut b.args);
        rest.sort_by_key(|n| syntax::needs_scan(n));
        for n in rest {
            let condition = b.predicate(n);
            sql.push_str(" AND ");
            sql.push_str(&condition);
        }
        root = Some(node);
    }
    sql.push_str(order);
    let scanning = !b.posts.is_empty();
    // A search that reads page text drops pages past the cap after the fact, so the limit is applied after that.
    sql.push_str(&format!(" LIMIT {}", if scanning { 5000 } else { limit }));

    let shared: scan::Shared = std::sync::Arc::new(std::sync::Mutex::new(scan::Scan::new(cap)));
    if scanning {
        let (posts, state) = (std::sync::Arc::new(std::mem::take(&mut b.posts)), shared.clone());
        let admit_state = shared.clone();
        conn.create_scalar_function("hm_admit", 1, FunctionFlags::SQLITE_UTF8, move |ctx| {
            let page: i64 = ctx.get(0)?;
            Ok(admit_state.lock().unwrap_or_else(|e| e.into_inner()).admit(page))
        })?;
        conn.create_scalar_function("hm_post", 4, FunctionFlags::SQLITE_UTF8, move |ctx| {
            let (page, at): (i64, i64) = (ctx.get(0)?, ctx.get(1)?);
            let (body, heads): (Option<String>, Option<String>) = (ctx.get(2)?, ctx.get(3)?);
            let Some(post) = usize::try_from(at).ok().and_then(|i| posts.get(i)) else { return Ok(false) };
            state.lock().unwrap_or_else(|e| e.into_inner()).reads += 1;
            let found = post.find(&body.unwrap_or_default(), &heads.unwrap_or_default());
            let hit = found.is_some();
            if let Some(found) = found {
                state.lock().unwrap_or_else(|e| e.into_inner()).note(page, found);
            }
            Ok(hit)
        })?;
    }
    let rows = (|| -> rusqlite::Result<Vec<(i64, Hit)>> {
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(b.args), hit_row)?;
        rows.collect()
    })();
    if scanning {
        let _ = conn.remove_function("hm_post", 4);
        let _ = conn.remove_function("hm_admit", 1);
    }
    let mut rows = rows?;
    let mut scan_capped = None;
    let mut text_reads = 0;
    if scanning {
        let state = shared.lock().unwrap_or_else(|e| e.into_inner());
        for (id, hit) in &mut rows {
            hit.matches = state.matches.get(id).cloned().unwrap_or_default();
        }
        scan_capped = (!state.skipped.is_empty()).then_some(cap);
        text_reads = state.reads;
    }
    rows.truncate(limit);
    if let (false, Some(node)) = (joined, &root) {
        mark_words(conn, node, &mut rows)?;
    }
    if rows.iter().any(|(_, h)| h.kind == "pdf") {
        let any = root.as_ref().map(any_word_expr).unwrap_or_default();
        place_pdf_hits(conn, &mut rows, &[and_expr.unwrap_or_default(), any])?;
    }
    Ok(Found { hits: rows.into_iter().map(|(_, h)| h).collect(), scan_capped, text_reads })
}

/// Mark the words of the query in the title and snippet of hits that were not found through one MATCH (the query has an
/// operator that is not a word, or the words sit beside an `OR` of them). Pages the words did not match keep a plain title.
fn mark_words(conn: &Connection, node: &Node, rows: &mut [(i64, Hit)]) -> rusqlite::Result<()> {
    let mut words = Vec::new();
    syntax::positive_words(node, &mut words);
    let expr = words.iter().map(syntax::fts_expr).filter(|e| !e.is_empty()).collect::<Vec<_>>().join(" OR ");
    if expr.is_empty() || rows.is_empty() {
        return Ok(());
    }
    let marks = vec!["?"; rows.len()].join(",");
    let mut stmt = conn.prepare(&format!(
        "SELECT rowid, highlight(fts, 0, '{MARK_OPEN}', '{MARK_CLOSE}'), snippet(fts, 2, '{MARK_OPEN}', '{MARK_CLOSE}', '…', 24) FROM fts WHERE fts MATCH ? AND rowid IN ({marks})"
    ))?;
    let mut args = vec![Sql::Text(expr)];
    args.extend(rows.iter().map(|(id, _)| Sql::Integer(*id)));
    let found = stmt.query_map(params_from_iter(args), |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
    for (id, title, snippet) in found {
        if let Some((_, hit)) = rows.iter_mut().find(|(i, _)| *i == id) {
            hit.title_marked = title;
            hit.snippet = snippet;
        }
    }
    Ok(())
}

/// The words and phrases of the query outside any exclusion, joined by OR (empty when it has none).
fn any_word_expr(node: &Node) -> String {
    let mut words = Vec::new();
    syntax::positive_words(node, &mut words);
    words.iter().map(syntax::fts_expr).filter(|e| !e.is_empty()).collect::<Vec<_>>().join(" OR ")
}

/// The page of PDF `id` that holds line number `line` (from 0) of the file's text, which is its pages' text joined by a line
/// feed in page order. For a `line:`, `section:` or regex match, whose text may be clipped for the results.
fn page_of_line(conn: &Connection, id: i64, line: usize) -> rusqlite::Result<Option<u32>> {
    let mut stmt = conn.prepare("SELECT n, text FROM pdf_pages WHERE page = ?1 ORDER BY n")?;
    let pages = stmt.query_map([id], |r| Ok((r.get::<_, u32>(0)?, r.get::<_, String>(1)?)))?;
    let mut first = 0;
    for page in pages {
        let (n, text) = page?;
        let count = text.lines().count();
        if line < first + count {
            return Ok(Some(n));
        }
        first += count;
    }
    Ok(None)
}

#[cfg(test)]
thread_local! {
    /// How many snippets `pdf_snippet` built on this thread (tests).
    pub static SNIPPETS_BUILT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// The snippet of the `pdf_fts` row `rowid` for `expr`.
fn pdf_snippet(conn: &Connection, expr: &str, rowid: i64) -> rusqlite::Result<Option<String>> {
    use rusqlite::OptionalExtension;
    #[cfg(test)]
    SNIPPETS_BUILT.with(|c| c.set(c.get() + 1));
    conn.query_row(&format!("SELECT snippet(pdf_fts, 0, '{MARK_OPEN}', '{MARK_CLOSE}', '…', 24) FROM pdf_fts WHERE pdf_fts MATCH ?1 AND rowid = ?2"), params![expr, rowid], |r| r.get(0)).optional()
}

/// A PDF is one hit however many pages match. Give each PDF hit the page that fits the query best and the snippet of that
/// page. `exprs` are tried in order against the page text (all words, then any word); the first that matches a page of the
/// PDF decides. A hit with a `line:`, `section:` or regex match names the page of that line when the words also match it (the
/// page of the line otherwise), so the result opens where the operator matched. A PDF no page of which matches (the words are
/// in its file name) has no page and keeps its snippet.
fn place_pdf_hits(conn: &Connection, rows: &mut [(i64, Hit)], exprs: &[String]) -> rusqlite::Result<()> {
    // Per PDF: the expression that matched some of its pages, and those pages `(n, pdf_fts rowid)` best first. Only the page that
    // is chosen gets a snippet, so a common word in long PDFs does not build one for every page.
    let mut found: HashMap<i64, (&str, Vec<(u32, i64)>)> = HashMap::new();
    for expr in exprs.iter().filter(|e| !e.is_empty()) {
        let ids: Vec<i64> = rows.iter().filter(|(id, h)| h.kind == "pdf" && !found.contains_key(id)).map(|(id, _)| *id).collect();
        if ids.is_empty() {
            break;
        }
        let marks = vec!["?"; ids.len()].join(",");
        let mut stmt = conn.prepare(&format!(
            "SELECT pp.page, pp.n, pp.rowid FROM pdf_fts JOIN pdf_pages pp ON pp.rowid = pdf_fts.rowid \
             WHERE pdf_fts MATCH ? AND pp.page IN ({marks}) ORDER BY bm25(pdf_fts), pp.page, pp.n"
        ))?;
        let mut args = vec![Sql::Text(expr.clone())];
        args.extend(ids.into_iter().map(Sql::Integer));
        let got = stmt.query_map(params_from_iter(args), |r| Ok((r.get::<_, i64>(0)?, r.get::<_, u32>(1)?, r.get::<_, i64>(2)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        for (id, n, rowid) in got {
            found.entry(id).or_insert((expr.as_str(), Vec::new())).1.push((n, rowid));
        }
    }
    for (id, hit) in rows.iter_mut().filter(|(_, h)| h.kind == "pdf") {
        let (expr, candidates) = found.get(id).map(|(e, c)| (*e, c.as_slice())).unwrap_or(("", &[]));
        let by_line = match hit.matches.first().and_then(|m| m.line) {
            Some(line) => page_of_line(conn, *id, line)?,
            None => None,
        };
        let chosen = by_line.and_then(|n| candidates.iter().find(|(c, _)| *c == n)).or(if by_line.is_some() { None } else { candidates.first() });
        match (chosen, by_line) {
            (Some((n, rowid)), _) => {
                hit.page = Some(*n);
                if let Some(snippet) = pdf_snippet(conn, expr, *rowid)? {
                    hit.snippet = snippet;
                }
            }
            (None, Some(n)) => hit.page = Some(n),
            (None, None) => {}
        }
    }
    Ok(())
}

/// What the index holds about the text of one PDF, for the status line of its tab.
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PdfTextStatus {
    /// `ok`, `truncated`, `empty`, `encrypted`, `error` or `no-engine` (`pdftext::Status`).
    pub status: String,
    /// Pages in the file, and pages whose text was read.
    pub pages: u32,
    pub indexed: u32,
    /// Pages that have text, from the text layer or from OCR.
    pub text_pages: u32,
    /// Of those, the pages whose text came from OCR (stage C).
    pub ocr_pages: u32,
    /// Why the status is not plain `ok`: a limit, an error or the missing library.
    pub note: String,
}

/// The pages (numbered from 1) of the PDF `path` of `notebook` that have a text layer, as the index read it. OCR pages are not
/// in it, so a new recognition does the pages that are still without a text layer.
pub fn pdf_layer_pages(conn: &Connection, notebook: &str, path: &str) -> rusqlite::Result<std::collections::HashSet<u32>> {
    let mut stmt = conn.prepare("SELECT g.n FROM pages p JOIN pdf_pages g ON g.page = p.id WHERE p.notebook = ?1 AND p.path = ?2 AND g.source = 'text'")?;
    let rows = stmt.query_map(params![notebook, path], |r| r.get::<_, u32>(0))?;
    rows.collect()
}

/// The text status of the PDF `path` of `notebook`; None when the index has no row for it (not read yet, or not a PDF).
pub fn pdf_text_status(conn: &Connection, notebook: &str, path: &str) -> rusqlite::Result<Option<PdfTextStatus>> {
    use rusqlite::OptionalExtension;
    conn.query_row(
        "SELECT d.status, d.pages, d.indexed, d.note, (SELECT count(*) FROM pdf_pages g WHERE g.page = p.id), (SELECT count(*) FROM pdf_pages g WHERE g.page = p.id AND g.source = 'ocr') FROM pages p JOIN pdf_docs d ON d.page = p.id WHERE p.notebook = ?1 AND p.path = ?2",
        params![notebook, path],
        |r| Ok(PdfTextStatus { status: r.get(0)?, pages: r.get(1)?, indexed: r.get(2)?, note: r.get(3)?, text_pages: r.get(4)?, ocr_pages: r.get(5)? }),
    )
    .optional()
}

// ---- search by meaning -----------------------------------------------------------------------------------------------

/// The `k` of reciprocal rank fusion, as `RRF_K` in Living Memory's `search.py`.
const RRF_K: f64 = 60.0;
/// Pages the meaning ranking contributes to the fusion (`SEMANTIC_TOP` in `search.py`).
const SEMANTIC_TOP: usize = 20;
/// Pages the word search contributes to the fusion.
const LEXICAL_CANDIDATES: usize = 100;

struct PageInfo {
    notebook: String,
    path: String,
    kind: String,
    title: String,
    mtime_ms: i64,
}

fn page_info(conn: &Connection, ids: &[i64]) -> rusqlite::Result<HashMap<i64, PageInfo>> {
    let mut out = HashMap::new();
    for chunk in ids.chunks(400) {
        let marks = vec!["?"; chunk.len()].join(",");
        let mut stmt = conn.prepare(&format!("SELECT id, notebook, path, kind, title, mtime_ms FROM pages WHERE id IN ({marks})"))?;
        let rows = stmt.query_map(params_from_iter(chunk), |r| Ok((r.get::<_, i64>(0)?, PageInfo { notebook: r.get(1)?, path: r.get(2)?, kind: r.get(3)?, title: r.get(4)?, mtime_ms: r.get(5)? })))?;
        for row in rows {
            let (id, info) = row?;
            out.insert(id, info);
        }
    }
    Ok(out)
}

/// What to show under a page found by one of its units: the unit's first line, or its heading when it has no text of its own.
fn unit_snippet(conn: &Connection, unit: i64) -> String {
    conn.query_row("SELECT heading, first_line FROM units WHERE id = ?1", [unit], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map(|(heading, first)| if first.is_empty() { heading } else { first })
        .unwrap_or_default()
}

fn hit_of(info: &PageInfo, snippet: String) -> Hit {
    Hit {
        notebook: info.notebook.clone(),
        path: info.path.clone(),
        kind: info.kind.clone(),
        title: info.title.clone(),
        title_marked: info.title.clone(),
        mtime_ms: info.mtime_ms,
        snippet,
        matches: Vec::new(),
        page: None,
    }
}

/// The pages `filters` keep, or None when they keep every page.
fn allowed_pages(conn: &Connection, filters: &Filters) -> rusqlite::Result<Option<HashSet<i64>>> {
    if filters.is_empty() {
        return Ok(None);
    }
    let mut args = Vec::new();
    let mut sql = "SELECT p.id FROM pages p WHERE 1 = 1".to_string();
    apply_filters(filters, &mut sql, &mut args);
    let mut stmt = conn.prepare(&sql)?;
    let ids = stmt.query_map(params_from_iter(args), |r| r.get(0))?.collect::<Result<HashSet<i64>, _>>()?;
    Ok(Some(ids))
}

/// Bring the matrix up to date and check it holds the vectors of the model installed now; vectors of another model are
/// not comparable with a query made by this one.
fn ready_matrix(conn: &Connection, sem: &Semantic, identity: &super::semantic::Identity) -> rusqlite::Result<bool> {
    sem.matrix.sync(conn)?;
    Ok(sem.matrix.model().as_deref() == Some(identity.key().as_str()))
}

/// The pages nearest in meaning to `input` under `filters`, best first, by their best unit. Empty when meaning search is
/// not available (no model, a model the index has not been filled for yet) or the model knows none of the words.
fn meaning_ranking(conn: &Connection, sem: &Semantic, input: &str, filters: &Filters) -> rusqlite::Result<Vec<Best>> {
    let Ok(done) = sem.embed(&[input.trim()]) else { return Ok(Vec::new()) };
    let Some(Some(query)) = done.vectors.into_iter().next() else { return Ok(Vec::new()) };
    if !ready_matrix(conn, sem, &done.identity)? {
        return Ok(Vec::new());
    }
    let allowed = allowed_pages(conn, filters)?;
    Ok(ranked(sem.matrix.best_per_page(&query, |page| allowed.as_ref().is_none_or(|a| a.contains(&page)))))
}

/// Pages matching `input` by words and by meaning, fused by reciprocal rank as Living Memory fuses its notes: a page scores
/// 1 / (60 + its rank by words) plus 1 / (60 + its rank by meaning among the nearest 20). A page the words did not find is
/// shown only when its cosine is at least the model's `min_similarity`. Without a usable model this is `search`.
pub fn search_meaning(conn: &Connection, sem: &Semantic, input: &str, filters: &Filters, limit: usize) -> rusqlite::Result<Vec<Hit>> {
    let limit = limit.clamp(1, 200);
    let mut lexical = search(conn, input, filters, LEXICAL_CANDIDATES)?;
    if input.trim().is_empty() {
        lexical.truncate(limit);
        return Ok(lexical);
    }
    let nearest: Vec<Best> = meaning_ranking(conn, sem, input, filters)?.into_iter().filter(|b| b.cosine > 0.0).take(SEMANTIC_TOP).collect();
    if nearest.is_empty() {
        lexical.truncate(limit);
        return Ok(lexical);
    }
    let info = page_info(conn, &nearest.iter().map(|b| b.page).collect::<Vec<_>>())?;
    let key = |notebook: &str, path: &str| format!("{notebook}\n{path}");
    let by_words: HashMap<String, usize> = lexical.iter().enumerate().map(|(i, h)| (key(&h.notebook, &h.path), i)).collect();
    let mut scored: Vec<(f64, usize, Hit)> = lexical.iter().cloned().enumerate().map(|(i, h)| (1.0 / (RRF_K + i as f64 + 1.0), i, h)).collect();
    for (rank, best) in nearest.iter().enumerate() {
        let Some(page) = info.get(&best.page) else { continue };
        let share = 1.0 / (RRF_K + rank as f64 + 1.0);
        match by_words.get(&key(&page.notebook, &page.path)) {
            Some(i) => scored[*i].0 += share,
            None if best.cosine >= MIN_SIMILARITY => scored.push((share, lexical.len() + rank, hit_of(page, unit_snippet(conn, best.unit)))),
            None => {}
        }
    }
    // Equal scores keep the order of the words, then of the meaning ranking (ties are rounded away as in `_fuse`).
    scored.sort_by(|a, b| ((b.0 * 1e12).round()).total_cmp(&(a.0 * 1e12).round()).then(a.1.cmp(&b.1)));
    Ok(scored.into_iter().take(limit).map(|(_, _, hit)| hit).collect())
}

/// The pages nearest in meaning to the page `path` of `notebook`: other pages whose best unit has a cosine of at least the
/// model's `min_similarity` against the mean of the page's own units.
pub fn related(conn: &Connection, sem: &Semantic, notebook: &str, path: &str, limit: usize) -> rusqlite::Result<Vec<Hit>> {
    let Some(identity) = sem.identity() else { return Ok(Vec::new()) };
    let Ok(id) = conn.query_row("SELECT id FROM pages WHERE notebook = ?1 AND path = ?2", params![notebook, path], |r| r.get::<_, i64>(0)) else { return Ok(Vec::new()) };
    if !ready_matrix(conn, sem, &identity)? {
        return Ok(Vec::new());
    }
    let Some(mean) = sem.matrix.page_vector(id) else { return Ok(Vec::new()) };
    let near: Vec<Best> = ranked(sem.matrix.best_per_page(&mean, |page| page != id)).into_iter().take_while(|b| b.cosine >= MIN_SIMILARITY).take(limit).collect();
    let info = page_info(conn, &near.iter().map(|b| b.page).collect::<Vec<_>>())?;
    Ok(near.iter().filter_map(|b| info.get(&b.page).map(|p| hit_of(p, unit_snippet(conn, b.unit)))).collect())
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PageRow {
    pub notebook: String,
    pub path: String,
    pub kind: String,
    pub title: String,
    pub mtime_ms: i64,
    /// The names the page's frontmatter gives it (OBS-1), in written order.
    pub aliases: Vec<String>,
}

/// What an alias is matched by: trimmed and lowercase. This is the key of `aliases.key`, and what `links.target_name` holds
/// for a `[[Alias]]` link without a folder part.
pub fn alias_key(alias: &str) -> String {
    alias.trim().to_lowercase()
}

/// The names the page at `path` is given by its frontmatter.
pub fn aliases_of(conn: &Connection, notebook: &str, path: &str) -> rusqlite::Result<Vec<String>> {
    let mut stmt = conn.prepare("SELECT a.alias FROM aliases a JOIN pages p ON p.id = a.page WHERE p.notebook = ?1 AND p.path = ?2 ORDER BY a.rowid")?;
    let rows = stmt.query_map(params![notebook, path], |r| r.get(0))?;
    rows.collect()
}

/// Every indexed page, or those of one notebook: for Ctrl+O and for resolving links.
pub fn pages(conn: &Connection, notebook: Option<&str>) -> rusqlite::Result<Vec<PageRow>> {
    let mut named: HashMap<(String, String), Vec<String>> = HashMap::new();
    {
        let mut stmt = conn.prepare("SELECT p.notebook, p.path, a.alias FROM aliases a JOIN pages p ON p.id = a.page WHERE ?1 IS NULL OR p.notebook = ?1 ORDER BY a.rowid")?;
        for row in stmt.query_map(params![notebook], |r| Ok(((r.get::<_, String>(0)?, r.get::<_, String>(1)?), r.get::<_, String>(2)?)))? {
            let (page, alias) = row?;
            named.entry(page).or_default().push(alias);
        }
    }
    let mut stmt = conn.prepare("SELECT notebook, path, kind, title, mtime_ms FROM pages WHERE ?1 IS NULL OR notebook = ?1 ORDER BY notebook, path")?;
    let rows = stmt.query_map(params![notebook], |r| Ok(PageRow { notebook: r.get(0)?, path: r.get(1)?, kind: r.get(2)?, title: r.get(3)?, mtime_ms: r.get(4)?, aliases: Vec::new() }))?;
    let mut out: Vec<PageRow> = rows.collect::<Result<_, _>>()?;
    for page in &mut out {
        page.aliases = named.remove(&(page.notebook.clone(), page.path.clone())).unwrap_or_default();
    }
    Ok(out)
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct TagCount {
    pub tag: String,
    pub count: u64,
}

pub fn tags(conn: &Connection, notebook: Option<&str>) -> rusqlite::Result<Vec<TagCount>> {
    let mut stmt = conn.prepare(
        "SELECT t.tag, count(*) AS n FROM tags t JOIN pages p ON p.id = t.page WHERE ?1 IS NULL OR p.notebook = ?1 GROUP BY t.tag ORDER BY n DESC, t.tag LIMIT 1000",
    )?;
    let rows = stmt.query_map(params![notebook], |r| Ok(TagCount { tag: r.get(0)?, count: r.get::<_, i64>(1)? as u64 }))?;
    rows.collect()
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GraphPage {
    pub notebook: String,
    pub path: String,
    pub kind: String,
    pub title: String,
    pub tags: Vec<String>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GraphLink {
    pub notebook: String,
    pub path: String,
    pub raw: String,
    pub kind: String,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GraphData {
    pub pages: Vec<GraphPage>,
    pub links: Vec<GraphLink>,
}

/// Every indexed page with its tags, plus every outgoing link across all folder notebooks, for the unified graph (CON-12).
pub fn graph(conn: &Connection) -> rusqlite::Result<GraphData> {
    let mut pages = Vec::new();
    let mut by_id: HashMap<i64, usize> = HashMap::new();
    {
        let mut stmt = conn.prepare("SELECT id, notebook, path, kind, title FROM pages ORDER BY notebook, path")?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                GraphPage { notebook: r.get(1)?, path: r.get(2)?, kind: r.get(3)?, title: r.get(4)?, tags: Vec::new() },
            ))
        })?;
        for row in rows {
            let (id, page) = row?;
            by_id.insert(id, pages.len());
            pages.push(page);
        }
    }
    {
        let mut stmt = conn.prepare("SELECT page, tag FROM tags ORDER BY page, tag")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
        for row in rows {
            let (page_id, tag) = row?;
            if let Some(&idx) = by_id.get(&page_id) {
                pages[idx].tags.push(tag);
            }
        }
    }
    let links = {
        let mut stmt = conn.prepare(
            "SELECT p.notebook, p.path, l.target_raw, l.target_kind FROM links l JOIN pages p ON p.id = l.page \
             ORDER BY p.notebook, p.path, l.line, l.rowid LIMIT 50000",
        )?;
        let rows = stmt.query_map([], |r| Ok(GraphLink { notebook: r.get(0)?, path: r.get(1)?, raw: r.get(2)?, kind: r.get(3)? }))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    Ok(GraphData { pages, links })
}

/// A link as one page wrote it.
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Outgoing {
    pub raw: String,
    pub kind: String,
    pub embed: bool,
    pub line: u32,
    pub context: String,
}

pub fn outgoing(conn: &Connection, notebook: &str, path: &str) -> rusqlite::Result<Vec<Outgoing>> {
    let mut stmt = conn.prepare(
        "SELECT l.target_raw, l.target_kind, l.embed, l.line, l.context FROM links l JOIN pages p ON p.id = l.page \
         WHERE p.notebook = ?1 AND p.path = ?2 ORDER BY l.line, l.rowid",
    )?;
    let rows = stmt.query_map(params![notebook, path], |r| Ok(Outgoing { raw: r.get(0)?, kind: r.get(1)?, embed: r.get(2)?, line: r.get(3)?, context: r.get(4)? }))?;
    rows.collect()
}

/// A link some page wrote whose target is called like a page being asked about. The index keeps the link as written;
/// whether it reaches that page is the resolver's to say (`src/features/links/resolve.ts`), so the same rules answer
/// for a link in the page, in the backlinks and in a rename's plan.
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Incoming {
    pub notebook: String,
    pub path: String,
    /// The hash of the page's bytes when it was indexed: a rename's plan saves the page only while it still has it.
    pub sha256: String,
    pub raw: String,
    pub kind: String,
    pub embed: bool,
    pub line: u32,
    pub context: String,
}

/// Links whose target is named like one of `paths` (pages of any notebook).
pub fn incoming(conn: &Connection, paths: &[String], limit: usize) -> rusqlite::Result<Vec<Incoming>> {
    incoming_named(conn, paths, &[], limit)
}

/// Like `incoming`, and also the links written with one of `names` (the aliases of the page, OBS-1).
pub fn incoming_named(conn: &Connection, paths: &[String], names: &[String], limit: usize) -> rusqlite::Result<Vec<Incoming>> {
    let mut keys: Vec<String> = paths.iter().map(|p| page_key(p)).chain(names.iter().map(|n| alias_key(n))).filter(|k| !k.is_empty()).collect();
    keys.sort();
    keys.dedup();
    let mut out = Vec::new();
    for chunk in keys.chunks(400) {
        let marks = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT p.notebook, p.path, p.sha256, l.target_raw, l.target_kind, l.embed, l.line, l.context FROM links l JOIN pages p ON p.id = l.page \
             WHERE l.target_name IN ({marks}) ORDER BY p.notebook, p.path, l.line, l.rowid LIMIT {}",
            limit.saturating_sub(out.len()).max(1)
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(chunk), |r| {
            Ok(Incoming { notebook: r.get(0)?, path: r.get(1)?, sha256: r.get(2)?, raw: r.get(3)?, kind: r.get(4)?, embed: r.get(5)?, line: r.get(6)?, context: r.get(7)? })
        })?;
        for row in rows {
            out.push(row?);
        }
        if out.len() >= limit {
            break;
        }
    }
    Ok(out)
}

/// One place where a page names another in its text without linking to it. A page with several has several rows.
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Mention {
    pub notebook: String,
    pub path: String,
    pub title: String,
    /// The line of the mention with the matched words between `MARK_OPEN` and `MARK_CLOSE`, cut to about 120 characters.
    pub snippet: String,
    /// 0-based line of the page's text (LF line endings) and the span of the mention in it, in UTF-16 units.
    pub line: u32,
    pub start: u32,
    pub end: u32,
    /// The text as the page writes it, and the page name or alias it matched (`alias` says which).
    pub matched: String,
    pub name: String,
    pub alias: bool,
    /// The hash of the bytes the position was read from: the Link button writes only while the page still has it.
    pub sha256: String,
    /// False for a page that is not Markdown (a canvas): it is listed, but there is nothing to write a link into.
    pub linkable: bool,
}

/// Occurrences kept per page.
const MENTIONS_PER_PAGE: usize = 10;
/// Characters of the line kept around a mention in its snippet.
const SNIPPET_AROUND: usize = 50;

fn snippet_of(f: &super::mentions::Found) -> String {
    let chars: Vec<char> = f.text.chars().collect();
    // The match is found again by its UTF-16 span, so a line with wide characters is cut on character borders.
    let (mut at, mut units) = (0, 0u32);
    while at < chars.len() && units < f.start {
        units += chars[at].len_utf16() as u32;
        at += 1;
    }
    let len = f.matched.chars().count();
    let (from, to) = (at.saturating_sub(SNIPPET_AROUND), (at + len + SNIPPET_AROUND).min(chars.len()));
    let part = |a: usize, b: usize| chars[a..b].iter().collect::<String>();
    format!("{}{}{MARK_OPEN}{}{MARK_CLOSE}{}{}", if from > 0 { "…" } else { "" }, part(from, at), part(at, at + len), part(at + len, to), if to < chars.len() { "…" } else { "" })
}

/// Places in the notebook's other pages that contain the page's name, or one of its aliases (OBS-1), as whole words outside code,
/// links, tags, URLs, block ids and front matter, in pages that have no link written with any of those names. `read` gives a
/// page's bytes by its path; the positions come from them, not from the index, so they match the file.
pub fn unlinked(conn: &Connection, notebook: &str, path: &str, limit: usize, read: &dyn Fn(&str) -> Option<Vec<u8>>) -> rusqlite::Result<Vec<Mention>> {
    Ok(unlinked_mentions(&unlinked_candidates(conn, notebook, path, limit)?, read))
}

/// The pages the index offers as unlinked mentions, before any file is read: the part that needs the reading connection.
pub struct Candidates {
    names: Vec<(String, bool)>,
    wanted: usize,
    /// Notebook, path, title and the index's snippet of each page.
    pages: Vec<(String, String, String, String)>,
}

/// The index's side of `unlinked`: names and candidate pages. Callers that hold the index's reader lock use this, release the
/// lock, then call `unlinked_mentions`, so reading and hashing page files does not block other queries.
pub fn unlinked_candidates(conn: &Connection, notebook: &str, path: &str, limit: usize) -> rusqlite::Result<Candidates> {
    let stem = super::extract::stem(path.rsplit('/').next().unwrap_or(path));
    let mut names = vec![(stem, false)];
    names.extend(aliases_of(conn, notebook, path)?.into_iter().map(|a| (a, true)));
    // A name of fewer than three letters or digits would match nearly every page.
    names.retain(|(n, _)| n.chars().filter(|c| c.is_alphanumeric()).count() >= 3);
    let mut phrases: Vec<String> = Vec::new();
    for (name, _) in &names {
        let Some(phrase) = fts_query(&format!("\"{}\"", name.replace('"', " "))) else { continue };
        if !phrases.contains(&phrase) {
            phrases.push(phrase);
        }
    }
    if phrases.is_empty() {
        return Ok(Candidates { names, wanted: 0, pages: Vec::new() });
    }
    // A link written with the file name or with any alias counts as a link, whichever name the page's text uses.
    let mut keys: Vec<String> = names.iter().map(|(n, _)| alias_key(n)).chain(std::iter::once(page_key(path))).collect();
    keys.sort();
    keys.dedup();
    let marks = vec!["?"; keys.len()].join(",");
    let wanted = limit.clamp(1, 200);
    // The index finds the pages that contain a name; some of them hold it only as a link or in code, so ask for more than
    // `wanted` and keep the pages where the text really has a mention.
    let mut stmt = conn.prepare(&format!(
        "SELECT p.notebook, p.path, p.title, snippet(fts, 2, '{MARK_OPEN}', '{MARK_CLOSE}', '…', 24) FROM fts JOIN pages p ON p.id = fts.rowid          WHERE fts MATCH ? AND p.notebook = ? AND p.path <> ?          AND NOT EXISTS (SELECT 1 FROM links l WHERE l.page = p.id AND l.target_name IN ({marks})) ORDER BY bm25(fts, 8.0, 3.0, 1.0, 4.0), p.path LIMIT {}",
        wanted * 4
    ))?;
    let query = format!("{{body}} : ({})", phrases.join(" OR "));
    let mut args = vec![query, notebook.to_string(), path.to_string()];
    args.extend(keys);
    let pages = stmt.query_map(params_from_iter(args), |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?.collect::<Result<_, _>>()?;
    Ok(Candidates { names, wanted, pages })
}

/// Only Markdown pages take a link: a canvas or text file is listed (its page names the page) but has no position to write at.
fn linkable(path: &str) -> bool {
    let lower = path.to_lowercase();
    lower.ends_with(".md") || lower.ends_with(".markdown")
}

/// The file side of `unlinked`: read each candidate and locate its mentions.
pub fn unlinked_mentions(found: &Candidates, read: &dyn Fn(&str) -> Option<Vec<u8>>) -> Vec<Mention> {
    let mut out = Vec::new();
    let mut with = 0;
    for (nb, page, title, snippet) in &found.pages {
        if with >= found.wanted {
            break;
        }
        if !linkable(page) {
            with += 1;
            out.push(Mention { notebook: nb.clone(), path: page.clone(), title: title.clone(), snippet: snippet.clone(), line: 0, start: 0, end: 0, matched: String::new(), name: String::new(), alias: false, sha256: String::new(), linkable: false });
            continue;
        }
        let Some(bytes) = read(page) else { continue };
        let sha256 = crate::files::sha256(&bytes);
        let places = super::mentions::locate(&super::extract::text_of(&bytes), &found.names, MENTIONS_PER_PAGE);
        if places.is_empty() {
            continue;
        }
        with += 1;
        for f in places {
            out.push(Mention { notebook: nb.clone(), path: page.clone(), title: title.clone(), snippet: snippet_of(&f), line: f.line, start: f.start, end: f.end, matched: f.matched, name: f.name, alias: f.alias, sha256: sha256.clone(), linkable: true });
        }
    }
    out
}

/// How many pages each notebook has in the index.
pub fn counts(conn: &Connection) -> rusqlite::Result<Vec<(String, u64)>> {
    let mut stmt = conn.prepare("SELECT notebook, count(*) FROM pages GROUP BY notebook")?;
    let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get::<_, i64>(1)? as u64)))?;
    rows.collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_the_user_types_becomes_quoted_words_with_a_prefix_on_the_last() {
        assert_eq!(fts_query("plan"), Some("\"plan\"*".into()));
        assert_eq!(fts_query("  quarterly   plan "), Some("\"quarterly\" \"plan\"*".into()));
        assert_eq!(fts_query("\"exact phrase\" more"), Some("\"exact phrase\" \"more\"*".into()));
        assert_eq!(fts_query("fo* bar"), Some("\"fo\"* \"bar\"*".into()));
    }

    #[test]
    fn operators_quotes_and_punctuation_are_only_text() {
        for input in ["a-b", "NEAR(a b)", "a AND b OR c NOT d", "(unbalanced", "unbalanced)", "\"open phrase", "a:b", "x^", "col:val", "- -", "*", "\"\"", "()", "a OR"] {
            let q = fts_query(input);
            if let Some(q) = &q {
                // Everything is inside quotes: nothing but strings and prefix stars reaches FTS5.
                let outside: String = q.split('"').enumerate().filter(|(i, _)| i % 2 == 0).map(|(_, s)| s).collect();
                assert!(outside.chars().all(|c| c == ' ' || c == '*'), "{input} -> {q}");
            }
        }
        assert_eq!(fts_query("*"), None);
        assert_eq!(fts_query("- ( ) \"\""), None);
        assert_eq!(fts_query(""), None);
        assert_eq!(fts_query("NEAR"), Some("\"NEAR\"*".into()));
        assert_eq!(fts_query("\"open phrase"), Some("\"open phrase\"".into()));
        assert_eq!(fts_query("naïve 日本語"), Some("\"naïve\" \"日本語\"*".into()));
    }
}
