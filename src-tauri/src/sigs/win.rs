//! Windows: the CryptoAPI checks the CMS message (`CryptVerifyDetachedMessageSignature`: the digest of the signed bytes and the
//! signature, with the signer's certificate taken from the message) and builds the signer's certificate chain
//! (`CertGetCertificateChain`, `CertVerifyCertificateChainPolicy` with the base policy). The chain is built against the user's own
//! certificate stores, read only; nothing is added to them. Network retrieval is switched off (`CERT_CHAIN_CACHE_ONLY_URL_RETRIEVAL`)
//! and revocation is read from the caches only.
use super::{CmsResult, CmsVerifier, Integrity, Trust};
use std::ffi::c_void;
use std::mem::size_of;
use std::ptr::null_mut;
use windows::Win32::Security::Cryptography::{
    CertCloseStore, CertFreeCertificateChain, CertFreeCertificateContext, CertGetCertificateChain, CertGetNameStringW, CertOpenStore, CertVerifyCertificateChainPolicy,
    CryptVerifyDetachedMessageSignature, CERT_CHAIN_CACHE_ONLY_URL_RETRIEVAL, CERT_CHAIN_CONTEXT, CERT_CHAIN_PARA, CERT_CHAIN_POLICY_BASE, CERT_CHAIN_POLICY_PARA,
    CERT_CHAIN_POLICY_STATUS, CERT_CHAIN_REVOCATION_CHECK_CACHE_ONLY, CERT_CHAIN_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT, CERT_CONTEXT, CERT_NAME_SIMPLE_DISPLAY_TYPE,
    CERT_OPEN_STORE_FLAGS, CERT_QUERY_ENCODING_TYPE, CERT_STORE_PROV_PKCS7, CRYPT_INTEGER_BLOB, CRYPT_VERIFY_MESSAGE_PARA, PKCS_7_ASN_ENCODING, X509_ASN_ENCODING,
};

pub struct WindowsVerifier;

impl CmsVerifier for WindowsVerifier {
    fn name(&self) -> &'static str {
        "windows-cryptoapi"
    }
    fn verify(&self, cms: &[u8], signed: &[&[u8]]) -> CmsResult {
        // SAFETY: plain calls into crypt32 with buffers that outlive them; every handle and context that is opened is released below.
        unsafe { verify(cms, signed) }
    }
}

const NTE_BAD_SIGNATURE: u32 = 0x8009_0006;
const CRYPT_E_HASH_VALUE: u32 = 0x8009_1007;
const CRYPT_E_NOT_FOUND: u32 = 0x8009_2004;
const CRYPT_E_BAD_ENCODE: u32 = 0x8009_2002;
const CRYPT_E_INVALID_MSG_TYPE: u32 = 0x8009_1004;
const CRYPT_E_UNEXPECTED_MSG_TYPE: u32 = 0x8009_200A;
const CRYPT_E_REVOKED: u32 = 0x8009_2010;
const CRYPT_E_NO_REVOCATION_CHECK: u32 = 0x8009_2012;
const CRYPT_E_REVOCATION_OFFLINE: u32 = 0x8009_2013;
const CERT_E_EXPIRED: u32 = 0x800B_0101;
const CERT_E_UNTRUSTEDROOT: u32 = 0x800B_0109;
const CERT_E_CHAINING: u32 = 0x800B_010A;
const CERT_E_UNTRUSTEDTESTROOT: u32 = 0x800B_010D;
const CERT_E_REVOKED: u32 = 0x800B_010C;
const CERT_E_PURPOSE: u32 = 0x800B_0106;

/// What an error of `CryptVerifyDetachedMessageSignature` means for the signature.
pub(super) fn integrity_from(code: u32) -> Integrity {
    match code {
        NTE_BAD_SIGNATURE => Integrity::Mismatch("the signature does not match the signed bytes; the file was changed after signing, or the signature value was altered".into()),
        CRYPT_E_HASH_VALUE => Integrity::Mismatch("the digest of the signed bytes does not match the digest in the signature; the file was changed after signing".into()),
        CRYPT_E_NOT_FOUND => Integrity::Unchecked("the signer's certificate is not inside the signature, so the signature could not be checked".into()),
        CRYPT_E_BAD_ENCODE | CRYPT_E_INVALID_MSG_TYPE | CRYPT_E_UNEXPECTED_MSG_TYPE | 0x8009_3100..=0x8009_31FF => Integrity::Unchecked("the signature value is not a readable CMS (PKCS #7) message".into()),
        other => Integrity::Unchecked(format!("Windows could not check the signature (error 0x{other:08X})")),
    }
}

/// What the status of the chain policy means for trust.
pub(super) fn trust_from(code: u32) -> Trust {
    match code {
        0 => Trust::Trusted,
        CERT_E_UNTRUSTEDROOT => Trust::Untrusted("the certificate chain ends at a root that this computer does not trust (for example a self-signed certificate)".into()),
        CERT_E_UNTRUSTEDTESTROOT => Trust::Untrusted("the certificate chain ends at a test root that this computer does not trust".into()),
        CERT_E_CHAINING => Trust::Untrusted("the certificate chain could not be built up to a trusted root".into()),
        CERT_E_EXPIRED => Trust::Untrusted("a certificate in the chain has expired".into()),
        CERT_E_REVOKED | CRYPT_E_REVOKED => Trust::Untrusted("a certificate in the chain was revoked".into()),
        CERT_E_PURPOSE => Trust::Untrusted("the certificate is not meant for this use".into()),
        CRYPT_E_NO_REVOCATION_CHECK | CRYPT_E_REVOCATION_OFFLINE => Trust::Unchecked("whether the certificates were revoked could not be checked with what this computer holds, and Hivemind makes no network lookups".into()),
        other => Trust::Unchecked(format!("Windows could not decide whether the chain is trusted (error 0x{other:08X})")),
    }
}

