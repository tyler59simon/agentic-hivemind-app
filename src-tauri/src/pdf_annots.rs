//! PDF-1 Stages B and C: write annotations (`/Highlight`, `/Underline`, `/StrikeOut`, `/Ink`, `/Text`, `/FreeText`), and change or delete
//! the ones already in a PDF, as an incremental update.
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

/// One annotation to add, or the change to one that is already in the file (when `target` is set). Geometry is in the page's default
/// user space. QuadPoints (text markup) are 8 numbers per quad in the order top-left, top-right, bottom-left, bottom-right (the order
/// Acrobat writes and readers expect, although ISO 32000 lists counterclockwise).
#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct NewAnnot {
    /// Page index from 0.
    pub page: usize,
    /// `Highlight`, `Underline`, `StrikeOut`, `Ink`, `Text` or `FreeText`; ignored for an edit or a delete.
    pub subtype: String,
    pub quad_points: Vec<f64>,
    /// `#rrggbb`. For `FreeText` the text colour. Empty on an edit: the colour stays.
    pub color: String,
    /// Opacity from 0 to 1; on an edit, `None` leaves it.
    pub opacity: Option<f64>,
    /// New text; on an edit `None` leaves it and `Some("")` clears it.
    pub contents: Option<String>,
    pub author: Option<String>,
    /// RFC 3339 timestamp; the current time when empty or unreadable.
    pub created: Option<String>,
    /// Becomes `/NM`; a new UUID when absent.
    pub id: Option<String>,
    /// `[x1, y1, x2, y2]`: the box of a `Text` (icon, top-left corner is used), `FreeText`, or the new box on a move or resize.
    pub rect: Option<Vec<f64>>,
    /// `Ink`: one list of x, y pairs per stroke.
    pub ink_list: Vec<Vec<f64>>,
    /// `Ink`: line width in points.
    pub width: Option<f64>,
    /// `FreeText`: size in points.
    pub font_size: Option<f64>,
    /// `FreeText`: 0 left, 1 centre, 2 right.
    pub align: Option<u8>,
    /// `Text`: `Comment` (default) or `Note`.
    pub icon: Option<String>,
    /// `FreeText`: background `#rrggbb`; none when absent.
    pub fill: Option<String>,
    /// Object number of an annotation already in the file (from pdf.js `id`, `12R` is 12): this entry edits it, or deletes it.
    pub target: Option<u32>,
    pub delete: bool,
}

/// What a PDF's signatures allow. `signed`: a dictionary with a `/ByteRange` array exists. `certified`: the DocMDP permission `/P` of a
/// certifying signature (1 no changes, 2 form filling and signing, 3 also annotations); 1 and 2 forbid new annotations.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub struct Security {
    pub signed: bool,
    pub certified: Option<u8>,
}

/// Find signatures by parsing, so name escapes and comments inside a `/ByteRange` do not hide one. The byte scan is a second opinion
/// that also covers a file `lopdf` cannot parse: a scan hit on a file that does not parse still counts as signed.
pub fn security(bytes: &[u8]) -> Security {
    let scan = is_signed(bytes);
    let Ok(doc) = Document::load_mem(bytes) else { return Security { signed: scan, certified: None } };
    let (signed, certified) = security_of(&doc);
    Security { signed: signed || scan, certified }
}

fn security_of(doc: &Document) -> (bool, Option<u8>) {
    // A signature's `/Reference` array holds its transform dictionary directly, so direct dictionaries and arrays are searched too.
    fn visit(doc: &Document, obj: &Object, found: &mut (bool, Option<u8>), depth: usize) {
        if depth > 16 {
            return;
        }
        let dict = match obj {
            Object::Dictionary(d) => d,
            Object::Stream(s) => &s.dict,
            Object::Array(items) => {
                items.iter().for_each(|o| visit(doc, o, found, depth + 1));
                return;
            }
            _ => return,
        };
        if matches!(dict.get(b"ByteRange"), Ok(Object::Array(a)) if a.len() >= 4) {
            found.0 = true;
        }
        if dict.get(b"TransformMethod").ok().and_then(|o| o.as_name().ok()).is_some_and(|n| n == b"DocMDP") {
            let p = dict
                .get(b"TransformParams")
                .ok()
                .and_then(|o| doc.dereference(o).ok())
                .and_then(|(_, o)| o.as_dict().ok())
                .and_then(|d| d.get(b"P").ok())
                .and_then(|o| doc.dereference(o).ok())
                .and_then(|(_, o)| o.as_i64().ok())
                .unwrap_or(2)
                .clamp(1, 3) as u8;
            found.1 = Some(found.1.map_or(p, |c| c.min(p)));
        }
        dict.iter().for_each(|(_, o)| visit(doc, o, found, depth + 1));
    }
    let mut found = (false, None);
    doc.objects.values().for_each(|o| visit(doc, o, &mut found, 0));
    found
}

/// The pages in order, with an indirect `/Kids` array followed (`lopdf`'s `get_pages` skips such a branch, which shifts every page index).
pub(crate) fn page_ids(doc: &Document) -> Vec<ObjectId> {
    fn walk(doc: &Document, id: ObjectId, out: &mut Vec<ObjectId>, depth: usize) {
        let Ok(dict) = doc.get_dictionary(id) else { return };
        let kids = dict.get(b"Kids").ok().and_then(|k| doc.dereference(k).ok()).and_then(|(_, o)| o.as_array().ok());
        match kids {
            Some(kids) if depth < 64 => {
                for kid in kids {
                    if let Object::Reference(k) = kid {
                        walk(doc, *k, out, depth + 1);
                    }
                }
            }
            Some(_) => {}
            None => out.push(id),
        }
    }
    let mut out = Vec::new();
    let root = doc.trailer.get(b"Root").ok().and_then(|o| o.as_reference().ok());
    let pages = root.and_then(|r| doc.get_dictionary(r).ok()).and_then(|c| c.get(b"Pages").ok()).and_then(|o| o.as_reference().ok());
    if let Some(p) = pages {
        walk(doc, p, &mut out, 0);
    }
    out
}

/// Signature dictionaries cannot sit in object streams, so a byte scan finds the usual ones: `/ByteRange` with four integers.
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

