use super::fixtures::*;
use super::*;
use sha2::{Digest, Sha256};
use std::cell::RefCell;

/// A verifier that answers as told, and keeps the signed bytes it was given.
struct Fake {
    result: CmsResult,
    seen: RefCell<Vec<Vec<u8>>>,
}
impl Fake {
    fn new(integrity: Integrity, trust: Trust) -> Fake {
        Fake { result: CmsResult { integrity, trust, signer: Some("Fake Signer".into()) }, seen: RefCell::new(Vec::new()) }
    }
    fn trusted() -> Fake {
        Fake::new(Integrity::Intact, Trust::Trusted)
    }
}
impl CmsVerifier for Fake {
    fn name(&self) -> &'static str {
        "fake"
    }
    fn verify(&self, _: &[u8], signed: &[&[u8]]) -> CmsResult {
        self.seen.borrow_mut().push(signed.concat());
        self.result.clone()
    }
}

/// A verifier that really compares the digest of the signed bytes with the one the test signed (a stand-in for the platform check).
struct Digesting(Vec<u8>);
impl CmsVerifier for Digesting {
    fn name(&self) -> &'static str {
        "digest"
    }
    fn verify(&self, _: &[u8], signed: &[&[u8]]) -> CmsResult {
        let ok = Sha256::digest(signed.concat()).as_slice() == self.0.as_slice();
        CmsResult { integrity: if ok { Integrity::Intact } else { Integrity::Mismatch("digest differs".into()) }, trust: Trust::Trusted, signer: None }
    }
}

fn one_signature(bytes: &[u8], v: &dyn CmsVerifier) -> Signature {
    let report = verify_pdf(bytes, v);
    assert_eq!(report.signatures.len(), 1, "{:?}", report.note);
    report.signatures.into_iter().next().unwrap()
}

#[test]
fn an_unmodified_signed_file_is_valid_when_every_check_passes() {
    let pdf = signed_pdf(&Opts::default());
    let fake = Fake::trusted();
    let s = one_signature(&pdf, &fake);
    assert_eq!(s.verdict, Verdict::Valid, "{}", s.headline);
    assert_eq!(s.signer.as_deref(), Some("Fake Signer"));
    assert_eq!(s.signer_from, Some("certificate"));
    // The time comes from the signed attribute, not the `/M` entry that anyone can write.
    assert_eq!(s.time.as_deref(), Some("2026-12-03 12:00:00 UTC"));
    assert_eq!(s.time_from, Some("signature"));
    assert_eq!((s.reason.as_deref(), s.location.as_deref()), (Some("Testing"), Some("Lab")));
    let c = s.coverage.unwrap();
    assert!(c.whole && c.appended_bytes == 0 && c.changes.is_empty());
    assert_eq!((s.integrity.state, s.trust.state), (CheckState::Ok, CheckState::Ok));
    // The verifier got the whole file but the signature value, and nothing else.
    let seen = fake.seen.borrow();
    let at = find(&pdf, b"/Contents <").unwrap() + b"/Contents ".len();
    let close = at + 1 + 8192 + 1;
    assert_eq!(seen[0], [&pdf[..at], &pdf[close..]].concat());
}

#[test]
fn a_signer_that_is_not_trusted_is_never_called_valid() {
    let pdf = signed_pdf(&Opts::default());
    let s = one_signature(&pdf, &Fake::new(Integrity::Intact, Trust::Untrusted("the root is not trusted".into())));
    assert_eq!(s.verdict, Verdict::Unknown);
    assert!(s.headline.starts_with("Signature intact, signer not trusted: the root is not trusted"), "{}", s.headline);
    assert_eq!((s.integrity.state, s.trust.state), (CheckState::Ok, CheckState::Failed));
}

#[test]
fn a_trust_check_that_could_not_be_done_is_unknown_with_the_reason() {
    let pdf = signed_pdf(&Opts::default());
    let s = one_signature(&pdf, &Fake::new(Integrity::Intact, Trust::Unchecked("revocation could not be checked".into())));
    assert_eq!(s.verdict, Verdict::Unknown);
    assert!(s.headline.contains("trust could not be checked: revocation could not be checked"));
    assert_eq!(s.trust.state, CheckState::Unchecked);
}

