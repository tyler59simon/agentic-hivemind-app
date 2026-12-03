//! The raw scan of a written PDF for words that must be gone. Every stream is decompressed and every string read; page and form content
//! is also decoded the way a reader would show it (the codes of a shown string go through the font's `ToUnicode` map or its
//! `/Differences`), so a word split by kerning, or written as glyph codes, is found as well. Words are compared lower case with no white
//! space, as `redact::squash` makes them.
use super::squash;
use lopdf::content::Content;
use lopdf::{Dictionary, Document, Object, ObjectId};
use std::collections::{BTreeMap, HashMap};

fn contains(hay: &[u8], pat: &[u8]) -> bool {
    if pat.is_empty() || hay.len() < pat.len() {
        return false;
    }
    let first = pat[0];
    let mut from = 0;
    while let Some(at) = hay[from..hay.len() - pat.len() + 1].iter().position(|b| *b == first) {
        let i = from + at;
        if &hay[i..i + pat.len()] == pat {
            return true;
        }
        from = i + 1;
    }
    false
}

/// The byte forms a PDF may hold a word in: UTF-8 (which is Latin-1 for plain letters), Latin-1 and UTF-16BE, as a text string has them.
fn forms(needle: &str) -> Vec<Vec<u8>> {
    let mut out = vec![needle.as_bytes().to_vec()];
    if needle.chars().all(|c| (c as u32) < 256) {
        out.push(needle.chars().map(|c| c as u8).collect());
    }
    out.push(needle.encode_utf16().flat_map(|u| u.to_be_bytes()).collect());
    out
}

/// `bytes` with A to Z made lower case, which is all a case-blind byte search needs for the ASCII words that matter most.
fn lowered(bytes: &[u8]) -> Vec<u8> {
    bytes.to_ascii_lowercase()
}

fn text_of(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let units: Vec<u16> = bytes[2..].chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
        String::from_utf16_lossy(&units)
    } else {
        bytes.iter().map(|b| *b as char).collect()
    }
}

fn shown(needle: &str) -> String {
    let s: String = needle.chars().take(24).collect();
    if needle.chars().count() > 24 { format!("{s}...") } else { s }
}

// ---- fonts --------------------------------------------------------------------------------------------------------------------

#[derive(Default)]
struct Font {
    map: HashMap<Vec<u8>, String>,
    lens: Vec<usize>,
    names: HashMap<u8, String>,
    composite: bool,
}

fn hex_tokens(s: &str) -> Vec<(bool, Vec<u8>)> {
    // `(true, bytes)` for a `<hex>` token, `(false, [b'[' or b']'])` for a bracket.
    let mut out = Vec::new();
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'<' => {
                let end = b[i..].iter().position(|c| *c == b'>').map(|p| i + p).unwrap_or(b.len());
                let digits: Vec<u8> = b[i + 1..end].iter().copied().filter(|c| c.is_ascii_hexdigit()).collect();
                let bytes = digits.chunks(2).filter_map(|p| std::str::from_utf8(p).ok().and_then(|h| u8::from_str_radix(h, 16).ok())).collect();
                out.push((true, bytes));
                i = end + 1;
            }
            b'[' | b']' => {
                out.push((false, vec![b[i]]));
                i += 1;
            }
            _ => i += 1,
        }
    }
    out
}

fn utf16(bytes: &[u8]) -> String {
    let units: Vec<u16> = bytes.chunks(2).map(|c| if c.len() == 2 { u16::from_be_bytes([c[0], c[1]]) } else { c[0] as u16 }).collect();
    String::from_utf16_lossy(&units)
}

