// PDF-3 Stage D: "Apply redactions". Asks what it needs (the signature warning, the metadata option, where the result goes), runs `pdf_redact`
// in Rust and says what came of it. Nothing is written unless Rust's own checks of the result pass.
import { useState } from "react";
import type { FileRef } from "../../documents/keys";
import { classify } from "../../lib/errors";
import type { Stamp } from "../../lib/notebooks";
import { redactPdf, type RedactionMark, type RedactionOutcome } from "../../lib/pdf";
import { Modal } from "../../ui/Modal";
import { toast } from "../../ui/toast";
import { openPage } from "../notes/actions";
import { redactionLines } from "./redaction";
import { openPdf } from "./store";

export interface RedactDialogProps {
  file: FileRef;
  /** The file as it is on disk. */
  bytes: Uint8Array;
  stamp: Stamp;
  marks: RedactionMark[];
  /** Marks left out because their page is no longer a page of the file. */
  ignored: number;
  signed: boolean;
  /** Other edits are unsaved: they are not in the redacted file, and replacing the original would lose them. */
  dirty: boolean;
  /** A file from outside every notebook: it can be saved as a copy but not replaced from here. */
  loose: boolean;
  onClose: () => void;
  /** The redaction was written: the marks are spent. */
  onDone: () => void;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** History keeps no version of a file over 16 MB (`MAX_SNAPSHOT` in `history.rs`), so such a file cannot be replaced from here. */
const HISTORY_LIMIT = 16 * 1024 * 1024;

export function RedactDialog({ file, bytes, stamp, marks, ignored, signed, dirty, loose, onClose, onDone }: RedactDialogProps) {
  const [strip, setStrip] = useState(true);
  const [accepted, setAccepted] = useState(false);
  const [stage, setStage] = useState<"ask" | "replace" | "running" | "done">("ask");
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<RedactionOutcome | null>(null);
  const pages = new Set(marks.map((m) => m.page)).size;
  const blocked = signed && !accepted;

  const run = async (mode: "copy" | "replace") => {
    setError(null);
    setStage("running");
    try {
      const out = await redactPdf(file.notebook, file.path, bytes, marks, { stripMetadata: strip, acceptSignatures: signed && accepted }, mode, mode === "replace" ? stamp : undefined);
      if (!out.saved) {
        // The Save as dialog was cancelled: the result was built and checked, and thrown away with nothing written.
        setStage("ask");
        setError("Cancelled. Nothing was saved.");
        return;
      }
      setResult(out);
      setStage("done");
      onDone();
      // The report is shown first; the copy opens, or the replaced file is read again, when it is dismissed.
      toast(out.replaced ? "Redacted the PDF and replaced the original; the old version is in History." : "Redacted copy saved.");
    } catch (e) {
      setStage("ask");
      setError(classify(e).message);
    }
  };

  /** Leave the report: a replaced file is read again, and the copy opens when asked for. */
  const finish = (openCopy: boolean) => {
    if (result?.replaced) void openPdf(file, true);
    else if (openCopy && result?.saved) openPage(result.saved);
    onClose();
  };
  // A file that is signed, or too big for History to keep a copy of, is saved as a copy only; Rust refuses the replace as well.
  const canReplace = !loose && !dirty && !signed && stamp.size <= HISTORY_LIMIT;

  if (stage === "done" && result) {
    return (
      <Modal title="Redactions applied" onClose={() => finish(false)}>
        <div className="pdf-redact-done">
          {redactionLines(result.report).map((l) => <p key={l}>{l}</p>)}
          {result.report.warnings.length > 0 && (
            <>
              <p>Worth knowing:</p>
              <ul aria-label="Redaction notes">{result.report.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
            </>
          )}
          <p>Checked on the written file:</p>
          <ul aria-label="Redaction checks">{result.report.checks.map((c) => <li key={c}>{c}</li>)}</ul>
        </div>
        <div className="actions">
          <button onClick={() => finish(false)}>Close</button>
          {!result.replaced && <button className="primary" autoFocus onClick={() => finish(true)}>Open the copy</button>}
          {result.replaced && <button className="primary" autoFocus onClick={() => finish(false)}>Done</button>}
        </div>
      </Modal>
    );
  }

  if (stage === "replace") {
    return (
      <Modal title="Replace the original?" onClose={onClose}>
        <p>The redacted file will replace <strong>{file.path.split("/").pop()}</strong>. Its content under the marks is gone for good from the file; the version you have now stays in History.</p>
        <div className="actions">
          <button autoFocus onClick={() => setStage("ask")}>Back</button>
          <button className="danger" onClick={() => void run("replace")}>Replace the original</button>
        </div>
      </Modal>
    );
  }

  const running = stage === "running";
  return (
    <Modal title="Apply redactions" onClose={onClose} locked={running}>
      <div className="pdf-redact-dialog">
        <p>
          Everything under {plural(marks.length, "mark")} on {plural(pages, "page")} is removed from a new redacted copy of this PDF: the text, the pixels of pictures and the drawings, not just
          covered. Your original is not changed.
        </p>
        <p>This is not the same as <em>Cover with white box</em>, which only hides content and leaves it in the file.</p>
        {ignored > 0 && <p>{plural(ignored, "mark")} on pages that are not in the file as it is on disk {ignored === 1 ? "is" : "are"} left out.</p>}
        {dirty && <p>Other unsaved changes to this PDF are not in the redacted copy; it is made from the saved file.</p>}
        {signed && (
          <label className="pdf-redact-sign">
            <input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} disabled={running} />
            <span>Redaction removes the digital signatures. This PDF is signed; the copy will not be.</span>
          </label>
        )}
        <label>
          <input type="checkbox" checked={strip} onChange={(e) => setStrip(e.target.checked)} disabled={running} />
          <span>Clear the document information, metadata and page thumbnails</span>
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        {running && <p role="status">Redacting and checking the result…</p>}
      </div>
      <div className="actions">
        <button onClick={onClose} disabled={running}>Cancel</button>
        {canReplace && <button disabled={running || blocked} onClick={() => setStage("replace")} title="Write the redacted file over this one. The old version is kept in History.">Replace the original…</button>}
        {!canReplace && !loose && !dirty && <span className="small" role="note">{signed ? "A signed PDF is saved as a copy only." : "This PDF is too large for History to keep, so it is saved as a copy only."}</span>}
        <button className="primary" autoFocus disabled={running || blocked} onClick={() => void run("copy")}>Redact and save a copy…</button>
      </div>
    </Modal>
  );
}
