//! A small reader for MHTML (`.mht`, "single file web page", RFC 2557), the format OneNote desktop exports a section to
//! (DOCOS-1F). It splits the MIME multipart body into its parts, decodes quoted-printable and base64 bodies, and decodes
//! every HTML part to text by its charset. Nothing is fetched: a part is only what the file holds.
use base64::alphabet::STANDARD;
use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig};
use base64::engine::DecodePaddingMode;
use base64::Engine;

/// The deepest nesting of `multipart/*` bodies read.
const MAX_DEPTH: usize = 8;
/// The most parts one file may hold.
const MAX_PARTS: usize = 20_000;

/// A part that is not HTML: a picture or anything else the page refers to.
#[derive(Debug, Clone, PartialEq)]
pub struct Part {
    /// `Content-Location`, as written.
    pub location: Option<String>,
    /// `Content-ID`, without its angle brackets.
    pub content_id: Option<String>,
    /// The MIME type, lowercased.
    pub mime: String,
    pub bytes: Vec<u8>,
}

/// An HTML part, decoded to text.
#[derive(Debug, Clone, PartialEq)]
pub struct Html {
    pub location: Option<String>,
    pub content_id: Option<String>,
    pub text: String,
}

#[derive(Debug, Default)]
pub struct Mht {
    /// Every HTML part, in file order.
    pub html: Vec<Html>,
    /// The index in `html` of the page the file opens with: the part `start` names, else the first.
    pub root: usize,
    pub parts: Vec<Part>,
    pub warnings: Vec<String>,
}

/// Read an MHTML file.
pub fn parse(bytes: &[u8]) -> Result<Mht, String> {
    let mut leaves = Vec::new();
    let mut warnings = Vec::new();
    let (headers, body) = split_entity(bytes);
    let headers = parse_headers(headers);
    let start = content_type(&headers).1.into_iter().find(|(k, _)| k == "start").map(|(_, v)| strip_id(&v));
    walk(&headers, body, 0, &mut leaves, &mut warnings)?;
    let mut mht = Mht { warnings, ..Mht::default() };
    for leaf in leaves {
        let (mime, params) = content_type(&leaf.headers);
        let location = header(&leaf.headers, "content-location").map(str::to_string);
        let content_id = header(&leaf.headers, "content-id").map(strip_id);
        // A part that does not decode is left out, not kept empty: an empty picture would become a broken attachment.
        let Some(bytes) = decode_body(&leaf.headers, leaf.body, &mut mht.warnings) else { continue };
        if mime == "text/html" {
            let charset = params.iter().find(|(k, _)| k == "charset").map(|(_, v)| v.as_str());
            mht.html.push(Html { location, content_id, text: decode_text(&bytes, charset) });
        } else {
            mht.parts.push(Part { location, content_id, mime, bytes });
        }
    }
    if mht.html.is_empty() {
        return Err("This file has no web page in it; is it a OneNote export saved as Single File Web Page (.mht)?".into());
    }
    if let Some(start) = start {
        mht.root = mht.html.iter().position(|h| h.content_id.as_deref() == Some(start.as_str())).unwrap_or(0);
    }
    Ok(mht)
}

struct Leaf<'a> {
    headers: Vec<(String, String)>,
    body: &'a [u8],
}

fn walk<'a>(headers: &[(String, String)], body: &'a [u8], depth: usize, out: &mut Vec<Leaf<'a>>, warnings: &mut Vec<String>) -> Result<(), String> {
    let (mime, params) = content_type(headers);
    if !mime.starts_with("multipart/") {
        if out.len() >= MAX_PARTS {
            return Err(format!("This file has more than {MAX_PARTS} parts; Hivemind imports at most that many"));
        }
        out.push(Leaf { headers: headers.to_vec(), body });
        return Ok(());
    }
    if depth >= MAX_DEPTH {
        return Err(format!("This file nests its parts more than {MAX_DEPTH} levels deep"));
    }
    let Some(boundary) = params.into_iter().find(|(k, _)| k == "boundary").map(|(_, v)| v).filter(|b| !b.is_empty()) else {
        return Err("A multipart part of this file has no boundary".into());
    };
    let parts = split_multipart(body, boundary.as_bytes());
    if parts.is_empty() {
        warnings.push("A multipart section of the file was empty".into());
    }
    for part in parts {
        let (h, b) = split_entity(part);
        walk(&parse_headers(h), b, depth + 1, out, warnings)?;
    }
    Ok(())
}

