//! Test PDFs built by hand: text, a picture, paths, annotations, a form field, metadata, compressed streams, a glyph-coded font and
//! signatures, so redaction is tested on files whose every byte is known.
use std::io::Write;

/// A PDF being assembled: objects are numbered from 1 in the order they are added.
pub struct Builder {
    objects: Vec<Vec<u8>>,
}

impl Builder {
    pub fn new() -> Builder {
        Builder { objects: Vec::new() }
    }

    /// Add an object body (`<< ... >>`); returns its number.
    pub fn add(&mut self, body: impl AsRef<[u8]>) -> u32 {
        self.objects.push(body.as_ref().to_vec());
        self.objects.len() as u32
    }

    /// Add a stream with `dict` entries (without the brackets); Flate-compressed when `flate`.
    pub fn stream(&mut self, dict: &str, data: &[u8], flate: bool) -> u32 {
        let (filter, body) = if flate {
            let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
            z.write_all(data).unwrap();
            (" /Filter /FlateDecode", z.finish().unwrap())
        } else {
            ("", data.to_vec())
        };
        let mut out = format!("<< {dict}{filter} /Length {} >>\nstream\n", body.len()).into_bytes();
        out.extend(body);
        out.extend(b"\nendstream");
        self.add(out)
    }

    pub fn finish(&self, root: u32, trailer_extra: &str) -> Vec<u8> {
        let mut out = b"%PDF-1.5\n%\xE2\xE3\xCF\xD3\n".to_vec();
        let mut offsets = Vec::new();
        for (i, body) in self.objects.iter().enumerate() {
            offsets.push(out.len());
            out.extend(format!("{} 0 obj\n", i + 1).bytes());
            out.extend(body);
            out.extend(b"\nendobj\n");
        }
        let xref = out.len();
        out.extend(format!("xref\n0 {}\n0000000000 65535 f \n", self.objects.len() + 1).bytes());
        for offset in offsets {
            out.extend(format!("{offset:010} 00000 n \n").bytes());
        }
        out.extend(format!("trailer\n<< /Size {} /Root {root} 0 R {trailer_extra} >>\nstartxref\n{xref}\n%%EOF\n", self.objects.len() + 1).bytes());
        out
    }
}

/// The page content of `doc`: text in Helvetica, a red filled rectangle, a green square inside the third mark, a blue line, and a picture.
pub const CONTENT: &str = "BT /F1 18 Tf 72 700 Td (Public heading) Tj ET\n\
BT /F1 18 Tf 72 650 Td (Secret code ALPHA-7731 here) Tj ET\n\
BT /F1 12 Tf 72 100 Td (Footer stays put) Tj ET\n\
q 1 0 0 rg 350 500 100 50 re f Q\n\
q 0 0.6 0 rg 400 520 10 10 re f Q\n\
q 160 0 0 160 72 300 cm /Im1 Do Q\n\
q 0 0 1 RG 3 w 350 400 m 500 450 l S Q\n";

/// The marks of `doc`: the word ALPHA-7731 on line two (page 1), a patch of the picture, and the middle of the red rectangle.
pub const WORD: [f64; 4] = [172.0, 640.0, 280.0, 672.0];
pub const PICTURE: [f64; 4] = [100.0, 330.0, 160.0, 390.0];
pub const RED: [f64; 4] = [380.0, 510.0, 420.0, 530.0];

/// Pixels of the picture: a gradient, so a change is easy to see (red by column, green by row, blue 200).
pub fn picture_pixels() -> Vec<u8> {
    (0..8).flat_map(|y| (0..8).flat_map(move |x| [(x * 32) as u8, (y * 32) as u8, 200u8])).collect()
}

/// A two-page file with every kind of content a mark can touch. `info` and `xmp` hold the words "Secret Project".
pub fn doc() -> Vec<u8> {
    build(Variant::Plain)
}

#[derive(Clone, Copy, PartialEq)]
pub enum Variant {
    Plain,
    /// A reply (`/IRT`) outside the marks to the note under one, the form's `/CO` naming the field under another, and the second page's
    /// resources listing the picture without drawing it.
    Linked,
    /// Both pages name one indirect `/XObject` dictionary, and the second page draws the picture.
    Shared,
}

pub fn doc_variant(v: Variant) -> Vec<u8> {
    build(v)
}

