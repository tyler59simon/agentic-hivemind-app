//! PDF-3 Stage F: what is the state of each digital signature in a PDF. The file is read with `lopdf` (the signature dictionaries, their
//! `/ByteRange`, what was added after the signed revision), and the CMS message is checked by the operating system: on Windows the
//! CryptoAPI (`win.rs`), so the user's own trusted roots decide trust. Hivemind makes no network calls for this and trusts no root of
//! its own.
//!
//! A result is `valid` only when every check was done and passed: the signed bytes match the signature, the signer's certificate chain
//! reaches a trusted root and revocation could be checked, and the signed range covers the whole file. A check that could not be done
//! makes the result `unknown` and says why; it never counts as passed.
pub mod changes;
pub mod commands;
mod der;
#[cfg(windows)]
mod win;

#[cfg(test)]
mod fixtures;
#[cfg(test)]
mod tests;

use lopdf::{Document, Object};
use serde::Serialize;

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Verdict {
    /// Every check passed and nothing follows the signed bytes.
    Valid,
    /// Every check passed, and the file has later changes (`coverage.allowed` says whether the document allows them).
    ValidChanged,
    /// The signed bytes were altered, or the signature does not fit them.
    Invalid,
    /// At least one check could not be done or did not pass (untrusted signer, expired, revoked, unsupported, unreadable).
    Unknown,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CheckState {
    Ok,
    Failed,
    Unchecked,
}

/// One check and what it found, in words.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Check {
    pub state: CheckState,
    pub detail: String,
}

/// Whether the signed bytes match the signature value.
#[derive(Clone, Debug, PartialEq)]
pub enum Integrity {
    Intact,
    Mismatch(String),
    Unchecked(String),
}

/// Whether the signer's certificate chain reaches a root that the computer trusts, with revocation read from what the computer holds.
#[derive(Clone, Debug, PartialEq)]
pub enum Trust {
    Trusted,
    Untrusted(String),
    Unchecked(String),
}

/// What a platform's CMS check found.
#[derive(Clone, Debug, PartialEq)]
pub struct CmsResult {
    pub integrity: Integrity,
    pub trust: Trust,
    /// The common name of the signer's certificate.
    pub signer: Option<String>,
}

impl CmsResult {
    pub fn unchecked(why: &str) -> CmsResult {
        CmsResult { integrity: Integrity::Unchecked(why.into()), trust: Trust::Unchecked(why.into()), signer: None }
    }
}

/// Checks a detached CMS (PKCS #7) signature over the bytes of `signed` laid end to end.
pub trait CmsVerifier {
    fn name(&self) -> &'static str;
    /// Whether this verifier can check signatures at all (false: every result is "could not be checked").
    fn available(&self) -> bool {
        true
    }
    fn verify(&self, cms: &[u8], signed: &[&[u8]]) -> CmsResult;
}

/// The platform without a verifier: macOS until Stage G, and Linux.
#[cfg_attr(windows, allow(dead_code))]
pub struct Unavailable;
#[cfg_attr(windows, allow(dead_code))]
pub const UNAVAILABLE: &str = "Verification is not available on this platform";
impl CmsVerifier for Unavailable {
    fn name(&self) -> &'static str {
        "none"
    }
    fn available(&self) -> bool {
        false
    }
    fn verify(&self, _: &[u8], _: &[&[u8]]) -> CmsResult {
        CmsResult::unchecked(UNAVAILABLE)
    }
}

/// The verifier of this platform.
pub fn system() -> Box<dyn CmsVerifier> {
    #[cfg(windows)]
    {
        Box::new(win::WindowsVerifier)
    }
    #[cfg(not(windows))]
    {
        Box::new(Unavailable)
    }
}

/// What follows the signed bytes.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Coverage {
    /// The signed range reaches the end of the file.
    pub whole: bool,
    /// Bytes after the signed range (white space at the end aside).
    pub appended_bytes: u64,
    /// The kinds of change in them, in words; empty for a whole-file signature.
    pub changes: Vec<String>,
    /// Whether the document's DocMDP permission allows every one of those changes; None when they could not be told apart.
    pub allowed: Option<bool>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Signature {
    /// 1 for the signature whose signed range ends first.
    pub index: usize,
    pub verdict: Verdict,
    /// One line that says what the verdict means, for the panel.
    pub headline: String,
    pub signer: Option<String>,
    /// `certificate` (read from the signer's certificate) or `signature` (the name the signature field claims).
    pub signer_from: Option<&'static str>,
    pub time: Option<String>,
    /// `signature` (signed attribute) or `claimed` (the `/M` entry, which anyone can write).
    pub time_from: Option<&'static str>,
    pub reason: Option<String>,
    pub location: Option<String>,
    /// DocMDP permission of the file's certifying signature (1, 2 or 3), if it has one.
    pub certified: Option<u8>,
    pub integrity: Check,
    pub trust: Check,
    pub coverage: Option<Coverage>,
    /// Other things worth knowing (a time that is the signer's own clock, a check that was skipped).
    pub notes: Vec<String>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    /// The verifier of this platform (`windows-cryptoapi`, or `none`).
    pub engine: String,
    pub available: bool,
    pub signatures: Vec<Signature>,
    /// Said above the list (no signatures, an unreadable file).
    pub note: Option<String>,
}

