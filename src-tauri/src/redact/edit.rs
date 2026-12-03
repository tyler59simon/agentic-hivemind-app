//! Removal inside PDFium. For every page with marks, each page object that touches a mark is dealt with by kind:
//!
//! - text: the characters whose box touches a mark are dropped and the characters between them are written back as new text objects
//!   with the same font, size, matrix and colour, each starting where its first character started. An object with no character left
//!   is deleted. A text object whose characters PDFium cannot list is deleted whole.
//! - images: wholly inside a mark, the object is deleted; otherwise the pixels under the marks are set to black and the object gets the
//!   new bitmap, so its old data is no longer referenced. If that fails the object is deleted.
//! - paths, shadings, form objects and anything PDFium does not model: deleted whole when they touch a mark. PDFium has no way to cut a
//!   path, and over-removing is the safe side.
//!
//! Then a black rectangle is drawn over each mark. PDFium keeps objects it no longer uses, and the old resources stay in the page's
//! resource dictionary, so `clean` prunes them afterwards.
use super::{Rect, squash};
use pdfium_render::prelude::*;
use std::collections::BTreeMap;

pub enum Fail {
    Password,
    Other(String),
}

fn fail(what: &str, e: impl std::fmt::Debug) -> Fail {
    Fail::Other(format!("{what}: {e:?}"))
}

#[derive(Default, Debug)]
pub struct Stats {
    pub chars_removed: u32,
    pub text_objects_cut: u32,
    pub images_edited: u32,
    pub objects_removed: u32,
}

pub struct Edited {
    pub bytes: Vec<u8>,
    /// The runs of text that were removed, one string per run of neighbouring characters of a text object.
    pub removed: Vec<String>,
    /// The text of every page of the original that stays, squashed, one string per page.
    pub kept: Vec<String>,
    /// Where the page is allowed to differ from the original: `(page, area)` for marks and for what was removed whole.
    pub affected: Vec<(u32, Rect)>,
    pub stats: Stats,
    pub warnings: Vec<String>,
}

fn rect_of(q: &PdfQuadPoints) -> Rect {
    let r = q.to_rect();
    Rect::new(r.left().value, r.bottom().value, r.right().value, r.top().value)
}

fn pdf_rect(r: &Rect) -> PdfRect {
    PdfRect::new_from_values(r.b, r.l, r.t, r.r)
}

/// One character of a text object: what it says, where its glyph is, where it starts.
struct Glyph {
    text: String,
    area: Option<Rect>,
    origin: Option<(f32, f32)>,
}

fn glyphs<'a>(chars: impl Iterator<Item = PdfPageTextChar<'a>>) -> Vec<Glyph> {
    chars
        .filter(|c| !c.is_generated().unwrap_or(false))
        .map(|c| Glyph {
            text: c.unicode_string().unwrap_or_default(),
            area: c.tight_bounds().ok().map(|b| Rect::new(b.left().value, b.bottom().value, b.right().value, b.top().value)),
            origin: c.origin().ok().map(|(x, y)| (x.value, y.value)),
        })
        .collect()
}

/// A glyph is hit when its box touches a mark; a glyph whose box cannot be read is treated as hit.
fn is_hit(g: &Glyph, rects: &[Rect]) -> bool {
    g.area.is_none_or(|a| rects.iter().any(|r| a.hits(r)))
}

/// A page's text with the hit characters left out, squashed.
fn kept_text(page: &PdfPage, rects: &[Rect]) -> Result<String, Fail> {
    let text = page.text().map_err(|e| fail("page text", e))?;
    let all = glyphs(text.chars().iter());
    Ok(squash(&all.iter().filter(|g| !is_hit(g, rects)).map(|g| g.text.as_str()).collect::<String>()))
}

enum Plan {
    Delete,
    /// Runs of kept characters: text and the offset of its first character from the first character of the object.
    Text(Vec<(String, f32, f32)>),
    Image,
}

pub fn run(pdfium: &Pdfium, bytes: &[u8], by_page: &BTreeMap<u32, Vec<Rect>>) -> Result<Edited, super::Error> {
    run_inner(pdfium, bytes, by_page).map_err(|e| match e {
        Fail::Password => super::Error::Encrypted,
        Fail::Other(why) => super::Error::Failed(why),
    })
}