// The bodies of the two functions below are crypt32 calls from start to end, so the whole body counts as one unsafe block.
#[allow(unsafe_op_in_unsafe_fn)]
unsafe fn name_of(cert: *const CERT_CONTEXT) -> Option<String> {
    let mut buf = [0u16; 256];
    let n = CertGetNameStringW(cert, CERT_NAME_SIMPLE_DISPLAY_TYPE, 0, None, Some(&mut buf)) as usize;
    (n > 1).then(|| String::from_utf16_lossy(&buf[..(n - 1).min(buf.len())])).filter(|s| !s.trim().is_empty())
}

#[allow(unsafe_op_in_unsafe_fn)]
unsafe fn verify(cms: &[u8], signed: &[&[u8]]) -> CmsResult {
    let para = CRYPT_VERIFY_MESSAGE_PARA { cbSize: size_of::<CRYPT_VERIFY_MESSAGE_PARA>() as u32, dwMsgAndCertEncodingType: X509_ASN_ENCODING.0 | PKCS_7_ASN_ENCODING.0, ..Default::default() };
    let ptrs: Vec<*const u8> = signed.iter().map(|s| s.as_ptr()).collect();
    let lens: Vec<u32> = signed.iter().map(|s| s.len() as u32).collect();
    let mut signer: *mut CERT_CONTEXT = null_mut();
    if let Err(e) = CryptVerifyDetachedMessageSignature(&para, 0, cms, ptrs.len() as u32, ptrs.as_ptr(), lens.as_ptr(), Some(&mut signer)) {
        if !signer.is_null() {
            let _ = CertFreeCertificateContext(Some(signer));
        }
        let integrity = integrity_from(e.code().0 as u32);
        let why = match &integrity {
            Integrity::Mismatch(w) | Integrity::Unchecked(w) => w.clone(),
            Integrity::Intact => String::new(),
        };
        return CmsResult { integrity, trust: Trust::Unchecked(format!("not checked: {why}")), signer: None };
    }
    if signer.is_null() {
        return CmsResult::unchecked("Windows verified the signature but gave no signer certificate");
    }
    let signer_name = name_of(signer);

    // The certificates inside the signature are offered to the chain builder as extra intermediates; the computer's own stores decide trust.
    let blob = CRYPT_INTEGER_BLOB { cbData: cms.len() as u32, pbData: cms.as_ptr() as *mut u8 };
    let extra = CertOpenStore(CERT_STORE_PROV_PKCS7, CERT_QUERY_ENCODING_TYPE(X509_ASN_ENCODING.0 | PKCS_7_ASN_ENCODING.0), None, CERT_OPEN_STORE_FLAGS(0), Some(&blob as *const _ as *const c_void)).ok();

    let chain_para = CERT_CHAIN_PARA { cbSize: size_of::<CERT_CHAIN_PARA>() as u32, ..Default::default() };
    let flags = CERT_CHAIN_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT | CERT_CHAIN_REVOCATION_CHECK_CACHE_ONLY | CERT_CHAIN_CACHE_ONLY_URL_RETRIEVAL;
    let mut chain: *mut CERT_CHAIN_CONTEXT = null_mut();
    let built = CertGetCertificateChain(None, signer, None, extra, &chain_para, flags, None, &mut chain);
    let trust = match built {
        Err(e) => Trust::Unchecked(format!("Windows could not build the certificate chain (error 0x{:08X})", e.code().0 as u32)),
        Ok(()) => {
            let policy = CERT_CHAIN_POLICY_PARA { cbSize: size_of::<CERT_CHAIN_POLICY_PARA>() as u32, ..Default::default() };
            let mut status = CERT_CHAIN_POLICY_STATUS { cbSize: size_of::<CERT_CHAIN_POLICY_STATUS>() as u32, ..Default::default() };
            if CertVerifyCertificateChainPolicy(CERT_CHAIN_POLICY_BASE, chain, &policy, &mut status).as_bool() {
                trust_from(status.dwError)
            } else {
                Trust::Unchecked("Windows could not run the certificate chain policy".into())
            }
        }
    };
    if !chain.is_null() {
        CertFreeCertificateChain(chain);
    }
    if let Some(store) = extra {
        let _ = CertCloseStore(Some(store), 0);
    }
    let _ = CertFreeCertificateContext(Some(signer));
    CmsResult { integrity: Integrity::Intact, trust, signer: signer_name }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_codes_map_to_what_they_mean() {
        assert!(matches!(integrity_from(NTE_BAD_SIGNATURE), Integrity::Mismatch(_)));
        assert!(matches!(integrity_from(CRYPT_E_HASH_VALUE), Integrity::Mismatch(_)));
        assert!(matches!(integrity_from(0x8009_310B), Integrity::Unchecked(w) if w.contains("not a readable CMS")));
        assert!(matches!(integrity_from(CRYPT_E_NOT_FOUND), Integrity::Unchecked(_)));
        assert!(matches!(integrity_from(0x1234), Integrity::Unchecked(w) if w.contains("0x00001234")));
        assert_eq!(trust_from(0), Trust::Trusted);
        for code in [CERT_E_UNTRUSTEDROOT, CERT_E_CHAINING, CERT_E_EXPIRED, CERT_E_REVOKED, CRYPT_E_REVOKED] {
            assert!(matches!(trust_from(code), Trust::Untrusted(_)), "{code:#x}");
        }
        for code in [CRYPT_E_NO_REVOCATION_CHECK, CRYPT_E_REVOCATION_OFFLINE, 0x5] {
            assert!(matches!(trust_from(code), Trust::Unchecked(_)), "{code:#x}");
        }
    }
}