const NOTE_TIME: &str = "The signing time is the signer's own clock; no trusted timestamp was checked.";
const NOTE_PLACE: &str = "Revocation is read from what this computer already holds; Hivemind makes no network lookups.";

struct Raw {
    range: Vec<i64>,
    /// Why the `/ByteRange` is not four whole non-negative numbers; the signature is then not checked.
    bad: Option<String>,
    contents: Vec<u8>,
    sub_filter: Option<String>,
    name: Option<String>,
    reason: Option<String>,
    location: Option<String>,
    claimed_time: Option<String>,
}

fn text(d: &lopdf::Dictionary, key: &[u8]) -> Option<String> {
    match d.get(key).ok()? {
        Object::String(b, _) => Some(der::pdf_text(b)).filter(|s| !s.trim().is_empty()),
        _ => None,
    }
}

/// Every dictionary with a four-number `/ByteRange`: the signatures, as written (they may sit directly inside another object).
fn collect(doc: &Document) -> Vec<Raw> {
    fn visit(obj: &Object, out: &mut Vec<Raw>, depth: usize) {
        if depth > 16 {
            return;
        }
        let dict = match obj {
            Object::Dictionary(d) => d,
            Object::Stream(s) => &s.dict,
            Object::Array(items) => {
                items.iter().for_each(|o| visit(o, out, depth + 1));
                return;
            }
            _ => return,
        };
        if let Ok(Object::Array(range)) = dict.get(b"ByteRange") {
            if range.len() >= 4 {
                // Exactly four whole, non-negative numbers: another layout (a fraction, a fifth number, text) is not read loosely.
                let whole: Vec<Option<i64>> = range.iter().map(|o| if let Object::Integer(n) = o { Some(*n).filter(|n| *n >= 0) } else { None }).collect();
                let bad = if range.len() != 4 {
                    Some(format!("the signed range has {} numbers, not 4", range.len()))
                } else if whole.iter().any(|n| n.is_none()) {
                    Some("the signed range is not four whole, non-negative numbers".to_string())
                } else {
                    None
                };
                let ints: Vec<i64> = whole.iter().map(|n| n.unwrap_or(0)).collect();
                let contents = match dict.get(b"Contents") {
                    Ok(Object::String(b, _)) => b.clone(),
                    _ => Vec::new(),
                };
                let sub_filter = dict.get(b"SubFilter").ok().and_then(|o| o.as_name().ok()).map(|n| String::from_utf8_lossy(n).into_owned());
                out.push(Raw { range: ints, bad, contents, sub_filter, name: text(dict, b"Name"), reason: text(dict, b"Reason"), location: text(dict, b"Location"), claimed_time: text(dict, b"M").and_then(|m| der::pdf_date(&m)) });
            }
        }
        dict.iter().for_each(|(_, o)| visit(o, out, depth + 1));
    }
    let mut out = Vec::new();
    doc.objects.values().for_each(|o| visit(o, &mut out, 0));
    out
}

fn is_white(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\r' | b'\n' | 0 | 0x0c)
}

/// The bytes of a PDF hex string `<...>` (white space skipped), or None when `gap` is not one.
fn hex_string(gap: &[u8]) -> Option<Vec<u8>> {
    let inner = gap.strip_prefix(b"<")?.strip_suffix(b">")?;
    let digits: Vec<u8> = inner.iter().copied().filter(|b| !is_white(*b)).collect();
    let nib = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
    let mut out = Vec::with_capacity(digits.len() / 2 + 1);
    for pair in digits.chunks(2) {
        out.push(nib(pair[0])? << 4 | pair.get(1).map_or(Some(0), |c| nib(*c))?);
    }
    Some(out)
}

fn check(state: CheckState, detail: impl Into<String>) -> Check {
    Check { state, detail: detail.into() }
}

