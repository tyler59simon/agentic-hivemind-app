//! Test PDFs signed with a throwaway key: a P-256 key made from a fixed byte string (not a real key, and nothing is stored or trusted),
//! a self-signed certificate written by hand in DER, and a detached CMS message over the PDF's signed bytes. The PDF is written by
//! hand too, so every part of it is known. Nothing here is compiled into the app.
use p256::ecdsa::{signature::Signer, Signature, SigningKey};
use sha2::{Digest, Sha256};

// ---- DER ----

fn len_bytes(n: usize) -> Vec<u8> {
    if n < 0x80 {
        vec![n as u8]
    } else {
        let bytes: Vec<u8> = n.to_be_bytes().iter().copied().skip_while(|b| *b == 0).collect();
        let mut v = vec![0x80 | bytes.len() as u8];
        v.extend(bytes);
        v
    }
}

pub fn tlv(tag: u8, body: &[u8]) -> Vec<u8> {
    let mut v = vec![tag];
    v.extend(len_bytes(body.len()));
    v.extend(body);
    v
}

fn cat(parts: &[&[u8]]) -> Vec<u8> {
    parts.concat()
}

fn seq(parts: &[&[u8]]) -> Vec<u8> {
    tlv(0x30, &cat(parts))
}

fn set(parts: &[&[u8]]) -> Vec<u8> {
    tlv(0x31, &cat(parts))
}

fn oid(dotted: &str) -> Vec<u8> {
    let arcs: Vec<u64> = dotted.split('.').map(|a| a.parse().unwrap()).collect();
    let mut body = vec![(arcs[0] * 40 + arcs[1]) as u8];
    for &arc in &arcs[2..] {
        let mut groups = vec![(arc & 0x7f) as u8];
        let mut rest = arc >> 7;
        while rest > 0 {
            groups.push((rest & 0x7f) as u8 | 0x80);
            rest >>= 7;
        }
        groups.reverse();
        body.extend(groups);
    }
    tlv(0x06, &body)
}

fn int(n: u64) -> Vec<u8> {
    let mut bytes: Vec<u8> = n.to_be_bytes().iter().copied().skip_while(|b| *b == 0).collect();
    if bytes.is_empty() || bytes[0] & 0x80 != 0 {
        bytes.insert(0, 0);
    }
    tlv(0x02, &bytes)
}

fn name(cn: &str) -> Vec<u8> {
    seq(&[&set(&[&seq(&[&oid("2.5.4.3"), &tlv(0x0c, cn.as_bytes())])])])
}

const ECDSA_SHA256: &str = "1.2.840.10045.4.3.2";
const SHA256: &str = "2.16.840.1.101.3.4.2.1";

/// The throwaway key. The scalar is a fixed pattern, so every run signs the same way.
pub fn test_key() -> SigningKey {
    SigningKey::from_bytes((&[0x11u8; 32]).into()).expect("a fixed scalar below the group order")
}

/// A self-signed certificate for `cn`, valid for years on either side of the test dates.
pub fn certificate(key: &SigningKey, cn: &str) -> Vec<u8> {
    let point = key.verifying_key().to_encoded_point(false);
    let spki = seq(&[&seq(&[&oid("1.2.840.10045.2.1"), &oid("1.2.840.10045.3.1.7")]), &tlv(0x03, &cat(&[&[0], point.as_bytes()]))]);
    let alg = seq(&[&oid(ECDSA_SHA256)]);
    let tbs = seq(&[
        &tlv(0xA0, &int(2)),
        &int(1),
        &alg,
        &name(cn),
        &seq(&[&tlv(0x17, b"200101000000Z"), &tlv(0x17, b"491231235959Z")]),
        &name(cn),
        &spki,
    ]);
    let sig: Signature = key.sign(&tbs);
    seq(&[&tbs, &alg, &tlv(0x03, &cat(&[&[0], sig.to_der().as_bytes()]))])
}