fn run_inner(pdfium: &Pdfium, bytes: &[u8], by_page: &BTreeMap<u32, Vec<Rect>>) -> Result<Edited, Fail> {
    let doc = pdfium.load_pdf_from_byte_slice(bytes, None).map_err(|e| {
        let why = format!("{e:?}");
        if why.contains("Password") { Fail::Password } else { Fail::Other(format!("The PDF could not be opened: {why}")) }
    })?;
    let total = doc.pages().len() as u32;
    if let Some(bad) = by_page.keys().find(|p| **p > total) {
        return Err(Fail::Other(format!("Page {bad} is not in this PDF, which has {total} pages.")));
    }
    let mut out = Edited { bytes: Vec::new(), removed: Vec::new(), kept: Vec::new(), affected: Vec::new(), stats: Stats::default(), warnings: Vec::new() };
    let none: Vec<Rect> = Vec::new();
    // What stays, for the whole document, before anything changes: a word that is also shown elsewhere cannot be searched for in the file.
    for n in 1..=total {
        let page = doc.pages().get(n as i32 - 1).map_err(|e| fail(&format!("page {n}"), e))?;
        out.kept.push(kept_text(&page, by_page.get(&n).unwrap_or(&none))?);
    }
    for (&n, rects) in by_page {
        let mut page = doc.pages().get(n as i32 - 1).map_err(|e| fail(&format!("page {n}"), e))?;
        page.set_content_regeneration_strategy(PdfPageContentRegenerationStrategy::Manual);
        let plans = plan(&page, n, rects, &mut out)?;
        apply(&doc, &mut page, n, plans, rects, &mut out)?;
        for r in rects {
            out.affected.push((n, *r));
            page.objects_mut().create_path_object_rect(pdf_rect(r), None, None, Some(PdfColor::new(0, 0, 0, 255))).map_err(|e| fail("black box", e))?;
        }
        page.regenerate_content().map_err(|e| fail("regenerate", e))?;
    }
    out.bytes = doc.save_to_bytes().map_err(|e| fail("save", e))?;
    Ok(out)
}

fn plan(page: &PdfPage, n: u32, rects: &[Rect], out: &mut Edited) -> Result<Vec<(usize, Plan)>, Fail> {
    let text = page.text().map_err(|e| fail("page text", e))?;
    let objects = page.objects();
    let mut plans = Vec::new();
    for (idx, obj) in objects.iter().enumerate() {
        let Ok(quad) = obj.bounds() else { continue };
        let bounds = rect_of(&quad);
        if !rects.iter().any(|r| bounds.hits(r)) {
            continue;
        }
        match obj.object_type() {
            PdfPageObjectType::Text => {
                let Some(t) = obj.as_text_object() else { continue };
                let all = match text.chars_for_object(t) {
                    Ok(chars) => glyphs(chars.iter()),
                    Err(_) => Vec::new(),
                };
                if all.is_empty() {
                    // Characters that cannot be listed cannot be cut: the object goes, and its text is taken as removed.
                    let said = t.text();
                    if !said.trim().is_empty() {
                        out.removed.push(said);
                    }
                    out.affected.push((n, bounds));
                    out.warnings.push(format!("Page {n}: a text object was removed whole because its characters could not be read."));
                    plans.push((idx, Plan::Delete));
                    continue;
                }
                let hit: Vec<bool> = all.iter().map(|g| is_hit(g, rects)).collect();
                if !hit.iter().any(|h| *h) {
                    continue;
                }
                // Runs of removed text, and the areas they covered.
                let mut run = String::new();
                for (g, h) in all.iter().zip(&hit) {
                    if *h {
                        run.push_str(&g.text);
                        out.stats.chars_removed += 1;
                        if let Some(a) = g.area {
                            out.affected.push((n, a));
                        }
                    } else if !run.is_empty() {
                        out.removed.push(std::mem::take(&mut run));
                    }
                }
                if !run.is_empty() {
                    out.removed.push(run);
                }
                if hit.iter().all(|h| *h) {
                    out.affected.push((n, bounds));
                    plans.push((idx, Plan::Delete));
                    continue;
                }
                let Some(first) = all.iter().find_map(|g| g.origin) else {
                    out.affected.push((n, bounds));
                    out.warnings.push(format!("Page {n}: a text object was removed whole because its position could not be read."));
                    plans.push((idx, Plan::Delete));
                    continue;
                };
                let mut runs: Vec<(String, f32, f32)> = Vec::new();
                let mut open = false;
                for (g, h) in all.iter().zip(&hit) {
                    if *h {
                        open = false;
                    } else if open {
                        if let Some(last) = runs.last_mut() {
                            last.0.push_str(&g.text);
                        }
                    } else {
                        let at = g.origin.unwrap_or(first);
                        runs.push((g.text.clone(), at.0 - first.0, at.1 - first.1));
                        open = true;
                    }
                }
                out.stats.text_objects_cut += 1;
                plans.push((idx, Plan::Text(runs)));
            }
            PdfPageObjectType::Image => {
                if rects.iter().any(|r| bounds.inside(r)) {
                    out.affected.push((n, bounds));
                    plans.push((idx, Plan::Delete));
                } else {
                    plans.push((idx, Plan::Image));
                }
            }
            _ => {
                out.affected.push((n, bounds));
                out.warnings.push(format!("Page {n}: a drawing or embedded object crossing a mark was removed whole (PDFium cannot cut it)."));
                plans.push((idx, Plan::Delete));
            }
        }
    }
    Ok(plans)
}

