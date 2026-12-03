//! PDF-3 stage A: the text of a PDF for the index, one string per page. PDFium (a library file loaded at runtime, see
//! `scripts/fetch-pdfium.mjs`) reads it. When the library is missing the index still lists the PDF by name and logs why
//! its text was skipped. The reading runs behind `Engine` so the limits, the skip and the retry are tested without the
//! library.
use crate::ocr::Bitmap;
use pdfium_render::prelude::{PdfRenderConfig, Pdfium, PdfiumError};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Pages read per file, text kept per page and per file, and time spent on one file. A file over a limit keeps the pages read so
/// far and is marked `truncated`.
pub const MAX_PAGES: usize = 2000;
pub const MAX_PAGE_TEXT: usize = 64 * 1024;
pub const MAX_TEXT: usize = 2 * 1024 * 1024;
pub const MAX_TIME: Duration = Duration::from_secs(20);

#[derive(Clone, Debug)]
pub struct Limits {
    pub pages: usize,
    pub page_text: usize,
    pub text: usize,
    pub time: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Limits { pages: MAX_PAGES, page_text: MAX_PAGE_TEXT, text: MAX_TEXT, time: MAX_TIME }
    }
}

/// What came of reading one file; stored in `pdf_docs.status`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Status {
    /// Every page was read and at least one has text.
    Ok,
    /// A limit stopped the reading; the pages read are in.
    Truncated,
    /// Every page was read and none has text (a scan: OCR can help).
    Empty,
    /// The file needs a password.
    Encrypted,
    /// The file could not be read, or is over the size limit.
    Error,
    /// PDFium is not available, so no text was read.
    NoEngine,
}

impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Status::Ok => "ok",
            Status::Truncated => "truncated",
            Status::Empty => "empty",
            Status::Encrypted => "encrypted",
            Status::Error => "error",
            Status::NoEngine => "no-engine",
        }
    }
}

#[derive(Debug)]
pub struct Extracted {
    /// Pages in the document.
    pub pages: u32,
    /// Pages whose text was read.
    pub indexed: u32,
    /// `(page number from 1, text)` for each page that has text.
    pub texts: Vec<(u32, String)>,
    pub status: Status,
    /// Why the status is not `ok`, for the log and Settings.
    pub note: String,
}

impl Extracted {
    pub fn without_text(status: Status, note: impl Into<String>) -> Extracted {
        Extracted { pages: 0, indexed: 0, texts: Vec::new(), status, note: note.into() }
    }
}

pub trait Engine: Send + Sync {
    fn extract(&self, bytes: &[u8], limits: &Limits) -> Extracted;

    /// Pages in the document (stage C, for OCR).
    fn page_count(&self, _bytes: &[u8]) -> Result<u32, String> {
        Err("this engine cannot read pages".into())
    }

    /// Draw the pages `pages` (numbered from 1) at `dpi`, no more than `max_side` pixels on the long side, and hand each to
    /// `each`, which answers whether to go on. One document load for all pages. A page that cannot be drawn is handed over as
    /// an error.
    fn render(&self, _bytes: &[u8], _pages: &[u32], _dpi: f32, _max_side: u32, _each: &mut dyn FnMut(u32, Result<Bitmap, String>) -> bool) -> Result<(), String> {
        Err("this engine cannot draw pages".into())
    }

    /// The PDFium library itself, for stage D (redaction), which edits page objects. None for an engine that is not PDFium.
    fn pdfium(&self) -> Option<&Pdfium> {
        None
    }
}

/// The size in pixels to draw a page of `w` by `h` points at `dpi`, scaled down when the long side would pass `max_side`.
pub fn pixel_size(w: f32, h: f32, dpi: f32, max_side: u32) -> (u32, u32) {
    let mut scale = dpi / 72.0;
    let long = w.max(h) * scale;
    if long > max_side as f32 {
        scale *= max_side as f32 / long;
    }
    (((w * scale).round() as u32).max(1), ((h * scale).round() as u32).max(1))
}