/// A detached CMS SignedData over `content`, signed by `key`, carrying `cert`.
pub fn cms(key: &SigningKey, cert: &[u8], cn: &str, content: &[u8], signing_time: &str) -> Vec<u8> {
    let digest = Sha256::digest(content);
    let mut attrs = vec![
        seq(&[&oid("1.2.840.113549.1.9.3"), &set(&[&oid("1.2.840.113549.1.7.1")])]),
        seq(&[&oid("1.2.840.113549.1.9.5"), &set(&[&tlv(0x17, signing_time.as_bytes())])]),
        seq(&[&oid("1.2.840.113549.1.9.4"), &set(&[&tlv(0x04, &digest)])]),
    ];
    attrs.sort();
    let body = attrs.concat();
    // The signature is over the attributes written as a SET; the message carries them with the context tag [0].
    let sig: Signature = key.sign(&tlv(0x31, &body));
    let signer_info = seq(&[
        &int(1),
        &seq(&[&name(cn), &int(1)]),
        &seq(&[&oid(SHA256)]),
        &tlv(0xA0, &body),
        &seq(&[&oid(ECDSA_SHA256)]),
        &tlv(0x04, sig.to_der().as_bytes()),
    ]);
    let signed = seq(&[&int(1), &set(&[&seq(&[&oid(SHA256)])]), &seq(&[&oid("1.2.840.113549.1.7.1")]), &tlv(0xA0, cert), &set(&[&signer_info])]);
    seq(&[&oid("1.2.840.113549.1.7.2"), &tlv(0xA0, &signed)])
}

// ---- PDF ----

/// How the test PDF is signed.
#[derive(Clone)]
pub struct Opts {
    pub sub_filter: &'static str,
    /// DocMDP permission of a certifying signature.
    pub docmdp: Option<u8>,
    /// Hex digits reserved for the signature value.
    pub hex_len: usize,
    /// What `/Contents` holds in place of a real message (a malformed signature); None signs for real.
    pub contents: Option<Vec<u8>>,
    /// The page's `/Contents` is an indirect array (object 8) instead of the stream itself.
    pub contents_array: bool,
}

impl Default for Opts {
    fn default() -> Self {
        Opts { sub_filter: "adbe.pkcs7.detached", docmdp: None, hex_len: 8192, contents: None, contents_array: false }
    }
}

pub const SIGNER: &str = "Test Signer";
pub const SIGNING_TIME: &str = "261203120000Z";

/// A one-page PDF with a text field and a signature field, signed by `key` over everything but the signature value.
pub fn signed_pdf(opts: &Opts) -> Vec<u8> {
    let key = test_key();
    let cert = certificate(&key, SIGNER);
    let mut out: Vec<u8> = b"%PDF-1.7\n".to_vec();
    let mut offsets = Vec::new();
    let reference = opts.docmdp.map(|p| format!(" /Reference [<< /Type /SigRef /TransformMethod /DocMDP /TransformParams << /Type /TransformParams /P {p} /V /1.2 >> >>]")).unwrap_or_default();
    // A certifying signature is named by the catalog's /Perms.
    let perms = if opts.docmdp.is_some() { " /Perms << /DocMDP 6 0 R >>" } else { "" };
    let contents_ref = if opts.contents_array { "8 0 R" } else { "4 0 R" };
    let mut objects = vec![
        format!("<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [5 0 R 7 0 R] /SigFlags 3 >>{perms} >>"),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
        format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {contents_ref} /Annots [5 0 R 7 0 R] >>"),
        "<< /Length 0 >>\nstream\n\nendstream".to_string(),
        "<< /Type /Annot /Subtype /Widget /FT /Sig /T (Signature1) /Rect [0 0 0 0] /F 132 /P 3 0 R /V 6 0 R >>".to_string(),
        format!(
            "<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /{}{reference} /ByteRange [0 0000000000 0000000000 0000000000] /Contents <{}> /M (D:20261203120000Z) /Name (Claimed Name) /Reason (Testing) /Location (Lab) >>",
            opts.sub_filter,
            "0".repeat(opts.hex_len)
        ),
        "<< /Type /Annot /Subtype /Widget /FT /Tx /T (Name) /Rect [50 700 250 720] /F 4 /P 3 0 R /V () >>".to_string(),
    ];
    if opts.contents_array {
        objects.push("[4 0 R]".to_string());
    }
    for (i, body) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend(format!("{} 0 obj\n{body}\nendobj\n", i + 1).bytes());
    }
    let xref = out.len();
    out.extend(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).bytes());
    for off in &offsets {
        out.extend(format!("{off:010} 00000 n \n").bytes());
    }
    out.extend(format!("trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n", objects.len() + 1).bytes());

    // Fill in the range, then the value.
    let at = find(&out, b"/Contents <").expect("the signature value") + b"/Contents ".len();
    let close = at + 1 + opts.hex_len;
    assert_eq!(out[close], b'>');
    let (b, c) = (at, close + 1);
    let range = format!("/ByteRange [0 {b:010} {c:010} {:010}]", out.len() - c);
    let r = find(&out, b"/ByteRange [0 0000000000").expect("the byte range");
    out[r..r + range.len()].copy_from_slice(range.as_bytes());
    let value = match &opts.contents {
        Some(raw) => raw.clone(),
        None => cms(&key, &cert, SIGNER, &[&out[..b], &out[c..]].concat(), SIGNING_TIME),
    };
    assert!(value.len() * 2 <= opts.hex_len, "the signature value does not fit");
    let hex: String = value.iter().map(|x| format!("{x:02X}")).collect::<String>() + &"0".repeat(opts.hex_len - value.len() * 2);
    out[at + 1..close].copy_from_slice(hex.as_bytes());
    out
}

