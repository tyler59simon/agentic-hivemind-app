// PDF-3 Stage F: the Signatures panel, opened from the "digital signature" banner of the PDF tab. Rust checks the file as it is on disk
// (`pdf_signatures`); a result is "Valid" only when every check was done and passed, so the panel shows the reason for anything else.
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { FileRef } from "../../documents/keys";
import { classify } from "../../lib/errors";
import { pdfSignatures, type PdfSignature, type SignatureCheck, type SignatureVerdict } from "../../lib/pdf";
import { Modal } from "../../ui/Modal";

export const VERDICT_LABEL: Record<SignatureVerdict, string> = {
  valid: "Valid",
  validChanged: "Valid, changed since signing",
  invalid: "Invalid",
  unknown: "Unknown",
};

const CHECK_MARK: Record<SignatureCheck["state"], string> = { ok: "Passed", failed: "Failed", unchecked: "Not checked" };

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="pdf-sig-row">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function Card({ s }: { s: PdfSignature }) {
  const c = s.coverage;
  return (
    <section className={`pdf-sig pdf-sig-${s.verdict}`} aria-label={`Signature ${s.index}`}>
      <h4><span className="pdf-sig-verdict">{VERDICT_LABEL[s.verdict]}</span> <span className="muted small">Signature {s.index}</span></h4>
      <p>{s.headline}</p>
      <dl>
        <Row label="Signer">
          {s.signer ?? "Not known"}
          {s.signerFrom === "signature" && <span className="muted small"> (the name written in the signature field; it was not checked against a certificate)</span>}
          {s.signerFrom === "certificate" && <span className="muted small"> (from the signer's certificate)</span>}
        </Row>
        <Row label="Signed">
          {s.time ?? "No time"}
          {s.timeFrom === "claimed" && <span className="muted small"> (claimed in the file, not signed)</span>}
          {s.timeFrom === "signature" && <span className="muted small"> (the signer's clock)</span>}
        </Row>
        {s.reason && <Row label="Reason">{s.reason}</Row>}
        {s.location && <Row label="Location">{s.location}</Row>}
        <Row label="Signature and digest">{CHECK_MARK[s.integrity.state]}: {s.integrity.detail}</Row>
        <Row label="Signer's certificate">{CHECK_MARK[s.trust.state]}: {s.trust.detail}</Row>
        {c && (
          <Row label="After signing">
            {c.whole
              ? "Nothing follows the signed bytes."
              : `${c.appendedBytes.toLocaleString("en-US")} bytes follow the signed bytes${c.changes.length ? `: ${c.changes.join(", ")}` : ""}. ${
                c.allowed === true ? "The document allows these changes." : c.allowed === false ? (s.certified ? "The document does not allow these changes." : "The signer did not declare these changes as allowed.") : "Whether the document allows them could not be told."
              }`}
          </Row>
        )}
        {s.certified && <Row label="Certified">{s.certified === 1 ? "No changes allowed" : s.certified === 2 ? "Form filling and signing allowed" : "Form filling, signing and comments allowed"}</Row>}
      </dl>
      {s.notes.map((n) => <p key={n} className="muted small">{n}</p>)}
    </section>
  );
}

export function SignaturePanel({ file, stamp, onClose }: { file: FileRef; /** The file's SHA-256, so a saved change is checked again. */ stamp?: string; onClose: () => void }) {
  const report = useQuery({ queryKey: ["pdf-signatures", file.notebook, file.path, stamp ?? ""], queryFn: () => pdfSignatures(file.notebook, file.path), retry: false, gcTime: 0 });
  return (
    <Modal title="Digital signatures" onClose={onClose} wide>
      <div className="pdf-signatures">
        {report.isPending && <p role="status">Checking the signatures…</p>}
        {report.isError && <p className="error" role="alert">{classify(report.error).message}</p>}
        {report.data && (
          <>
            <p className="muted small">Checked on the saved file{report.data.available ? "" : ". This platform has no signature check, so only what the file says is shown"}. Hivemind makes no network lookups.</p>
            {report.data.note && <p>{report.data.note}</p>}
            {report.data.signatures.map((s) => <Card key={s.index} s={s} />)}
          </>
        )}
      </div>
      <div className="actions"><button className="primary" autoFocus onClick={onClose}>Close</button></div>
    </Modal>
  );
}
