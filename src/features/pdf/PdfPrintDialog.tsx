// PDF-3 Stage E: "Print" in the PDF tab. Asks which pages, draws them (with progress and Cancel) and hands them to the print dialog,
// where copies, scale, paper and orientation are chosen. The file printed is the saved one; the tab refuses before this opens when
// there are unsaved changes.
import { useRef, useState } from "react";
import { classify } from "../../lib/errors";
import { Modal } from "../../ui/Modal";
import { toast } from "../../ui/toast";
import { MAX_PRINT_PAGES, printPdfBytes, selectPages } from "./printPdf";

export function PdfPrintDialog({ bytes, pageCount, current, name, onClose }: {
  bytes: Uint8Array; pageCount: number; current: number; name: string; onClose: () => void;
}) {
  const [how, setHow] = useState<"all" | "current" | "range">("all");
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const abort = useRef<AbortController | null>(null);
  const running = progress !== null;

  const start = async () => {
    const picked = selectPages(how, pageCount, current, text);
    if ("error" in picked) { setError(picked.error); return; }
    setError(null);
    const controller = new AbortController();
    abort.current = controller;
    setProgress({ done: 0, total: picked.pages.length });
    // Once the pages are drawn the dialog leaves; an error after that (the native print dialog failed) has no dialog to show it in.
    let handedOver = false;
    try {
      await printPdfBytes(bytes, picked.pages, { signal: controller.signal, onProgress: (done, total) => setProgress({ done, total }), onReady: () => { handedOver = true; onClose(); } });
    } catch (e) {
      if ((e as { name?: string })?.name === "AbortError") { toast("Printing was cancelled"); onClose(); return; }
      if (handedOver) { toast(classify(e).message, "error"); return; }
      setProgress(null);
      setError(classify(e).message);
    }
  };

  return (
    <Modal title={`Print ${name}`} onClose={() => { abort.current?.abort(); onClose(); }} locked={false}>
      <div className="pdf-print-dialog">
        <p>The saved file is printed, with its annotations, in the colours of the page (never the night or sepia view). Copies, scale, paper and orientation are chosen in the next window.</p>
        <fieldset disabled={running}>
          <legend>Pages</legend>
          <label><input type="radio" name="pdf-print-pages" checked={how === "all"} onChange={() => setHow("all")} /> All {pageCount} {pageCount === 1 ? "page" : "pages"}</label>
          <label><input type="radio" name="pdf-print-pages" checked={how === "current"} onChange={() => setHow("current")} /> Current page ({Math.min(Math.max(current, 1), pageCount)})</label>
          <label>
            <input type="radio" name="pdf-print-pages" checked={how === "range"} onChange={() => setHow("range")} /> Pages
            <input type="text" aria-label="Pages to print" placeholder="1-3, 5, 8-" value={text} onFocus={() => setHow("range")}
              onChange={(e) => { setText(e.target.value); setHow("range"); }} />
          </label>
          <p className="muted small">At most {MAX_PRINT_PAGES} pages at once.</p>
        </fieldset>
        {error && <p className="error" role="alert">{error}</p>}
        {running && <p role="status">Preparing page {Math.min(progress.done + 1, progress.total)} of {progress.total}…</p>}
      </div>
      <div className="actions">
        <button onClick={() => { abort.current?.abort(); if (!running) onClose(); }}>Cancel</button>
        <button className="primary" autoFocus disabled={running} onClick={() => void start()}>Print…</button>
      </div>
    </Modal>
  );
}
