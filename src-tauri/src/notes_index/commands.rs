//! The Tauri commands of the search index. The webview names a notebook by id and a page by its relative path, as every
//! other notebook command does; nothing here reads a file.
use super::structured::{self, DqlQuery, DqlResult, PropertyKey, Query, QueryRow, TaskFilters, TaskRow};
use super::query::{self, Filters, GraphData, Hit, Incoming, Mention, Outgoing, PageRow, TagCount};
use super::Status;
use crate::{blocking, AppState};
use serde::Serialize;
use tauri::State;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub hits: Vec<Hit>,
    /// How long the query took inside the index.
    pub ms: u64,
    /// `scanning` while the index is still being filled, so results may be missing pages.
    pub state: &'static str,
    /// How meaning search stands: `off` when the search was not asked to use it, else `ready`, `building` (the pages are
    /// still being read, so meaning finds only some), `missing` (no model installed) or `error`.
    pub meaning: &'static str,
    /// Set to the cap when `line:`, `section:` or a regex needed to read more pages than a search reads; the pages past it are
    /// not in `hits`.
    pub scan_cap: Option<usize>,
}

/// What a search reports about meaning search: `off` when it was not asked for, `operators` when it was but the query uses
/// operators (it is skipped, so the model's state does not matter), else the model's state (`status` is read only then).
fn meaning_state(asked: bool, query: &str, status: impl FnOnce() -> &'static str) -> &'static str {
    if !asked {
        "off"
    } else if query::uses_operators(query) {
        "operators"
    } else {
        status()
    }
}

/// Pages matching `query` under `filters`, best first. With no words, the pages the filters keep. With `meaning`, pages
/// found by what they are about are fused in, when the model is installed.
#[tauri::command]
pub async fn index_search(state: State<'_, AppState>, query: String, filters: Option<Filters>, limit: Option<usize>, meaning: Option<bool>) -> Result<SearchResult, String> {
    let index = state.index.clone();
    blocking(move || {
        let started = std::time::Instant::now();
        let filters = filters.unwrap_or_default();
        let limit = limit.unwrap_or(30);
        let by_meaning = meaning.unwrap_or(false);
        let how = meaning_state(by_meaning, &query, || index.semantic_status().state);
        // A query with operators is exact: pages found by meaning would ignore them, so those are not fused in.
        let fused = by_meaning && !query::uses_operators(&query);
        let found = index.read(|c| {
            if fused {
                query::search_meaning(c, index.semantic(), &query, &filters, limit).map(|hits| query::Found { hits, scan_capped: None, text_reads: 0 })
            } else {
                query::search_found(c, &query, &filters, limit)
            }
        })?;
        Ok(SearchResult { hits: found.hits, ms: started.elapsed().as_millis() as u64, state: index.state(), meaning: how, scan_cap: found.scan_capped })
    })
    .await
}

#[derive(Serialize)]
pub struct Related {
    /// The pages nearest in meaning to the page.
    pub pages: Vec<Hit>,
    /// The page's title and the start of its text, for asking Living Memory for related memory notes.
    pub query: String,
    /// As `SearchResult.meaning`.
    pub meaning: &'static str,
}

/// The pages whose meaning is nearest to a page's, and the words to look for related memory notes with.
#[tauri::command]
pub async fn index_related(state: State<'_, AppState>, notebook: String, path: String, limit: Option<usize>) -> Result<Related, String> {
    let index = state.index.clone();
    // The registered folder, checked as the editor checks it; a page is read only through the editor's containment.
    let reach = crate::studio::root_of(&state, &notebook).ok();
    blocking(move || {
        let meaning = index.semantic_status().state;
        let pages = index.read(|c| query::related(c, index.semantic(), &notebook, &path, limit.unwrap_or(5)))?;
        let query = reach.map(|(root, protected)| super::writer::related_text(&super::writer::Reach::new(&root, &protected), &path)).unwrap_or_default();
        Ok(Related { pages, query, meaning })
    })
    .await
}

#[derive(Serialize)]
pub struct Links {
    pub outgoing: Vec<Outgoing>,
    /// Links whose target is named like this page; the webview keeps those its resolver sends here.
    pub incoming: Vec<Incoming>,
    pub unlinked: Vec<Mention>,
}

/// What links to and from a page, and the pages that name it without a link.
#[tauri::command]
pub async fn index_links(state: State<'_, AppState>, notebook: String, path: String) -> Result<Links, String> {
    let index = state.index.clone();
    // The registered folder, checked as the editor checks it: a mention's position comes from the page's own bytes.
    let reach = crate::studio::root_of(&state, &notebook).ok();
    blocking(move || {
        let read = |rel: &str| -> Option<Vec<u8>> {
            let (root, protected) = reach.as_ref()?;
            let full = super::writer::Reach::new(root, protected).file(rel).ok()?;
            let meta = std::fs::metadata(&full).ok()?;
            if meta.len() > crate::files::MAX_READ { return None; }
            std::fs::read(full).ok()
        };
        // Everything the index answers, under its reader lock; the page files are read after the lock is released.
        let (outgoing, incoming, candidates) = index.read(|c| {
            // Links written with one of the page's aliases reach it too (OBS-1); the resolver confirms each.
            let aliases = query::aliases_of(c, &notebook, &path)?;
            let mut incoming = query::incoming_named(c, std::slice::from_ref(&path), &aliases, 1000)?;
            incoming.retain(|l| !(l.notebook == notebook && l.path == path));
            Ok((query::outgoing(c, &notebook, &path)?, incoming, query::unlinked_candidates(c, &notebook, &path, 30)?))
        })?;
        Ok(Links { outgoing, incoming, unlinked: query::unlinked_mentions(&candidates, &read) })
    })
    .await
}

/// The links whose target is named like any of `paths`, for the plan that follows a rename or a move.
#[tauri::command]
pub async fn index_incoming(state: State<'_, AppState>, paths: Vec<String>) -> Result<Vec<Incoming>, String> {
    let index = state.index.clone();
    blocking(move || index.read(|c| query::incoming(c, &paths, 20_000))).await
}

/// Every indexed page (of one notebook, or of all), for Ctrl+O and for resolving links.
#[tauri::command]
pub async fn index_pages(state: State<'_, AppState>, notebook: Option<String>) -> Result<Vec<PageRow>, String> {
    let index = state.index.clone();
    blocking(move || index.read(|c| query::pages(c, notebook.as_deref()))).await
}

#[tauri::command]
pub async fn index_tags(state: State<'_, AppState>, notebook: Option<String>) -> Result<Vec<TagCount>, String> {
    let index = state.index.clone();
    blocking(move || index.read(|c| query::tags(c, notebook.as_deref()))).await
}

/// Every indexed page with its tags and every outgoing link, for the unified graph (CON-12).
#[tauri::command]
pub async fn index_graph(state: State<'_, AppState>) -> Result<GraphData, String> {
    let index = state.index.clone();
    blocking(move || index.read(query::graph)).await
}

/// How far the text of a PDF is in the index (its status line): pages read, no text layer, a limit, the missing PDFium library
/// or an error with its reason. None when the index has no row for the file yet.
#[tauri::command]
pub async fn index_pdf_text(state: State<'_, AppState>, notebook: String, path: String) -> Result<Option<query::PdfTextStatus>, String> {
    let index = state.index.clone();
    blocking(move || index.read(|c| query::pdf_text_status(c, &notebook, &path))).await
}

#[tauri::command]
pub async fn index_status(state: State<'_, AppState>) -> Result<Status, String> {
    let index = state.index.clone();
    blocking(move || index.status()).await
}

/// Read every page of one notebook, or of all, again. Returns at once; `index-progress` reports how it goes.
#[tauri::command]
pub fn index_rebuild(state: State<'_, AppState>, notebook: Option<String>) -> Result<(), String> {
    let mut roots = crate::studio::roots(&state);
    if let Some(id) = notebook {
        roots.retain(|r| r.id == id);
        if roots.is_empty() {
            return Err("That notebook is no longer registered, or its folder was moved or replaced by a link; add the folder again".into());
        }
    }
    state.index.rebuild(roots);
    Ok(())
}

/// The task lines of the folder notebooks' pages (NS-7B), open before done and by due date.
#[tauri::command]
pub async fn index_tasks(state: State<'_, AppState>, filters: Option<TaskFilters>) -> Result<Vec<TaskRow>, String> {
    let index = state.index.clone();
    blocking(move || index.read(|c| structured::tasks(c, &filters.unwrap_or_default()))).await
}

/// The folder notebooks' pages that meet a saved query's conditions, sorted (NS-7B).
#[tauri::command]
pub async fn index_query(state: State<'_, AppState>, query: Query) -> Result<Vec<QueryRow>, String> {
    let index = state.index.clone();
    blocking(move || {
        structured::check(&query)?;
        index.read(|c| structured::run(c, &query))
    })
    .await
}

/// The front matter keys of a notebook (or all) with the number of pages that have each (OBS-2 Stage G).
#[tauri::command]
pub async fn index_property_keys(state: State<'_, AppState>, notebook: Option<String>) -> Result<Vec<PropertyKey>, String> {
    let index = state.index.clone();
    blocking(move || index.read(|c| structured::property_keys(c, notebook.as_deref()))).await
}

/// The pages of a source with their tags, properties, inline fields and tasks, for a Dataview block (OBS-2).
#[tauri::command]
pub async fn index_dql(state: State<'_, AppState>, query: DqlQuery) -> Result<DqlResult, String> {
    let index = state.index.clone();
    blocking(move || index.read(|c| structured::dql(c, &query))).await
}

#[cfg(test)]
mod tests {
    use super::meaning_state;

    #[test]
    fn an_operator_query_reports_meaning_skipped_and_never_the_model_state() {
        let missing = || "missing";
        assert_eq!(meaning_state(true, "tag:plan", missing), "operators");
        assert_eq!(meaning_state(true, "a -b", missing), "operators");
        assert_eq!(meaning_state(true, "plain words", missing), "missing");
        assert_eq!(meaning_state(false, "tag:plan", missing), "off");
        assert_eq!(meaning_state(true, "tag:plan", || panic!("the model state is not read")), "operators");
    }
}