#[test]
fn a_digest_that_does_not_match_is_invalid() {
    let pdf = signed_pdf(&Opts::default());
    let at = find(&pdf, b"/Contents <").unwrap() + b"/Contents ".len();
    let close = at + 1 + 8192 + 1;
    let digest = Sha256::digest([&pdf[..at], &pdf[close..]].concat()).to_vec();
    assert_eq!(one_signature(&pdf, &Digesting(digest.clone())).verdict, Verdict::Valid);
    // One byte inside the signed range (the page size) changes.
    let mut changed = pdf.clone();
    let m = find(&changed, b"[0 0 612 792]").unwrap();
    changed[m + 7] = b'9';
    let s = one_signature(&changed, &Digesting(digest));
    assert_eq!(s.verdict, Verdict::Invalid);
    assert!(s.headline.starts_with("Invalid: digest differs"));
    assert_eq!(s.integrity.state, CheckState::Failed);
}

#[test]
fn a_comment_added_after_signing_is_valid_but_changed_and_docmdp_decides_if_it_is_allowed() {
    for (p, allowed) in [(None, false), (Some(1), false), (Some(2), false), (Some(3), true)] {
        let signed = signed_pdf(&Opts { docmdp: p, ..Opts::default() });
        let s = one_signature(&with_note(&signed), &Fake::trusted());
        assert_eq!(s.verdict, Verdict::ValidChanged, "P {p:?}: {}", s.headline);
        let c = s.coverage.unwrap();
        assert!(!c.whole && c.appended_bytes > 0);
        assert_eq!(c.changes, vec!["comments or markup added"], "P {p:?}");
        assert_eq!(c.allowed, Some(allowed), "P {p:?}");
        assert_eq!(s.certified, p);
        assert!(s.headline.starts_with("Valid, but changed since signing"), "{}", s.headline);
    }
}

#[test]
fn form_filling_is_allowed_by_docmdp_2_and_a_page_change_by_none() {
    let certified = |p| signed_pdf(&Opts { docmdp: Some(p), ..Opts::default() });
    let filled = one_signature(&with_form_fill(&certified(2)), &Fake::trusted()).coverage.unwrap();
    assert_eq!((filled.changes, filled.allowed), (vec!["form fields filled in".to_string()], Some(true)));
    assert_eq!(one_signature(&with_form_fill(&certified(1)), &Fake::trusted()).coverage.unwrap().allowed, Some(false));
    let page = one_signature(&with_page_change(&certified(3)), &Fake::trusted()).coverage.unwrap();
    assert_eq!((page.changes, page.allowed), (vec!["other changes to the document".to_string()], Some(false)));
}

#[test]
fn a_changed_file_whose_signer_is_not_trusted_says_both() {
    let signed = signed_pdf(&Opts::default());
    let s = one_signature(&with_note(&signed), &Fake::new(Integrity::Intact, Trust::Untrusted("the root is not trusted".into())));
    assert_eq!(s.verdict, Verdict::Unknown);
    assert!(s.headline.contains("signer not trusted") && s.headline.contains("Also changed since signing"), "{}", s.headline);
}

#[test]
fn a_second_signature_makes_the_first_one_changed_since_and_both_are_listed_oldest_first() {
    // The second revision holds another signature dictionary (its bytes need not verify for the first one's coverage).
    let signed = signed_pdf(&Opts::default());
    let second = "<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /ByteRange [0 1 2 9999999] /Contents <00> >>";
    let two = append_revision(&signed, &[(8, second)], 9);
    let report = verify_pdf(&two, &Fake::trusted());
    assert_eq!(report.signatures.len(), 2);
    assert_eq!(report.signatures[0].index, 1);
    let first = &report.signatures[0];
    assert_eq!(first.verdict, Verdict::ValidChanged);
    assert_eq!(first.coverage.as_ref().unwrap().changes, vec!["another signature added"]);
    assert_eq!(first.coverage.as_ref().unwrap().allowed, Some(true));
}