fn parse_cmap(data: &[u8], font: &mut Font) {
    let text = String::from_utf8_lossy(data);
    for block in text.split("beginbfchar").skip(1) {
        let block = block.split("endbfchar").next().unwrap_or("");
        let toks = hex_tokens(block);
        for pair in toks.chunks(2) {
            // A source code of no bytes (or of more than four) is not a character code: it would make the decoder stand still.
            if let [(true, src), (true, dst)] = pair
                && (1..=4).contains(&src.len())
            {
                font.map.insert(src.clone(), utf16(dst));
            }
        }
    }
    for block in text.split("beginbfrange").skip(1) {
        let block = block.split("endbfrange").next().unwrap_or("");
        let toks = hex_tokens(block);
        let mut i = 0;
        while i + 2 < toks.len() {
            let (true, lo) = &toks[i] else { i += 1; continue };
            let (true, hi) = &toks[i + 1] else { i += 1; continue };
            let n = |b: &Vec<u8>| b.iter().fold(0u64, |a, x| (a << 8) | *x as u64);
            let (lo_n, hi_n, width) = (n(lo), n(hi), lo.len());
            if hi_n < lo_n || hi_n - lo_n > 65535 || !(1..=4).contains(&width) {
                i += 3;
                continue;
            }
            match &toks[i + 2] {
                (true, dst) => {
                    let base = utf16(dst);
                    for k in 0..=(hi_n - lo_n) {
                        let mut chars: Vec<char> = base.chars().collect();
                        if let Some(last) = chars.last_mut() {
                            *last = char::from_u32(*last as u32 + k as u32).unwrap_or('\u{FFFD}');
                        }
                        let code: Vec<u8> = (0..width).map(|j| ((lo_n + k) >> (8 * (width - 1 - j))) as u8).collect();
                        font.map.insert(code, chars.into_iter().collect());
                    }
                    i += 3;
                }
                (false, b) if b == b"[" => {
                    let mut j = i + 3;
                    let mut k = 0u64;
                    while j < toks.len() && toks[j].0 {
                        let code: Vec<u8> = (0..width).map(|w| ((lo_n + k) >> (8 * (width - 1 - w))) as u8).collect();
                        font.map.insert(code, utf16(&toks[j].1));
                        k += 1;
                        j += 1;
                    }
                    i = j + 1;
                }
                _ => i += 3,
            }
        }
    }
    let mut lens: Vec<usize> = font.map.keys().map(Vec::len).collect();
    lens.sort_unstable_by(|a, b| b.cmp(a));
    lens.dedup();
    font.lens = lens;
}

fn glyph_char(name: &[u8]) -> Option<String> {
    let s = std::str::from_utf8(name).ok()?;
    if s.chars().count() == 1 {
        return Some(s.to_string());
    }
    let named = match s {
        "space" => " ",
        "hyphen" | "minus" => "-",
        "period" => ".",
        "comma" => ",",
        "colon" => ":",
        "semicolon" => ";",
        "underscore" => "_",
        "slash" => "/",
        "zero" => "0",
        "one" => "1",
        "two" => "2",
        "three" => "3",
        "four" => "4",
        "five" => "5",
        "six" => "6",
        "seven" => "7",
        "eight" => "8",
        "nine" => "9",
        _ => "",
    };
    if !named.is_empty() {
        return Some(named.into());
    }
    let hex = s.strip_prefix("uni").or_else(|| s.strip_prefix('u'))?;
    u32::from_str_radix(hex, 16).ok().and_then(char::from_u32).map(|c| c.to_string())
}

fn load_font(doc: &Document, dict: &Dictionary) -> Font {
    let mut font = Font { composite: dict.get(b"Subtype").ok().and_then(|o| o.as_name().ok()).is_some_and(|n| n == b"Type0"), ..Default::default() };
    if let Some(Object::Stream(s)) = dict.get(b"ToUnicode").ok().and_then(|o| doc.dereference(o).ok()).map(|(_, o)| o) {
        let data = decoded(s).unwrap_or_else(|_| s.content.clone());
        parse_cmap(&data, &mut font);
    }
    if let Some(enc) = dict.get(b"Encoding").ok().and_then(|o| doc.dereference(o).ok()).and_then(|(_, o)| o.as_dict().ok()) {
        if let Some(Object::Array(diff)) = enc.get(b"Differences").ok().and_then(|o| doc.dereference(o).ok()).map(|(_, o)| o) {
            let mut code = 0i64;
            for item in diff {
                match item {
                    Object::Integer(n) => code = *n,
                    Object::Name(n) => {
                        if let (Ok(c), Some(s)) = (u8::try_from(code), glyph_char(n)) {
                            font.names.insert(c, s);
                        }
                        code += 1;
                    }
                    _ => {}
                }
            }
        }
    }
    font
}

fn decode(font: Option<&Font>, bytes: &[u8]) -> String {
    let Some(font) = font else { return bytes.iter().map(|b| *b as char).collect() };
    let mut out = String::new();
    if !font.map.is_empty() {
        let mut i = 0;
        while i < bytes.len() {
            let step = font.lens.iter().find(|n| **n > 0 && i + **n <= bytes.len() && font.map.contains_key(&bytes[i..i + **n])).copied();
            match step {
                Some(n) => {
                    out.push_str(&font.map[&bytes[i..i + n]]);
                    i += n;
                }
                // Always move on: a map that matches nothing must not hold the scan.
                None => i += 1,
            }
        }
        return out;
    }
    if font.composite {
        return out;
    }
    for b in bytes {
        match font.names.get(b) {
            Some(s) => out.push_str(s),
            None => out.push(*b as char),
        }
    }
    out
}

// ---- the scan -----------------------------------------------------------------------------------------------------------------

