//! The logic of a recognition job, apart from Tauri and from any real engine, so it is tested with fakes: which pages to do,
//! the limits, one job at a time, and the loop that draws a page, reads it, reports progress and stops when cancelled.
use super::store::Record;
use super::{OcrEngine, OcrError};
use crate::notes_index::pdftext::Engine;
use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// Pages one job reads, the resolution they are drawn at (capped on the long side), and the size of a file it takes.
pub const MAX_PAGES: usize = 200;
pub const DPI: f32 = 300.0;
pub const MAX_SIDE: u32 = 3000;
pub const MAX_BYTES: u64 = 64 * 1024 * 1024;

/// The pages (numbered from 1) to read: those of the document, inside `range` when one is given, that have no text.
pub fn select(pages: u32, with_text: &HashSet<u32>, range: Option<(u32, u32)>) -> Vec<u32> {
    let (first, last) = range.map(|(a, b)| (a.max(1), b.min(pages))).unwrap_or((1, pages));
    (first..=last).filter(|n| !with_text.contains(n)).collect()
}

/// Why a file or a selection is refused, or Ok.
pub fn check(size: u64, to_do: usize) -> Result<(), String> {
    if size > MAX_BYTES {
        return Err(format!("This file is {} MB; text recognition takes files of up to 64 MB.", size.div_ceil(1024 * 1024)));
    }
    if to_do == 0 {
        return Err("Every page of this file already has text.".into());
    }
    if to_do > MAX_PAGES {
        return Err(format!("{to_do} pages have no text; text recognition reads at most {MAX_PAGES} pages at a time. Choose a page range."));
    }
    Ok(())
}

/// What `run` made.
#[derive(Debug)]
pub struct Outcome {
    pub record: Record,
    /// Pages finished (read, or failed), and pages asked for.
    pub done: u32,
    pub total: u32,
    pub cancelled: bool,
    /// One line for each page that could not be read.
    pub failed: Vec<String>,
}

/// Draw `pages` and read each. `progress(done, total)` is called before the first page and after each. When `cancel` is set the
/// job stops before the next page and keeps what it has. A missing language or an unsupported platform stops it at once; a page
/// that fails is noted and the others go on. Fails when no page could be read.
pub fn run(raster: &dyn Engine, bytes: &[u8], pages: &[u32], ocr: &dyn OcrEngine, lang: &str, cancel: &AtomicBool, progress: &mut dyn FnMut(u32, u32)) -> Result<Outcome, String> {
    let total = pages.len() as u32;
    let mut record = Record { lang: if lang.is_empty() { "auto".into() } else { lang.to_string() }, engine: ocr.name().to_string(), pages: BTreeMap::new() };
    let (mut done, mut cancelled) = (0u32, false);
    let mut failed: Vec<String> = Vec::new();
    let mut fatal: Option<OcrError> = None;
    progress(0, total);
    raster.render(bytes, pages, DPI, MAX_SIDE, &mut |n, drawn| {
        if cancel.load(Ordering::SeqCst) {
            cancelled = true;
            return false;
        }
        match drawn.map_err(OcrError::Failed).and_then(|image| ocr.recognize(&image, lang)) {
            Ok(page) => {
                record.pages.insert(n, page);
            }
            Err(e @ (OcrError::NoLanguage(_) | OcrError::Unsupported(_))) => {
                fatal = Some(e);
                return false;
            }
            Err(e) => failed.push(format!("page {n}: {e}")),
        }
        done += 1;
        progress(done, total);
        true
    })?;
    if let Some(e) = fatal {
        return Err(e.to_string());
    }
    if record.pages.is_empty() && !cancelled && let Some(first) = failed.first() {
        return Err(format!("No page could be read: {first}"));
    }
    Ok(Outcome { record, done, total, cancelled, failed })
}

/// `new` laid over `old`, when `old` was read in the same language by the same engine: the pages of `old` that `new` did not
/// redo stay. Otherwise `new` stands alone, so one file never mixes languages.
pub fn merge(old: Option<Record>, new: Record) -> Record {
    match old {
        Some(mut old) if old.lang == new.lang && old.engine == new.engine => {
            old.pages.extend(new.pages);
            old
        }
        _ => new,
    }
}

