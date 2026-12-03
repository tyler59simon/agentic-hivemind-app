//! What the index keeps of each kind of page: Markdown, canvases and plain text.
use super::links::{self, Link, Scanned};
use super::props::{Field, Prop, Task};
use super::units::Line;
use serde_json::Value;

/// The first part of a file that is indexed; a longer file is cut here.
pub const READ_CAP: usize = 2 * 1024 * 1024;

/// The kind a file name gets in the index, or None for a file that is not indexed.
pub fn kind_of(name: &str) -> Option<&'static str> {
    let ext = name.rsplit_once('.')?.1.to_ascii_lowercase();
    match ext.as_str() {
        "md" | "markdown" => Some("md"),
        "canvas" => Some("canvas"),
        "txt" => Some("txt"),
        "pdf" => Some("pdf"),
        _ => None,
    }
}

pub struct Extracted {
    pub title: String,
    pub headings: String,
    /// The line of `body` each heading is on.
    pub heading_lines: Vec<u32>,
    pub body: String,
    /// The text as lines with paragraph breaks and heading levels, for cutting the page into units.
    pub lines: Vec<Line>,
    pub tags: Vec<String>,
    pub links: Vec<Link>,
    /// NS-7B: what a Markdown page holds of properties and tasks.
    pub props: Vec<Prop>,
    pub tasks: Vec<Task>,
    /// OBS-2: the inline fields of a Markdown page.
    pub fields: Vec<Field>,
    /// OBS-1: the names the page's frontmatter gives it.
    pub aliases: Vec<String>,
}

/// A file's name without the extension of an indexed kind.
pub fn stem(name: &str) -> String {
    match name.rsplit_once('.') {
        Some((stem, _)) if kind_of(name).is_some() && !stem.is_empty() => stem.to_string(),
        _ => name.to_string(),
    }
}

/// The text of a file that is not plain UTF-8, as the editor reads it, with LF line endings; none for binary data.
fn decoded(bytes: &[u8]) -> String {
    let (text, _, _, binary) = crate::files::decode(bytes);
    if binary { String::new() } else { text }
}

/// The text of a file's bytes with LF line endings: UTF-8 (with or without a byte order mark) at once, any other
/// encoding the way the editor reads it. Binary data gives no text.
pub fn text_of(bytes: &[u8]) -> String {
    let body = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    // Text with NUL bytes is UTF-16 or binary, and the editor's detection tells which.
    let plain = !body.iter().take(8000).any(|b| *b == 0);
    let text = match std::str::from_utf8(body) {
        Ok(text) if plain => text.to_string(),
        Ok(_) => return decoded(bytes),
        // A cut in the middle of a character at the end of a long file is not a reason to guess another encoding.
        Err(e) if e.error_len().is_none() && e.valid_up_to() + 4 > body.len() => String::from_utf8_lossy(&body[..e.valid_up_to()]).into_owned(),
        Err(_) => return decoded(bytes),
    };
    if text.contains('\r') { text.replace("\r\n", "\n").replace('\r', "\n") } else { text }
}

/// What to keep of `bytes`, a file called `name` of the kind `kind` (see `kind_of`).
pub fn extract(kind: &str, name: &str, bytes: &[u8]) -> Extracted {
    let stem = stem(name);
    let scanned = match kind {
        "md" => links::scan_markdown(&text_of(bytes)),
        "canvas" => canvas(bytes),
        // A PDF's text comes from `pdftext`, not from its bytes; the page is known by its name until then.
        "pdf" => Scanned::default(),
        _ => {
            let body = text_of(bytes);
            let lines = body.lines().map(|l| if l.trim().is_empty() { Line::Break } else { Line::Text(l.trim().to_string()) }).collect();
            Scanned { body, lines, ..Scanned::default() }
        }
    };
    let mut tags = scanned.tags;
    tags.sort();
    tags.dedup();
    Extracted { title: scanned.title.filter(|t| !t.is_empty()).unwrap_or(stem), headings: scanned.headings.join("\n"), heading_lines: scanned.heading_lines, body: scanned.body, lines: scanned.lines, tags, links: scanned.links, props: scanned.props, tasks: scanned.tasks, fields: scanned.fields, aliases: scanned.aliases }
}

// ---- canvases ------------------------------------------------------------------------------------------------------

