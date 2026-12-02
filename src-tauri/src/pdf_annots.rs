//! PDF-1 Stage B: write text-markup annotations (`/Highlight`, `/Underline`, `/StrikeOut`) into a PDF as an incremental update.
//!
//! The original bytes are never touched: the result is `original + appended revision`. `lopdf` only parses the original (page tree,
//! trailer, object numbers); the appended objects, the cross-reference section and the trailer are written here, because `lopdf`'s own
//! `IncrementalDocument::save_to` repeats the `%PDF` header, writes no `/Prev`, and cannot write a classic table next to a stream.
//! The xref style of the original is kept: a classic `xref` table plus `trailer` when the last section of the original is one, an xref
//! stream otherwise. Encrypted files are refused, and a signed file keeps its signed bytes because nothing before the append changes.
use crate::files::{self, SaveOutcome, Stamp};
use crate::studio;
use crate::{blocking, AppState};
use lopdf::xref::XrefType;
use lopdf::{Dictionary, Document, Object, ObjectId, Stream, StringFormat};
use serde::Deserialize;
use std::collections::BTreeMap;
use tauri::State;

/// One text-markup annotation to add. QuadPoints are in the page's default user space, 8 numbers per quad in the order top-left,
/// top-right, bottom-left, bottom-right (the order Acrobat writes and readers expect, although ISO 32000 lists counterclockwise).
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct NewAnnot {
    /// Page index from 0.
    pub page: usize,
    /// `Highlight`, `Underline` or `StrikeOut`.
    pub subtype: String,
    pub quad_points: Vec<f64>,
    /// `#rrggbb`.
    pub color: String,
    pub opacity: f64,
    pub contents: Option<String>,
    pub author: Option<String>,
    /// RFC 3339 timestamp; the current time when empty or unreadable.
    pub created: Option<String>,
    /// Becomes `/NM`; a new UUID when absent.
    pub id: Option<String>,
}

/// A signature dictionary: `/ByteRange` with four integers. Signature dictionaries cannot sit in object streams, so a byte scan finds them.
pub fn is_signed(bytes: &[u8]) -> bool {
    static RE: std::sync::OnceLock<regex::bytes::Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| regex::bytes::Regex::new(r"(?-u)/ByteRange\s*\[\s*\d+\s+\d+\s+\d+\s+\d+\s*\]").unwrap()).is_match(bytes)
}

fn last_startxref(bytes: &[u8]) -> Option<u64> {
    let key = b"startxref";
    let at = bytes.windows(key.len()).rposition(|w| w == key)?;
    let rest = &bytes[at + key.len()..];
    let digits: Vec<u8> = rest.iter().copied().skip_while(|b| b.is_ascii_whitespace()).take_while(|b| b.is_ascii_digit()).collect();
    std::str::from_utf8(&digits).ok()?.parse().ok()
}

fn fmt_num(v: f64) -> String {
    let s = format!("{v:.4}");
    let s = s.trim_end_matches('0').trim_end_matches('.');
    if s.is_empty() || s == "-0" { "0".into() } else { s.into() }
}

fn write_name(out: &mut Vec<u8>, name: &[u8]) {
    out.push(b'/');
    for &b in name {
        if b.is_ascii_alphanumeric() || b"-_.+*".contains(&b) {
            out.push(b);
        } else {
            out.extend(format!("#{b:02X}").bytes());
        }
    }
}

fn write_string(out: &mut Vec<u8>, s: &[u8], format: &StringFormat) {
    match format {
        StringFormat::Hexadecimal => {
            out.push(b'<');
            for b in s {
                out.extend(format!("{b:02X}").bytes());
            }
            out.push(b'>');
        }
        StringFormat::Literal => {
            out.push(b'(');
            for &b in s {
                match b {
                    b'(' | b')' | b'\\' => {
                        out.push(b'\\');
                        out.push(b);
                    }
                    b'\n' => out.extend(b"\\n"),
                    b'\r' => out.extend(b"\\r"),
                    0x20..=0x7e => out.push(b),
                    _ => out.extend(format!("\\{b:03o}").bytes()),
                }
            }
            out.push(b')');
        }
    }
}

