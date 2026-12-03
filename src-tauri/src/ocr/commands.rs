//! The Tauri commands of text recognition. On demand only: nothing here is called by the indexer or the startup scan. A job reads
//! the file once, draws and recognises its pages on a background thread of its own, reports `ocr-progress` events, keeps the
//! result by the file's hash and tells the index to read it.
use super::job::{self, One, Ticket};
use super::{store, Lang, OcrEngine};
use crate::notes_index::pdftext::{self, Engine};
use crate::{blocking, AppState};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

static ONE: One = One::new();

/// The `ocr-progress` event and the answer of `ocr_state`. `state` is `running`, `done`, `cancelled` or `error`; `message` says
/// what happened once it is not running.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OcrProgress {
    pub notebook: String,
    pub path: String,
    pub state: &'static str,
    pub done: u32,
    pub total: u32,
    pub message: String,
}

/// What the platform can do, for the language setting and the "no language" message.
#[derive(Serialize)]
pub struct OcrInfo {
    pub engine: String,
    pub supported: bool,
    pub languages: Vec<Lang>,
    /// Why recognition cannot run (no engine on this platform, or no language installed); None when it can.
    pub message: Option<String>,
}

pub fn info_of(engine: &dyn OcrEngine) -> OcrInfo {
    let languages = engine.languages();
    let supported = engine.name() != "none";
    let message = if !supported { Some("Text recognition is not available on this platform yet.".to_string()) } else if languages.is_empty() { Some(super::no_language_message("")) } else { None };
    OcrInfo { engine: engine.name().to_string(), supported, languages, message }
}

#[tauri::command]
pub async fn ocr_info() -> Result<OcrInfo, String> {
    blocking(|| Ok(info_of(&*super::system()))).await
}

/// The job that is running, if any, so a tab opened later can show it.
#[tauri::command]
pub fn ocr_state() -> Option<OcrProgress> {
    ONE.current().and_then(|(label, done, total)| {
        let (notebook, path) = label.split_once('\u{1f}')?;
        Some(OcrProgress { notebook: notebook.into(), path: path.into(), state: "running", done, total, message: String::new() })
    })
}

/// Ask the running job to stop after the page it is on. The pages done are kept. Whether a job was running.
#[tauri::command]
pub fn ocr_cancel() -> bool {
    ONE.cancel()
}

struct Prepared {
    bytes: Vec<u8>,
    hash: String,
    todo: Vec<u32>,
    raster: &'static dyn Engine,
}

/// Recognise the pages of a PDF that have no text layer (inside `first` to `last` when given). Returns once the job has started;
/// `ocr-progress` reports how it goes. At most 200 pages and 64 MB, one job at a time.
#[tauri::command]
pub async fn ocr_recognize(app: AppHandle, state: State<'_, AppState>, notebook: String, path: String, lang: Option<String>, first: Option<u32>, last: Option<u32>) -> Result<(), String> {
    let (root, protected) = crate::studio::root_of(&state, &notebook)?;
    let index = state.index.clone();
    let ticket = ONE.begin(&format!("{notebook}\u{1f}{path}"))?;
    let (nb, p) = (notebook.clone(), path.clone());
    let reader = index.clone();
    let prepared = blocking(move || {
        let full = crate::studio::inside(&root, &protected, &p, false)?;
        let size = std::fs::metadata(&full).map_err(|e| format!("Could not read {p}: {e}"))?.len();
        job::check(size, 1)?; // with one page to do, only the size can be refused
        let bytes = std::fs::read(&full).map_err(|e| format!("Could not read {p}: {e}"))?;
        let raster = pdftext::engine().map_err(|why| format!("The PDF engine is missing, so pages cannot be drawn ({why})."))?;
        let pages = raster.page_count(&bytes).map_err(|e| format!("The file could not be opened: {e}"))?;
        let have = reader.read(|c| crate::notes_index::query::pdf_layer_pages(c, &nb, &p)).unwrap_or_default();
        let range = (first.is_some() || last.is_some()).then(|| (first.unwrap_or(1), last.unwrap_or(pages)));
        let todo = job::select(pages, &have, range);
        job::check(size, todo.len())?;
        Ok(Prepared { hash: crate::files::sha256(&bytes), bytes, todo, raster })
    })
    .await?;
    let lang = lang.unwrap_or_default();
    std::thread::Builder::new().name("ocr".into()).spawn(move || work(app, index, ticket, notebook, path, prepared, lang)).map_err(|e| format!("Text recognition could not start: {e}"))?;
    Ok(())
}