/// A JSON Canvas: the text of its cards and groups and its edge labels are the body, the `[[links]]` in its text cards
/// and the files its file cards show are its links.
fn canvas(bytes: &[u8]) -> Scanned {
    let Ok(file) = serde_json::from_slice::<Value>(bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes)) else { return Scanned::default() };
    let mut found = Scanned::default();
    let mut body = Vec::new();
    let field = |v: &Value, key: &str| v.get(key).and_then(Value::as_str).unwrap_or("").to_string();
    for node in file.get("nodes").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]) {
        match node.get("type").and_then(Value::as_str).unwrap_or("") {
            "text" => {
                let inner = links::scan_markdown(&field(node, "text").replace("\r\n", "\n"));
                found.headings.extend(inner.headings);
                found.tags.extend(inner.tags);
                found.links.extend(inner.links.into_iter().map(|l| Link { line: 0, ..l }));
                if !inner.body.is_empty() {
                    body.push(inner.body);
                    found.lines.extend(inner.lines);
                    found.lines.push(Line::Break);
                }
            }
            "file" => {
                let file = field(node, "file").replace('\\', "/");
                if !file.is_empty() {
                    found.lines.extend([Line::Text(file.clone()), Line::Break]);
                    body.push(file.clone());
                    if !links::name_key(&file).is_empty() {
                        found.links.push(Link { raw: file, kind: links::FILE, embed: false, line: 0, context: String::new() });
                    }
                }
            }
            "link" => {
                found.lines.extend([Line::Text(field(node, "url")), Line::Break]);
                body.push(field(node, "url"));
            }
            "group" => {
                found.lines.extend([Line::Text(field(node, "label")), Line::Break]);
                body.push(field(node, "label"));
            }
            _ => {}
        }
    }
    for edge in file.get("edges").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]) {
        found.lines.extend([Line::Text(field(edge, "label")), Line::Break]);
        body.push(field(edge, "label"));
    }
    body.retain(|text| !text.is_empty());
    found.lines.retain(|l| !matches!(l, Line::Text(t) if t.is_empty()));
    found.body = body.join("\n");
    found.title = found.headings.first().cloned();
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_page_that_is_not_json_is_indexed_by_its_name() {
        let e = extract("canvas", "Board.canvas", b"[1,2");
        assert_eq!((e.title.as_str(), e.body.as_str()), ("Board", ""));
    }

    #[test]
    fn a_canvas_gives_its_text_labels_and_file_cards() {
        let canvas = json!({
            "nodes": [
                { "id": "a", "type": "text", "text": "# Idea\nSee [[Roadmap]] #plan" },
                { "id": "b", "type": "file", "file": "Projects/Roadmap.md" },
                { "id": "c", "type": "link", "url": "https://example.com" },
                { "id": "d", "type": "group", "label": "Phase one" }
            ],
            "edges": [{ "id": "e", "fromNode": "a", "toNode": "b", "label": "depends on" }]
        });
        let e = extract("canvas", "Board.canvas", canvas.to_string().as_bytes());
        assert_eq!(e.title, "Idea");
        assert_eq!(e.body, "Idea\nSee Roadmap #plan\nProjects/Roadmap.md\nhttps://example.com\nPhase one\ndepends on");
        assert_eq!(e.tags, ["plan"]);
        assert_eq!(e.links.iter().map(|l| (l.raw.as_str(), l.kind)).collect::<Vec<_>>(), [("Roadmap", links::WIKI), ("Projects/Roadmap.md", links::FILE)]);
    }

    #[test]
    fn plain_text_is_all_body_and_encodings_are_read_like_the_editor_does() {
        let e = extract("txt", "notes.txt", b"line one\r\nline two\rthree");
        assert_eq!((e.title.as_str(), e.body.as_str()), ("notes", "line one\nline two\nthree"));
        assert_eq!(extract("txt", "a.txt", b"\xEF\xBB\xBFcaf\xc3\xa9").body, "café");
        assert_eq!(extract("txt", "a.txt", b"caf\xe9 na\xefve").body, "café naïve");
        let utf16: Vec<u8> = [&[0xFF, 0xFE][..], &"héllo".encode_utf16().flat_map(u16::to_le_bytes).collect::<Vec<u8>>()].concat();
        assert_eq!(extract("txt", "a.txt", &utf16).body, "héllo");
        assert_eq!(extract("txt", "a.txt", b"PK\x03\x04\x00\x00binary").body, "");
        // A cut in the middle of a character, as at the end of a read capped at 2 MB.
        assert_eq!(extract("txt", "a.txt", &"café".as_bytes()[..4]).body, "caf");
    }

    #[test]
    fn markdown_without_a_heading_is_titled_by_its_file_name() {
        let e = extract("md", "Daily 2026-11-22.md", b"text only #tag");
        assert_eq!((e.title.as_str(), e.tags.as_slice()), ("Daily 2026-11-22", ["tag".to_string()].as_slice()));
        assert_eq!(kind_of("A.MD"), Some("md"));
        assert_eq!(kind_of("a.markdown"), Some("md"));
        assert_eq!(kind_of("a.png"), None);
        assert_eq!(kind_of("Scan.PDF"), Some("pdf"));
        assert_eq!(stem("Scan.pdf"), "Scan");
        let pdf = extract("pdf", "Scan.pdf", b"%PDF-1.4 words that are not text");
        assert_eq!((pdf.title.as_str(), pdf.body.as_str()), ("Scan", ""));
        assert_eq!(kind_of("noext"), None);
        // `.hmdoc` pages were removed (2026-12-02): such a file is not indexed and keeps its whole name.
        assert_eq!(kind_of("Plan.hmdoc"), None);
        assert_eq!(stem("Plan.hmdoc"), "Plan.hmdoc");
        assert_eq!(stem("run.log"), "run.log");
    }
}
