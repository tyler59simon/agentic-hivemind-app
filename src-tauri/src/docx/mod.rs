//! Native offline `.docx` (OOXML) reader for the read-only preview, and its Tauri commands. Word documents are not written.
pub mod commands;
pub mod read;

use crate::files::Stamp;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Cursor, Read};
use zip::ZipArchive;

pub const MAX_ZIP_ENTRIES: usize = 2_000;
pub const MAX_SINGLE_ENTRY: u64 = 32 * 1024 * 1024;
pub const MAX_TOTAL_EXPANDED: u64 = 64 * 1024 * 1024;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DocxWarning {
    pub kind: String,
    pub message: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DocxMedia {
    pub id: String,
    pub mime: String,
    pub data_url: String,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DocxLoaded {
    pub doc: serde_json::Value,
    pub media: HashMap<String, DocxMedia>,
    #[serde(flatten)]
    pub stamp: Stamp,
    pub read_only: Option<String>,
    pub warnings: Vec<DocxWarning>,
    pub has_headers_footers: bool,
}

/// Validate a ZIP archive entry path against traversal or absolute prefixes.
pub fn safe_entry_name(name: &str) -> Result<(), String> {
    if name.is_empty() || name.starts_with('/') || name.starts_with('\\') || name.contains(':') {
        return Err(format!("Unsafe archive entry path: {name}"));
    }
    for part in name.split(['/', '\\']) {
        if part == ".." {
            return Err(format!("Unsafe archive entry path: {name}"));
        }
    }
    Ok(())
}

/// Open a `.docx` ZIP archive and verify entry count, path safety, and declared expanded sizes.
pub fn open_zip_safe(bytes: &[u8]) -> Result<ZipArchive<Cursor<&[u8]>>, String> {
    let mut archive = ZipArchive::new(Cursor::new(bytes)).map_err(|e| format!("Not a valid .docx archive: {e}"))?;
    if archive.len() > MAX_ZIP_ENTRIES {
        return Err(format!("This .docx archive has more than {MAX_ZIP_ENTRIES} entries"));
    }
    let mut declared_total: u64 = 0;
    for i in 0..archive.len() {
        let entry = archive.by_index(i).map_err(|e| format!("Damaged .docx entry: {e}"))?;
        safe_entry_name(entry.name())?;
        if entry.size() > MAX_SINGLE_ENTRY {
            return Err(format!("Entry {} exceeds the 32 MB safety limit", entry.name()));
        }
        declared_total = declared_total.saturating_add(entry.size());
        if declared_total > MAX_TOTAL_EXPANDED {
            return Err("This .docx archive expands beyond the 64 MB safety limit".into());
        }
    }
    Ok(archive)
}

/// Read one entry from a validated ZIP archive with a hard read cap (guards against lying ZIP headers).
pub fn read_entry_capped(archive: &mut ZipArchive<Cursor<&[u8]>>, name: &str, budget: &mut u64) -> Result<Option<Vec<u8>>, String> {
    let mut file = match archive.by_name(name) {
        Ok(f) => f,
        Err(zip::result::ZipError::FileNotFound) => return Ok(None),
        Err(e) => return Err(format!("Could not read {name} from .docx: {e}")),
    };
    let cap = (*budget).min(MAX_SINGLE_ENTRY);
    let mut out = Vec::new();
    file.by_ref().take(cap + 1).read_to_end(&mut out).map_err(|e| format!("Could not decompress {name}: {e}"))?;
    if out.len() as u64 > cap {
        return Err(format!("Entry {name} exceeds the safety decompression limit"));
    }
    *budget = budget.saturating_sub(out.len() as u64);
    Ok(Some(out))
}

pub fn mime_for_ext(path: &str) -> &'static str {
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    const NS: &str = r#"xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships""#;

    /// A `.docx` archive with `body` as the content of `word/document.xml` and the extra parts in `parts`.
    fn docx_with(body: &str, parts: &[(&str, &str)]) -> Vec<u8> {
        let mut buf = Vec::new();
        {
            let mut z = zip::ZipWriter::new(Cursor::new(&mut buf));
            let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
            let document = format!(r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document {NS}><w:body>{body}</w:body></w:document>"#);
            z.start_file("word/document.xml", opts).unwrap();
            z.write_all(document.as_bytes()).unwrap();
            for (name, content) in parts {
                z.start_file(*name, opts).unwrap();
                z.write_all(content.as_bytes()).unwrap();
            }
            z.finish().unwrap();
        }
        buf
    }

    #[test]
    fn a_plain_document_reads_cleanly() {
        let bytes = docx_with(r#"<w:p><w:r><w:t>Hello</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr>"#, &[]);
        let parsed = read::read_docx_bytes(&bytes).unwrap();
        assert_eq!(parsed.doc["type"], "doc");
        assert_eq!(parsed.doc["content"][0]["content"][0]["text"], "Hello");
        assert!(parsed.warnings.is_empty());
        assert!(!parsed.has_headers_footers);
    }

    #[test]
    fn a_document_with_headers_comments_and_content_controls_reads_and_says_so() {
        let body = r#"<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Original Heading</w:t></w:r></w:p>
    <w:sdt><w:sdtPr><w:alias w:val="CustomControl"/></w:sdtPr><w:sdtContent><w:p><w:r><w:t>Keep SDT</w:t></w:r></w:p></w:sdtContent></w:sdt>
    <w:sectPr><w:headerReference w:type="default" r:id="rId99"/><w:pgSz w:w="12240" w:h="15840"/></w:sectPr>"#;
        let bytes = docx_with(body, &[("word/header1.xml", "<w:hdr>COMPANY HEADER</w:hdr>"), ("word/comments.xml", "<w:comments><w:comment w:id=\"0\"/></w:comments>")]);
        let loaded = read::read_docx_bytes(&bytes).unwrap();
        assert!(loaded.has_headers_footers);
        assert!(loaded.warnings.iter().any(|w| w.kind == "comments"));
        let content = loaded.doc["content"].as_array().unwrap();
        assert_eq!(content[0]["type"], "heading");
        assert_eq!(content[1]["type"], "docxRawBlock");
    }

    #[test]
    fn zip_traversal_entry_is_rejected() {
        let mut buf = Vec::new();
        {
            let mut z = zip::ZipWriter::new(Cursor::new(&mut buf));
            z.start_file("../evil.xml", SimpleFileOptions::default()).unwrap();
            z.write_all(b"x").unwrap();
            z.finish().unwrap();
        }
        assert!(open_zip_safe(&buf).unwrap_err().contains("Unsafe archive entry"));
    }

    #[test]
    fn xml_references_section_breaks_and_custom_numbering_are_read() {
        let body = r#"<w:p><w:pPr><w:sectPr><w:pgSz w:w="15840" w:h="12240" w:orient="landscape"/></w:sectPr></w:pPr><w:r><w:t>R&amp;D &lt;2026&gt; &#x20AC;100</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="7"/></w:numPr></w:pPr><w:r><w:t>Bullet A</w:t></w:r></w:p>
    <w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr>"#;
        let numbering = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="10"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
  <w:abstractNum w:abstractNumId="20"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/></w:lvl></w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="10"/></w:num>
  <w:num w:numId="7"><w:abstractNumId w:val="20"/></w:num>
</w:numbering>"#;
        let bytes = docx_with(body, &[("word/numbering.xml", numbering)]);
        let loaded = read::read_docx_bytes(&bytes).unwrap();
        let blocks = loaded.doc["content"].as_array().unwrap();
        assert_eq!(blocks[0]["content"][0]["text"], "R&D <2026> €100");
        assert!(blocks[0]["attrs"]["sectPrXml"].as_str().unwrap().contains("landscape"));
        assert_eq!(blocks[1]["type"], "bulletList");
        assert_eq!(blocks[1]["attrs"]["listNumId"], "7");
    }
}
