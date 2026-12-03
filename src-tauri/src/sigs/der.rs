//! The little DER and PDF-text reading that does not need an operating system: where a CMS message ends inside the padded
//! `/Contents` of a signature, the signing time inside it, and PDF dates and text strings.

/// One element: its tag, its content and the bytes it takes in all. None for a truncated or indefinite-length element.
pub fn read_tlv(b: &[u8]) -> Option<(u8, &[u8], usize)> {
    let tag = *b.first()?;
    let first = *b.get(1)?;
    let (len, head) = if first < 0x80 {
        (first as usize, 2)
    } else {
        let n = (first & 0x7f) as usize;
        if n == 0 || n > 4 {
            return None;
        }
        let bytes = b.get(2..2 + n)?;
        (bytes.iter().fold(0usize, |acc, x| (acc << 8) | *x as usize), 2 + n)
    };
    let end = head.checked_add(len)?;
    Some((tag, b.get(head..end)?, end))
}

/// The CMS message of a signature value: the signature field is padded with zeros after the message, so the outer SEQUENCE's own
/// length says where it ends. None when the value does not start with a SEQUENCE that fits.
pub fn trim_cms(contents: &[u8]) -> Option<&[u8]> {
    let (tag, _, total) = read_tlv(contents)?;
    (tag == 0x30).then(|| &contents[..total])
}

/// The elements one after another inside `b`; None when one of them does not fit.
fn elements(mut b: &[u8]) -> Option<Vec<(u8, &[u8])>> {
    let mut out = Vec::new();
    while !b.is_empty() {
        let (tag, body, total) = read_tlv(b)?;
        out.push((tag, body));
        b = &b[total..];
    }
    Some(out)
}

/// The `signingTime` signed attribute (OID 1.2.840.113549.1.9.5) of the first signer of a CMS message, as `YYYY-MM-DD HH:MM:SS UTC`,
/// if there is one. The message is read by its structure (ContentInfo, SignedData, the first SignerInfo's `signedAttrs`), so a time that
/// sits in a certificate or in an unsigned attribute is not taken. Only the signature check says that the attribute was signed.
pub fn signing_time(cms: &[u8]) -> Option<String> {
    const OID: [u8; 11] = [0x06, 0x09, 0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x01, 0x09, 0x05];
    let (_, content_info, _) = read_tlv(cms)?;
    let wrapped = elements(content_info)?.into_iter().find(|(t, _)| *t == 0xA0)?.1;
    let (_, signed_data, _) = read_tlv(wrapped)?;
    let parts = elements(signed_data)?;
    let (tag, signer_infos) = *parts.last()?;
    if tag != 0x31 || parts.len() < 4 {
        return None;
    }
    let (_, signer, _) = read_tlv(signer_infos)?;
    let attrs = elements(signer)?.into_iter().find(|(t, _)| *t == 0xA0)?.1;
    let set = elements(attrs)?.into_iter().find_map(|(t, attr)| {
        let parts = elements(attr).filter(|_| t == 0x30)?;
        let &[(_, oid_body), (set_tag, set)] = parts.as_slice() else { return None };
        let mut full = vec![0x06, oid_body.len() as u8];
        full.extend(oid_body);
        (full == OID && set_tag == 0x31).then_some(set)
    })?;
    let (tag, time, _) = read_tlv(set)?;
    let text = std::str::from_utf8(time).ok()?;
    let digits = text.strip_suffix('Z')?;
    let (year, rest) = match tag {
        0x17 if digits.len() >= 10 => {
            let yy: u32 = digits.get(..2)?.parse().ok()?;
            (if yy < 50 { 2000 + yy } else { 1900 + yy }, digits.get(2..)?)
        }
        0x18 if digits.len() >= 12 => (digits.get(..4)?.parse().ok()?, digits.get(4..)?),
        _ => return None,
    };
    let part = |i: usize| rest.get(i..i + 2).and_then(|s| s.parse::<u32>().ok());
    let sec = part(8).unwrap_or(0);
    Some(format!("{year:04}-{:02}-{:02} {:02}:{:02}:{sec:02} UTC", part(0)?, part(2)?, part(4)?, part(6)?))
}