#[test]
fn a_malformed_signature_is_unknown_and_the_verifier_is_not_asked() {
    let fake = Fake::trusted();
    for raw in [vec![0xABu8; 64], vec![0u8; 40], vec![0x04, 0x02, 1, 2, 3, 4, 5, 6, 7, 8]] {
        let pdf = signed_pdf(&Opts { contents: Some(raw), ..Opts::default() });
        let s = one_signature(&pdf, &fake);
        assert_eq!(s.verdict, Verdict::Unknown);
        assert!(s.headline.contains("not a CMS (PKCS #7) message"), "{}", s.headline);
        assert_eq!(s.integrity.state, CheckState::Unchecked);
    }
    assert!(fake.seen.borrow().is_empty());
}

#[test]
fn a_signature_type_that_is_not_supported_is_unknown() {
    let pdf = signed_pdf(&Opts { sub_filter: "adbe.pkcs7.sha1", ..Opts::default() });
    let s = one_signature(&pdf, &Fake::trusted());
    assert_eq!(s.verdict, Verdict::Unknown);
    assert!(s.headline.contains("adbe.pkcs7.sha1"), "{}", s.headline);
}

#[test]
fn a_file_cut_short_or_with_a_wrong_range_is_invalid() {
    let pdf = signed_pdf(&Opts::default());
    // The second range claims 100 bytes more than the file has.
    let mut cut = pdf.clone();
    let d = find(&cut, b"/ByteRange [0 ").unwrap() + b"/ByteRange [0 ".len() + 22;
    let longer: i64 = String::from_utf8_lossy(&cut[d..d + 10]).parse::<i64>().unwrap() + 100;
    cut[d..d + 10].copy_from_slice(format!("{longer:010}").as_bytes());
    let s = one_signature(&cut, &Fake::trusted());
    assert_eq!(s.verdict, Verdict::Invalid, "{}", s.headline);
    assert!(s.headline.contains("cut short"));
    // A range that does not start at 0.
    let mut shifted = pdf.clone();
    let r = find(&shifted, b"/ByteRange [0 ").unwrap() + b"/ByteRange [".len();
    shifted[r] = b'5';
    assert_eq!(one_signature(&shifted, &Fake::trusted()).verdict, Verdict::Invalid);
}

#[test]
fn a_signature_value_that_differs_from_the_gap_is_invalid() {
    let raw = Raw { range: vec![0, 4, 8, 4], contents: vec![0xAA], sub_filter: Some("adbe.pkcs7.detached".into()), name: None, reason: None, location: None, claimed_time: None };
    let s = one(b"abcd<00>efgh", &raw, 1, None, &Fake::trusted());
    assert_eq!(s.verdict, Verdict::Invalid);
    assert!(s.headline.contains("outside the signed range"), "{}", s.headline);
    // A gap that is not a hex string is not checked.
    let raw = Raw { range: vec![0, 4, 7, 4], ..raw };
    assert_eq!(one(b"abcdXXXefgh", &raw, 1, None, &Fake::trusted()).verdict, Verdict::Unknown);
}

#[test]
fn a_file_with_no_signature_has_none_listed() {
    let plain = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\ntrailer\n<< /Root 1 0 R /Size 3 >>\n%%EOF\n";
    let report = verify_pdf(plain, &Fake::trusted());
    assert!(report.signatures.is_empty());
    assert_eq!(report.note.as_deref(), Some("This PDF has no digital signatures."));
}

