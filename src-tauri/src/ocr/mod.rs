//! PDF-3 stage C: text recognition for scanned PDFs. `OcrEngine` is the system's recogniser (Windows.Media.Ocr here; Apple
//! Vision is stage G). A page is rasterised by PDFium (`pdftext::Engine::render`), recognised, and the result is kept in the
//! app's data folder by the hash of the PDF (`store`); the index reads it as pages with `source = 'ocr'`. Nothing here runs
//! unless the user asks (`commands`), and nothing is written into the PDF.
pub mod commands;
pub mod job;
pub mod store;
#[cfg(windows)]
mod win;

use serde::{Deserialize, Serialize};
use std::fmt;

/// A page image as PDFium rendered it: `width * height` pixels of RGBA, rows without padding.
#[derive(Clone, Debug, PartialEq)]
pub struct Bitmap {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

/// An OCR language: a BCP 47 tag (`en-US`) and the name to show.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Lang {
    pub tag: String,
    pub name: String,
}

/// A recognised word and its box in pixels of the rendered page image (origin top left).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct OcrWord {
    pub text: String,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct OcrLine {
    pub text: String,
    pub words: Vec<OcrWord>,
}

/// What was read from one page. `width` and `height` are the size of the image the boxes are in.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct OcrPage {
    pub width: u32,
    pub height: u32,
    pub lines: Vec<OcrLine>,
}

impl OcrPage {
    /// The page's text as the index keeps it: one line per recognised line.
    pub fn text(&self) -> String {
        crate::notes_index::pdftext::normalize(&self.lines.iter().map(|l| l.text.as_str()).collect::<Vec<_>>().join("\n"))
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum OcrError {
    /// This platform has no OCR engine yet (only the `Unsupported` engine says so, and it is used off Windows).
    #[cfg_attr(windows, allow(dead_code))]
    Unsupported(String),
    /// No OCR language is installed (empty tag), or the one asked for is not (the tag).
    NoLanguage(String),
    /// The engine failed on a page.
    Failed(String),
}

impl fmt::Display for OcrError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            OcrError::Unsupported(why) | OcrError::Failed(why) => f.write_str(why),
            OcrError::NoLanguage(tag) => f.write_str(&no_language_message(tag)),
        }
    }
}

/// The message for a missing OCR language, naming the Windows setting that installs one.
pub fn no_language_message(tag: &str) -> String {
    let which = if tag.is_empty() { "No text recognition language is installed for your Windows languages.".to_string() } else { format!("Text recognition is not installed for the language {tag}.") };
    format!("{which} In Windows, open Settings, Time & language, Language & region, choose a language, Language options, and install its \"Optical character recognition\" feature.")
}

pub trait OcrEngine: Send + Sync {
    /// Which engine this is, kept in the stored result (`windows`, later `vision`).
    fn name(&self) -> &'static str;
    /// The languages the engine can read now.
    fn languages(&self) -> Vec<Lang>;
    /// Read the text of one page image. An empty `lang` means the user's own languages.
    fn recognize(&self, image: &Bitmap, lang: &str) -> Result<OcrPage, OcrError>;
}

/// The engine this platform has. Apple Vision is stage G; Linux has none.
pub fn system() -> Box<dyn OcrEngine> {
    #[cfg(windows)]
    {
        Box::new(win::WindowsOcr)
    }
    #[cfg(not(windows))]
    {
        Box::new(Unsupported)
    }
}

/// An engine that reads nothing and says why.
#[cfg_attr(windows, allow(dead_code))]
pub struct Unsupported;

