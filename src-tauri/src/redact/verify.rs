//! The checks on the written file. Redaction is reported as done only when all of them pass; `run` returns every problem it found, so the
//! caller can say what was wrong and delete the output.
//!
//! - one revision: a single `%%EOF` and `startxref`, no signature left;
//! - the text layer, read by PDFium from the written file: no character under a mark, none of the removed words on a marked page;
//! - the whole file: no removed word in any decompressed stream, string or decoded content (`scan`);
//! - pixels: both files drawn at 100 dpi, the marked areas black, and everything outside them (and outside what was removed whole)
//!   the same as before.
use super::{scan, squash, Rect};
use pdfium_render::prelude::*;
use std::collections::BTreeMap;

const DPI: f32 = 100.0;
/// Pixels of margin around what may change, for anti-aliasing.
const MARGIN: i32 = 3;
/// A channel difference above this counts as a different pixel.
const TOLERANCE: i32 = 40;

struct Shot {
    w: usize,
    h: usize,
    rgba: Vec<u8>,
}

fn count(bytes: &[u8], pat: &[u8]) -> usize {
    bytes.windows(pat.len()).filter(|w| *w == pat).count()
}

fn shoot(page: &PdfPage, config: &PdfRenderConfig) -> Result<Shot, String> {
    let bitmap = page.render_with_config(config).map_err(|e| format!("{e:?}"))?;
    Ok(Shot { w: bitmap.width() as usize, h: bitmap.height() as usize, rgba: bitmap.as_rgba_bytes() })
}

/// The pixel box (`x0, y0, x1, y1`, end exclusive, clamped to the picture) of `r`, through the page's own transform so rotation counts.
fn pixel_box(page: &PdfPage, config: &PdfRenderConfig, r: &Rect, shot: &Shot, grow: i32) -> Option<(i32, i32, i32, i32)> {
    let mut xs = Vec::new();
    let mut ys = Vec::new();
    for (x, y) in [(r.l, r.b), (r.l, r.t), (r.r, r.b), (r.r, r.t)] {
        let (px, py) = page.points_to_pixels(PdfPoints::new(x), PdfPoints::new(y), config).ok()?;
        xs.push(px);
        ys.push(py);
    }
    let (x0, x1) = (*xs.iter().min()? - grow, *xs.iter().max()? + 1 + grow);
    let (y0, y1) = (*ys.iter().min()? - grow, *ys.iter().max()? + 1 + grow);
    Some((x0.clamp(0, shot.w as i32), y0.clamp(0, shot.h as i32), x1.clamp(0, shot.w as i32), y1.clamp(0, shot.h as i32)))
}

fn pixels(pdfium: &Pdfium, original: &[u8], output: &[u8], n: u32, marks: &[Rect], affected: &[Rect], problems: &mut Vec<String>) -> Result<(), String> {
    let before = pdfium.load_pdf_from_byte_slice(original, None).map_err(|e| format!("{e:?}"))?;
    let after = pdfium.load_pdf_from_byte_slice(output, None).map_err(|e| format!("{e:?}"))?;
    let page_before = before.pages().get(n as i32 - 1).map_err(|e| format!("{e:?}"))?;
    let page_after = after.pages().get(n as i32 - 1).map_err(|e| format!("{e:?}"))?;
    let (w, h) = ((page_after.width().value * DPI / 72.0).ceil().max(1.0) as i32, (page_after.height().value * DPI / 72.0).ceil().max(1.0) as i32);
    let config = PdfRenderConfig::new().set_target_size(w, h);
    let (a, b) = (shoot(&page_before, &config)?, shoot(&page_after, &config)?);
    if (a.w, a.h) != (b.w, b.h) {
        problems.push(format!("page {n}: the page changed size"));
        return Ok(());
    }
    // The areas that are allowed to differ.
    let mut allowed = vec![false; b.w * b.h];
    for r in marks.iter().chain(affected) {
        if let Some((x0, y0, x1, y1)) = pixel_box(&page_after, &config, r, &b, MARGIN) {
            for y in y0..y1 {
                allowed[y as usize * b.w + x0 as usize..y as usize * b.w + x1 as usize].fill(true);
            }
        }
    }
    let mut moved = 0usize;
    for (i, ok) in allowed.iter().enumerate() {
        if *ok {
            continue;
        }
        let (p, q) = (&a.rgba[i * 4..i * 4 + 3], &b.rgba[i * 4..i * 4 + 3]);
        if p.iter().zip(q).any(|(x, y)| (*x as i32 - *y as i32).abs() > TOLERANCE) {
            moved += 1;
        }
    }
    let total = b.w * b.h;
    if moved > (total / 2000).max(30) {
        problems.push(format!("page {n}: {moved} pixels outside the marks changed, so other content may have moved"));
    }
    // The marked areas, one pixel in from the edge, must be black.
    for r in marks {
        let Some((x0, y0, x1, y1)) = pixel_box(&page_after, &config, r, &b, 0) else { continue };
        let (x0, y0, x1, y1) = if x1 - x0 > 2 && y1 - y0 > 2 { (x0 + 1, y0 + 1, x1 - 1, y1 - 1) } else { (x0, y0, x1, y1) };
        let (mut light, mut all) = (0usize, 0usize);
        for y in y0..y1 {
            for x in x0..x1 {
                all += 1;
                let i = (y as usize * b.w + x as usize) * 4;
                if b.rgba[i..i + 3].iter().any(|c| *c > 50) {
                    light += 1;
                }
            }
        }
        if all > 0 && light * 200 > all {
            problems.push(format!("page {n}: a marked area is not filled ({light} of {all} pixels are not black)"));
        }
    }
    Ok(())
}