#[test]
fn a_platform_without_a_verifier_shows_the_facts_and_calls_nothing_valid() {
    let pdf = signed_pdf(&Opts::default());
    let report = verify_pdf(&pdf, &Unavailable);
    assert!(!report.available && report.engine == "none");
    let s = &report.signatures[0];
    assert_eq!(s.verdict, Verdict::Unknown);
    assert_eq!(s.integrity.detail, UNAVAILABLE);
    // What can be read without a verifier: the claimed name and time, the reason and whether bytes follow.
    assert_eq!((s.signer.as_deref(), s.signer_from), (Some("Claimed Name"), Some("signature")));
    assert_eq!(s.time.as_deref(), Some("2026-12-03 12:00:00 UTC"));
    assert!(s.coverage.as_ref().unwrap().whole);
}

#[test]
fn a_signed_file_that_cannot_be_parsed_is_not_called_valid() {
    let report = verify_pdf(b"%PDF-1.4\n1 0 obj<< /ByteRange [0 1 2 3] >>endobj\n", &Fake::trusted());
    assert_eq!(report.signatures.len(), 1);
    assert_eq!(report.signatures[0].verdict, Verdict::Unknown);
}

/// The Windows CryptoAPI on files made by the fixtures. The throwaway certificate is self-signed and is never added to any store, so
/// trust can only fail: these tests show the intact, changed and invalid states, and that an untrusted signer is never valid.
#[cfg(windows)]
mod windows_api {
    use super::*;
    use crate::sigs::win::WindowsVerifier;

    fn check(bytes: &[u8]) -> Signature {
        one_signature(bytes, &WindowsVerifier)
    }

    #[test]
    fn an_unmodified_file_has_an_intact_signature_from_a_signer_that_is_not_trusted() {
        let s = check(&signed_pdf(&Opts::default()));
        assert_eq!(s.integrity.state, CheckState::Ok, "{:?}", s.integrity);
        assert_eq!(s.trust.state, CheckState::Failed, "{:?}", s.trust);
        assert_eq!(s.verdict, Verdict::Unknown);
        assert!(s.headline.starts_with("Signature intact, signer not trusted"), "{}", s.headline);
        assert_eq!((s.signer.as_deref(), s.signer_from), (Some("Test Signer"), Some("certificate")));
        assert!(s.coverage.unwrap().whole);
    }

    #[test]
    fn a_changed_byte_inside_the_signed_range_is_invalid() {
        let mut pdf = signed_pdf(&Opts::default());
        let m = find(&pdf, b"[0 0 612 792]").unwrap();
        pdf[m + 7] = b'9';
        let s = check(&pdf);
        assert_eq!(s.verdict, Verdict::Invalid, "{}", s.headline);
        assert_eq!(s.integrity.state, CheckState::Failed);
    }

    #[test]
    fn an_update_appended_after_signing_is_seen_as_a_change_and_the_signature_stays_intact() {
        let signed = signed_pdf(&Opts { docmdp: Some(3), ..Opts::default() });
        let s = check(&with_note(&signed));
        assert_eq!(s.integrity.state, CheckState::Ok, "{:?}", s.integrity);
        let c = s.coverage.unwrap();
        assert!(!c.whole);
        assert_eq!((c.changes, c.allowed), (vec!["comments or markup added".to_string()], Some(true)));
        assert_eq!(s.verdict, Verdict::Unknown);
        assert!(s.headline.contains("Also changed since signing"), "{}", s.headline);
    }

    #[test]
    fn a_malformed_signature_is_unknown() {
        // A SEQUENCE that holds nothing a CMS reader can use.
        let junk = tlv(0x30, &[0x02, 0x01, 0x07, 0x04, 0x03, 1, 2, 3, 0x05, 0x00]);
        let s = check(&signed_pdf(&Opts { contents: Some(junk), ..Opts::default() }));
        assert_eq!(s.verdict, Verdict::Unknown, "{}", s.headline);
        assert_eq!(s.integrity.state, CheckState::Unchecked);
        assert_eq!(s.trust.state, CheckState::Unchecked);
    }

    #[test]
    fn a_file_with_no_signature_has_none() {
        let report = verify_pdf(b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n", &WindowsVerifier);
        assert!(report.signatures.is_empty() && report.available && report.engine == "windows-cryptoapi");
    }
}