impl OcrEngine for Unsupported {
    fn name(&self) -> &'static str {
        "none"
    }

    fn languages(&self) -> Vec<Lang> {
        Vec::new()
    }

    fn recognize(&self, _: &Bitmap, _: &str) -> Result<OcrPage, OcrError> {
        Err(OcrError::Unsupported("Text recognition is not available on this platform yet.".into()))
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// An engine that reads no image: the page text is `page <n>` where `n` comes from the first pixel's red value, so a test
    /// can tell the pages apart. Words are laid out left to right.
    pub struct FakeOcr {
        pub langs: Vec<&'static str>,
        pub fail_page: Option<u8>,
    }

    impl FakeOcr {
        pub fn new() -> FakeOcr {
            FakeOcr { langs: vec!["en-US"], fail_page: None }
        }
    }

    impl OcrEngine for FakeOcr {
        fn name(&self) -> &'static str {
            "fake"
        }

        fn languages(&self) -> Vec<Lang> {
            self.langs.iter().map(|t| Lang { tag: t.to_string(), name: t.to_string() }).collect()
        }

        fn recognize(&self, image: &Bitmap, lang: &str) -> Result<OcrPage, OcrError> {
            if self.langs.is_empty() || (!lang.is_empty() && !self.langs.contains(&lang)) {
                return Err(OcrError::NoLanguage(lang.to_string()));
            }
            let n = image.rgba[0];
            if self.fail_page == Some(n) {
                return Err(OcrError::Failed(format!("page {n} failed")));
            }
            let words: Vec<OcrWord> = ["scanned", "page", "word"].iter().enumerate().map(|(i, t)| OcrWord { text: if i == 2 { format!("zebra{n}") } else { t.to_string() }, x: 10.0 + 60.0 * i as f32, y: 10.0, w: 50.0, h: 12.0 }).collect();
            let text = words.iter().map(|w| w.text.as_str()).collect::<Vec<_>>().join(" ");
            Ok(OcrPage { width: image.width, height: image.height, lines: vec![OcrLine { text, words }] })
        }
    }

    /// A PDF whose pages are pictures of text and nothing else (no text layer): each line is typed on a page by `text_pdf`,
    /// drawn by PDFium at 300 dpi, and embedded as a Flate-compressed gray image. None when PDFium is not fetched.
    pub fn scanned_pdf(lines: &[&str]) -> Option<Vec<u8>> {
        use std::io::Write;
        let engine = crate::notes_index::pdftext::engine().ok()?;
        let source = crate::notes_index::pdftext::tests::text_pdf(&lines.iter().map(|l| Some(*l)).collect::<Vec<_>>());
        let pages: Vec<u32> = (1..=lines.len() as u32).collect();
        let mut images = Vec::new();
        engine.render(&source, &pages, 300.0, 3000, &mut |_, drawn| {
            images.push(drawn.unwrap());
            true
        })
        .ok()?;
        let n = images.len();
        let mut objects: Vec<Vec<u8>> = vec![
            b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
            format!("<< /Type /Pages /Kids [{}] /Count {n} >>", (0..n).map(|i| format!("{} 0 R", 3 + 3 * i)).collect::<Vec<_>>().join(" ")).into_bytes(),
        ];
        for (i, image) in images.iter().enumerate() {
            objects.push(format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /XObject << /Im0 {} 0 R >> >> /Contents {} 0 R >>", 5 + 3 * i, 4 + 3 * i).into_bytes());
            let draw = b"q 300 0 0 200 0 0 cm /Im0 Do Q";
            objects.push([format!("<< /Length {} >>\nstream\n", draw.len()).as_bytes(), draw, b"\nendstream"].concat());
            let gray: Vec<u8> = image.rgba.chunks_exact(4).map(|px| px[0]).collect();
            let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
            z.write_all(&gray).unwrap();
            let z = z.finish().unwrap();
            objects.push([format!("<< /Type /XObject /Subtype /Image /Width {} /Height {} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length {} >>\nstream\n", image.width, image.height, z.len()).as_bytes(), &z, b"\nendstream"].concat());
        }
        let mut out = b"%PDF-1.4\n".to_vec();
        let mut offsets = Vec::new();
        for (i, body) in objects.iter().enumerate() {
            offsets.push(out.len());
            out.extend(format!("{} 0 obj\n", i + 1).bytes());
            out.extend(body);
            out.extend(b"\nendobj\n");
        }
        let xref = out.len();
        out.extend(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).bytes());
        for offset in offsets {
            out.extend(format!("{offset:010} 00000 n \n").bytes());
        }
        out.extend(format!("trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n", objects.len() + 1).bytes());
        Some(out)
    }

    #[test]
    fn pages_are_drawn_at_300_dpi_and_capped_on_the_long_side() {
        use crate::notes_index::pdftext::pixel_size;
        assert_eq!(pixel_size(300.0, 200.0, 300.0, 3000), (1250, 833), "a small page at 300 dpi");
        assert_eq!(pixel_size(612.0, 792.0, 300.0, 3000), (2318, 3000), "letter would be 3300 pixels high at 300 dpi: capped");
        assert_eq!(pixel_size(1224.0, 1584.0, 300.0, 3000), (2318, 3000), "a bigger page is capped the same way");
        assert_eq!(pixel_size(0.1, 0.1, 300.0, 3000), (1, 1));
    }

    #[test]
    fn the_scanned_fixture_has_no_text_layer_and_draws_as_a_page_of_pixels() {
        use crate::notes_index::pdftext::{engine, Limits, Status};
        let Some(pdf) = scanned_pdf(&["Quarterly budget review", "Appendix zebra"]) else {
            eprintln!("skipped: PDFium is not fetched (node scripts/fetch-pdfium.mjs)");
            return;
        };
        assert!(pdf.len() < 200_000, "the fixture stays small: {} bytes", pdf.len());
        let engine = engine().unwrap();
        let got = engine.extract(&pdf, &Limits::default());
        assert_eq!((got.status, got.pages), (Status::Empty, 2), "{got:?}");
        assert_eq!(engine.page_count(&pdf), Ok(2));
        let mut sizes = Vec::new();
        let mut dark = 0usize;
        engine.render(&pdf, &[2], 300.0, 3000, &mut |n, drawn| {
            let b = drawn.unwrap();
            sizes.push((n, b.width, b.height));
            dark = b.rgba.chunks_exact(4).filter(|px| px[0] < 100).count();
            true
        })
        .unwrap();
        assert_eq!(sizes, [(2, 1250, 833)]);
        assert!(dark > 500, "the page has ink on it: {dark}");
    }

    /// The real Windows engine on a generated scan: skipped when PDFium is not fetched or no OCR language is installed.
    #[cfg(windows)]
    #[test]
    fn windows_ocr_reads_the_words_of_a_generated_scanned_page() {
        use crate::notes_index::pdftext::engine;
        let Some(pdf) = scanned_pdf(&["Quarterly budget review", "Appendix zebra"]) else {
            eprintln!("skipped: PDFium is not fetched (node scripts/fetch-pdfium.mjs)");
            return;
        };
        let ocr = system();
        if ocr.languages().is_empty() {
            eprintln!("skipped: no Windows OCR language is installed");
            return;
        }
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let out = super::job::run(engine().unwrap(), &pdf, &[1, 2], &*ocr, "", &cancel, &mut |_, _| {}).unwrap();
        let first = out.record.pages[&1].text().to_lowercase();
        let second = out.record.pages[&2].text().to_lowercase();
        eprintln!("Windows OCR read: {first:?} and {second:?}");
        assert!(first.contains("quarterly") && first.contains("budget") && first.contains("review"), "{first}");
        assert!(second.contains("appendix") && second.contains("zebra"), "{second}");
        let words = &out.record.pages[&1].lines[0].words;
        assert!(words.len() >= 3 && words.iter().all(|w| w.w > 0.0 && w.h > 0.0 && w.x >= 0.0), "{words:?}");
        assert_eq!((out.record.engine.as_str(), out.done, out.total), ("windows", 2, 2));
        // A language that is not installed says so.
        let image = Bitmap { width: 10, height: 10, rgba: vec![255; 400] };
        assert_eq!(ocr.recognize(&image, "xx-NOPE").unwrap_err(), OcrError::NoLanguage("xx-NOPE".into()));
    }

    #[test]
    fn a_fake_engine_reads_a_page_into_lines_of_words_with_boxes() {
        let engine = FakeOcr::new();
        let image = Bitmap { width: 4, height: 2, rgba: vec![7; 4 * 2 * 4] };
        let page = engine.recognize(&image, "").unwrap();
        assert_eq!((page.width, page.height), (4, 2));
        assert_eq!(page.text(), "scanned page zebra7");
        assert_eq!(page.lines[0].words[1], OcrWord { text: "page".into(), x: 70.0, y: 10.0, w: 50.0, h: 12.0 });
        assert_eq!(engine.languages(), [Lang { tag: "en-US".into(), name: "en-US".into() }]);
    }

    #[test]
    fn a_missing_language_says_which_and_names_the_windows_setting() {
        let none = FakeOcr { langs: vec![], fail_page: None };
        let image = Bitmap { width: 1, height: 1, rgba: vec![0; 4] };
        let err = none.recognize(&image, "").unwrap_err();
        assert!(err.to_string().starts_with("No text recognition language is installed for your Windows languages."), "{err}");
        assert!(err.to_string().contains("Settings, Time & language, Language & region"), "{err}");
        assert!(err.to_string().contains("Optical character recognition"), "{err}");
        let other = FakeOcr::new().recognize(&image, "de-DE").unwrap_err();
        assert!(other.to_string().starts_with("Text recognition is not installed for the language de-DE."), "{other}");
    }

    #[test]
    fn an_unsupported_platform_reports_it() {
        let image = Bitmap { width: 1, height: 1, rgba: vec![0; 4] };
        let err = Unsupported.recognize(&image, "").unwrap_err();
        assert_eq!(err, OcrError::Unsupported("Text recognition is not available on this platform yet.".into()));
        assert!(Unsupported.languages().is_empty());
    }
}