fn build(v: Variant) -> Vec<u8> {
    let linked = v == Variant::Linked;
    let shared = v == Variant::Shared;
    let mut b = Builder::new();
    let _catalog = b.add("<< /Type /Catalog /Pages 2 0 R /AcroForm 8 0 R /Metadata 9 0 R >>"); // 1
    b.add("<< /Type /Pages /Kids [3 0 R 10 0 R] /Count 2 >>"); // 2
    let xo = if shared { "/XObject 15 0 R" } else { "/XObject << /Im1 5 0 R >>" };
    b.add(format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> {xo} >> /Contents 6 0 R /Annots [7 0 R 11 0 R 12 0 R] >>")); // 3
    b.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"); // 4
    b.stream("/Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceRGB /BitsPerComponent 8", &picture_pixels(), true); // 5
    b.stream("", CONTENT.as_bytes(), true); // 6
    b.add("<< /Type /Annot /Subtype /Text /Rect [200 645 220 665] /Contents (secret note ALPHA-7731) /P 3 0 R /F 4 >>"); // 7
    b.add(format!("<< /Fields [11 0 R] {} >>", if linked { "/CO [11 0 R]" } else { "" })); // 8
    b.stream("/Type /Metadata /Subtype /XML", b"<x:xmpmeta><dc:title>Secret Project</dc:title></x:xmpmeta>", false); // 9
    let xo2 = if shared { "/XObject 15 0 R" } else if linked { "/XObject << /Im1 5 0 R >>" } else { "" };
    b.add(format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> {xo2} >> /Contents 13 0 R >>")); // 10
    b.add("<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /V (hidden PQRS-4521) /Rect [80 335 150 355] /P 3 0 R /F 4 >>"); // 11
    b.add(format!("<< /Type /Annot /Subtype /Text /Rect [500 100 520 120] /Contents (keep me) /P 3 0 R /F 4 {} >>", if linked { "/IRT 7 0 R /RT /R" } else { "" })); // 12
    let page2 = if shared { "BT /F1 18 Tf 72 700 Td (Page two text) Tj ET q 100 0 0 100 50 50 cm /Im1 Do Q" } else { "BT /F1 18 Tf 72 700 Td (Page two text) Tj ET" };
    b.stream("", page2.as_bytes(), true); // 13
    b.add("<< /Title (Secret Project) /Author (Alice) >>"); // 14
    if shared {
        b.add("<< /Im1 5 0 R >>"); // 15
    }
    b.finish(1, "/Info 14 0 R")
}

/// `doc` with a second revision appended that changes the picture's page text, so the first revision still holds an older content stream.
pub fn doc_with_history() -> Vec<u8> {
    let first = doc();
    let startxref = first.windows(9).rposition(|w| w == b"startxref").unwrap();
    let prev: usize = String::from_utf8_lossy(&first[startxref + 9..]).split_whitespace().next().unwrap().parse().unwrap();
    let edited = CONTENT.replace("Public heading", "Edited heading");
    let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    z.write_all(edited.as_bytes()).unwrap();
    let body = z.finish().unwrap();
    let mut out = first.clone();
    let at = out.len();
    out.extend(format!("6 0 obj\n<< /Filter /FlateDecode /Length {} >>\nstream\n", body.len()).bytes());
    out.extend(body);
    out.extend(b"\nendstream\nendobj\n");
    let xref = out.len();
    out.extend(format!("xref\n6 1\n{at:010} 00000 n \ntrailer\n<< /Size 15 /Root 1 0 R /Info 14 0 R /Prev {prev} >>\nstartxref\n{xref}\n%%EOF\n").bytes());
    out
}

/// `doc` plus a signature field whose dictionary has a `/ByteRange`; `docmdp` adds a certifying `/DocMDP` reference with that `/P`.
pub fn signed(docmdp: Option<u8>) -> Vec<u8> {
    let mut b = Builder::new();
    let perms = if docmdp.is_some() { " /Perms << /DocMDP 16 0 R >>" } else { "" };
    b.add(format!("<< /Type /Catalog /Pages 2 0 R /AcroForm 8 0 R{perms} >>")); // 1
    b.add("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"); // 2
    b.add("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R /Annots [15 0 R] >>"); // 3
    b.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"); // 4
    b.add("<< >>"); // 5
    b.stream("", b"BT /F1 18 Tf 72 650 Td (Secret code ALPHA-7731 here) Tj ET", false); // 6
    b.add("<< >>"); // 7
    b.add("<< /Fields [15 0 R] /SigFlags 3 >>"); // 8
    for _ in 9..15 {
        b.add("<< >>");
    }
    b.add("<< /Type /Annot /Subtype /Widget /FT /Sig /T (Signature1) /Rect [0 0 0 0] /V 16 0 R /P 3 0 R /F 132 >>"); // 15
    let reference = docmdp.map(|p| format!(" /Reference [ << /Type /SigRef /TransformMethod /DocMDP /TransformParams << /Type /TransformParams /P {p} /V /1.2 >> >> ]")).unwrap_or_default();
    b.add(format!("<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /ByteRange [0 100 200 300] /Contents <00000000> /M (D:20261203000000Z){reference} >>")); // 16
    b.finish(1, "")
}

/// A one-page file whose content stream is stored with `filter` (a PDF filter entry, such as `/ASCIIHexDecode`) as the bytes `data`, and
/// one more stream with `extra_filter` and `extra` that nothing refers to.
pub fn filtered(filter: &str, data: &[u8], extra: Option<(&str, &[u8])>) -> Vec<u8> {
    let mut b = Builder::new();
    b.add("<< /Type /Catalog /Pages 2 0 R >>"); // 1
    b.add("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"); // 2
    b.add("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>"); // 3
    b.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"); // 4
    let mut stream = format!("<< /Filter {filter} /Length {} >>\nstream\n", data.len()).into_bytes();
    stream.extend(data);
    stream.extend(b"\nendstream");
    b.add(stream); // 5
    if let Some((f, d)) = extra {
        let mut s = format!("<< /Filter {f} /Length {} >>\nstream\n", d.len()).into_bytes();
        s.extend(d);
        s.extend(b"\nendstream");
        b.add(s); // 6
    }
    b.finish(1, "")
}

/// `bytes` as ASCIIHex text ending in `>`.
pub fn hex(bytes: &[u8]) -> Vec<u8> {
    let mut out: Vec<u8> = bytes.iter().flat_map(|b| format!("{b:02X}").into_bytes()).collect();
    out.push(b'>');
    out
}

/// `glyph_coded` with a map that also holds codes of no bytes, which must not hold the scan.
pub fn glyph_coded_bad_map() -> Vec<u8> {
    let mut b = Builder::new();
    b.add("<< /Type /Catalog /Pages 2 0 R >>"); // 1
    b.add("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"); // 2
    b.add("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 7 0 R >>"); // 3
    b.add("<< /Type /Font /Subtype /Type0 /BaseFont /Fake /Encoding /Identity-H /DescendantFonts [5 0 R] /ToUnicode 6 0 R >>"); // 4
    b.add("<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Fake /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 600 >>"); // 5
    let cmap = "begincmap\n2 beginbfchar\n<> <0041>\n<0001> <0053>\nendbfchar\n1 beginbfrange\n<> <> <0041>\nendbfrange\nendcmap";
    b.stream("", cmap.as_bytes(), false); // 6
    b.stream("", b"BT /F1 18 Tf 20 100 Td <00010001> Tj ET", false); // 7
    b.finish(1, "")
}

/// A page whose text is shown as glyph codes of a composite font with a `ToUnicode` map: codes 1 to 4 are S, A, F, E and 5 to 8 are
/// B, O, A, T. The words SAFE and BOAT are nowhere in the file as plain text.
pub fn glyph_coded() -> Vec<u8> {
    let mut b = Builder::new();
    b.add("<< /Type /Catalog /Pages 2 0 R >>"); // 1
    b.add("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"); // 2
    b.add("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 7 0 R >>"); // 3
    b.add("<< /Type /Font /Subtype /Type0 /BaseFont /Fake /Encoding /Identity-H /DescendantFonts [5 0 R] /ToUnicode 6 0 R >>"); // 4
    b.add("<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Fake /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 600 >>"); // 5
    let cmap = "/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n1 begincodespacerange <0000> <FFFF> endcodespacerange\n\
4 beginbfchar\n<0001> <0053>\n<0002> <0041>\n<0003> <0046>\n<0004> <0045>\nendbfchar\n\
1 beginbfrange\n<0005> <0008> [<0042> <004F> <0041> <0054>]\nendbfrange\nendcmap end end";
    b.stream("", cmap.as_bytes(), true); // 6
    b.stream("", b"BT /F1 18 Tf 20 100 Td <0001000200030004> Tj ET\nBT /F1 18 Tf 20 60 Td [<0005> -20 <00060007> <0008>] TJ ET", true); // 7
    b.finish(1, "")
}