/// The headers and the body of a MIME entity, split at the first empty line.
fn split_entity(bytes: &[u8]) -> (&[u8], &[u8]) {
    let mut i = 0;
    while i < bytes.len() {
        // An empty line at the very start means no headers.
        let line_end = bytes[i..].iter().position(|&b| b == b'\n').map(|p| i + p);
        let Some(end) = line_end else { return (bytes, &[]) };
        let line = &bytes[i..end];
        if line.is_empty() || line == b"\r" {
            return (&bytes[..i], &bytes[end + 1..]);
        }
        i = end + 1;
    }
    (bytes, &[])
}

/// Header names lowercased, folded lines joined, values trimmed. Headers are ASCII; anything else is read as Latin-1.
fn parse_headers(bytes: &[u8]) -> Vec<(String, String)> {
    let text: String = bytes.iter().map(|&b| b as char).collect();
    let mut out: Vec<(String, String)> = Vec::new();
    for line in text.split('\n').map(|l| l.trim_end_matches('\r')) {
        if line.starts_with([' ', '\t']) {
            if let Some((_, v)) = out.last_mut() {
                v.push(' ');
                v.push_str(line.trim());
            }
            continue;
        }
        if let Some((k, v)) = line.split_once(':') {
            out.push((k.trim().to_ascii_lowercase(), v.trim().to_string()));
        }
    }
    out
}

fn header<'h>(headers: &'h [(String, String)], name: &str) -> Option<&'h str> {
    headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
}

/// The MIME type (lowercased, `text/plain` when missing) and its parameters (names lowercased, quotes removed).
fn content_type(headers: &[(String, String)]) -> (String, Vec<(String, String)>) {
    let Some(value) = header(headers, "content-type") else { return ("text/plain".into(), Vec::new()) };
    let mut fields = split_params(value).into_iter();
    let mime = fields.next().unwrap_or_default().trim().to_ascii_lowercase();
    let params = fields
        .filter_map(|f| {
            let (k, v) = f.split_once('=')?;
            let v = v.trim();
            let v = v.strip_prefix('"').and_then(|s| s.strip_suffix('"')).map(|s| s.replace("\\\"", "\"")).unwrap_or_else(|| v.to_string());
            Some((k.trim().to_ascii_lowercase(), v))
        })
        .collect();
    (mime, params)
}

/// `a; b="x;y"; c` split at the semicolons outside quotes.
fn split_params(value: &str) -> Vec<String> {
    let mut out = vec![String::new()];
    let mut quoted = false;
    let mut escaped = false;
    for c in value.chars() {
        match c {
            _ if escaped => escaped = false,
            '\\' if quoted => escaped = true,
            '"' => quoted = !quoted,
            ';' if !quoted => {
                out.push(String::new());
                continue;
            }
            _ => {}
        }
        out.last_mut().expect("never empty").push(c);
    }
    out
}

fn strip_id(id: &str) -> String {
    id.trim().trim_start_matches('<').trim_end_matches('>').to_string()
}

/// The bodies between `--boundary` lines, up to the closing `--boundary--`. The line break before each boundary line
/// belongs to it, not to the part before.
fn split_multipart<'a>(body: &'a [u8], boundary: &[u8]) -> Vec<&'a [u8]> {
    let mut delim = b"--".to_vec();
    delim.extend_from_slice(boundary);
    let mut parts = Vec::new();
    let mut open: Option<usize> = None;
    let mut i = 0;
    while i < body.len() {
        let end = body[i..].iter().position(|&b| b == b'\n').map(|p| i + p).unwrap_or(body.len());
        let line = &body[i..end];
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        if line.starts_with(&delim) {
            let rest = &line[delim.len()..];
            let closing = rest.starts_with(b"--");
            if rest.iter().all(|b| b.is_ascii_whitespace()) || closing {
                if let Some(from) = open {
                    // Drop the line break that ends the part's last line: it is the boundary's.
                    let mut to = i;
                    if to > from && body[to - 1] == b'\n' {
                        to -= 1;
                        if to > from && body[to - 1] == b'\r' {
                            to -= 1;
                        }
                    }
                    parts.push(&body[from..to]);
                }
                if closing {
                    return parts;
                }
                open = Some((end + 1).min(body.len()));
            }
        }
        i = end + 1;
    }
    // No closing boundary: the last part runs to the end of the file.
    if let Some(from) = open {
        parts.push(&body[from..]);
    }
    parts
}