/// A PDF date string (`D:YYYYMMDDHHmmSSOHH'mm'`) as `YYYY-MM-DD HH:MM:SS` with its offset, or None when it is not one.
pub fn pdf_date(s: &str) -> Option<String> {
    let s = s.strip_prefix("D:").unwrap_or(s);
    let digits: String = s.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.len() < 4 {
        return None;
    }
    let n = |from: usize, to: usize, default: &str| digits.get(from..to).unwrap_or(default).to_string();
    let rest = &s[digits.len()..];
    let zone = match rest.chars().next() {
        Some('Z') | None => " UTC".to_string(),
        Some(sign @ ('+' | '-')) => {
            let z: Vec<&str> = rest[1..].split(|c: char| !c.is_ascii_digit()).filter(|p| !p.is_empty()).collect();
            format!(" {sign}{}:{}", z.first().copied().unwrap_or("00"), z.get(1).copied().unwrap_or("00"))
        }
        _ => String::new(),
    };
    Some(format!("{}-{}-{} {}:{}:{}{zone}", n(0, 4, "0000"), n(4, 6, "01"), n(6, 8, "01"), n(8, 10, "00"), n(10, 12, "00"), n(12, 14, "00")))
}

/// A PDF text string: UTF-16BE after a byte order mark, UTF-8 after the UTF-8 mark, else Latin-1 (PDFDocEncoding for the usual text).
pub fn pdf_text(b: &[u8]) -> String {
    if let Some(rest) = b.strip_prefix(&[0xFE, 0xFF]) {
        let units: Vec<u16> = rest.chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
        return String::from_utf16_lossy(&units);
    }
    if let Some(rest) = b.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(rest).into_owned();
    }
    b.iter().map(|&c| c as char).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_message_ends_where_its_own_length_says() {
        let mut v = vec![0x30, 0x03, 1, 2, 3];
        v.extend([0, 0, 0, 0]);
        assert_eq!(trim_cms(&v), Some(&v[..5]));
        // Long form, and a value that is not a SEQUENCE or is cut short.
        let mut long = vec![0x30, 0x82, 0x01, 0x00];
        long.extend(vec![7u8; 256]);
        assert_eq!(trim_cms(&long).map(|m| m.len()), Some(260));
        assert_eq!(trim_cms(&[0x04, 0x01, 0]), None);
        assert_eq!(trim_cms(&[0x30, 0x09, 1]), None);
        assert_eq!(trim_cms(&[0x30, 0x80, 1, 0, 0]), None);
        assert_eq!(trim_cms(&[0, 0, 0]), None);
    }

    #[test]
    fn the_signing_time_is_read_from_the_attribute() {
        let t = |tag: u8, body: &[u8]| {
            let mut v = vec![tag, body.len() as u8];
            v.extend(body);
            v
        };
        let oid = [0x06, 0x09, 0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x01, 0x09, 0x05];
        let attr = |tag: u8, time: &[u8]| t(0x30, &[oid.to_vec(), t(0x31, &t(tag, time))].concat());
        // A message: ContentInfo { oid, [0] { SignedData { version, algs, content, [0] certificates, signerInfos } } }.
        let message = |certs: Vec<u8>, attrs: Option<Vec<u8>>| {
            let mut signer = vec![t(0x02, &[1]), t(0x30, &[]), t(0x30, &[])];
            if let Some(a) = attrs {
                signer.push(t(0xA0, &a));
            }
            signer.push(t(0x30, &[]));
            let signed = [t(0x02, &[1]), t(0x31, &[]), t(0x30, &[]), t(0xA0, &certs), t(0x31, &t(0x30, &signer.concat()))].concat();
            t(0x30, &[t(0x06, &[1]), t(0xA0, &t(0x30, &signed))].concat())
        };
        let ok = message(Vec::new(), Some(attr(0x17, b"261203120405Z")));
        assert_eq!(signing_time(&ok).as_deref(), Some("2026-12-03 12:04:05 UTC"));
        let general = message(Vec::new(), Some(attr(0x18, b"19991231235959Z")));
        assert_eq!(signing_time(&general).as_deref(), Some("1999-12-31 23:59:59 UTC"));
        // The same attribute inside a certificate, or no signed attributes at all, is not the signer's signing time.
        assert_eq!(signing_time(&message(attr(0x17, b"261203120405Z"), None)), None);
        assert_eq!(signing_time(&message(Vec::new(), None)), None);
        assert_eq!(signing_time(&[1, 2, 3]), None);
    }

    #[test]
    fn pdf_dates_and_text_strings() {
        assert_eq!(pdf_date("D:20261203120000Z").as_deref(), Some("2026-12-03 12:00:00 UTC"));
        assert_eq!(pdf_date("D:20261203120000+02'00'").as_deref(), Some("2026-12-03 12:00:00 +02:00"));
        assert_eq!(pdf_date("D:2026").as_deref(), Some("2026-01-01 00:00:00 UTC"));
        assert_eq!(pdf_date("last week"), None);
        assert_eq!(pdf_text(&[0xFE, 0xFF, 0x00, 0x41, 0x00, 0xE9]), "A\u{e9}");
        assert_eq!(pdf_text(b"Plain"), "Plain");
    }
}