pub fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

/// Append an incremental update after `original`: the given objects (number, body), as a new revision.
pub fn append_revision(original: &[u8], objects: &[(u32, &str)], size: u32) -> Vec<u8> {
    append_revision_root(original, objects, size, 1)
}

/// The same, with the trailer's `/Root` pointing at object `root`.
pub fn append_revision_root(original: &[u8], objects: &[(u32, &str)], size: u32, root: u32) -> Vec<u8> {
    let key = b"startxref\n";
    let at = original.windows(key.len()).rposition(|w| w == key).expect("startxref") + key.len();
    let prev: String = original[at..].iter().take_while(|b| b.is_ascii_digit()).map(|b| *b as char).collect();
    let mut out = original.to_vec();
    let mut entries = Vec::new();
    for (n, body) in objects {
        entries.push((*n, out.len()));
        out.extend(format!("{n} 0 obj\n{body}\nendobj\n").bytes());
    }
    let xref = out.len();
    out.extend(b"xref\n");
    for (n, off) in &entries {
        out.extend(format!("{n} 1\n{off:010} 00000 n \n").bytes());
    }
    out.extend(format!("trailer\n<< /Size {size} /Root {root} 0 R /Prev {prev} >>\nstartxref\n{xref}\n%%EOF\n").bytes());
    out
}

pub const PAGE_WITH_NOTE: &str = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Annots [5 0 R 7 0 R 8 0 R] >>";
pub const NOTE: &str = "<< /Type /Annot /Subtype /Text /Rect [10 10 30 30] /Contents (Looks fine) /P 3 0 R >>";
pub const FILLED: &str = "<< /Type /Annot /Subtype /Widget /FT /Tx /T (Name) /Rect [50 700 250 720] /F 4 /P 3 0 R /V (Ada) >>";
pub const NEW_CONTENT: &str = "<< /Length 12 >>\nstream\n0 0 10 10 re\nendstream";

/// The signed file plus a comment added after signing.
pub fn with_note(signed: &[u8]) -> Vec<u8> {
    append_revision(signed, &[(3, PAGE_WITH_NOTE), (8, NOTE)], 9)
}
/// The signed file plus a filled-in form field.
pub fn with_form_fill(signed: &[u8]) -> Vec<u8> {
    append_revision(signed, &[(7, FILLED)], 8)
}
/// The signed file plus a changed page.
pub fn with_page_change(signed: &[u8]) -> Vec<u8> {
    append_revision(signed, &[(4, NEW_CONTENT)], 8)
}
