//! PDF-3 stage D: true redaction. The marked areas are removed from the file, not covered: PDFium cuts the text, the image pixels and
//! the vector paths under the marks (`edit`), `lopdf` then drops annotations, form fields, signatures and (on request) metadata,
//! prunes everything the page no longer uses and writes the file out in full (`clean`), and the result is checked before anyone is
//! told it worked (`verify`): no character under a mark, none of the removed words in any decoded stream or string of the file,
//! the marked area black, and the rest of the page unchanged. The design is in `docs/notes-studio/pdf-3-native-engine.md`.
pub mod clean;
pub mod commands;
pub mod edit;
pub mod scan;
pub mod verify;

#[cfg(test)]
mod fixtures;
#[cfg(test)]
mod tests;

use crate::notes_index::pdftext::Engine;
use serde::{Deserialize, Serialize};

/// An area to remove: `rect` is `[x1, y1, x2, y2]` in the page's default user space (points, origin at the lower left, as PDFium and
/// annotations use), `page` counts from 1.
#[derive(Deserialize, Clone, Debug)]
pub struct Mark {
    pub page: u32,
    pub rect: [f64; 4],
}

/// A rectangle in user space with `l <= r` and `b <= t`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rect {
    pub l: f32,
    pub b: f32,
    pub r: f32,
    pub t: f32,
}

impl Rect {
    pub fn new(x1: f32, y1: f32, x2: f32, y2: f32) -> Rect {
        Rect { l: x1.min(x2), b: y1.min(y2), r: x1.max(x2), t: y1.max(y2) }
    }

    /// The two rectangles share area. A zero-width or zero-height box (a space) counts when it lies strictly inside `other`.
    pub fn hits(&self, other: &Rect) -> bool {
        let across = |a0: f32, a1: f32, b0: f32, b1: f32| if a0 == a1 { a0 > b0 && a0 < b1 } else { a0 < b1 && a1 > b0 };
        across(self.l, self.r, other.l, other.r) && across(self.b, self.t, other.b, other.t)
    }

    /// `self` lies wholly within `other`.
    pub fn inside(&self, other: &Rect) -> bool {
        self.l >= other.l && self.r <= other.r && self.b >= other.b && self.t <= other.t
    }

}

impl Mark {
    pub fn area(&self) -> Rect {
        Rect::new(self.rect[0] as f32, self.rect[1] as f32, self.rect[2] as f32, self.rect[3] as f32)
    }
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Options {
    /// Clear document info, XMP metadata and page thumbnails (on by default).
    pub strip_metadata: bool,
    /// The user accepted that applying removes the file's digital signatures. Required when the file is signed.
    pub accept_signatures: bool,
}

impl Default for Options {
    fn default() -> Self {
        Options { strip_metadata: true, accept_signatures: false }
    }
}

/// What was done, for the message the user reads.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub pages: u32,
    pub marks: u32,
    pub chars_removed: u32,
    pub text_objects_cut: u32,
    pub images_edited: u32,
    pub objects_removed: u32,
    pub annotations_removed: u32,
    pub fields_cleared: u32,
    pub signatures_removed: u32,
    pub metadata_stripped: bool,
    /// Things the user should know that are not failures (a path deleted whole, text the font could not write back).
    pub warnings: Vec<String>,
    /// The checks that passed on the written file.
    pub checks: Vec<String>,
}

#[derive(Debug)]
pub enum Error {
    /// PDFium is not available.
    NoEngine(String),
    /// A certifying signature (DocMDP 1 or 2) forbids every change.
    Certified(u8),
    /// The file is signed and the user has not accepted that the signatures go.
    NeedsSignatureConsent,
    Encrypted,
    /// The request or the file is not usable.
    Bad(String),
    /// A step failed.
    Failed(String),
    /// The output was built and the checks found what should be gone.
    Verification(Vec<String>),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::NoEngine(why) => write!(f, "Redaction needs the PDF engine, which is not available: {why}"),
            Error::Certified(p) => write!(f, "This PDF is certified so that no changes are allowed (DocMDP level {p}). Redaction would break the certification, so it is refused."),
            Error::NeedsSignatureConsent => write!(f, "This PDF is digitally signed. Redaction removes the signatures; confirm that first."),
            Error::Encrypted => write!(f, "This PDF needs a password, so it cannot be redacted."),
            Error::Bad(why) | Error::Failed(why) => write!(f, "{why}"),
            Error::Verification(problems) => write!(f, "Redaction was stopped and nothing was saved, because the result did not pass the checks: {}", problems.join("; ")),
        }
    }
}