fn write_object(out: &mut Vec<u8>, obj: &Object) {
    match obj {
        Object::Null => out.extend(b"null"),
        Object::Boolean(b) => out.extend(if *b { &b"true"[..] } else { &b"false"[..] }),
        Object::Integer(i) => out.extend(i.to_string().bytes()),
        Object::Real(r) => out.extend(fmt_num(*r as f64).bytes()),
        Object::Name(n) => write_name(out, n),
        Object::String(s, f) => write_string(out, s, f),
        Object::Array(a) => {
            out.push(b'[');
            for (i, o) in a.iter().enumerate() {
                if i > 0 {
                    out.push(b' ');
                }
                write_object(out, o);
            }
            out.push(b']');
        }
        Object::Dictionary(d) => write_dict(out, d),
        Object::Stream(s) => {
            let mut dict = s.dict.clone();
            dict.set("Length", s.content.len() as i64);
            write_dict(out, &dict);
            out.extend(b"\nstream\n");
            out.extend(&s.content);
            out.extend(b"\nendstream");
        }
        Object::Reference((n, g)) => out.extend(format!("{n} {g} R").bytes()),
    }
}

fn write_dict(out: &mut Vec<u8>, d: &Dictionary) {
    out.extend(b"<<");
    for (k, v) in d.iter() {
        write_name(out, k);
        out.push(b' ');
        write_object(out, v);
        out.push(b'\n');
    }
    out.extend(b">>");
}

fn real(v: f64) -> Object {
    Object::Real(v as f32)
}

fn real_array(vs: &[f64]) -> Object {
    Object::Array(vs.iter().map(|v| real(*v)).collect())
}

/// PDF text string: ASCII as is, anything else UTF-16BE with a byte order mark.
fn text_string(s: &str) -> Object {
    if s.chars().all(|c| (' '..='~').contains(&c) || c == '\n') {
        Object::String(s.as_bytes().to_vec(), StringFormat::Literal)
    } else {
        let mut b = vec![0xFE, 0xFF];
        for u in s.encode_utf16() {
            b.extend(u.to_be_bytes());
        }
        Object::String(b, StringFormat::Hexadecimal)
    }
}

fn parse_color(hex: &str) -> Result<[f64; 3], String> {
    let h = hex.trim_start_matches('#');
    if h.len() != 6 || !h.is_ascii() {
        return Err(format!("Colour {hex:?} is not #rrggbb"));
    }
    let c = |i: usize| u8::from_str_radix(&h[i..i + 2], 16).map(|v| v as f64 / 255.0).map_err(|_| format!("Colour {hex:?} is not #rrggbb"));
    Ok([c(0)?, c(2)?, c(4)?])
}

fn pdf_date(created: Option<&str>) -> String {
    let utc = created
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.with_timezone(&chrono::Utc))
        .unwrap_or_else(chrono::Utc::now);
    utc.format("D:%Y%m%d%H%M%SZ").to_string()
}

/// The appearance stream content: it draws the same markup in a viewer that ignores QuadPoints.
fn appearance_content(a: &NewAnnot, rgb: [f64; 3]) -> String {
    let [r, g, b] = rgb.map(fmt_num);
    let mut s = String::new();
    for q in a.quad_points.chunks(8) {
        let (tl, tr, bl, br) = ((q[0], q[1]), (q[2], q[3]), (q[4], q[5]), (q[6], q[7]));
        match a.subtype.as_str() {
            "Highlight" => {
                if s.is_empty() {
                    s.push_str(&format!("/GS gs {r} {g} {b} rg\n"));
                }
                s.push_str(&format!("{} {} m {} {} l {} {} l {} {} l h f\n", fmt_num(bl.0), fmt_num(bl.1), fmt_num(br.0), fmt_num(br.1), fmt_num(tr.0), fmt_num(tr.1), fmt_num(tl.0), fmt_num(tl.1)));
            }
            _ => {
                if s.is_empty() {
                    s.push_str(&format!("/GS gs {r} {g} {b} RG 1 w\n"));
                }
                let (x1, y1, x2, y2) = if a.subtype == "Underline" {
                    (bl.0, bl.1, br.0, br.1)
                } else {
                    ((tl.0 + bl.0) / 2.0, (tl.1 + bl.1) / 2.0, (tr.0 + br.0) / 2.0, (tr.1 + br.1) / 2.0)
                };
                s.push_str(&format!("{} {} m {} {} l S\n", fmt_num(x1), fmt_num(y1), fmt_num(x2), fmt_num(y2)));
            }
        }
    }
    s
}