fn work(app: AppHandle, index: crate::notes_index::Index, ticket: Ticket, notebook: String, path: String, prep: Prepared, lang: String) {
    let say = |state: &'static str, done: u32, total: u32, message: String| {
        let _ = app.emit("ocr-progress", OcrProgress { notebook: notebook.clone(), path: path.clone(), state, done, total, message });
    };
    let ocr = super::system();
    let total = prep.todo.len() as u32;
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        job::run(prep.raster, &prep.bytes, &prep.todo, &*ocr, &lang, &ticket.cancel, &mut |done, total| {
            ONE.progress(done, total);
            say("running", done, total, String::new());
        })
    }));
    let finished = match result {
        Ok(Ok(out)) => keep(&index, &notebook, &path, &prep.hash, out),
        Ok(Err(why)) => Err(why),
        Err(_) => Err("Text recognition hit an internal error and stopped.".to_string()),
    };
    // The slot is free before the end is reported, so a new job can start from the message.
    drop(ticket);
    match finished {
        Ok((state, done, message)) => say(state, done, total, message),
        Err(why) => say("error", 0, total, why),
    }
}

/// Keep what a job read and tell the index. The final state, pages done and the message for the user.
fn keep(index: &crate::notes_index::Index, notebook: &str, path: &str, hash: &str, out: job::Outcome) -> Result<(&'static str, u32, String), String> {
    let message = end_message(&out);
    let (cancelled, done) = (out.cancelled, out.done);
    if !out.record.pages.is_empty() {
        let dir = store::dir().ok_or("The folder for text recognition results is not set.")?;
        let merged = job::merge(store::load(&dir, hash), out.record);
        store::save(&dir, hash, &merged).map_err(|e| format!("The recognised text could not be kept: {e}"))?;
        index.apply_ocr(notebook, path);
        index.flush();
    }
    Ok((if cancelled { "cancelled" } else { "done" }, done, message))
}

/// What the user is told when a job ends. A page the engine read but found no words on (blank, or a photo) is counted apart from
/// the pages that gave text, so the message matches what search will find.
pub fn end_message(out: &job::Outcome) -> String {
    let read = out.record.pages.len();
    let with_text = out.record.pages.values().filter(|p| !p.text().is_empty()).count();
    let pages = |n: usize| if n == 1 { "1 page".to_string() } else { format!("{n} pages") };
    let mut message = if out.cancelled {
        let kept = if with_text == 0 { "no text was found on the pages read".to_string() } else { format!("the {with_text} with text are kept") };
        format!("Cancelled after {} of {} pages; {kept}.", out.done, out.total)
    } else if read > 0 && with_text == 0 {
        format!("No text was found on {}.", pages(read))
    } else if with_text < read {
        format!("Recognised text on {with_text} of {} pages; {} had no text.", out.total, read - with_text)
    } else {
        format!("Recognised text on {with_text} of {} pages.", out.total)
    };
    if let Some(first) = out.failed.first() {
        message.push_str(&format!(" {} could not be read ({first}).", out.failed.len()));
    }
    message
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ocr::tests::FakeOcr;

    fn outcome(pages: &[(u32, &str)], total: u32, cancelled: bool) -> job::Outcome {
        let pages = pages.iter().map(|(n, t)| (*n, crate::ocr::OcrPage { width: 1, height: 1, lines: if t.is_empty() { vec![] } else { vec![crate::ocr::OcrLine { text: t.to_string(), words: vec![] }] } })).collect();
        job::Outcome { record: store::Record { lang: "en-US".into(), engine: "fake".into(), pages }, done: total, total, cancelled, failed: vec![] }
    }

    #[test]
    fn the_end_message_counts_pages_with_text_apart_from_pages_read() {
        assert_eq!(end_message(&outcome(&[(1, "a"), (2, "b")], 2, false)), "Recognised text on 2 of 2 pages.");
        assert_eq!(end_message(&outcome(&[(1, ""), (2, ""), (3, "")], 3, false)), "No text was found on 3 pages.");
        assert_eq!(end_message(&outcome(&[(1, "")], 1, false)), "No text was found on 1 page.");
        assert_eq!(end_message(&outcome(&[(1, "a"), (2, ""), (3, "")], 3, false)), "Recognised text on 1 of 3 pages; 2 had no text.");
        assert!(end_message(&outcome(&[(1, "")], 3, true)).starts_with("Cancelled after 3 of 3 pages; no text was found"));
    }

    #[test]
    fn the_info_says_why_recognition_cannot_run() {
        let ok = info_of(&FakeOcr::new());
        assert_eq!((ok.supported, ok.message, ok.languages.len()), (true, None, 1));
        let none = info_of(&FakeOcr { langs: vec![], fail_page: None });
        assert!(none.supported);
        assert!(none.message.unwrap().contains("Optical character recognition"));
        let unsupported = info_of(&crate::ocr::Unsupported);
        assert!(!unsupported.supported);
        assert_eq!(unsupported.message.as_deref(), Some("Text recognition is not available on this platform yet."));
    }
}