/// The text a content stream shows, one string per showing operator.
fn shown_strings(content: &[u8], fonts: &BTreeMap<Vec<u8>, Font>) -> Vec<String> {
    let Ok(ops) = Content::decode(content) else { return Vec::new() };
    let mut current: Option<&Font> = None;
    let mut out = Vec::new();
    for op in &ops.operations {
        match op.operator.as_str() {
            "Tf" => current = op.operands.first().and_then(|o| o.as_name().ok()).and_then(|n| fonts.get(n)),
            "Tj" | "'" => {
                if let Some(Object::String(s, _)) = op.operands.first() {
                    out.push(decode(current, s));
                }
            }
            "\"" => {
                if let Some(Object::String(s, _)) = op.operands.get(2) {
                    out.push(decode(current, s));
                }
            }
            "TJ" => {
                if let Some(Object::Array(items)) = op.operands.first() {
                    let mut line = String::new();
                    for item in items {
                        if let Object::String(s, _) = item {
                            line.push_str(&decode(current, s));
                        }
                    }
                    out.push(line);
                }
            }
            _ => {}
        }
    }
    out
}

fn fonts_of(doc: &Document, resources: Option<&Dictionary>) -> BTreeMap<Vec<u8>, Font> {
    let Some(list) = resources.and_then(|r| r.get(b"Font").ok()).and_then(|o| doc.dereference(o).ok()).and_then(|(_, o)| o.as_dict().ok()) else { return BTreeMap::new() };
    list.iter().filter_map(|(name, o)| doc.dereference(o).ok().and_then(|(_, o)| o.as_dict().ok()).map(|d| (name.clone(), load_font(doc, d)))).collect()
}

fn walk_strings(o: &Object, out: &mut Vec<Vec<u8>>, depth: usize) {
    if depth > 32 {
        return;
    }
    match o {
        Object::String(s, _) => out.push(s.clone()),
        Object::Array(a) => a.iter().for_each(|x| walk_strings(x, out, depth + 1)),
        Object::Dictionary(d) => d.iter().for_each(|(_, x)| walk_strings(x, out, depth + 1)),
        Object::Stream(s) => s.dict.iter().for_each(|(_, x)| walk_strings(x, out, depth + 1)),
        _ => {}
    }
}

fn filter_names(s: &lopdf::Stream) -> Vec<String> {
    match s.dict.get(b"Filter") {
        Ok(Object::Name(n)) => vec![String::from_utf8_lossy(n).into_owned()],
        Ok(Object::Array(a)) => a.iter().filter_map(|o| o.as_name().ok()).map(|n| String::from_utf8_lossy(n).into_owned()).collect(),
        _ => Vec::new(),
    }
}

fn hex_decode(data: &[u8]) -> Vec<u8> {
    let digits: Vec<u8> = data.iter().copied().take_while(|c| *c != b'>').filter(|c| c.is_ascii_hexdigit()).collect();
    digits.chunks(2).filter_map(|p| u8::from_str_radix(std::str::from_utf8(&[p[0], *p.get(1).unwrap_or(&b'0')]).ok()?, 16).ok()).collect()
}

fn run_length_decode(data: &[u8]) -> Vec<u8> {
    let (mut out, mut i) = (Vec::new(), 0);
    while i < data.len() {
        let n = data[i] as usize;
        i += 1;
        match n {
            128 => break,
            0..=127 => {
                out.extend_from_slice(&data[i.min(data.len())..(i + n + 1).min(data.len())]);
                i += n + 1;
            }
            _ => {
                if let Some(b) = data.get(i) {
                    out.extend(std::iter::repeat_n(*b, 257 - n));
                }
                i += 1;
            }
        }
    }
    out
}

/// The content of a stream after every filter in its chain: Flate, LZW, ASCII85 (through `lopdf`), ASCIIHex and RunLength (here), in
/// any order. A filter that cannot be undone here (a picture codec on a stream that is not a picture) is an error naming it.
pub fn decoded(s: &lopdf::Stream) -> Result<Vec<u8>, String> {
    let names = filter_names(s);
    let mut data = s.content.clone();
    let mut i = 0;
    while i < names.len() {
        match names[i].as_str() {
            "ASCIIHexDecode" | "AHx" => {
                data = hex_decode(&data);
                i += 1;
            }
            "RunLengthDecode" | "RL" => {
                data = run_length_decode(&data);
                i += 1;
            }
            "FlateDecode" | "Fl" | "LZWDecode" | "LZW" | "ASCII85Decode" | "A85" => {
                let run: Vec<&String> = names[i..].iter().take_while(|n| matches!(n.as_str(), "FlateDecode" | "Fl" | "LZWDecode" | "LZW" | "ASCII85Decode" | "A85")).collect();
                let full = |n: &str| match n {
                    "Fl" => "FlateDecode".to_string(),
                    "LZW" => "LZWDecode".to_string(),
                    "A85" => "ASCII85Decode".to_string(),
                    other => other.to_string(),
                };
                let mut dict = s.dict.clone();
                dict.set("Filter", Object::Array(run.iter().map(|n| Object::Name(full(n).into_bytes())).collect()));
                if run.len() != names.len() {
                    dict.remove(b"DecodeParms");
                }
                dict.remove(b"Subtype");
                data = lopdf::Stream::new(dict, data).decompressed_content().map_err(|e| format!("a filter that failed ({}: {e})", run[0]))?;
                i += run.len();
            }
            other => return Err(format!("the filter {other}")),
        }
    }
    Ok(data)
}