fn apply<'a>(doc: &PdfDocument<'a>, page: &mut PdfPage<'a>, n: u32, plans: Vec<(usize, Plan)>, rects: &[Rect], out: &mut Edited) -> Result<(), Fail> {
    // From the last object to the first, so the indexes still to be handled do not move.
    for (idx, plan) in plans.into_iter().rev() {
        let obj = page.objects_mut().get(idx).map_err(|e| fail("page object", e))?;
        match plan {
            Plan::Delete => {
                page.objects_mut().remove_object(obj).map_err(|e| fail("remove object", e))?;
                out.stats.objects_removed += 1;
            }
            Plan::Image => {
                let mut obj = obj;
                let done = obj.as_image_object_mut().map(|img| blacken(img, rects)).unwrap_or(Err("not an image".into()));
                match done {
                    Ok(area) => {
                        out.stats.images_edited += 1;
                        if let Some(a) = area {
                            out.affected.push((n, a));
                        }
                    }
                    Err(why) => {
                        let bounds = obj.bounds().map(|q| rect_of(&q));
                        page.objects_mut().remove_object(obj).map_err(|e| fail("remove object", e))?;
                        out.stats.objects_removed += 1;
                        if let Ok(b) = bounds {
                            out.affected.push((n, b));
                        }
                        out.warnings.push(format!("Page {n}: an image was removed whole because its pixels could not be edited ({why})."));
                    }
                }
            }
            Plan::Text(runs) => {
                let mut made = Vec::new();
                {
                    let t = obj.as_text_object().ok_or_else(|| Fail::Other("a text object changed kind".into()))?;
                    let font = t.font();
                    let size = t.unscaled_font_size();
                    let matrix = t.matrix().map_err(|e| fail("text matrix", e))?;
                    let fill = t.fill_color().ok();
                    let stroke = t.stroke_color().ok();
                    let mode = t.render_mode();
                    for (text, dx, dy) in &runs {
                    let mut o = PdfPageTextObject::new(doc, text, &font, size).map_err(|e| fail("new text object", e))?;
                    o.apply_matrix(matrix).map_err(|e| fail("text matrix", e))?;
                    o.translate(PdfPoints::new(*dx), PdfPoints::new(*dy)).map_err(|e| fail("move text", e))?;
                    if let Some(c) = fill {
                        let _ = o.set_fill_color(c);
                    }
                    if let Some(c) = stroke {
                        let _ = o.set_stroke_color(c);
                    }
                    let _ = o.set_render_mode(mode);
                    made.push(o);
                    }
                }
                page.objects_mut().remove_object(obj).map_err(|e| fail("remove object", e))?;
                for (k, o) in made.into_iter().enumerate() {
                    page.objects_mut().insert_object_at_index(idx + k, PdfPageObject::from(o)).map_err(|e| fail("insert text object", e))?;
                }
            }
        }
    }
    Ok(())
}