/// A page's text with line ends as `\n`, runs of blank space made one, no control characters and no replacement characters.
pub fn normalize(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for line in raw.split(['\n', '\r', '\u{2028}', '\u{2029}', '\u{c}']) {
        let mut words = line.split_whitespace().map(|w| w.chars().filter(|c| !c.is_control() && *c != '\u{FFFD}').collect::<String>()).filter(|w| !w.is_empty()).peekable();
        if words.peek().is_none() {
            continue;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        let mut first = true;
        for word in words {
            if !first {
                out.push(' ');
            }
            first = false;
            out.push_str(&word);
        }
    }
    out
}

fn cut(text: &mut String, max: usize) {
    if text.len() > max {
        let mut at = max;
        while !text.is_char_boundary(at) {
            at -= 1;
        }
        text.truncate(at);
    }
}

/// Read `total` pages through `read` (page index from 0) under `limits`. The time is checked between pages: PDFium cannot be
/// stopped inside one.
pub fn collect(total: usize, limits: &Limits, mut read: impl FnMut(usize) -> Result<String, String>) -> Extracted {
    let start = Instant::now();
    let mut texts = Vec::new();
    let (mut used, mut indexed) = (0usize, 0usize);
    let mut stopped: Option<String> = None;
    let mut failure: Option<String> = None;
    let mut clipped: Option<String> = None;
    for i in 0..total {
        if i >= limits.pages {
            stopped = Some(format!("only the first {} pages are read", limits.pages));
            break;
        }
        if start.elapsed() > limits.time {
            stopped = Some(format!("stopped after {} seconds", limits.time.as_secs()));
            break;
        }
        if used >= limits.text {
            stopped = Some(format!("the text limit of {} bytes was reached", limits.text));
            break;
        }
        match read(i) {
            Ok(raw) => {
                indexed += 1;
                let mut text = normalize(&raw);
                let room = limits.page_text.min(limits.text - used);
                if text.len() > room {
                    clipped.get_or_insert(format!("the text of page {} was cut at {room} bytes", i + 1));
                }
                cut(&mut text, room);
                if !text.is_empty() {
                    used += text.len();
                    texts.push((i as u32 + 1, text));
                }
            }
            Err(e) => {
                failure.get_or_insert(e);
            }
        }
    }
    let (status, note) = match (stopped.or(clipped), texts.is_empty(), failure) {
        (Some(why), _, _) => (Status::Truncated, why),
        (None, true, Some(why)) => (Status::Error, why),
        (None, true, None) => (Status::Empty, "no page has text".to_string()),
        // Some pages could not be read: the text of the others is in, and the note says what went wrong.
        (None, false, Some(why)) => (Status::Ok, format!("some pages could not be read: {why}")),
        (None, false, None) => (Status::Ok, String::new()),
    };
    Extracted { pages: total as u32, indexed: indexed as u32, texts, status, note }
}

// ---- PDFium -------------------------------------------------------------------------------------------------------------

struct PdfiumEngine {
    pdfium: Pdfium,
}

impl Engine for PdfiumEngine {
    fn extract(&self, bytes: &[u8], limits: &Limits) -> Extracted {
        let doc = match self.pdfium.load_pdf_from_byte_slice(bytes, None) {
            Ok(doc) => doc,
            Err(e) => {
                let why = format!("{e:?}");
                return if why.contains("Password") { Extracted::without_text(Status::Encrypted, "needs a password") } else { Extracted::without_text(Status::Error, why) };
            }
        };
        let pages = doc.pages();
        collect(pages.len() as usize, limits, |i| {
            let page = pages.get(i as i32).map_err(|e: PdfiumError| format!("page {}: {e:?}", i + 1))?;
            let text = page.text().map_err(|e| format!("page {}: {e:?}", i + 1))?;
            // `all()` asks for the rectangle (0, 0, width, height), which misses a rotated page and a MediaBox that does not start at 0.
            Ok(text.chars().iter().filter_map(|c| c.unicode_char()).collect())
        })
    }

    fn pdfium(&self) -> Option<&Pdfium> {
        Some(&self.pdfium)
    }

    fn page_count(&self, bytes: &[u8]) -> Result<u32, String> {
        let doc = self.pdfium.load_pdf_from_byte_slice(bytes, None).map_err(|e| format!("{e:?}"))?;
        Ok(doc.pages().len() as u32)
    }

    fn render(&self, bytes: &[u8], pages: &[u32], dpi: f32, max_side: u32, each: &mut dyn FnMut(u32, Result<Bitmap, String>) -> bool) -> Result<(), String> {
        let doc = self.pdfium.load_pdf_from_byte_slice(bytes, None).map_err(|e| format!("{e:?}"))?;
        let all = doc.pages();
        for &n in pages {
            let drawn = (|| {
                let page = all.get(n as i32 - 1).map_err(|e: PdfiumError| format!("page {n}: {e:?}"))?;
                let (w, h) = pixel_size(page.width().value, page.height().value, dpi, max_side);
                let bitmap = page.render_with_config(&PdfRenderConfig::new().set_target_size(w as i32, h as i32)).map_err(|e| format!("page {n}: {e:?}"))?;
                Ok(Bitmap { width: bitmap.width() as u32, height: bitmap.height() as u32, rgba: bitmap.as_rgba_bytes() })
            })();
            if !each(n, drawn) {
                break;
            }
        }
        Ok(())
    }
}

fn library_name() -> std::ffi::OsString {
    Pdfium::pdfium_platform_library_name()
}

/// Where the library may be, in the order it is tried: `HIVEMIND_PDFIUM` (a file or a folder), the `pdfium` folder next to the
/// executable and the executable's own folder (an installed build), then in a debug build `src-tauri/resources/pdfium`.
fn candidates() -> Vec<PathBuf> {
    let var = std::env::var_os("HIVEMIND_PDFIUM").filter(|v| !v.is_empty()).map(PathBuf::from);
    let exe_dir = std::env::current_exe().ok().and_then(|exe| exe.parent().map(PathBuf::from));
    let dev = cfg!(debug_assertions).then(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources").join("pdfium"));
    candidates_in(var, exe_dir, dev, &library_name())
}

/// `candidates` for given places. The bundle puts its resource folder `pdfium` where Tauri puts resources: next to the executable
/// on Windows, in `Contents/Resources` of the app on macOS (the executable is in `Contents/MacOS`), and in `/usr/lib/Hivemind`
/// for a Linux package (the executable is in `/usr/bin`).
fn candidates_in(var: Option<PathBuf>, exe_dir: Option<PathBuf>, dev: Option<PathBuf>, library: &std::ffi::OsStr) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(path) = var {
        out.push(if path.is_dir() { path.join(library) } else { path });
    }
    if let Some(dir) = exe_dir {
        out.push(dir.join("pdfium").join(library));
        out.push(dir.join(library));
        out.push(dir.join("..").join("Resources").join("pdfium").join(library));
        out.push(dir.join("..").join("lib").join("Hivemind").join("pdfium").join(library));
    }
    if let Some(dir) = dev {
        out.push(dir.join(library));
    }
    out
}

fn load() -> Result<Box<dyn Engine>, String> {
    let tried = candidates();
    let path = tried.iter().find(|p| p.is_file()).ok_or_else(|| format!("no PDFium library found (run `node scripts/fetch-pdfium.mjs`); looked in {}", tried.iter().map(|p| p.display().to_string()).collect::<Vec<_>>().join(", ")))?;
    let bindings = Pdfium::bind_to_library(path).map_err(|e| format!("{} could not be loaded: {e:?}", path.display()))?;
    Ok(Box::new(PdfiumEngine { pdfium: Pdfium::new(bindings) }))
}

/// The engine, loaded on first use, or why there is none. The reason is logged once.
pub fn engine() -> Result<&'static dyn Engine, &'static str> {
    static SLOT: Mutex<Slot> = Mutex::new(Slot { engine: None, failed: None });
    let mut slot = SLOT.lock().unwrap_or_else(|e| e.into_inner());
    resolve(&mut slot, Instant::now(), RETRY_EVERY, || {
        let loaded = load();
        match &loaded {
            Ok(_) => log::info!("PDFium loaded: PDF text is indexed"),
            Err(why) => log::info!("PDF text is not indexed: {why}"),
        }
        loaded
    })
}

/// A failed load is tried again on a later indexing pass, but not more often than this.
const RETRY_EVERY: Duration = Duration::from_secs(60);

/// A load that worked is kept for the life of the process; one that failed is kept as its reason and the time it was tried.
pub struct Slot {
    engine: Option<&'static dyn Engine>,
    failed: Option<(Instant, &'static str)>,
}

fn resolve(slot: &mut Slot, now: Instant, every: Duration, load: impl FnOnce() -> Result<Box<dyn Engine>, String>) -> Result<&'static dyn Engine, &'static str> {
    if let Some(engine) = slot.engine {
        return Ok(engine);
    }
    if let Some((at, why)) = slot.failed
        && now.saturating_duration_since(at) < every
    {
        return Err(why);
    }
    match load() {
        Ok(engine) => {
            let engine: &'static dyn Engine = Box::leak(engine);
            slot.engine = Some(engine);
            slot.failed = None;
            Ok(engine)
        }
        Err(why) => {
            // The same reason again keeps the string already kept, so a library that stays missing leaks nothing more.
            let why: &'static str = match slot.failed {
                Some((_, old)) if old == why => old,
                _ => Box::leak(why.into_boxed_str()),
            };
            slot.failed = Some((now, why));
            Err(why)
        }
    }
}

/// What to keep of a PDF of `size` bytes whose content is `bytes` (empty for a file over the size limit).
pub fn read(engine: Result<&dyn Engine, &str>, bytes: &[u8], size: u64, over_limit: bool) -> Extracted {
    if over_limit {
        return Extracted::without_text(Status::Error, format!("{size} bytes is over the 64 MB limit"));
    }
    match engine {
        Ok(engine) => engine.extract(bytes, &Limits::default()),
        Err(why) => Extracted::without_text(Status::NoEngine, why),
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// An engine that reads no PDF: the file's bytes are its pages, split at `\u{c}`.
    pub struct Fake;

    impl Engine for Fake {
        fn extract(&self, bytes: &[u8], limits: &Limits) -> Extracted {
            let text = String::from_utf8_lossy(bytes).into_owned();
            let pages: Vec<&str> = text.split('\u{c}').collect();
            collect(pages.len(), limits, |i| Ok(pages[i].to_string()))
        }
    }

    #[test]
    fn page_text_is_cleaned() {
        assert_eq!(normalize("  Hello \t world \r\n\r\n\u{FFFD}next\u{0}  line \u{c} end"), "Hello world\nnext line\nend");
        assert_eq!(normalize(" \n \r\n"), "");
    }

    #[test]
    fn pages_are_numbered_from_one_and_pages_without_text_are_skipped() {
        let got = collect(4, &Limits::default(), |i| Ok(["one", "", "  ", "four"][i].to_string()));
        assert_eq!((got.status, got.pages, got.indexed), (Status::Ok, 4, 4));
        assert_eq!(got.texts, [(1, "one".to_string()), (4, "four".to_string())]);
        let none = collect(2, &Limits::default(), |_| Ok(String::new()));
        assert_eq!((none.status, none.texts.len()), (Status::Empty, 0));
        let bad = collect(2, &Limits::default(), |i| Err(format!("bad {i}")));
        assert_eq!((bad.status, bad.note.as_str()), (Status::Error, "bad 0"));
        let some = collect(2, &Limits::default(), |i| if i == 0 { Err("bad".into()) } else { Ok("fine".into()) });
        assert_eq!((some.status, some.texts.len()), (Status::Ok, 1));
    }

    #[test]
    fn the_page_count_the_page_text_and_the_total_text_are_limited() {
        let limits = Limits { pages: 3, ..Limits::default() };
        let got = collect(10, &limits, |_| Ok("word".into()));
        assert_eq!((got.status, got.pages, got.indexed, got.texts.len()), (Status::Truncated, 10, 3, 3));
        assert!(got.note.contains("first 3 pages"));

        let limits = Limits { page_text: 5, ..Limits::default() };
        let got = collect(1, &limits, |_| Ok("é".repeat(10)));
        assert_eq!(got.texts[0].1, "éé", "cut inside a character moves back to its start");

        let limits = Limits { text: 10, ..Limits::default() };
        let got = collect(5, &limits, |_| Ok("abcdef".into()));
        assert_eq!(got.status, Status::Truncated);
        assert_eq!(got.texts.iter().map(|(_, t)| t.len()).sum::<usize>(), 10);
    }

    #[test]
    fn a_file_that_takes_too_long_keeps_the_pages_read() {
        let limits = Limits { time: Duration::from_millis(30), ..Limits::default() };
        let got = collect(100, &limits, |_| {
            std::thread::sleep(Duration::from_millis(12));
            Ok("text".into())
        });
        assert_eq!(got.status, Status::Truncated);
        assert!(got.indexed >= 1 && got.indexed < 100, "{}", got.indexed);
        assert_eq!(got.texts.len(), got.indexed as usize);
    }

    #[test]
    fn a_missing_engine_and_a_big_file_give_no_text_and_say_why() {
        let none = read(Err("no library"), b"x", 1, false);
        assert_eq!((none.status, none.note.as_str()), (Status::NoEngine, "no library"));
        let big = read(Ok(&Fake), b"", 70 << 20, true);
        assert_eq!(big.status, Status::Error);
        assert!(big.note.contains("64 MB"));
        assert_eq!(read(Ok(&Fake), b"a\x0cb", 3, false).texts.len(), 2);
    }

    #[test]
    fn a_page_cut_by_a_limit_is_truncated_and_a_failed_page_is_not_counted() {
        let page_limit = Limits { page_text: 5, ..Limits::default() };
        let got = collect(1, &page_limit, |_| Ok("abcdefghij".into()));
        assert_eq!((got.status, got.texts[0].1.as_str()), (Status::Truncated, "abcde"));
        assert!(got.note.contains("page 1"), "{}", got.note);
        let file_limit = Limits { text: 8, ..Limits::default() };
        let got = collect(1, &file_limit, |_| Ok("abcdefghij".into()));
        assert_eq!(got.status, Status::Truncated);
        // A page that fits exactly is not a cut.
        assert_eq!(collect(1, &page_limit, |_| Ok("abcde".into())).status, Status::Ok);

        let got = collect(3, &Limits::default(), |i| if i == 1 { Err("page 2: broken".into()) } else { Ok("fine".into()) });
        assert_eq!((got.status, got.pages, got.indexed, got.texts.len()), (Status::Ok, 3, 2, 2));
        assert!(got.note.contains("page 2: broken"), "{}", got.note);
    }

    #[test]
    fn the_library_is_looked_for_in_the_installed_places_before_the_source_tree() {
        use std::ffi::OsStr;
        let lib = OsStr::new("pdfium.dll");
        let got = candidates_in(Some(PathBuf::from("/no/such/file.dll")), Some(PathBuf::from("/app")), Some(PathBuf::from("/src/resources/pdfium")), lib);
        let at = |p: &str| got.iter().position(|c| c == &PathBuf::from(p)).unwrap_or_else(|| panic!("{p} is not a candidate: {got:?}"));
        assert_eq!(at("/no/such/file.dll"), 0, "HIVEMIND_PDFIUM first");
        assert!(at("/app/pdfium/pdfium.dll") < at("/app/pdfium.dll"), "the installed folder, then the executable's own");
        assert!(got.contains(&PathBuf::from("/app/../Resources/pdfium/pdfium.dll")), "macOS bundle");
        assert!(got.contains(&PathBuf::from("/app/../lib/Hivemind/pdfium/pdfium.dll")), "Linux package");
        assert_eq!(got.last(), Some(&PathBuf::from("/src/resources/pdfium/pdfium.dll")), "the source tree last");
        assert!(candidates_in(None, None, None, lib).is_empty());
    }

    struct Nothing;
    impl Engine for Nothing {
        fn extract(&self, _: &[u8], _: &Limits) -> Extracted {
            Extracted::without_text(Status::Empty, "")
        }
    }

    #[test]
    fn a_failed_load_is_tried_again_after_the_wait_and_a_good_one_is_kept() {
        let mut slot = Slot { engine: None, failed: None };
        let every = Duration::from_secs(60);
        let t0 = Instant::now();
        let mut calls = 0;
        assert_eq!(resolve(&mut slot, t0, every, || { calls += 1; Err("missing".into()) }).err(), Some("missing"));
        // Within the wait the loader is not called.
        assert_eq!(resolve(&mut slot, t0 + Duration::from_secs(10), every, || { calls += 1; Ok(Box::new(Nothing)) }).err(), Some("missing"));
        assert_eq!(calls, 1);
        // After it, a success is returned and kept.
        assert!(resolve(&mut slot, t0 + Duration::from_secs(61), every, || { calls += 1; Ok(Box::new(Nothing)) }).is_ok());
        assert!(resolve(&mut slot, t0 + Duration::from_secs(62), every, || { calls += 1; Err("never".into()) }).is_ok());
        assert_eq!(calls, 2);
    }

    /// A small valid PDF with one line of Helvetica text per page (`None` leaves a page empty).
    pub fn text_pdf(pages: &[Option<&str>]) -> Vec<u8> {
        text_pdf_with(pages, "[0 0 300 200]", "", "20 100")
    }

    /// As `text_pdf`, with the page's MediaBox, extra page entries (such as `/Rotate 90`) and where the text starts.
    fn text_pdf_with(pages: &[Option<&str>], media_box: &str, extra: &str, at: &str) -> Vec<u8> {
        let n = pages.len();
        // Objects: 1 catalog, 2 page tree, 3 font, then a page and a content stream for each page.
        let mut objects: Vec<String> = vec![
            "<< /Type /Catalog /Pages 2 0 R >>".into(),
            format!("<< /Type /Pages /Kids [{}] /Count {n} >>", (0..n).map(|i| format!("{} 0 R", 4 + 2 * i)).collect::<Vec<_>>().join(" ")),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".into(),
        ];
        for (i, text) in pages.iter().enumerate() {
            objects.push(format!("<< /Type /Page /Parent 2 0 R /MediaBox {media_box} {extra} /Resources << /Font << /F1 3 0 R >> >> /Contents {} 0 R >>", 5 + 2 * i));
            let stream = text.map(|t| format!("BT /F1 18 Tf {at} Td ({t}) Tj ET")).unwrap_or_default();
            objects.push(format!("<< /Length {} >>\nstream\n{stream}\nendstream", stream.len() + 1));
        }
        let mut out = b"%PDF-1.4\n".to_vec();
        let mut offsets = Vec::new();
        for (i, body) in objects.iter().enumerate() {
            offsets.push(out.len());
            out.extend(format!("{} 0 obj\n{body}\nendobj\n", i + 1).bytes());
        }
        let xref = out.len();
        out.extend(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).bytes());
        for offset in offsets {
            out.extend(format!("{offset:010} 00000 n \n").bytes());
        }
        out.extend(format!("trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n", objects.len() + 1).bytes());
        out
    }

    /// The real PDFium on generated files and the repository's fixtures; skipped when the library was not fetched.
    #[test]
    fn pdfium_reads_text_pages_when_the_library_is_present() {
        let Ok(engine) = engine() else {
            eprintln!("skipped: PDFium is not fetched (node scripts/fetch-pdfium.mjs)");
            return;
        };
        let got = engine.extract(&text_pdf(&[Some("Quarterly budget review"), None, Some("Appendix zebra")]), &Limits::default());
        assert_eq!((got.status, got.pages, got.indexed), (Status::Ok, 3, 3), "{got:?}");
        assert_eq!(got.texts, [(1, "Quarterly budget review".to_string()), (3, "Appendix zebra".to_string())]);
        let scan = engine.extract(&text_pdf(&[None, None]), &Limits::default());
        assert_eq!(scan.status, Status::Empty);
        let capped = engine.extract(&text_pdf(&[Some("one"), Some("two"), Some("three")]), &Limits { pages: 2, ..Limits::default() });
        assert_eq!((capped.status, capped.texts.len()), (Status::Truncated, 2));
        // A rotated page and a MediaBox that does not start at the origin keep their text.
        let rotated = engine.extract(&text_pdf_with(&[Some("Rotated words")], "[0 0 300 200]", "/Rotate 90", "250 150"), &Limits::default());
        assert_eq!(rotated.texts, [(1, "Rotated words".to_string())], "{rotated:?}");
        let offset = engine.extract(&text_pdf_with(&[Some("Offset words")], "[100 100 400 300]", "", "250 250"), &Limits::default());
        assert_eq!(offset.texts, [(1, "Offset words".to_string())], "{offset:?}");
        // The annotation fixtures have no text layer: read, not an error.
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/features/pdf/fixtures");
        for name in ["highlight-classic.pdf", "highlight-xrefstream.pdf", "edited-and-deleted.pdf", "ink-note-freetext.pdf"] {
            let got = engine.extract(&std::fs::read(dir.join(name)).unwrap(), &Limits::default());
            assert!(got.pages >= 1 && got.status != Status::Error, "{name}: {got:?}");
        }
        let garbage = engine.extract(b"%PDF-1.4 not really", &Limits::default());
        assert_eq!(garbage.status, Status::Error);
    }
}