/// The decoded content of a page: its content streams one after the other.
fn page_content(doc: &Document, page: ObjectId) -> Vec<u8> {
    let mut out = Vec::new();
    for id in doc.get_page_contents(page) {
        if let Ok(s) = doc.get_object(id).and_then(Object::as_stream) {
            out.extend(decoded(s).unwrap_or_else(|_| s.content.clone()));
            out.push(b'\n');
        }
    }
    out
}

/// What in `bytes` still holds a needle, as short descriptions. Empty means the file is clean. `needles` are squashed.
pub fn leaks(bytes: &[u8], needles: &[String]) -> Result<Vec<String>, String> {
    let mut found: Vec<String> = Vec::new();
    if needles.is_empty() {
        return Ok(found);
    }
    let pats: Vec<(&String, Vec<Vec<u8>>)> = needles.iter().map(|n| (n, forms(n))).collect();
    let report = |found: &mut Vec<String>, needle: &str, place: String| {
        let line = format!("the removed text \"{}\" is still in {place}", shown(needle));
        if !found.contains(&line) {
            found.push(line);
        }
    };
    let raw_scan = |data: &[u8], place: &str, found: &mut Vec<String>| {
        let low = lowered(data);
        for (n, ps) in &pats {
            if ps.iter().any(|p| contains(&low, p)) {
                report(found, n, place.to_string());
            }
        }
    };
    raw_scan(bytes, "the file's bytes", &mut found);
    let doc = Document::load_mem(bytes).map_err(|e| format!("The written file could not be read back to check it: {e}"))?;
    // Every stream, decompressed, and every string.
    for (id, obj) in &doc.objects {
        if let Object::Stream(s) = obj {
            let is_image = s.dict.get(b"Subtype").ok().and_then(|o| o.as_name().ok()).is_some_and(|n| n == b"Image");
            if !is_image {
                match decoded(s) {
                    Ok(data) => raw_scan(&data, &format!("a stream (object {})", id.0), &mut found),
                    // A stream that cannot be opened cannot be shown to be clean.
                    Err(why) => found.push(format!("a stream (object {}) could not be decoded ({why}), so it could not be checked for removed text", id.0)),
                }
            }
        }
        let mut strings = Vec::new();
        walk_strings(obj, &mut strings, 0);
        for s in strings {
            let squashed = squash(&text_of(&s));
            for (n, _) in &pats {
                if squashed.contains(n.as_str()) {
                    report(&mut found, n, format!("a text string (object {})", id.0));
                }
            }
        }
    }
    // Content as a reader shows it: pages, then form XObjects.
    let check_shown = |strings: Vec<String>, place: String, found: &mut Vec<String>| {
        let each: Vec<String> = strings.iter().map(|s| squash(s)).collect();
        let whole = each.concat();
        for (n, _) in &pats {
            if whole.contains(n.as_str()) {
                report(found, n, place.clone());
            }
        }
    };
    for (num, pid) in crate::pdf_annots::page_ids(&doc).into_iter().enumerate() {
        let content = page_content(&doc, pid);
        let (res, _) = doc.get_page_resources(pid).unwrap_or((None, Vec::new()));
        let fonts = fonts_of(&doc, res);
        check_shown(shown_strings(&content, &fonts), format!("the text of page {}", num + 1), &mut found);
    }
    let forms: Vec<(ObjectId, &lopdf::Stream)> = doc
        .objects
        .iter()
        .filter_map(|(id, o)| o.as_stream().ok().filter(|s| s.dict.get(b"Subtype").ok().and_then(|o| o.as_name().ok()).is_some_and(|n| n == b"Form")).map(|s| (*id, s)))
        .collect();
    for (id, s) in forms {
        let res = s.dict.get(b"Resources").ok().and_then(|o| doc.dereference(o).ok()).and_then(|(_, o)| o.as_dict().ok());
        let fonts = fonts_of(&doc, res);
        let data = decoded(s).unwrap_or_else(|_| s.content.clone());
        check_shown(shown_strings(&data, &fonts), format!("the text of a form (object {})", id.0), &mut found);
    }
    Ok(found)
}