struct Revision {
    /// New or replaced objects, by object number.
    objects: BTreeMap<u32, (u16, Object)>,
}

/// Append the annotations to `original` and return the whole new file. Fails, writing nothing, for an encrypted or unreadable file.
pub fn append_annotations(original: &[u8], annots: &[NewAnnot]) -> Result<Vec<u8>, String> {
    append_with(original, annots, *uuid::Uuid::new_v4().as_bytes())
}

fn append_with(original: &[u8], annots: &[NewAnnot], id_tail: [u8; 16]) -> Result<Vec<u8>, String> {
    if annots.is_empty() {
        return Err("There are no annotations to add".into());
    }
    let doc = Document::load_mem(original).map_err(|e| {
        if original.windows(8).any(|w| w == b"/Encrypt") {
            "This PDF is encrypted, so annotations cannot be added to it".to_string()
        } else {
            format!("This PDF could not be read, so annotations were not added: {e}")
        }
    })?;
    if doc.trailer.has(b"Encrypt") || doc.is_encrypted() {
        return Err("This PDF is encrypted, so annotations cannot be added to it".into());
    }
    let prev = last_startxref(original).ok_or("This PDF has no startxref, so annotations were not added")?;
    let pages = doc.get_pages();
    let prev_size = doc.trailer.get(b"Size").ok().and_then(|o| o.as_i64().ok()).unwrap_or(0).max(0) as u32;
    let mut next_id = doc.max_id.max(prev_size.saturating_sub(1)) + 1;
    let mut alloc = || {
        let id = next_id;
        next_id += 1;
        id
    };

    let mut rev = Revision { objects: BTreeMap::new() };
    let mut by_page: BTreeMap<usize, Vec<&NewAnnot>> = BTreeMap::new();
    for a in annots {
        by_page.entry(a.page).or_default().push(a);
    }
    for (page_index, list) in by_page {
        let &page_id = pages.get(&(page_index as u32 + 1)).ok_or_else(|| format!("The PDF has no page {}", page_index + 1))?;
        let mut page = doc.get_dictionary(page_id).map_err(|e| format!("Page {} could not be read: {e}", page_index + 1))?.clone();
        let mut new_refs = Vec::new();
        for a in list {
            if !matches!(a.subtype.as_str(), "Highlight" | "Underline" | "StrikeOut") {
                return Err(format!("{} is not a text markup annotation", a.subtype));
            }
            if a.quad_points.is_empty() || a.quad_points.len() % 8 != 0 || a.quad_points.iter().any(|v| !v.is_finite()) {
                return Err("An annotation has no valid QuadPoints".into());
            }
            let rgb = parse_color(&a.color)?;
            let opacity = if a.opacity.is_finite() { a.opacity.clamp(0.0, 1.0) } else { 1.0 };
            let pad = if a.subtype == "Highlight" { 0.0 } else { 1.0 };
            let xs = a.quad_points.iter().step_by(2).copied();
            let ys = a.quad_points.iter().skip(1).step_by(2).copied();
            let rect = [
                xs.clone().fold(f64::MAX, f64::min) - pad,
                ys.clone().fold(f64::MAX, f64::min) - pad,
                xs.fold(f64::MIN, f64::max) + pad,
                ys.fold(f64::MIN, f64::max) + pad,
            ];

            let mut gs = Dictionary::new();
            gs.set("Type", Object::Name(b"ExtGState".to_vec()));
            gs.set("CA", real(opacity));
            gs.set("ca", real(opacity));
            if a.subtype == "Highlight" {
                gs.set("BM", Object::Name(b"Multiply".to_vec()));
            }
            let mut gs_map = Dictionary::new();
            gs_map.set("GS", Object::Dictionary(gs));
            let mut res = Dictionary::new();
            res.set("ExtGState", Object::Dictionary(gs_map));
            let mut sd = Dictionary::new();
            sd.set("Type", Object::Name(b"XObject".to_vec()));
            sd.set("Subtype", Object::Name(b"Form".to_vec()));
            sd.set("BBox", real_array(&rect));
            sd.set("Resources", Object::Dictionary(res));
            let ap_id = alloc();
            rev.objects.insert(ap_id, (0, Object::Stream(Stream::new(sd, appearance_content(a, rgb).into_bytes()))));

            let mut d = Dictionary::new();
            d.set("Type", Object::Name(b"Annot".to_vec()));
            d.set("Subtype", Object::Name(a.subtype.clone().into_bytes()));
            d.set("Rect", real_array(&rect));
            d.set("QuadPoints", real_array(&a.quad_points));
            d.set("C", real_array(&rgb));
            d.set("CA", real(opacity));
            if let Some(t) = a.author.as_deref().filter(|t| !t.is_empty()) {
                d.set("T", text_string(t));
            }
            if let Some(c) = a.contents.as_deref().filter(|c| !c.is_empty()) {
                d.set("Contents", text_string(c));
            }
            d.set("M", text_string(&pdf_date(a.created.as_deref())));
            let nm = a.id.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
            d.set("NM", text_string(&nm));
            d.set("F", 4i64);
            d.set("P", Object::Reference(page_id));
            let mut ap = Dictionary::new();
            ap.set("N", Object::Reference((ap_id, 0)));
            d.set("AP", Object::Dictionary(ap));
            let annot_id = alloc();
            rev.objects.insert(annot_id, (0, Object::Dictionary(d)));
            new_refs.push(Object::Reference((annot_id, 0)));
        }
        match page.get(b"Annots").ok().cloned() {
            Some(Object::Reference(arr_id)) => {
                let mut arr = doc
                    .get_object(arr_id)
                    .and_then(|o| o.as_array().cloned())
                    .map_err(|_| format!("The /Annots of page {} is not an array", page_index + 1))?;
                arr.extend(new_refs);
                rev.objects.insert(arr_id.0, (arr_id.1, Object::Array(arr)));
            }
            Some(Object::Array(mut arr)) => {
                arr.extend(new_refs);
                page.set("Annots", Object::Array(arr));
                rev.objects.insert(page_id.0, (page_id.1, Object::Dictionary(page)));
            }
            Some(Object::Null) | None => {
                page.set("Annots", Object::Array(new_refs));
                rev.objects.insert(page_id.0, (page_id.1, Object::Dictionary(page)));
            }
            Some(_) => return Err(format!("The /Annots of page {} is not an array", page_index + 1)),
        }
    }

    let mut out = original.to_vec();
    if !out.ends_with(b"\n") && !out.ends_with(b"\r") {
        out.push(b'\n');
    }
    let mut offsets: BTreeMap<u32, (u64, u16)> = BTreeMap::new();
    for (&num, (gen_, obj)) in &rev.objects {
        offsets.insert(num, (out.len() as u64, *gen_));
        out.extend(format!("{num} {gen_} obj\n").bytes());
        write_object(&mut out, obj);
        out.extend(b"\nendobj\n");
    }

    let mut trailer = Dictionary::new();
    for key in [&b"Root"[..], b"Info"] {
        if let Ok(v) = doc.trailer.get(key) {
            trailer.set(key.to_vec(), v.clone());
        }
    }
    if let Ok(Object::Array(id)) = doc.trailer.get(b"ID") {
        let mut id = id.clone();
        if id.len() == 2 {
            id[1] = Object::String(id_tail.to_vec(), StringFormat::Hexadecimal);
        }
        trailer.set("ID", Object::Array(id));
    }
    trailer.set("Prev", prev as i64);

    let xref_at = out.len() as u64;
    let max_new = *offsets.keys().next_back().unwrap();
    match doc.reference_table.cross_reference_type {
        XrefType::CrossReferenceTable => {
            trailer.set("Size", i64::from(next_id.max(max_new + 1).max(prev_size)));
            out.extend(b"xref\n");
            for (start, run) in runs(&offsets) {
                out.extend(format!("{start} {}\n", run.len()).bytes());
                for (off, gen_) in run {
                    out.extend(format!("{off:010} {gen_:05} n \n").bytes());
                }
            }
            out.extend(b"trailer\n");
            write_dict(&mut out, &trailer);
        }
        XrefType::CrossReferenceStream => {
            let xref_id = next_id;
            offsets.insert(xref_id, (xref_at, 0));
            trailer.set("Type", Object::Name(b"XRef".to_vec()));
            trailer.set("Size", i64::from((xref_id + 1).max(prev_size)));
            trailer.set("W", Object::Array(vec![Object::Integer(1), Object::Integer(4), Object::Integer(2)]));
            let mut index = Vec::new();
            let mut data = Vec::new();
            for (start, run) in runs(&offsets) {
                index.push(Object::Integer(i64::from(start)));
                index.push(Object::Integer(run.len() as i64));
                for (off, gen_) in run {
                    data.push(1);
                    data.extend((off as u32).to_be_bytes());
                    data.extend(gen_.to_be_bytes());
                }
            }
            trailer.set("Index", Object::Array(index));
            out.extend(format!("{xref_id} 0 obj\n").bytes());
            write_object(&mut out, &Object::Stream(Stream::new(trailer, data)));
            out.extend(b"\nendobj");
        }
    }
    out.extend(format!("\nstartxref\n{xref_at}\n%%EOF\n").bytes());
    Ok(out)
}