/// Check every signature in `bytes`, oldest first.
pub fn verify_pdf(bytes: &[u8], verifier: &dyn CmsVerifier) -> Report {
    let sec = crate::pdf_annots::security(bytes);
    let base = Report { engine: verifier.name().to_string(), available: verifier.available(), signatures: Vec::new(), note: None };
    if !sec.signed {
        return Report { note: Some("This PDF has no digital signatures.".into()), ..base };
    }
    let Ok(doc) = Document::load_mem(bytes) else {
        // The signature was seen by its text but the file's structure cannot be read, so nothing about it could be checked.
        let why = "The file's structure could not be read, so its signatures were not checked";
        let signature = unreadable(1, why);
        return Report { signatures: vec![signature], note: Some(why.into()), ..base };
    };
    let mut raws = collect(&doc);
    // Oldest first: the signature whose signed range ends first.
    raws.sort_by_key(|r| if r.bad.is_some() { i64::MAX } else { r.range[2].saturating_add(r.range[3]) });
    let signatures: Vec<Signature> = raws.iter().enumerate().map(|(i, r)| one(bytes, r, i + 1, verifier)).collect();
    let note = signatures.is_empty().then(|| "The file looks signed, but no readable signature was found, so none was checked.".to_string());
    Report { signatures, note, ..base }
}

fn unreadable(index: usize, why: &str) -> Signature {
    Signature {
        index,
        verdict: Verdict::Unknown,
        headline: format!("Not checked: {why}"),
        signer: None,
        signer_from: None,
        time: None,
        time_from: None,
        reason: None,
        location: None,
        certified: None,
        integrity: check(CheckState::Unchecked, why),
        trust: check(CheckState::Unchecked, why),
        coverage: None,
        notes: Vec::new(),
    }
}