/// What the checks need again when the written file is read back.
pub struct Context {
    pub by_page: std::collections::BTreeMap<u32, Vec<Rect>>,
    pub needles: Vec<String>,
    pub affected: Vec<(u32, Rect)>,
}

pub struct Redacted {
    pub bytes: Vec<u8>,
    pub report: Report,
    pub context: Context,
}

/// Check the file as written (`written` is what was read back from disk) against `original`, as `redact` checked the bytes in memory.
pub fn recheck(engine: &dyn Engine, original: &[u8], written: &[u8], context: &Context) -> Result<(), Vec<String>> {
    let pdfium = engine.pdfium().ok_or_else(|| vec!["the PDF engine is not available".to_string()])?;
    verify::run(pdfium, original, written, &context.affected, &context.by_page, &context.needles).map(|_| ())
}

/// The marks grouped by page, checked against the document: pages in range, areas that have size.
pub fn marks_by_page(marks: &[Mark]) -> Result<std::collections::BTreeMap<u32, Vec<Rect>>, Error> {
    let mut out: std::collections::BTreeMap<u32, Vec<Rect>> = Default::default();
    if marks.is_empty() {
        return Err(Error::Bad("Mark something to redact first.".into()));
    }
    for m in marks {
        if m.page == 0 || m.rect.iter().any(|v| !v.is_finite()) {
            return Err(Error::Bad("A mark has an invalid page or position.".into()));
        }
        let area = m.area();
        if area.r - area.l < 0.5 || area.t - area.b < 0.5 {
            return Err(Error::Bad("A mark is too small to redact.".into()));
        }
        out.entry(m.page).or_default().push(area);
    }
    Ok(out)
}

/// Lower case, no white space: how removed words and extracted text are compared.
pub fn squash(text: &str) -> String {
    text.chars().filter(|c| !c.is_whitespace() && !c.is_control() && *c != '\u{FFFD}').flat_map(|c| c.to_lowercase()).collect()
}

/// The strings whose absence the checks look for: the removed runs and their words (3 characters or more), squashed, except those the
/// document still shows legitimately elsewhere (`kept`), which no search of the file can tell apart.
pub fn needles(removed: &[String], kept: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for run in removed {
        let whole = squash(run);
        let words = run.split_whitespace().map(squash);
        for n in std::iter::once(whole).chain(words) {
            if n.chars().count() >= 3 && !out.contains(&n) && !kept.iter().any(|page| page.contains(&n)) {
                out.push(n);
            }
        }
    }
    out
}

/// Remove the marked content from `bytes` and check the result. Nothing is written anywhere.
pub fn redact(engine: &dyn Engine, bytes: &[u8], marks: &[Mark], opts: &Options) -> Result<Redacted, Error> {
    let by_page = marks_by_page(marks)?;
    let security = crate::pdf_annots::security(bytes);
    if let Some(p) = security.certified.filter(|p| *p <= 2) {
        return Err(Error::Certified(p));
    }
    if security.signed && !opts.accept_signatures {
        return Err(Error::NeedsSignatureConsent);
    }
    let pdfium = engine.pdfium().ok_or_else(|| Error::NoEngine("the PDFium library was not loaded".into()))?;
    let edited = edit::run(pdfium, bytes, &by_page)?;
    let needles = needles(&edited.removed, &edited.kept);
    let cleaned = clean::run_with(&edited.bytes, Some(bytes), &by_page, opts, &needles, &edited.kept).map_err(Error::Failed)?;
    let needles = cleaned.needles.clone();
    let checks = verify::run(pdfium, bytes, &cleaned.bytes, &edited.affected, &by_page, &needles).map_err(Error::Verification)?;

    let mut report = Report {
        pages: by_page.len() as u32,
        marks: marks.len() as u32,
        chars_removed: edited.stats.chars_removed,
        text_objects_cut: edited.stats.text_objects_cut,
        images_edited: edited.stats.images_edited,
        objects_removed: edited.stats.objects_removed,
        annotations_removed: cleaned.annotations,
        fields_cleared: cleaned.fields,
        signatures_removed: cleaned.signatures,
        metadata_stripped: opts.strip_metadata,
        warnings: edited.warnings.clone(),
        checks,
    };
    report.warnings.extend(cleaned.warnings);
    Ok(Redacted { bytes: cleaned.bytes, report, context: Context { by_page, needles, affected: edited.affected } })
}