/// Group `object number -> (offset, generation)` into runs of consecutive object numbers.
fn runs(offsets: &BTreeMap<u32, (u64, u16)>) -> Vec<(u32, Vec<(u64, u16)>)> {
    let mut out: Vec<(u32, Vec<(u64, u16)>)> = Vec::new();
    for (&num, &entry) in offsets {
        match out.last_mut() {
            Some((start, run)) if *start + run.len() as u32 == num => run.push(entry),
            _ => out.push((num, vec![entry])),
        }
    }
    out
}

/// Add text-markup annotations to a PDF on disk as an incremental update, through the same save path as `pdf_save`
/// (stale check by SHA-256 stamp, History snapshots, atomic replace under a lock).
#[tauri::command]
pub async fn pdf_annotate(
    state: State<'_, AppState>,
    notebook: String,
    path: String,
    pre: Stamp,
    annotations: Vec<NewAnnot>,
    source: Option<String>,
) -> Result<SaveOutcome, String> {
    let (full, locked) = studio::resolve_file(&state, &notebook, &path, true)?;
    if let Some(why) = locked {
        return Err(why);
    }
    let history = state.history_dir.clone();
    let source = source.unwrap_or_else(|| "you".into());
    blocking(move || {
        let (current, stamp, _) = files::read_bytes(&full)?;
        if stamp.sha256 != pre.sha256 {
            return Ok(SaveOutcome::Stale { sha256: stamp.sha256 });
        }
        let out = append_annotations(&current, &annotations)?;
        studio::save_bytes_kept(&history, &full, &out, &pre, &source)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use lopdf::dictionary;

    const TAIL: [u8; 16] = [7; 16];

    /// A one-page PDF built by lopdf, with the page's /Annots as given and the xref style chosen.
    fn fixture(xref_stream: bool, annots: Option<Object>, extra: impl FnOnce(&mut Document, ObjectId)) -> Vec<u8> {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let content = doc.add_object(Stream::new(Dictionary::new(), b"0 0 1 rg 100 700 200 20 re f".to_vec()));
        let mut page = dictionary! {
            "Type" => "Page", "Parent" => pages_id, "Contents" => content,
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
        };
        if let Some(a) = annots {
            page.set("Annots", a);
        }
        let page_id = doc.add_object(page);
        doc.objects.insert(pages_id, Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => vec![page_id.into()], "Count" => 1 }));
        let catalog = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
        doc.trailer.set("Root", catalog);
        doc.trailer.set("ID", Object::Array(vec![Object::String(vec![1; 16], StringFormat::Hexadecimal), Object::String(vec![2; 16], StringFormat::Hexadecimal)]));
        extra(&mut doc, page_id);
        doc.reference_table.cross_reference_type = if xref_stream { XrefType::CrossReferenceStream } else { XrefType::CrossReferenceTable };
        let mut out = Vec::new();
        doc.save_to(&mut out).unwrap();
        out
    }

    fn highlight() -> NewAnnot {
        NewAnnot {
            page: 0,
            subtype: "Highlight".into(),
            quad_points: vec![100.0, 720.0, 300.0, 720.0, 100.0, 700.0, 300.0, 700.0],
            color: "#ffeb3b".into(),
            opacity: 0.4,
            contents: Some("Note \u{e9}".into()),
            author: Some("Tyler".into()),
            created: Some("2026-12-02T10:30:00Z".into()),
            id: Some("hm-test-1".into()),
        }
    }

    /// The annotation dictionaries of page 1 of `bytes`.
    fn page_annots(bytes: &[u8]) -> Vec<Dictionary> {
        let doc = Document::load_mem(bytes).unwrap();
        let page = *doc.get_pages().get(&1).unwrap();
        doc.get_page_annotations(page).unwrap().into_iter().cloned().collect()
    }

    fn check_appended(original: &[u8], out: &[u8], xref_stream: bool) {
        assert!(out.starts_with(original), "every original byte must be unchanged");
        assert!(out.len() > original.len());
        let doc = Document::load_mem(out).unwrap();
        assert!(matches!(doc.reference_table.cross_reference_type, XrefType::CrossReferenceTable) != xref_stream);
        assert_eq!(doc.trailer.get(b"Prev").unwrap().as_i64().unwrap() as u64, last_startxref(original).unwrap());
        let annots = page_annots(out);
        assert_eq!(annots.len(), 1);
        let a = &annots[0];
        assert_eq!(a.get(b"Subtype").unwrap().as_name().unwrap(), b"Highlight");
        let quad: Vec<f32> = a.get(b"QuadPoints").unwrap().as_array().unwrap().iter().map(|o| o.as_float().unwrap()).collect();
        assert_eq!(quad, vec![100.0, 720.0, 300.0, 720.0, 100.0, 700.0, 300.0, 700.0]);
        assert_eq!(a.get(b"NM").unwrap().as_str().unwrap(), b"hm-test-1");
        assert_eq!(a.get(b"F").unwrap().as_i64().unwrap(), 4);
        let ap = a.get(b"AP").unwrap().as_dict().unwrap().get(b"N").unwrap().as_reference().unwrap();
        let stream = doc.get_object(ap).unwrap().as_stream().unwrap();
        assert!(String::from_utf8_lossy(&stream.content).contains("/GS gs"));
        assert_eq!(a.get(b"P").unwrap().as_reference().unwrap(), *doc.get_pages().get(&1).unwrap());
        // The first /ID element is unchanged, the second is new.
        let id = doc.trailer.get(b"ID").unwrap().as_array().unwrap();
        assert_eq!(id[0].as_str().unwrap(), &[1u8; 16]);
        assert_eq!(id[1].as_str().unwrap(), &TAIL);
        assert!(out.ends_with(b"%%EOF\n"));
    }

    #[test]
    fn appends_a_highlight_to_a_classic_xref_file() {
        let original = fixture(false, None, |_, _| {});
        assert!(original.windows(4).any(|w| w == b"xref") && !original.windows(5).any(|w| w == b"/XRef"));
        let out = append_with(&original, &[highlight()], TAIL).unwrap();
        check_appended(&original, &out, false);
        assert!(out[original.len()..].windows(7).any(|w| w == b"trailer"));
    }

    #[test]
    fn appends_a_highlight_to_an_xref_stream_file() {
        let original = fixture(true, None, |_, _| {});
        assert!(original.windows(5).any(|w| w == b"/XRef"));
        let out = append_with(&original, &[highlight()], TAIL).unwrap();
        check_appended(&original, &out, true);
        assert!(!out[original.len()..].windows(7).any(|w| w == b"trailer"));
    }

    #[test]
    fn a_second_append_chains_prev_and_keeps_the_first_annotation() {
        let original = fixture(false, None, |_, _| {});
        let one = append_with(&original, &[highlight()], TAIL).unwrap();
        let mut second = highlight();
        second.subtype = "Underline".into();
        second.id = Some("hm-test-2".into());
        let two = append_with(&one, &[second], TAIL).unwrap();
        assert!(two.starts_with(&one));
        let annots = page_annots(&two);
        assert_eq!(annots.len(), 2);
        assert_eq!(annots[1].get(b"Subtype").unwrap().as_name().unwrap(), b"Underline");
    }

    #[test]
    fn extends_an_indirect_annots_array_and_an_inline_one() {
        let original = fixture(false, None, |doc, page_id| {
            let arr = doc.add_object(Object::Array(vec![]));
            doc.get_dictionary_mut(page_id).unwrap().set("Annots", arr);
        });
        let out = append_with(&original, &[highlight()], TAIL).unwrap();
        check_appended(&original, &out, false);
        let original = fixture(true, Some(Object::Array(vec![])), |_, _| {});
        let out = append_with(&original, &[highlight()], TAIL).unwrap();
        check_appended(&original, &out, true);
    }

    #[test]
    fn underline_and_strikeout_draw_at_the_right_height() {
        let q = vec![0.0, 20.0, 100.0, 20.0, 0.0, 0.0, 100.0, 0.0];
        let mut a = highlight();
        a.quad_points = q;
        a.subtype = "Underline".into();
        assert!(appearance_content(&a, [0.0; 3]).contains("0 0 m 100 0 l S"));
        a.subtype = "StrikeOut".into();
        assert!(appearance_content(&a, [0.0; 3]).contains("0 10 m 100 10 l S"));
    }

    #[test]
    fn a_signed_file_keeps_its_signed_bytes_and_stays_signed() {
        let original = fixture(false, None, |doc, _| {
            let sig = doc.add_object(dictionary! {
                "Type" => "Sig", "Filter" => "Adobe.PPKLite",
                "ByteRange" => vec![0.into(), 100.into(), 200.into(), 300.into()],
                "Contents" => Object::String(vec![0; 16], StringFormat::Hexadecimal),
            });
            doc.add_object(dictionary! { "FT" => "Sig", "T" => Object::string_literal("Signature1"), "V" => sig });
        });
        assert!(is_signed(&original));
        assert!(!is_signed(&fixture(false, None, |_, _| {})));
        let out = append_with(&original, &[highlight()], TAIL).unwrap();
        assert!(out.starts_with(&original));
        assert!(is_signed(&out));
    }

    #[test]
    fn an_encrypted_file_is_refused() {
        let original = fixture(false, None, |doc, _| {
            let enc = doc.add_object(dictionary! { "Filter" => "Standard", "V" => 1, "R" => 2, "P" => -4 });
            doc.trailer.set("Encrypt", enc);
        });
        let err = append_with(&original, &[highlight()], TAIL).unwrap_err();
        assert!(err.contains("encrypted"), "{err}");
    }

    #[test]
    fn bad_input_writes_nothing() {
        let original = fixture(false, None, |_, _| {});
        let mut bad = highlight();
        bad.quad_points = vec![1.0, 2.0, 3.0];
        assert!(append_with(&original, &[bad], TAIL).is_err());
        let mut off_page = highlight();
        off_page.page = 5;
        assert!(append_with(&original, &[off_page], TAIL).unwrap_err().contains("no page 6"));
        assert!(append_with(b"not a pdf", &[highlight()], TAIL).is_err());
    }

    /// The committed fixtures the pdf.js test reads. `HM_WRITE_PDF_FIXTURES=1 cargo test pdf_annots` rewrites them.
    #[test]
    fn committed_fixtures_match_the_writer() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/features/pdf/fixtures");
        for (name, xref_stream) in [("highlight-classic.pdf", false), ("highlight-xrefstream.pdf", true)] {
            let out = append_with(&fixture(xref_stream, None, |_, _| {}), &[highlight()], TAIL).unwrap();
            let file = dir.join(name);
            if std::env::var("HM_WRITE_PDF_FIXTURES").is_ok() {
                std::fs::create_dir_all(&dir).unwrap();
                std::fs::write(&file, &out).unwrap();
            }
            assert_eq!(std::fs::read(&file).unwrap(), out, "{name} is out of date: run with HM_WRITE_PDF_FIXTURES=1");
        }
    }
}