/// Operands and operator that set a colour of 1 (gray), 3 (RGB) or 4 (CMYK) components, for fill or stroke.
fn col_op(c: &[f64], stroke: bool) -> String {
    let nums = c.iter().map(|v| fmt_num(*v)).collect::<Vec<_>>().join(" ");
    let op = match (c.len(), stroke) {
        (1, false) => "g",
        (1, true) => "G",
        (4, false) => "k",
        (4, true) => "K",
        (_, false) => "rg",
        (_, true) => "RG",
    };
    format!("{nums} {op}")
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

/// The appearance stream content of a text markup: it draws the same markup in a viewer that ignores QuadPoints.
fn markup_content(subtype: &str, quads: &[f64], rgb: &[f64]) -> String {
    let mut s = String::new();
    for q in quads.chunks(8) {
        let (tl, tr, bl, br) = ((q[0], q[1]), (q[2], q[3]), (q[4], q[5]), (q[6], q[7]));
        match subtype {
            "Highlight" => {
                if s.is_empty() {
                    s.push_str(&format!("/GS gs {}\n", col_op(rgb, false)));
                }
                s.push_str(&format!("{} {} m {} {} l {} {} l {} {} l h f\n", fmt_num(bl.0), fmt_num(bl.1), fmt_num(br.0), fmt_num(br.1), fmt_num(tr.0), fmt_num(tr.1), fmt_num(tl.0), fmt_num(tl.1)));
            }
            _ => {
                if s.is_empty() {
                    s.push_str(&format!("/GS gs {} 1 w\n", col_op(rgb, true)));
                }
                let (x1, y1, x2, y2) = if subtype == "Underline" {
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

#[cfg(test)]
fn appearance_content(a: &NewAnnot, rgb: [f64; 3]) -> String {
    markup_content(&a.subtype, &a.quad_points, &rgb)
}

/// Strokes with round caps and joins. A stroke of one point is drawn as a dot (a 0.01 pt line with round caps, which readers that skip zero-length lines still draw).
fn ink_content(ink: &[Vec<f64>], width: f64, rgb: &[f64]) -> String {
    let mut s = format!("/GS gs {} {} w 1 J 1 j\n", col_op(rgb, true), fmt_num(width));
    for stroke in ink {
        let mut pts = stroke.chunks(2);
        let Some(first) = pts.next() else { continue };
        s.push_str(&format!("{} {} m\n", fmt_num(first[0]), fmt_num(first[1])));
        let mut n = 0;
        for p in pts {
            s.push_str(&format!("{} {} l\n", fmt_num(p[0]), fmt_num(p[1])));
            n += 1;
        }
        if n == 0 {
            s.push_str(&format!("{} {} l\n", fmt_num(first[0] + 0.01), fmt_num(first[1])));
        }
        s.push_str("S\n");
    }
    s
}

/// A speech bubble with three text lines, drawn in the annotation's rectangle, so a viewer that draws no icon of its own still shows the note.
fn text_icon_content(rect: [f64; 4], rgb: &[f64]) -> String {
    let fill = col_op(rgb, false);
    let (x, y, w, h) = (rect[0], rect[1], rect[2] - rect[0], rect[3] - rect[1]);
    let p = |fx: f64, fy: f64| format!("{} {}", fmt_num(x + w * fx), fmt_num(y + h * fy));
    format!(
        "/GS gs {fill} 0.25 0.25 0.25 RG 1 w 1 j\n{} m {} l {} l {} l {} l {} l {} l h B\n0.25 0.25 0.25 RG 0.75 w\n{} m {} l S\n{} m {} l S\n{} m {} l S\n",
        p(0.1, 0.3),
        p(0.9, 0.3),
        p(0.9, 0.95),
        p(0.1, 0.95),
        p(0.1, 0.3),
        p(0.28, 0.3),
        p(0.2, 0.05),
        p(0.22, 0.8),
        p(0.78, 0.8),
        p(0.22, 0.62),
        p(0.78, 0.62),
        p(0.22, 0.44),
        p(0.55, 0.44),
    )
}

/// PDF text string to a Rust string: UTF-16 with a byte order mark, else one byte per character (the PDFDocEncoding Latin-1 range).
fn decode_text(b: &[u8]) -> String {
    if let Some(rest) = b.strip_prefix(&[0xFE, 0xFF]) {
        String::from_utf16_lossy(&rest.chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect::<Vec<_>>())
    } else if let Some(rest) = b.strip_prefix(&[0xFF, 0xFE]) {
        String::from_utf16_lossy(&rest.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect::<Vec<_>>())
    } else {
        b.iter().map(|&c| c as char).collect()
    }
}

/// The WinAnsi (Windows 1252) byte of a character, which the standard Helvetica font draws. `None` for a character outside it.
fn win_ansi(c: char) -> Option<u8> {
    let u = c as u32;
    match u {
        0x20..=0x7e | 0xa0..=0xff => Some(u as u8),
        _ => {
            const HIGH: [(char, u8); 27] = [
                ('\u{20ac}', 0x80), ('\u{201a}', 0x82), ('\u{192}', 0x83), ('\u{201e}', 0x84), ('\u{2026}', 0x85), ('\u{2020}', 0x86),
                ('\u{2021}', 0x87), ('\u{2c6}', 0x88), ('\u{2030}', 0x89), ('\u{160}', 0x8a), ('\u{2039}', 0x8b), ('\u{152}', 0x8c),
                ('\u{17d}', 0x8e), ('\u{2018}', 0x91), ('\u{2019}', 0x92), ('\u{201c}', 0x93), ('\u{201d}', 0x94), ('\u{2022}', 0x95),
                ('\u{2013}', 0x96), ('\u{2014}', 0x97), ('\u{2dc}', 0x98), ('\u{2122}', 0x99), ('\u{161}', 0x9a), ('\u{203a}', 0x9b),
                ('\u{153}', 0x9c), ('\u{17e}', 0x9e), ('\u{178}', 0x9f),
            ];
            HIGH.iter().find(|(h, _)| *h == c).map(|(_, b)| *b)
        }
    }
}

/// Helvetica advance widths (per 1000 em) for the ASCII range; other WinAnsi characters use a close average.
fn helv_width(b: u8) -> f64 {
    const W: [u16; 95] = [
        278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584,
        556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278,
        469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260,
        334, 584,
    ];
    match b {
        0x20..=0x7e => W[(b - 0x20) as usize] as f64,
        0x85 | 0x97 | 0x99 => 1000.0,
        0x95 => 350.0,
        0x91 | 0x92 => 222.0,
        0x93 | 0x94 => 333.0,
        _ => 556.0,
    }
}

/// The text as WinAnsi lines no wider than `width` points at `size`. A character outside WinAnsi is an error, naming the first.
fn wrap_text(text: &str, width: f64, size: f64) -> Result<Vec<Vec<u8>>, String> {
    let mut lines = Vec::new();
    for para in text.replace("\r\n", "\n").replace('\r', "\n").split('\n') {
        let mut bytes = Vec::new();
        for c in para.chars() {
            let c = if c == '\t' { ' ' } else { c };
            bytes.push(win_ansi(c).ok_or_else(|| format!("The text box has the character {c:?}, which the Helvetica font of its appearance cannot draw. Remove it or use Western European text."))?);
        }
        let w = |b: &[u8]| b.iter().map(|&c| helv_width(c)).sum::<f64>() * size / 1000.0;
        let mut line: Vec<u8> = Vec::new();
        for word in bytes.split(|&c| c == b' ') {
            let mut candidate = line.clone();
            if !candidate.is_empty() {
                candidate.push(b' ');
            }
            candidate.extend(word);
            if w(&candidate) <= width || line.is_empty() && word.is_empty() {
                line = candidate;
                continue;
            }
            if !line.is_empty() {
                lines.push(std::mem::take(&mut line));
            }
            // A word wider than the box is cut where it overflows.
            let mut rest = word;
            while w(rest) > width && rest.len() > 1 {
                let mut n = 1;
                while n < rest.len() && w(&rest[..n + 1]) <= width {
                    n += 1;
                }
                lines.push(rest[..n].to_vec());
                rest = &rest[n..];
            }
            line = rest.to_vec();
        }
        lines.push(line);
    }
    Ok(lines)
}

fn freetext_content(rect: [f64; 4], text: &str, size: f64, rgb: &[f64], align: u8, fill: Option<&[f64]>) -> Result<Vec<u8>, String> {
    const PAD: f64 = 2.0;
    let (w, h) = (rect[2] - rect[0], rect[3] - rect[1]);
    let lines = wrap_text(text, (w - 2.0 * PAD).max(size), size)?;
    let mut out = b"/GS gs q\n".to_vec();
    if let Some(f) = fill {
        out.extend(format!("{} {} {} {} {} re f\n", col_op(f, false), fmt_num(rect[0]), fmt_num(rect[1]), fmt_num(w), fmt_num(h)).bytes());
    }
    out.extend(format!("{} {} {} {} re W n\nBT /Helv {} Tf {}\n", fmt_num(rect[0]), fmt_num(rect[1]), fmt_num(w), fmt_num(h), fmt_num(size), col_op(rgb, false)).bytes());
    for (i, line) in lines.iter().enumerate() {
        let lw = line.iter().map(|&c| helv_width(c)).sum::<f64>() * size / 1000.0;
        let x = match align {
            1 => rect[0] + (w - lw) / 2.0,
            2 => rect[2] - PAD - lw,
            _ => rect[0] + PAD,
        };
        let y = rect[3] - PAD - size * 0.85 - i as f64 * size * 1.2;
        out.extend(format!("1 0 0 1 {} {} Tm ", fmt_num(x), fmt_num(y)).bytes());
        write_string(&mut out, line, &StringFormat::Literal);
        out.extend(b" Tj\n");
    }
    out.extend(b"ET Q\n");
    Ok(out)
}

/// What an appearance stream draws.
struct Shape<'a> {
    subtype: &'a str,
    rect: [f64; 4],
    quads: &'a [f64],
    ink: &'a [Vec<f64>],
    width: f64,
    rgb: &'a [f64],
    opacity: f64,
    text: &'a str,
    size: f64,
    align: u8,
    fill: Option<&'a [f64]>,
}

/// The `/AP` `/N` form XObject of an annotation, with the graphics state (opacity, Multiply for a highlight) and, for a text box, the font.
fn appearance(s: &Shape) -> Result<Stream, String> {
    let content = match s.subtype {
        "Highlight" | "Underline" | "StrikeOut" => markup_content(s.subtype, s.quads, s.rgb).into_bytes(),
        "Ink" => ink_content(s.ink, s.width, s.rgb).into_bytes(),
        "Text" => text_icon_content(s.rect, s.rgb).into_bytes(),
        "FreeText" => freetext_content(s.rect, s.text, s.size, s.rgb, s.align, s.fill)?,
        other => return Err(format!("{other} annotations have no appearance this app can draw")),
    };
    let mut gs = Dictionary::new();
    gs.set("Type", Object::Name(b"ExtGState".to_vec()));
    gs.set("CA", real(s.opacity));
    gs.set("ca", real(s.opacity));
    if s.subtype == "Highlight" {
        gs.set("BM", Object::Name(b"Multiply".to_vec()));
    }
    let mut gs_map = Dictionary::new();
    gs_map.set("GS", Object::Dictionary(gs));
    let mut res = Dictionary::new();
    res.set("ExtGState", Object::Dictionary(gs_map));
    if s.subtype == "FreeText" {
        let mut font = Dictionary::new();
        font.set("Type", Object::Name(b"Font".to_vec()));
        font.set("Subtype", Object::Name(b"Type1".to_vec()));
        font.set("BaseFont", Object::Name(b"Helvetica".to_vec()));
        font.set("Encoding", Object::Name(b"WinAnsiEncoding".to_vec()));
        let mut fonts = Dictionary::new();
        fonts.set("Helv", Object::Dictionary(font));
        res.set("Font", Object::Dictionary(fonts));
    }
    let mut sd = Dictionary::new();
    sd.set("Type", Object::Name(b"XObject".to_vec()));
    sd.set("Subtype", Object::Name(b"Form".to_vec()));
    sd.set("BBox", real_array(&s.rect));
    sd.set("Resources", Object::Dictionary(res));
    Ok(Stream::new(sd, content))
}

fn rect4(v: &Option<Vec<f64>>) -> Result<[f64; 4], String> {
    match v.as_deref() {
        Some([a, b, c, d]) if [a, b, c, d].iter().all(|x| x.is_finite()) => Ok([a.min(*c), b.min(*d), a.max(*c), b.max(*d)]),
        _ => Err("An annotation has no valid rectangle".into()),
    }
}

/// The 20 by 20 point icon box of a sticky note, anchored at the top-left corner of the given rectangle.
fn icon_rect(r: [f64; 4]) -> [f64; 4] {
    [r[0], r[3] - 20.0, r[0] + 20.0, r[3]]
}

fn check_ink(ink: &[Vec<f64>]) -> Result<(), String> {
    if ink.is_empty() || ink.iter().any(|s| s.len() < 2 || s.len() % 2 != 0 || s.iter().any(|v| !v.is_finite())) {
        return Err("A freehand drawing has no valid strokes".into());
    }
    Ok(())
}

fn ink_bounds(ink: &[Vec<f64>], pad: f64) -> [f64; 4] {
    let xs = ink.iter().flat_map(|s| s.iter().step_by(2).copied());
    let ys = ink.iter().flat_map(|s| s.iter().skip(1).step_by(2).copied());
    [xs.clone().fold(f64::MAX, f64::min) - pad, ys.clone().fold(f64::MAX, f64::min) - pad, xs.fold(f64::MIN, f64::max) + pad, ys.fold(f64::MIN, f64::max) + pad]
}

fn clamp_opt(v: Option<f64>) -> Option<f64> {
    v.filter(|v| v.is_finite()).map(|v| v.clamp(0.0, 1.0))
}

fn clamp_width(v: Option<f64>) -> f64 {
    v.filter(|v| v.is_finite()).unwrap_or(2.0).clamp(0.1, 100.0)
}

fn clamp_size(v: Option<f64>) -> f64 {
    v.filter(|v| v.is_finite()).unwrap_or(12.0).clamp(4.0, 200.0)
}

fn stamp_common(d: &mut Dictionary, a: &NewAnnot) {
    if let Some(t) = a.author.as_deref().filter(|t| !t.is_empty()) {
        d.set("T", text_string(t));
    }
    d.set("M", text_string(&pdf_date(a.created.as_deref())));
}

/// A new annotation: its appearance stream and its dictionary, as objects of the revision. Returns the annotation's object id.
fn add_annotation(rev: &mut Revision, a: &NewAnnot, page_id: ObjectId) -> Result<ObjectId, String> {
    let rgb = parse_color(&a.color)?;
    let opacity = clamp_opt(a.opacity).unwrap_or(1.0);
    let mut d = Dictionary::new();
    d.set("Type", Object::Name(b"Annot".to_vec()));
    d.set("Subtype", Object::Name(a.subtype.clone().into_bytes()));
    let text = a.contents.as_deref().unwrap_or("");
    let width = clamp_width(a.width);
    let size = clamp_size(a.font_size);
    let align = a.align.unwrap_or(0).min(2);
    let fill = a.fill.as_deref().filter(|f| !f.is_empty()).map(parse_color).transpose()?;
    let mut flags = 4;
    let rect = match a.subtype.as_str() {
        "Highlight" | "Underline" | "StrikeOut" => {
            if a.quad_points.is_empty() || a.quad_points.len() % 8 != 0 || a.quad_points.iter().any(|v| !v.is_finite()) {
                return Err("An annotation has no valid QuadPoints".into());
            }
            d.set("QuadPoints", real_array(&a.quad_points));
            let pad = if a.subtype == "Highlight" { 0.0 } else { 1.0 };
            let xs = a.quad_points.iter().step_by(2).copied();
            let ys = a.quad_points.iter().skip(1).step_by(2).copied();
            [xs.clone().fold(f64::MAX, f64::min) - pad, ys.clone().fold(f64::MAX, f64::min) - pad, xs.fold(f64::MIN, f64::max) + pad, ys.fold(f64::MIN, f64::max) + pad]
        }
        "Ink" => {
            check_ink(&a.ink_list)?;
            d.set("InkList", Object::Array(a.ink_list.iter().map(|s| real_array(s)).collect()));
            let mut bs = Dictionary::new();
            bs.set("W", real(width));
            bs.set("S", Object::Name(b"S".to_vec()));
            d.set("BS", Object::Dictionary(bs));
            ink_bounds(&a.ink_list, width / 2.0)
        }
        "Text" => {
            flags = 28; // print, no zoom, no rotate: the icon keeps its size and stays upright
            d.set("Name", Object::Name(a.icon.clone().filter(|i| i == "Note").unwrap_or_else(|| "Comment".into()).into_bytes()));
            d.set("Open", Object::Boolean(false));
            icon_rect(rect4(&a.rect)?)
        }
        "FreeText" => {
            if text.trim().is_empty() {
                return Err("The text box has no text".into());
            }
            d.set("DA", Object::string_literal(format!("/Helv {} Tf {}", fmt_num(size), col_op(&rgb, false))));
            d.set("Q", i64::from(align));
            let mut bs = Dictionary::new();
            bs.set("W", 0i64);
            d.set("BS", Object::Dictionary(bs));
            if let Some(f) = fill {
                d.set("C", real_array(&f));
            }
            rect4(&a.rect)?
        }
        other => return Err(format!("{other} annotations cannot be added")),
    };
    let ap = appearance(&Shape { subtype: &a.subtype, rect, quads: &a.quad_points, ink: &a.ink_list, width, rgb: &rgb, opacity, text, size, align, fill: fill.as_ref().map(|f| &f[..]) })?;
    let ap_id = rev.alloc();
    rev.objects.insert(ap_id, (0, Object::Stream(ap)));
    d.set("Rect", real_array(&rect));
    if a.subtype != "FreeText" {
        d.set("C", real_array(&rgb));
    }
    d.set("CA", real(opacity));
    stamp_common(&mut d, a);
    if !text.is_empty() {
        d.set("Contents", text_string(text));
    }
    let nm = a.id.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    d.set("NM", text_string(&nm));
    d.set("F", flags);
    d.set("P", Object::Reference(page_id));
    let mut apd = Dictionary::new();
    apd.set("N", Object::Reference((ap_id, 0)));
    d.set("AP", Object::Dictionary(apd));
    let id = rev.alloc();
    rev.objects.insert(id, (0, Object::Dictionary(d)));
    Ok((id, 0))
}

pub(crate) fn nums(doc: &Document, o: &Object) -> Vec<f64> {
    match doc.dereference(o).map(|(_, o)| o) {
        Ok(Object::Array(a)) => a.iter().filter_map(|x| doc.dereference(x).ok().and_then(|(_, x)| x.as_float().ok()).map(f64::from)).collect(),
        _ => Vec::new(),
    }
}

fn dict_nums(doc: &Document, d: &Dictionary, key: &[u8]) -> Vec<f64> {
    d.get(key).map(|o| nums(doc, o)).unwrap_or_default()
}

/// Size and colour (gray, RGB or CMYK) from a `/DA` string such as `/Helv 12 Tf 0 0 0 rg` or `0 g /Helv 12 Tf`.
fn parse_da(da: &str) -> (Option<f64>, Option<Vec<f64>>) {
    let t: Vec<&str> = da.split_whitespace().collect();
    let size = t.iter().position(|w| *w == "Tf").and_then(|i| i.checked_sub(1)).and_then(|i| t[i].parse::<f64>().ok());
    let colour = [("rg", 3usize), ("g", 1), ("k", 4)].iter().find_map(|(op, n)| {
        let i = t.iter().position(|w| w == op)?;
        let from = i.checked_sub(*n)?;
        t[from..i].iter().map(|v| v.parse::<f64>().ok()).collect::<Option<Vec<f64>>>()
    });
    (size, colour)
}

/// Change an annotation that is already in the file. The object is written again with the same number and generation. `/Contents`
/// and `/M` change for every kind and the old appearance is kept; the appearance is drawn again only when something it shows changes
/// (colour, box, text of a text box), and only for the kinds this app can draw: other kinds refuse a colour or box change.
fn edit_annotation(rev: &mut Revision, doc: &Document, id: ObjectId, a: &NewAnnot) -> Result<(), String> {
    let mut d = doc.get_dictionary(id).map_err(|_| format!("Annotation {} could not be read", id.0))?.clone();
    let subtype = d.get(b"Subtype").ok().and_then(|o| o.as_name().ok()).map(|n| String::from_utf8_lossy(n).into_owned()).unwrap_or_default();
    let drawable = matches!(subtype.as_str(), "Highlight" | "Underline" | "StrikeOut" | "Ink" | "Text" | "FreeText");
    let recolour = !a.color.is_empty();
    let moved = a.rect.is_some();
    if (recolour || moved || a.opacity.is_some() || a.font_size.is_some()) && !drawable {
        return Err(format!("A {subtype} annotation cannot be recoloured, moved or resized here, only its contents can change"));
    }
    if moved && matches!(subtype.as_str(), "Highlight" | "Underline" | "StrikeOut") {
        return Err(format!("A {subtype} annotation follows its text and cannot be moved or resized"));
    }
    if let Some(c) = &a.contents {
        if c.is_empty() {
            d.remove(b"Contents");
        } else {
            d.set("Contents", text_string(c));
        }
    }
    d.set("M", text_string(&pdf_date(a.created.as_deref())));
    let contents = d.get(b"Contents").ok().and_then(|o| doc.dereference(o).ok()).and_then(|(_, o)| o.as_str().ok().map(decode_text)).unwrap_or_default();
    let regenerate = drawable && (recolour || moved || a.opacity.is_some() || a.font_size.is_some() || a.align.is_some() || (subtype == "FreeText" && a.contents.is_some()));
    if regenerate {
        let old_rect = dict_nums(doc, &d, b"Rect");
        let old_rect = if let [x1, y1, x2, y2] = old_rect[..] { [x1.min(x2), y1.min(y2), x1.max(x2), y1.max(y2)] } else { return Err("The annotation has no rectangle".into()) };
        let (da_size, da_colour) = parse_da(&d.get(b"DA").ok().and_then(|o| doc.dereference(o).ok()).and_then(|(_, o)| o.as_str().ok().map(decode_text)).unwrap_or_default());
        let old_c = dict_nums(doc, &d, b"C");
        // A colour keeps its colour space (gray, RGB or CMYK) unless the user picks a new one, which is RGB.
        let valid = |v: &Vec<f64>| matches!(v.len(), 1 | 3 | 4);
        let rgb: Vec<f64> = if recolour {
            parse_color(&a.color)?.to_vec()
        } else if subtype == "FreeText" {
            da_colour.unwrap_or_else(|| vec![0.0; 3])
        } else if valid(&old_c) {
            old_c.clone()
        } else {
            vec![1.0, 0.92, 0.23]
        };
        let opacity = clamp_opt(a.opacity).or_else(|| d.get(b"CA").ok().and_then(|o| o.as_float().ok()).map(|v| f64::from(v).clamp(0.0, 1.0))).unwrap_or(1.0);
        let rect = match &a.rect {
            Some(_) if subtype == "Text" => icon_rect(rect4(&a.rect)?),
            Some(_) => rect4(&a.rect)?,
            None => old_rect,
        };
        let quads = dict_nums(doc, &d, b"QuadPoints");
        let mut ink: Vec<Vec<f64>> = d.get(b"InkList").ok().and_then(|o| doc.dereference(o).ok()).and_then(|(_, o)| o.as_array().ok().map(|s| s.iter().map(|x| nums(doc, x)).collect())).unwrap_or_default();
        if subtype == "Ink" {
            check_ink(&ink)?;
            let (ow, oh) = (old_rect[2] - old_rect[0], old_rect[3] - old_rect[1]);
            let (sx, sy) = (if ow > 1e-6 { (rect[2] - rect[0]) / ow } else { 1.0 }, if oh > 1e-6 { (rect[3] - rect[1]) / oh } else { 1.0 });
            for s in &mut ink {
                for p in s.chunks_exact_mut(2) {
                    p[0] = rect[0] + (p[0] - old_rect[0]) * sx;
                    p[1] = rect[1] + (p[1] - old_rect[1]) * sy;
                }
            }
            d.set("InkList", Object::Array(ink.iter().map(|s| real_array(s)).collect()));
        }
        let width = d
            .get(b"BS")
            .ok()
            .and_then(|o| doc.dereference(o).ok())
            .and_then(|(_, o)| o.as_dict().ok())
            .and_then(|b| b.get(b"W").ok())
            .and_then(|o| o.as_float().ok())
            .map(f64::from)
            .or_else(|| dict_nums(doc, &d, b"Border").get(2).copied())
            .unwrap_or(1.0);
        let size = a.font_size.filter(|v| v.is_finite()).map(|v| v.clamp(4.0, 200.0)).or(da_size).unwrap_or(12.0);
        let align = a.align.map(|v| v.min(2)).or_else(|| d.get(b"Q").ok().and_then(|o| o.as_i64().ok()).map(|v| v.clamp(0, 2) as u8)).unwrap_or(0);
        let fill: Option<Vec<f64>> = if subtype == "FreeText" { [dict_nums(doc, &d, b"IC"), old_c.clone()].into_iter().find(|v| valid(v)) } else { None };
        if subtype == "FreeText" {
            d.set("DA", Object::string_literal(format!("/Helv {} Tf {}", fmt_num(size), col_op(&rgb, false))));
            d.set("Q", i64::from(align));
            // The rich-text sources would disagree with the new text.
            d.remove(b"RC");
            d.remove(b"DS");
            if contents.trim().is_empty() {
                return Err("The text box has no text".into());
            }
        } else if recolour {
            d.set("C", real_array(&rgb));
        }
        if a.opacity.is_some() {
            d.set("CA", real(opacity));
        }
        if moved {
            d.set("Rect", real_array(&rect));
        }
        let ap = appearance(&Shape { subtype: &subtype, rect, quads: &quads, ink: &ink, width, rgb: &rgb, opacity, text: &contents, size, align, fill: fill.as_deref() })?;
        let ap_id = rev.alloc();
        rev.objects.insert(ap_id, (0, Object::Stream(ap)));
        let mut apd = Dictionary::new();
        apd.set("N", Object::Reference((ap_id, 0)));
        d.set("AP", Object::Dictionary(apd));
    }
    rev.objects.insert(id.0, (id.1, Object::Dictionary(d)));
    Ok(())
}

struct Revision {
    /// New or replaced objects, by object number.
    objects: BTreeMap<u32, (u16, Object)>,
    next_id: u32,
}

impl Revision {
    fn alloc(&mut self) -> u32 {
        let id = self.next_id;
        self.next_id += 1;
        id
    }
}

/// Append the annotations to `original` and return the whole new file. Fails, writing nothing, for an encrypted or unreadable file.
pub fn append_annotations(original: &[u8], annots: &[NewAnnot]) -> Result<Vec<u8>, String> {
    append_limited(original, annots, *uuid::Uuid::new_v4().as_bytes(), files::MAX_READ)
}

fn append_with(original: &[u8], annots: &[NewAnnot], id_tail: [u8; 16]) -> Result<Vec<u8>, String> {
    append_limited(original, annots, id_tail, files::MAX_READ)
}

/// `limit`: the size the result may not pass, the 64 MB `pdf_save` enforces.
fn append_limited(original: &[u8], annots: &[NewAnnot], id_tail: [u8; 16], limit: u64) -> Result<Vec<u8>, String> {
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
    if matches!(security_of(&doc).1, Some(1 | 2)) {
        return Err("This PDF is certified and does not allow changes, so annotations cannot be added to it".into());
    }
    let prev = last_startxref(original).ok_or("This PDF has no startxref, so annotations were not added")?;
    let pages = page_ids(&doc);
    let prev_size = doc.trailer.get(b"Size").ok().and_then(|o| o.as_i64().ok()).unwrap_or(0).max(0) as u32;
    let mut rev = Revision { objects: BTreeMap::new(), next_id: doc.max_id.max(prev_size.saturating_sub(1)) + 1 };
    let mut by_page: BTreeMap<usize, Vec<&NewAnnot>> = BTreeMap::new();
    for a in annots {
        by_page.entry(a.page).or_default().push(a);
    }
    let mut touched = std::collections::HashSet::new();
    for (page_index, list) in by_page {
        let &page_id = pages.get(page_index).ok_or_else(|| format!("The PDF has no page {}", page_index + 1))?;
        let mut page = doc.get_dictionary(page_id).map_err(|e| format!("Page {} could not be read: {e}", page_index + 1))?.clone();
        // The page's annotation list as it is now; deletes and adds change it, an edit does not.
        let (arr_id, mut arr) = match page.get(b"Annots").ok().cloned() {
            Some(Object::Reference(arr_id)) => (
                Some(arr_id),
                doc.get_object(arr_id).and_then(|o| o.as_array().cloned()).map_err(|_| format!("The /Annots of page {} is not an array", page_index + 1))?,
            ),
            Some(Object::Array(arr)) => (None, arr),
            Some(Object::Null) | None => (None, Vec::new()),
            Some(_) => return Err(format!("The /Annots of page {} is not an array", page_index + 1)),
        };
        let mut list_changed = false;
        for a in list {
            if let Some(target) = a.target {
                if !touched.insert(target) {
                    return Err(format!("Annotation {target} is changed twice in one save"));
                }
                let id = arr
                    .iter()
                    .find_map(|o| o.as_reference().ok().filter(|r| r.0 == target))
                    .ok_or_else(|| format!("Annotation {target} is not on page {}", page_index + 1))?;
                if a.delete {
                    let popup = doc.get_dictionary(id).ok().and_then(|d| d.get(b"Popup").ok()).and_then(|o| o.as_reference().ok());
                    arr.retain(|o| o.as_reference().map_or(true, |r| r != id && Some(r) != popup));
                    list_changed = true;
                } else {
                    edit_annotation(&mut rev, &doc, id, a)?;
                }
            } else {
                let id = add_annotation(&mut rev, a, page_id)?;
                arr.push(Object::Reference(id));
                list_changed = true;
            }
        }
        if !list_changed {
            continue;
        }
        match arr_id {
            Some(arr_id) => {
                rev.objects.insert(arr_id.0, (arr_id.1, Object::Array(arr)));
            }
            None => {
                page.set("Annots", Object::Array(arr));
                rev.objects.insert(page_id.0, (page_id.1, Object::Dictionary(page)));
            }
        }
    }
    let next_id = rev.next_id;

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
    if out.len() as u64 > limit {
        return Err("Adding the annotations would take the PDF past the 64 MB save limit, so nothing was written".into());
    }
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
            opacity: Some(0.4),
            contents: Some("Note \u{e9}".into()),
            author: Some("Tyler".into()),
            created: Some("2026-12-02T10:30:00Z".into()),
            id: Some("hm-test-1".into()),
            ..Default::default()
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

    /// A classic-xref PDF written by hand from page-tree object bodies (object 1 is the catalog), so its text is exactly as given.
    fn hand_pdf(bodies: &[&str]) -> Vec<u8> {
        let mut out = b"%PDF-1.5
".to_vec();
        let mut offsets = Vec::new();
        for (i, body) in bodies.iter().enumerate() {
            offsets.push(out.len());
            out.extend(format!("{} 0 obj
{body}
endobj
", i + 1).bytes());
        }
        let xref = out.len();
        out.extend(format!("xref
0 {}
0000000000 65535 f 
", bodies.len() + 1).bytes());
        for o in offsets {
            out.extend(format!("{o:010} 00000 n 
").bytes());
        }
        out.extend(format!("trailer
<< /Size {} /Root 1 0 R >>
startxref
{xref}
%%EOF
", bodies.len() + 1).bytes());
        out
    }

    const PAGE: &str = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>";

    fn signed_by_hand(range_key: &str, reference: &str) -> Vec<u8> {
        let sig = format!("<< /Type /Sig /Filter /Adobe.PPKLite /{range_key} [0 10 20 30] /Contents <00> {reference} >>");
        hand_pdf(&["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", PAGE, &sig])
    }

    #[test]
    fn a_signature_is_found_by_parsing_even_when_the_byte_scan_misses_it() {
        let escaped = signed_by_hand("#42yteRange", "");
        assert!(!is_signed(&escaped), "the byte scan alone misses a name written with an escape");
        assert_eq!(security(&escaped), Security { signed: true, certified: None });
        assert_eq!(security(&signed_by_hand("ByteRange", "")).signed, true);
        assert_eq!(security(&hand_pdf(&["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", PAGE])).signed, false);
        // A file that does not parse but has the usual signature text still counts as signed.
        assert!(security(b"%PDF-1.4
1 0 obj<< /ByteRange [0 1 2 3] >>endobj
").signed);
    }

    #[test]
    fn a_certified_file_forbids_annotations_unless_it_allows_them() {
        let with_p = |p: &str| signed_by_hand("ByteRange", &format!("/Reference [<< /Type /SigRef /TransformMethod /DocMDP /TransformParams << /Type /TransformParams /P {p} /V /1.2 >> >>]"));
        for (p, certified) in [("1", 1), ("2", 2), ("3", 3)] {
            let original = with_p(p);
            assert_eq!(security(&original).certified, Some(certified));
            let result = append_with(&original, &[highlight()], TAIL);
            if certified == 3 {
                assert!(result.unwrap().starts_with(&original));
            } else {
                assert!(result.unwrap_err().contains("certified"));
            }
        }
        let missing_p = signed_by_hand("ByteRange", "/Reference [<< /TransformMethod /DocMDP /TransformParams << /V /1.2 >> >>]");
        assert_eq!(security(&missing_p).certified, Some(2));
    }

    #[test]
    fn pages_under_an_indirect_kids_array_are_counted() {
        let original = hand_pdf(&["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids 4 0 R /Count 1 >>", PAGE, "[3 0 R]"]);
        let out = append_with(&original, &[highlight()], TAIL).unwrap();
        assert!(out.starts_with(&original));
        // `lopdf` itself does not list this page, so the page is read by its object number.
        let doc = Document::load_mem(&out).unwrap();
        assert_eq!(doc.get_dictionary((3, 0)).unwrap().get(b"Annots").unwrap().as_array().unwrap().len(), 1);
    }

    #[test]
    fn a_result_over_the_save_limit_is_refused() {
        let original = fixture(false, None, |_, _| {});
        let err = append_limited(&original, &[highlight()], TAIL, original.len() as u64 + 10).unwrap_err();
        assert!(err.contains("64 MB"), "{err}");
        assert!(append_limited(&original, &[highlight()], TAIL, original.len() as u64 + 100_000).is_ok());
    }

    fn ink() -> NewAnnot {
        NewAnnot {
            page: 0,
            subtype: "Ink".into(),
            color: "#dc2626".into(),
            ink_list: vec![vec![100.0, 100.0, 150.0, 140.0, 200.0, 100.0], vec![300.0, 300.0]],
            width: Some(3.0),
            created: Some("2026-12-02T10:30:00Z".into()),
            id: Some("hm-ink-1".into()),
            ..Default::default()
        }
    }

    fn note() -> NewAnnot {
        NewAnnot {
            page: 0,
            subtype: "Text".into(),
            color: "#fef08a".into(),
            rect: Some(vec![72.0, 700.0, 92.0, 680.0]),
            contents: Some("Check this".into()),
            author: Some("Tyler".into()),
            created: Some("2026-12-02T10:30:00Z".into()),
            id: Some("hm-note-1".into()),
            ..Default::default()
        }
    }

    fn textbox() -> NewAnnot {
        NewAnnot {
            page: 0,
            subtype: "FreeText".into(),
            color: "#1d4ed8".into(),
            rect: Some(vec![100.0, 500.0, 220.0, 560.0]),
            contents: Some("Hello wrapped text, long enough to take more than one line in this box".into()),
            font_size: Some(14.0),
            align: Some(1),
            created: Some("2026-12-02T10:30:00Z".into()),
            id: Some("hm-text-1".into()),
            ..Default::default()
        }
    }

    fn edit(target: u32) -> NewAnnot {
        NewAnnot { page: 0, target: Some(target), created: Some("2026-12-03T08:00:00Z".into()), ..Default::default() }
    }

    /// The annotation object ids of page 1, in `/Annots` order.
    fn annot_ids(bytes: &[u8]) -> Vec<ObjectId> {
        let doc = Document::load_mem(bytes).unwrap();
        let page = doc.get_dictionary(page_ids(&doc)[0]).unwrap();
        let (_, arr) = doc.dereference(page.get(b"Annots").unwrap()).unwrap();
        arr.as_array().unwrap().iter().map(|o| o.as_reference().unwrap()).collect()
    }

    fn dict_of(bytes: &[u8], id: ObjectId) -> (Document, Dictionary) {
        let doc = Document::load_mem(bytes).unwrap();
        let d = doc.get_dictionary(id).unwrap().clone();
        (doc, d)
    }

    fn ap_content(doc: &Document, d: &Dictionary) -> String {
        let ap = d.get(b"AP").unwrap().as_dict().unwrap().get(b"N").unwrap().as_reference().unwrap();
        String::from_utf8_lossy(&doc.get_object(ap).unwrap().as_stream().unwrap().content).into_owned()
    }

    fn floats(d: &Dictionary, key: &[u8]) -> Vec<f32> {
        d.get(key).unwrap().as_array().unwrap().iter().map(|o| o.as_float().unwrap()).collect()
    }

    #[test]
    fn appends_ink_a_note_and_a_text_box_to_both_xref_styles() {
        for xref_stream in [false, true] {
            let original = fixture(xref_stream, None, |_, _| {});
            let out = append_with(&original, &[ink(), note(), textbox()], TAIL).unwrap();
            assert!(out.starts_with(&original));
            let ids = annot_ids(&out);
            assert_eq!(ids.len(), 3);

            let (doc, d) = dict_of(&out, ids[0]);
            assert_eq!(d.get(b"Subtype").unwrap().as_name().unwrap(), b"Ink");
            let strokes: Vec<Vec<f32>> = d.get(b"InkList").unwrap().as_array().unwrap().iter().map(|s| s.as_array().unwrap().iter().map(|o| o.as_float().unwrap()).collect()).collect();
            assert_eq!(strokes, vec![vec![100.0, 100.0, 150.0, 140.0, 200.0, 100.0], vec![300.0, 300.0]]);
            assert_eq!(d.get(b"BS").unwrap().as_dict().unwrap().get(b"W").unwrap().as_float().unwrap(), 3.0);
            assert_eq!(floats(&d, b"Rect"), vec![98.5, 98.5, 301.5, 301.5]);
            let ap = ap_content(&doc, &d);
            assert!(ap.contains("3 w 1 J 1 j") && ap.contains("100 100 m") && ap.contains("150 140 l") && ap.contains("300 300 m\n300.01 300 l\nS"), "{ap}");

            let (doc, d) = dict_of(&out, ids[1]);
            assert_eq!(d.get(b"Subtype").unwrap().as_name().unwrap(), b"Text");
            assert_eq!(floats(&d, b"Rect"), vec![72.0, 680.0, 92.0, 700.0]);
            assert_eq!(d.get(b"Name").unwrap().as_name().unwrap(), b"Comment");
            assert_eq!(d.get(b"Open").unwrap().as_bool().unwrap(), false);
            assert_eq!(d.get(b"F").unwrap().as_i64().unwrap(), 28);
            assert_eq!(d.get(b"Contents").unwrap().as_str().unwrap(), b"Check this");
            assert_eq!(d.get(b"T").unwrap().as_str().unwrap(), b"Tyler");
            assert!(d.get(b"Popup").is_err(), "no /Popup is written");
            assert!(ap_content(&doc, &d).contains(" B\n"));

            let (doc, d) = dict_of(&out, ids[2]);
            assert_eq!(d.get(b"Subtype").unwrap().as_name().unwrap(), b"FreeText");
            assert_eq!(floats(&d, b"Rect"), vec![100.0, 500.0, 220.0, 560.0]);
            assert_eq!(d.get(b"DA").unwrap().as_str().unwrap(), b"/Helv 14 Tf 0.1137 0.3059 0.8471 rg");
            assert_eq!(d.get(b"Q").unwrap().as_i64().unwrap(), 1);
            let ap = ap_content(&doc, &d);
            assert!(ap.contains("/Helv 14 Tf") && ap.matches(" Tj").count() >= 3, "{ap}");
            let apn = d.get(b"AP").unwrap().as_dict().unwrap().get(b"N").unwrap().as_reference().unwrap();
            let res = doc.get_object(apn).unwrap().as_stream().unwrap().dict.get(b"Resources").unwrap().as_dict().unwrap().clone();
            let helv = res.get(b"Font").unwrap().as_dict().unwrap().get(b"Helv").unwrap().as_dict().unwrap();
            assert_eq!(helv.get(b"BaseFont").unwrap().as_name().unwrap(), b"Helvetica");
            assert_eq!(helv.get(b"Encoding").unwrap().as_name().unwrap(), b"WinAnsiEncoding");
        }
    }

    #[test]
    fn a_text_box_draws_winansi_text_and_refuses_other_characters() {
        let original = fixture(false, None, |_, _| {});
        let mut t = textbox();
        t.contents = Some("Caf\u{e9} \u{201c}quoted\u{201d} \u{20ac}5".into());
        let out = append_with(&original, &[t], TAIL).unwrap();
        let (doc, d) = dict_of(&out, annot_ids(&out)[0]);
        let ap = ap_content(&doc, &d);
        assert!(ap.contains("Caf\\351") && ap.contains("\\223quoted\\224") && ap.contains("\\2005"), "{ap}");
        // The /Contents string keeps the full Unicode text.
        assert_eq!(decode_text(d.get(b"Contents").unwrap().as_str().unwrap()), "Caf\u{e9} \u{201c}quoted\u{201d} \u{20ac}5");
        let mut bad = textbox();
        bad.contents = Some("\u{65e5}\u{672c}".into());
        let err = append_with(&original, &[bad], TAIL).unwrap_err();
        assert!(err.contains("cannot draw"), "{err}");
        let mut empty = textbox();
        empty.contents = Some("  ".into());
        assert!(append_with(&original, &[empty], TAIL).unwrap_err().contains("no text"));
        let mut no_strokes = ink();
        no_strokes.ink_list = vec![];
        assert!(append_with(&original, &[no_strokes], TAIL).is_err());
    }

    #[test]
    fn an_edit_rewrites_the_same_object_with_new_contents_and_a_new_appearance() {
        let original = fixture(false, None, |_, _| {});
        let one = append_with(&original, &[highlight(), ink(), textbox()], TAIL).unwrap();
        let ids = annot_ids(&one);
        let (_, old_text) = dict_of(&one, ids[2]);
        let old_ap = old_text.get(b"AP").unwrap().as_dict().unwrap().get(b"N").unwrap().as_reference().unwrap();

        // Text box: new text redraws it.
        let mut e = edit(ids[2].0);
        e.contents = Some("Changed words".into());
        let out = append_with(&one, &[e], TAIL).unwrap();
        assert!(out.starts_with(&one));
        assert_eq!(annot_ids(&out), ids, "the page's /Annots is not touched by an edit");
        let new_objects = String::from_utf8_lossy(&out[one.len()..]).into_owned();
        assert!(new_objects.contains(&format!("{} 0 obj", ids[2].0)), "the same object number is written again");
        let (doc, d) = dict_of(&out, ids[2]);
        assert_eq!(d.get(b"Contents").unwrap().as_str().unwrap(), b"Changed words");
        assert_eq!(d.get(b"NM").unwrap().as_str().unwrap(), b"hm-text-1");
        assert_ne!(d.get(b"M").unwrap().as_str().unwrap(), old_text.get(b"M").unwrap().as_str().unwrap());
        assert_ne!(d.get(b"AP").unwrap().as_dict().unwrap().get(b"N").unwrap().as_reference().unwrap(), old_ap);
        assert!(ap_content(&doc, &d).contains("(Changed words) Tj"));
        assert!(d.get(b"DA").unwrap().as_str().unwrap().starts_with(b"/Helv 14 Tf"));

        // Ink: recolour and move; the strokes move with the box and the old strokes stay in the earlier revision.
        let mut e = edit(ids[1].0);
        e.color = "#2563eb".into();
        e.rect = Some(vec![108.5, 98.5, 311.5, 301.5]);
        let out = append_with(&one, &[e], TAIL).unwrap();
        let (doc, d) = dict_of(&out, ids[1]);
        assert_eq!(floats(&d, b"Rect"), vec![108.5, 98.5, 311.5, 301.5]);
        assert_eq!(d.get(b"InkList").unwrap().as_array().unwrap()[0].as_array().unwrap()[0].as_float().unwrap(), 110.0);
        assert_eq!(floats(&d, b"C"), vec![0.1451, 0.3882, 0.9216]);
        let ap = ap_content(&doc, &d);
        assert!(ap.contains("110 100 m") && ap.contains("0.1451 0.3882 0.9216 RG"), "{ap}");
        assert_eq!(d.get(b"BS").unwrap().as_dict().unwrap().get(b"W").unwrap().as_float().unwrap(), 3.0);

        // Own highlight: contents only keep the appearance object; a colour change draws it again; a move is refused.
        let (_, old_h) = dict_of(&one, ids[0]);
        let mut e = edit(ids[0].0);
        e.contents = Some("A comment".into());
        let out = append_with(&one, &[e], TAIL).unwrap();
        let (_, d) = dict_of(&out, ids[0]);
        assert_eq!(d.get(b"Contents").unwrap().as_str().unwrap(), b"A comment");
        assert_eq!(d.get(b"AP").unwrap(), old_h.get(b"AP").unwrap());
        let mut e = edit(ids[0].0);
        e.color = "#00ff00".into();
        let out = append_with(&one, &[e], TAIL).unwrap();
        let (doc, d) = dict_of(&out, ids[0]);
        assert!(ap_content(&doc, &d).contains("0 1 0 rg"));
        let mut e = edit(ids[0].0);
        e.rect = Some(vec![0.0, 0.0, 10.0, 10.0]);
        assert!(append_with(&one, &[e], TAIL).unwrap_err().contains("cannot be moved"));
    }

    #[test]
    fn a_delete_removes_the_reference_and_keeps_every_original_byte() {
        for indirect in [false, true] {
            let original = fixture(false, None, |doc, page_id| {
                if indirect {
                    let arr = doc.add_object(Object::Array(vec![]));
                    doc.get_dictionary_mut(page_id).unwrap().set("Annots", arr);
                }
            });
            let one = append_with(&original, &[highlight(), ink(), note()], TAIL).unwrap();
            let ids = annot_ids(&one);
            let mut del = edit(ids[1].0);
            del.delete = true;
            let out = append_with(&one, &[del], TAIL).unwrap();
            assert!(out.starts_with(&one));
            assert_eq!(annot_ids(&out), vec![ids[0], ids[2]]);
            // Deleting what is not on the page, or changing one object twice, writes nothing.
            let mut gone = edit(9999);
            gone.delete = true;
            assert!(append_with(&one, &[gone], TAIL).unwrap_err().contains("not on page 1"));
            let mut twice = edit(ids[0].0);
            twice.contents = Some("x".into());
            assert!(append_with(&one, &[twice.clone(), twice], TAIL).unwrap_err().contains("twice"));
        }
    }

    /// A PDF another app might write: a Square with its own appearance, a Link, and a Popup that belongs to the Square.
    fn foreign() -> Vec<u8> {
        hand_pdf(&[
            "<< /Type /Catalog /Pages 2 0 R >>",
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Annots [4 0 R 6 0 R 7 0 R] >>",
            "<< /Type /Annot /Subtype /Square /Rect [50 50 150 100] /Contents (old) /C [1 0 0] /AP << /N 5 0 R >> /Popup 6 0 R /T (Someone) >>",
            "<< /Type /XObject /Subtype /Form /BBox [50 50 150 100] /Length 26 >>\nstream\n1 0 0 RG 50 50 100 50 re S\nendstream",
            "<< /Type /Annot /Subtype /Popup /Rect [200 50 300 100] /Parent 4 0 R /Open false >>",
            "<< /Type /Annot /Subtype /Link /Rect [10 10 60 30] /Border [0 0 0] /A << /S /URI /URI (https://example.com) >> >>",
        ])
    }

    #[test]
    fn another_apps_annotation_keeps_its_appearance_unless_a_drawable_change_is_asked() {
        let original = foreign();
        let mut e = edit(4);
        e.contents = Some("Reply \u{e9}".into());
        let out = append_with(&original, &[e], TAIL).unwrap();
        assert!(out.starts_with(&original));
        let (_, d) = dict_of(&out, (4, 0));
        assert_eq!(decode_text(d.get(b"Contents").unwrap().as_str().unwrap()), "Reply \u{e9}");
        assert_eq!(d.get(b"AP").unwrap().as_dict().unwrap().get(b"N").unwrap().as_reference().unwrap(), (5, 0));
        assert_eq!(d.get(b"Subtype").unwrap().as_name().unwrap(), b"Square");
        assert_eq!(d.get(b"T").unwrap().as_str().unwrap(), b"Someone");
        assert_eq!(annot_ids(&out).len(), 3);

        for change in [
            NewAnnot { rect: Some(vec![0.0, 0.0, 9.0, 9.0]), ..edit(4) },
            NewAnnot { color: "#00ff00".into(), ..edit(4) },
            NewAnnot { rect: Some(vec![0.0, 0.0, 9.0, 9.0]), ..edit(7) },
        ] {
            let err = append_with(&original, &[change], TAIL).unwrap_err();
            assert!(err.contains("cannot be recoloured, moved or resized"), "{err}");
        }

        // A delete takes the Popup that belongs to it too, and leaves the Link.
        let mut del = edit(4);
        del.delete = true;
        let out = append_with(&original, &[del], TAIL).unwrap();
        assert_eq!(annot_ids(&out), vec![(7, 0)]);
    }

    #[test]
    fn another_apps_text_box_is_redrawn_from_its_default_appearance() {
        let original = hand_pdf(&[
            "<< /Type /Catalog /Pages 2 0 R >>",
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Annots [4 0 R] >>",
            "<< /Type /Annot /Subtype /FreeText /Rect [50 600 250 650] /Contents (before) /DA (0 0.5 0 rg /Helv 18 Tf) /Q 2 /RC (<body>x</body>) /C [1 1 0.8] >>",
        ]);
        let mut e = edit(4);
        e.contents = Some("after".into());
        let out = append_with(&original, &[e], TAIL).unwrap();
        let (doc, d) = dict_of(&out, (4, 0));
        let ap = ap_content(&doc, &d);
        assert!(ap.contains("/Helv 18 Tf") && ap.contains("0 0.5 0 rg") && ap.contains("(after) Tj") && ap.contains("1 1 0.8 rg"), "{ap}");
        assert!(d.get(b"RC").is_err());
        assert_eq!(d.get(b"Q").unwrap().as_i64().unwrap(), 2);
    }

    fn imported(annot: &str) -> Vec<u8> {
        hand_pdf(&[
            "<< /Type /Catalog /Pages 2 0 R >>",
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Annots [4 0 R] >>",
            annot,
        ])
    }

    #[test]
    fn moving_an_imported_gray_or_cmyk_annotation_keeps_its_colour_space() {
        let mut mv = edit(4);
        mv.rect = Some(vec![60.0, 60.0, 160.0, 160.0]);
        let gray_ink = imported("<< /Type /Annot /Subtype /Ink /Rect [50 50 150 150] /InkList [[50 50 150 150]] /C [0] /BS << /W 2 >> >>");
        let out = append_with(&gray_ink, &[mv.clone()], TAIL).unwrap();
        let (doc, d) = dict_of(&out, (4, 0));
        let ap = ap_content(&doc, &d);
        assert!(ap.contains("0 G") && !ap.contains(" RG"), "{ap}");
        assert_eq!(floats(&d, b"C"), vec![0.0]);

        let cmyk_ink = imported("<< /Type /Annot /Subtype /Ink /Rect [50 50 150 150] /InkList [[50 50 150 150]] /C [0 0 0 1] >>");
        let out = append_with(&cmyk_ink, &[mv.clone()], TAIL).unwrap();
        let (doc, d) = dict_of(&out, (4, 0));
        assert!(ap_content(&doc, &d).contains("0 0 0 1 K"));

        // A new colour from the user is RGB.
        let mut recolour = mv;
        recolour.color = "#ff0000".into();
        let out = append_with(&gray_ink, &[recolour], TAIL).unwrap();
        let (doc, d) = dict_of(&out, (4, 0));
        assert!(ap_content(&doc, &d).contains("1 0 0 RG"));
        assert_eq!(floats(&d, b"C"), vec![1.0, 0.0, 0.0]);
    }

    #[test]
    fn an_imported_text_box_keeps_gray_text_and_a_cmyk_fill() {
        let original = imported("<< /Type /Annot /Subtype /FreeText /Rect [50 600 250 650] /Contents (hi) /DA (0.5 g /Helv 12 Tf) /IC [0 0 0 0.1] /C [0] >>");
        let mut e = edit(4);
        e.contents = Some("changed".into());
        let out = append_with(&original, &[e], TAIL).unwrap();
        let (doc, d) = dict_of(&out, (4, 0));
        let ap = ap_content(&doc, &d);
        assert!(ap.contains("0 0 0 0.1 k") && ap.contains("0.5 g"), "{ap}");
        assert!(d.get(b"DA").unwrap().as_str().unwrap().ends_with(b"0.5 g"));
    }

    #[test]
    fn the_text_wrapper_breaks_on_width_and_newlines_and_cuts_long_words() {
        let lines = |t: &str, w: f64| wrap_text(t, w, 10.0).unwrap().into_iter().map(|l| String::from_utf8(l).unwrap()).collect::<Vec<_>>();
        assert_eq!(lines("one two", 500.0), vec!["one two"]);
        assert_eq!(lines("one\ntwo", 500.0), vec!["one", "two"]);
        assert_eq!(lines("aaa bbb ccc", 20.0), vec!["aaa", "bbb", "ccc"]);
        let long = lines("iiiiiiiiiiiiiiiiiiii", 20.0);
        assert!(long.len() > 1 && long.concat() == "iiiiiiiiiiiiiiiiiiii");
    }

    /// The committed fixtures the pdf.js tests read. `HM_WRITE_PDF_FIXTURES=1 cargo test pdf_annots` rewrites them.
    #[test]
    fn committed_fixtures_match_the_writer() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/features/pdf/fixtures");
        let base = fixture(false, None, |_, _| {});
        let first = append_with(&base, &[highlight(), ink(), note()], TAIL).unwrap();
        let ids = annot_ids(&first);
        let mut change = edit(ids[0].0);
        change.contents = Some("Edited comment".into());
        let mut delete = edit(ids[2].0);
        delete.delete = true;
        let cases = [
            ("highlight-classic.pdf", append_with(&base, &[highlight()], TAIL).unwrap()),
            ("highlight-xrefstream.pdf", append_with(&fixture(true, None, |_, _| {}), &[highlight()], TAIL).unwrap()),
            ("ink-note-freetext.pdf", append_with(&base, &[ink(), note(), textbox()], TAIL).unwrap()),
            ("edited-and-deleted.pdf", append_with(&first, &[change, delete], TAIL).unwrap()),
        ];
        for (name, out) in cases {
            let file = dir.join(name);
            if std::env::var("HM_WRITE_PDF_FIXTURES").is_ok() {
                std::fs::create_dir_all(&dir).unwrap();
                std::fs::write(&file, &out).unwrap();
            }
            assert!(std::fs::read(&file).unwrap() == out, "{name} is out of date: run with HM_WRITE_PDF_FIXTURES=1");
        }
    }
}