/// Set the pixels of `img` that touch a mark to black and give the object the new bitmap. The answer is the area those pixels cover,
/// which can be wider than the marks when the picture has few pixels.
fn blacken(img: &mut PdfPageImageObject, rects: &[Rect]) -> Result<Option<Rect>, String> {
    let m = img.matrix().map_err(|e| format!("{e:?}"))?;
    let (a, b, c, d, e, f) = (m.a(), m.b(), m.c(), m.d(), m.e(), m.f());
    let det = a * d - b * c;
    if det.abs() < 1e-9 {
        return Err("the image has no area".into());
    }
    let (w, h, mut rgba) = {
        let raw = img.get_raw_bitmap().map_err(|e| format!("{e:?}"))?;
        let (w, h) = (raw.width().max(0) as usize, raw.height().max(0) as usize);
        if w == 0 || h == 0 || w * h > 64 * 1024 * 1024 {
            return Err(format!("{w} by {h} pixels is not editable"));
        }
        let rgba = if matches!(raw.format(), Ok(PdfBitmapFormat::Gray)) {
            // One byte a pixel, each row padded to four bytes.
            let bytes = raw.as_raw_bytes();
            let stride = bytes.len() / h;
            if stride < w {
                return Err("an unexpected pixel layout".into());
            }
            (0..h).flat_map(|y| bytes[y * stride..y * stride + w].iter().flat_map(|g| [*g, *g, *g, 255]).collect::<Vec<u8>>()).collect()
        } else {
            raw.as_rgba_bytes()
        };
        (w, h, rgba)
    };
    if rgba.len() != w * h * 4 {
        return Err("an unexpected pixel layout".into());
    }
    // Page space of the corner (u, v) of the unit square the image is drawn into; pixel row 0 is at v = 1.
    let at = |u: f32, v: f32| (a * u + c * v + e, b * u + d * v + f);
    let mut changed: Option<Rect> = None;
    let to_uv = |x: f32, y: f32| ((d * (x - e) - c * (y - f)) / det, (a * (y - f) - b * (x - e)) / det);
    for r in rects {
        let uv = [to_uv(r.l, r.b), to_uv(r.l, r.t), to_uv(r.r, r.b), to_uv(r.r, r.t)];
        let (u0, u1) = (uv.iter().map(|p| p.0).fold(f32::MAX, f32::min), uv.iter().map(|p| p.0).fold(f32::MIN, f32::max));
        let (v0, v1) = (uv.iter().map(|p| p.1).fold(f32::MAX, f32::min), uv.iter().map(|p| p.1).fold(f32::MIN, f32::max));
        let px0 = ((u0 * w as f32).floor() as i64 - 1).clamp(0, w as i64) as usize;
        let px1 = ((u1 * w as f32).ceil() as i64 + 1).clamp(0, w as i64) as usize;
        let py0 = (((1.0 - v1) * h as f32).floor() as i64 - 1).clamp(0, h as i64) as usize;
        let py1 = (((1.0 - v0) * h as f32).ceil() as i64 + 1).clamp(0, h as i64) as usize;
        for py in py0..py1 {
            for px in px0..px1 {
                let (u_a, u_b) = (px as f32 / w as f32, (px + 1) as f32 / w as f32);
                let (v_a, v_b) = (1.0 - (py + 1) as f32 / h as f32, 1.0 - py as f32 / h as f32);
                let corners = [at(u_a, v_a), at(u_a, v_b), at(u_b, v_a), at(u_b, v_b)];
                let cell = Rect {
                    l: corners.iter().map(|p| p.0).fold(f32::MAX, f32::min),
                    r: corners.iter().map(|p| p.0).fold(f32::MIN, f32::max),
                    b: corners.iter().map(|p| p.1).fold(f32::MAX, f32::min),
                    t: corners.iter().map(|p| p.1).fold(f32::MIN, f32::max),
                };
                if cell.hits(r) {
                    let i = (py * w + px) * 4;
                    rgba[i..i + 4].copy_from_slice(&[0, 0, 0, 255]);
                    changed = Some(changed.map_or(cell, |c: Rect| Rect { l: c.l.min(cell.l), b: c.b.min(cell.b), r: c.r.max(cell.r), t: c.t.max(cell.t) }));
                }
            }
        }
    }
    // PDFium takes BGRA rows padded to four bytes, which is the row size itself for four bytes a pixel.
    let mut bgra = rgba;
    for px in bgra.chunks_exact_mut(4) {
        px.swap(0, 2);
    }
    let bitmap = PdfBitmap::from_bytes(w as i32, h as i32, PdfBitmapFormat::BGRA, &mut bgra).map_err(|e| format!("{e:?}"))?;
    img.set_bitmap(&bitmap).map_err(|e| format!("{e:?}"))?;
    Ok(changed)
}