/// One job at a time, in the whole app.
pub struct One {
    active: Mutex<Option<Active>>,
}

struct Active {
    label: String,
    cancel: Arc<AtomicBool>,
    done: u32,
    total: u32,
}

/// Held for as long as a job runs; dropping it frees the slot.
pub struct Ticket {
    one: &'static One,
    pub cancel: Arc<AtomicBool>,
}

impl One {
    pub const fn new() -> One {
        One { active: Mutex::new(None) }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<Active>> {
        self.active.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Start a job named `label`, or say which one is running.
    pub fn begin(&'static self, label: &str) -> Result<Ticket, String> {
        let mut slot = self.lock();
        if let Some(active) = slot.as_ref() {
            return Err(format!("Text recognition is already running for {}. Wait for it to finish or cancel it.", active.label));
        }
        let cancel = Arc::new(AtomicBool::new(false));
        *slot = Some(Active { label: label.to_string(), cancel: cancel.clone(), done: 0, total: 0 });
        Ok(Ticket { one: self, cancel })
    }

    /// Ask the running job to stop; whether there was one.
    pub fn cancel(&self) -> bool {
        self.lock().as_ref().map(|a| a.cancel.store(true, Ordering::SeqCst)).is_some()
    }

    pub fn progress(&self, done: u32, total: u32) {
        if let Some(a) = self.lock().as_mut() {
            (a.done, a.total) = (done, total);
        }
    }

    /// The running job's label and progress.
    pub fn current(&self) -> Option<(String, u32, u32)> {
        self.lock().as_ref().map(|a| (a.label.clone(), a.done, a.total))
    }
}

impl Drop for Ticket {
    fn drop(&mut self) {
        *self.one.lock() = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notes_index::pdftext::{Extracted, Limits, Status};
    use crate::ocr::tests::FakeOcr;
    use crate::ocr::Bitmap;

    /// A rasteriser with `pages` pages, each a 1x1 image whose red value is the page number.
    struct Pages(u32);

    impl Engine for Pages {
        fn extract(&self, _: &[u8], _: &Limits) -> Extracted {
            Extracted::without_text(Status::Empty, "")
        }

        fn page_count(&self, _: &[u8]) -> Result<u32, String> {
            Ok(self.0)
        }

        fn render(&self, _: &[u8], pages: &[u32], _: f32, _: u32, each: &mut dyn FnMut(u32, Result<Bitmap, String>) -> bool) -> Result<(), String> {
            for &n in pages {
                let drawn = if n > self.0 { Err(format!("page {n}: out of range")) } else { Ok(Bitmap { width: 1, height: 1, rgba: vec![n as u8, 0, 0, 255] }) };
                if !each(n, drawn) {
                    break;
                }
            }
            Ok(())
        }
    }

    fn go(raster: &dyn Engine, pages: &[u32], ocr: &dyn OcrEngine, cancel: &AtomicBool) -> (Result<Outcome, String>, Vec<(u32, u32)>) {
        let mut seen = Vec::new();
        let out = run(raster, b"", pages, ocr, "", cancel, &mut |d, t| seen.push((d, t)));
        (out, seen)
    }

    #[test]
    fn the_pages_without_text_are_chosen_inside_the_range() {
        let have: HashSet<u32> = [2, 4].into();
        assert_eq!(select(5, &have, None), [1, 3, 5]);
        assert_eq!(select(5, &have, Some((3, 9))), [3, 5]);
        assert_eq!(select(5, &have, Some((0, 2))), [1]);
        assert!(select(2, &[1, 2].into(), None).is_empty());
    }

    #[test]
    fn the_limits_refuse_a_big_file_nothing_to_do_and_too_many_pages() {
        assert!(check(1024, 10).is_ok());
        assert!(check(1024, 200).is_ok());
        assert!(check(1024, 201).unwrap_err().contains("at most 200 pages"));
        assert!(check(70 << 20, 1).unwrap_err().contains("64 MB"));
        assert!(check(10, 0).unwrap_err().contains("already has text"));
    }

    #[test]
    fn each_page_is_drawn_read_and_reported() {
        let (out, seen) = go(&Pages(3), &[1, 3], &FakeOcr::new(), &AtomicBool::new(false));
        let out = out.unwrap();
        assert_eq!((out.done, out.total, out.cancelled), (2, 2, false));
        assert_eq!(out.record.engine, "fake");
        assert_eq!(out.record.lang, "auto");
        assert_eq!(out.record.pages.keys().copied().collect::<Vec<_>>(), [1, 3]);
        assert_eq!(out.record.pages[&3].text(), "scanned page zebra3");
        assert_eq!(seen, [(0, 2), (1, 2), (2, 2)]);
    }

    #[test]
    fn a_cancel_stops_before_the_next_page_and_keeps_the_pages_done() {
        let cancel = AtomicBool::new(false);
        let mut seen = Vec::new();
        let out = run(&Pages(5), b"", &[1, 2, 3, 4, 5], &FakeOcr::new(), "", &cancel, &mut |d, t| {
            seen.push((d, t));
            if d == 2 {
                cancel.store(true, Ordering::SeqCst);
            }
        })
        .unwrap();
        assert!(out.cancelled);
        assert_eq!((out.done, out.total), (2, 5));
        assert_eq!(out.record.pages.keys().copied().collect::<Vec<_>>(), [1, 2]);
        assert_eq!(seen.last(), Some(&(2, 5)));
    }

    #[test]
    fn a_missing_language_stops_the_job_with_the_message_and_a_bad_page_does_not() {
        let (out, _) = go(&Pages(2), &[1, 2], &FakeOcr { langs: vec![], fail_page: None }, &AtomicBool::new(false));
        assert!(out.unwrap_err().contains("Optical character recognition"));

        let (out, _) = go(&Pages(3), &[1, 2, 3], &FakeOcr { langs: vec!["en-US"], fail_page: Some(2) }, &AtomicBool::new(false));
        let out = out.unwrap();
        assert_eq!(out.record.pages.keys().copied().collect::<Vec<_>>(), [1, 3]);
        assert_eq!(out.failed, ["page 2: page 2 failed"]);
        assert_eq!(out.done, 3);

        let (out, _) = go(&Pages(1), &[1], &FakeOcr { langs: vec!["en-US"], fail_page: Some(1) }, &AtomicBool::new(false));
        assert!(out.unwrap_err().starts_with("No page could be read: page 1"));
        // A page PDFium cannot draw is a failed page too.
        let (out, _) = go(&Pages(1), &[1, 7], &FakeOcr::new(), &AtomicBool::new(false));
        assert_eq!(out.unwrap().failed, ["page 7: page 7: out of range"]);
    }

    #[test]
    fn a_rerun_keeps_the_pages_it_did_not_redo_and_a_new_language_starts_over() {
        let rec = |lang: &str, pages: &[u32]| Record { lang: lang.into(), engine: "fake".into(), pages: pages.iter().map(|n| (*n, crate::ocr::OcrPage { width: 1, height: 1, lines: vec![] })).collect() };
        assert_eq!(merge(Some(rec("en-US", &[1, 2])), rec("en-US", &[2, 3])).pages.keys().copied().collect::<Vec<_>>(), [1, 2, 3]);
        assert_eq!(merge(Some(rec("en-US", &[1, 2])), rec("de-DE", &[3])).pages.keys().copied().collect::<Vec<_>>(), [3]);
        assert_eq!(merge(None, rec("en-US", &[4])).pages.len(), 1);
    }

    #[test]
    fn only_one_job_runs_at_a_time_and_it_can_be_cancelled() {
        static ONE: One = One::new();
        assert!(!ONE.cancel());
        let ticket = ONE.begin("a.pdf").unwrap();
        assert!(ONE.begin("b.pdf").err().unwrap().contains("already running for a.pdf"));
        ONE.progress(3, 10);
        assert_eq!(ONE.current(), Some(("a.pdf".to_string(), 3, 10)));
        assert!(ONE.cancel());
        assert!(ticket.cancel.load(Ordering::SeqCst));
        drop(ticket);
        assert_eq!(ONE.current(), None);
        assert!(ONE.begin("b.pdf").is_ok());
    }
}