fn decode_body(headers: &[(String, String)], body: &[u8], warnings: &mut Vec<String>) -> Option<Vec<u8>> {
    match header(headers, "content-transfer-encoding").map(|v| v.trim().to_ascii_lowercase()).as_deref() {
        Some("base64") => {
            let clean: Vec<u8> = body.iter().copied().filter(|b| !b.is_ascii_whitespace()).collect();
            let engine = GeneralPurpose::new(&STANDARD, GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent));
            let decoded = engine.decode(&clean).ok();
            if decoded.is_none() {
                let name = header(headers, "content-location").unwrap_or("a part");
                warnings.push(format!("{name} is not valid base64 and was left out"));
            }
            decoded
        }
        Some("quoted-printable") => Some(quoted_printable(body)),
        _ => Some(body.to_vec()),
    }
}

/// Quoted-printable (RFC 2045 6.7): `=XX` is a byte, `=` at the end of a line joins it to the next, and an `=` that is
/// neither stays as it is.
fn quoted_printable(body: &[u8]) -> Vec<u8> {
    let hex = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    let mut out = Vec::with_capacity(body.len());
    let mut i = 0;
    while i < body.len() {
        let b = body[i];
        if b != b'=' {
            out.push(b);
            i += 1;
            continue;
        }
        // A soft line break, perhaps with spaces before it.
        let mut j = i + 1;
        while j < body.len() && (body[j] == b' ' || body[j] == b'\t') {
            j += 1;
        }
        if j < body.len() && body[j] == b'\n' {
            i = j + 1;
            continue;
        }
        if j + 1 < body.len() && body[j] == b'\r' && body[j + 1] == b'\n' {
            i = j + 2;
            continue;
        }
        if j == body.len() {
            break;
        }
        match (body.get(i + 1).copied().and_then(hex), body.get(i + 2).copied().and_then(hex)) {
            (Some(h), Some(l)) => {
                out.push(h << 4 | l);
                i += 3;
            }
            _ => {
                out.push(b'=');
                i += 1;
            }
        }
    }
    out
}