fn text_layer(pdfium: &Pdfium, output: &[u8], by_page: &BTreeMap<u32, Vec<Rect>>, needles: &[String], problems: &mut Vec<String>) -> Result<(), String> {
    let doc = pdfium.load_pdf_from_byte_slice(output, None).map_err(|e| format!("{e:?}"))?;
    for (&n, rects) in by_page {
        let page = doc.pages().get(n as i32 - 1).map_err(|e| format!("{e:?}"))?;
        let text = page.text().map_err(|e| format!("{e:?}"))?;
        let mut all = String::new();
        let mut under = 0;
        for c in text.chars().iter() {
            let s = c.unicode_string().unwrap_or_default();
            all.push_str(&s);
            if s.trim().is_empty() || c.is_generated().unwrap_or(false) {
                continue;
            }
            if let Ok(b) = c.tight_bounds() {
                let area = Rect::new(b.left().value, b.bottom().value, b.right().value, b.top().value);
                if rects.iter().any(|r| area.hits(r)) {
                    under += 1;
                }
            }
        }
        if under > 0 {
            problems.push(format!("page {n}: {under} characters under a mark are still in the text layer"));
        }
        let squashed = squash(&all);
        for needle in needles {
            if squashed.contains(needle.as_str()) {
                problems.push(format!("page {n}: the removed text \"{}\" is still in the text layer", needle.chars().take(24).collect::<String>()));
            }
        }
    }
    Ok(())
}

/// Run every check on `output`. `Ok` lists what passed; `Err` lists what failed.
pub fn run(pdfium: &Pdfium, original: &[u8], output: &[u8], affected_all: &[(u32, Rect)], by_page: &BTreeMap<u32, Vec<Rect>>, needles: &[String]) -> Result<Vec<String>, Vec<String>> {
    let mut problems = Vec::new();
    if !output.starts_with(b"%PDF-") || count(output, b"%%EOF") != 1 || count(output, b"startxref") != 1 {
        problems.push(format!("the file is not a single revision ({} end-of-file markers)", count(output, b"%%EOF")));
    }
    let security = crate::pdf_annots::security(output);
    if security.signed || security.certified.is_some() {
        problems.push("a digital signature is still in the file".into());
    }
    if let Err(e) = text_layer(pdfium, output, by_page, needles, &mut problems) {
        problems.push(format!("the text layer could not be read: {e}"));
    }
    match scan::leaks(output, needles) {
        Ok(found) => problems.extend(found),
        Err(e) => problems.push(e),
    }
    for (&n, marks) in by_page {
        let affected: Vec<Rect> = affected_all.iter().filter(|(p, _)| *p == n).map(|(_, r)| *r).collect();
        if let Err(e) = pixels(pdfium, original, output, n, marks, &affected, &mut problems) {
            problems.push(format!("page {n} could not be drawn to check it: {e}"));
        }
    }
    if !problems.is_empty() {
        return Err(problems);
    }
    let mut passed = vec![
        "one revision, no signature".to_string(),
        "no character under a mark in the text layer".to_string(),
        format!("{} removed words searched for in every decoded stream and string, none found", needles.len()),
        "the marked areas are black and the rest of each marked page is unchanged".to_string(),
    ];
    if needles.is_empty() {
        passed[2] = "no text was removed, so there was no word to search for".to_string();
    }
    Ok(passed)
}