fn one(bytes: &[u8], raw: &Raw, index: usize, verifier: &dyn CmsVerifier) -> Signature {
    let mut sig = Signature {
        index,
        verdict: Verdict::Unknown,
        headline: String::new(),
        signer: raw.name.clone(),
        signer_from: raw.name.as_ref().map(|_| "signature"),
        time: raw.claimed_time.clone(),
        time_from: raw.claimed_time.as_ref().map(|_| "claimed"),
        reason: raw.reason.clone(),
        location: raw.location.clone(),
        certified: None,
        integrity: check(CheckState::Unchecked, "not checked"),
        trust: check(CheckState::Unchecked, "not checked"),
        coverage: None,
        notes: Vec::new(),
    };
    let invalid = |mut s: Signature, why: &str| {
        s.verdict = Verdict::Invalid;
        s.headline = format!("Invalid: {why}");
        s.integrity = check(CheckState::Failed, why);
        s.trust = check(CheckState::Unchecked, "not checked, the signature is not valid");
        s
    };
    let unknown = |mut s: Signature, why: &str| {
        s.verdict = Verdict::Unknown;
        s.headline = format!("Not checked: {why}");
        s.integrity = check(CheckState::Unchecked, why);
        s.trust = check(CheckState::Unchecked, why);
        s
    };

    // 1. The signed range must describe the file: from the start, in order, inside the file.
    if let Some(why) = &raw.bad {
        return unknown(sig, why);
    }
    let len = bytes.len() as i64;
    let [a, b, c, d] = [raw.range[0], raw.range[1], raw.range[2], raw.range[3]];
    if a != 0 || b == 0 || c < b || d < 0 {
        return invalid(sig, "the signed range does not start at the beginning of the file and leave out only the signature value");
    }
    if c.saturating_add(d) > len {
        return invalid(sig, "the signed range runs past the end of the file, so the file was cut short");
    }
    // 2. The only bytes left out are the signature value itself, written as a hex string.
    let (gap, first, second) = (&bytes[b as usize..c as usize], &bytes[..b as usize], &bytes[c as usize..(c + d) as usize]);
    match hex_string(gap) {
        None => return unknown(sig, "the signature value is not written as a hex string, so the signed range could not be checked"),
        Some(held) if held != raw.contents => return invalid(sig, "bytes other than the signature value lie outside the signed range"),
        Some(_) => {}
    }
    // 3. What follows the signed range.
    let end = (c + d) as usize;
    let tail = &bytes[end..];
    let appended = tail.iter().rposition(|x| !is_white(*x)).map_or(0, |p| p + 1) as u64;
    let mut coverage = Coverage { whole: appended == 0, appended_bytes: appended, changes: Vec::new(), allowed: None };
    // The DocMDP permission is read from the revision this signature covers, never from a later one.
    let permission = changes::permission(&bytes[..end]);
    let certified = match permission {
        changes::Permission::Level(p) => Some(p),
        _ => None,
    };
    sig.certified = certified;
    if permission == changes::Permission::Unknown {
        sig.notes.push("A DocMDP permission is written in the file but the catalog does not name it, so what the document allows could not be told.".into());
    }
    if appended > 0 {
        if let Some(kinds) = changes::between(bytes, end) {
            coverage.changes = kinds.iter().map(|k| k.label().to_string()).collect();
            coverage.allowed = (permission != changes::Permission::Unknown).then(|| kinds.iter().all(|k| changes::allowed(certified, *k)));
        }
    } else {
        coverage.allowed = Some(true);
    }
    sig.coverage = Some(coverage.clone());

    // 4. The CMS message.
    let Some(cms) = der::trim_cms(&raw.contents).filter(|m| m.len() >= 8) else {
        return unknown(sig, "the signature value is empty or is not a CMS (PKCS #7) message");
    };
    let supported = matches!(raw.sub_filter.as_deref(), Some("adbe.pkcs7.detached" | "ETSI.CAdES.detached"));
    if !supported {
        let kind = raw.sub_filter.as_deref().unwrap_or("none");
        return unknown(sig, &format!("the signature type ({kind}) is not supported; only detached PKCS #7 and CAdES signatures are checked"));
    }
    let found = verifier.verify(cms, &[first, second]);
    if let Some(name) = &found.signer {
        sig.signer = Some(name.clone());
        sig.signer_from = Some("certificate");
    }
    // The signing time of the signer's signed attributes counts as signed only when the signature itself checked out; otherwise the
    // time shown stays the one the file claims.
    if found.integrity == Integrity::Intact {
        if let Some(time) = der::signing_time(cms) {
            sig.time = Some(time);
            sig.time_from = Some("signature");
        }
    }
    sig.notes.push(NOTE_TIME.into());
    sig.integrity = match &found.integrity {
        Integrity::Intact => check(CheckState::Ok, "The signed bytes match the signature."),
        Integrity::Mismatch(w) => check(CheckState::Failed, w.clone()),
        Integrity::Unchecked(w) => check(CheckState::Unchecked, w.clone()),
    };
    sig.trust = match &found.trust {
        Trust::Trusted => check(CheckState::Ok, "The certificate chain reaches a root this computer trusts, and the certificates are not revoked or expired."),
        Trust::Untrusted(w) => check(CheckState::Failed, w.clone()),
        Trust::Unchecked(w) => check(CheckState::Unchecked, w.clone()),
    };
    if matches!(found.trust, Trust::Trusted | Trust::Untrusted(_)) {
        sig.notes.push(NOTE_PLACE.into());
    }
    let changed = coverage_sentence(&coverage, certified);
    match (&found.integrity, &found.trust) {
        (Integrity::Mismatch(w), _) => {
            sig.verdict = Verdict::Invalid;
            sig.headline = format!("Invalid: {w}");
        }
        (Integrity::Unchecked(w), _) => {
            sig.verdict = Verdict::Unknown;
            sig.headline = format!("Not checked: {w}");
        }
        (Integrity::Intact, Trust::Trusted) if coverage.whole => {
            sig.verdict = Verdict::Valid;
            sig.headline = format!("Valid: signed by {}, and not changed since", sig.signer.as_deref().unwrap_or("an unnamed signer"));
        }
        (Integrity::Intact, Trust::Trusted) => {
            sig.verdict = Verdict::ValidChanged;
            sig.headline = format!("Valid, but changed since signing: {changed}");
        }
        (Integrity::Intact, Trust::Untrusted(w)) => {
            sig.verdict = Verdict::Unknown;
            sig.headline = format!("Signature intact, signer not trusted: {w}{}", if coverage.whole { String::new() } else { format!(". Also changed since signing: {changed}") });
        }
        (Integrity::Intact, Trust::Unchecked(w)) => {
            sig.verdict = Verdict::Unknown;
            sig.headline = format!("Signature intact, signer trust could not be checked: {w}{}", if coverage.whole { String::new() } else { format!(". Also changed since signing: {changed}") });
        }
    }
    sig
}

/// "form fields filled in (the document allows this)", for the headline of a file with bytes after the signed range.
fn coverage_sentence(c: &Coverage, certified: Option<u8>) -> String {
    let what = if c.changes.is_empty() { "the changes could not be told apart".to_string() } else { c.changes.join(", ") };
    let verdict = match c.allowed {
        Some(true) => "changes the document allows".to_string(),
        Some(false) => match certified {
            Some(_) => "changes the document does not allow".to_string(),
            None => "changes the signer did not declare as allowed".to_string(),
        },
        None => "whether the document allows them is not known".to_string(),
    };
    format!("{what} ({verdict}), {} bytes after the signed range", c.appended_bytes)
}