/// HTML bytes as text: by the BOM, else the charset the part names, else a guess.
fn decode_text(bytes: &[u8], charset: Option<&str>) -> String {
    if let Some((encoding, _)) = encoding_rs::Encoding::for_bom(bytes) {
        return encoding.decode(bytes).0.into_owned();
    }
    let named = charset.and_then(|c| encoding_rs::Encoding::for_label(c.trim().as_bytes()));
    let encoding = named.unwrap_or_else(|| {
        let mut detector = chardetng::EncodingDetector::new(chardetng::Iso2022JpDetection::Deny);
        detector.feed(bytes, true);
        detector.guess(None, chardetng::Utf8Detection::Allow)
    });
    encoding.decode(bytes).0.into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Vec<u8> {
        let page = "<html><body><p class=3DMsoNormal>Caf=E9 and a very long line that is wrapped by the =\r\nencoder</p>\r\n<img src=3D\"Section_files/image001.png\"></body></html>";
        format!(
            "MIME-Version: 1.0\r\nContent-Type: multipart/related;\r\n\tboundary=\"----=_NextPart_01DA;x\";\r\n\ttype=\"text/html\"\r\n\r\nThis is a multi-part message.\r\n\r\n\
------=_NextPart_01DA;x\r\nContent-Location: file:///C:/Export/Section.htm\r\nContent-Transfer-Encoding: quoted-printable\r\nContent-Type: text/html; charset=\"windows-1252\"\r\n\r\n{page}\r\n\r\n\
------=_NextPart_01DA;x\r\nContent-Location: file:///C:/Export/Section_files/image001.png\r\nContent-ID: <image001.png@01DA>\r\nContent-Transfer-Encoding: base64\r\nContent-Type: image/png\r\n\r\niVBORw0K\r\nGgo\r\n\r\n------=_NextPart_01DA;x--\r\n"
        )
        .into_bytes()
    }

    #[test]
    fn reads_parts_of_a_multipart_related_file() {
        let mht = parse(&sample()).unwrap();
        assert_eq!(mht.html.len(), 1);
        assert_eq!(mht.root, 0);
        let html = &mht.html[0];
        assert_eq!(html.location.as_deref(), Some("file:///C:/Export/Section.htm"));
        assert!(html.text.contains("Café and a very long line that is wrapped by the encoder</p>"), "{}", html.text);
        assert!(html.text.contains("class=MsoNormal"));
        assert!(html.text.contains("src=\"Section_files/image001.png\""));
        assert_eq!(mht.parts.len(), 1);
        let part = &mht.parts[0];
        assert_eq!(part.mime, "image/png");
        assert_eq!(part.content_id.as_deref(), Some("image001.png@01DA"));
        assert_eq!(part.bytes, b"\x89PNG\r\n\x1a\n");
        assert!(mht.warnings.is_empty());
    }

    #[test]
    fn quoted_printable_soft_breaks_and_stray_equals() {
        assert_eq!(quoted_printable(b"a=3Db =  \r\nc=\nd"), b"a=b cd");
        assert_eq!(quoted_printable(b"x=zz=4"), b"x=zz=4");
        assert_eq!(quoted_printable(b"end="), b"end");
    }

    #[test]
    fn nested_multipart_and_start_parameter() {
        let file = "Content-Type: multipart/related; boundary=outer; start=\"<second>\"\n\n--outer\nContent-Type: multipart/alternative; boundary=inner\n\n--inner\nContent-Type: text/html\nContent-ID: <first>\n\n<p>one</p>\n--inner--\n--outer\nContent-Type: text/html; charset=utf-8\nContent-ID: <second>\n\n<p>zwei \u{00fc}</p>\n--outer--\n";
        let mht = parse(file.as_bytes()).unwrap();
        assert_eq!(mht.html.len(), 2);
        assert_eq!(mht.root, 1);
        assert_eq!(mht.html[1].text, "<p>zwei \u{00fc}</p>");
        assert_eq!(mht.html[0].text, "<p>one</p>");
    }

    #[test]
    fn a_plain_html_file_is_one_page() {
        let mht = parse(b"Content-Type: text/html; charset=utf-8\r\n\r\n<p>hi</p>").unwrap();
        assert_eq!(mht.html[0].text, "<p>hi</p>");
    }

    #[test]
    fn refuses_files_without_a_page_or_boundary() {
        assert!(parse(b"Content-Type: image/png\r\n\r\nxx").unwrap_err().contains("no web page"));
        assert!(parse(b"Content-Type: multipart/related\r\n\r\nxx").unwrap_err().contains("no boundary"));
    }

    #[test]
    fn refuses_deep_nesting() {
        let mut file = String::new();
        for n in 0..=MAX_DEPTH {
            file.push_str(&format!("Content-Type: multipart/mixed; boundary=b{n}\n\n--b{n}\n"));
        }
        file.push_str("Content-Type: text/html\n\n<p>x</p>\n");
        assert!(parse(file.as_bytes()).unwrap_err().contains("levels deep"));
    }

    #[test]
    fn bad_base64_is_a_warning() {
        let file = "Content-Type: multipart/related; boundary=b\n\n--b\nContent-Type: text/html\n\n<p>x</p>\n--b\nContent-Type: image/png\nContent-Location: pic.png\nContent-Transfer-Encoding: base64\n\n!!!!\n--b--\n";
        let mht = parse(file.as_bytes()).unwrap();
        assert!(mht.parts.is_empty());
        assert_eq!(mht.warnings, vec!["pic.png is not valid base64 and was left out".to_string()]);
    }

    #[test]
    fn guesses_the_charset_when_none_is_named() {
        let mht = parse(b"Content-Type: text/html\n\n<p>na\xefve caf\xe9 r\xe9sum\xe9</p>").unwrap();
        assert_eq!(mht.html[0].text, "<p>naïve café résumé</p>");
    }
}
