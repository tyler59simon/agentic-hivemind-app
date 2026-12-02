// Export of one page to PDF (DOCOS-1A), HTML or Word, or printing it (DOCOS-1E). The page is drawn once more in its Reading view inside
// `.print-root`, a container that is hidden on screen and is the only thing the print rules in App.css show. When
// everything in it has drawn, the export reads the drawn page: for PDF Rust asks where to save and has the webview print
// itself (`page_export_pdf`); HTML and Word build a file from the DOM (`exportHtml.ts`, `exportDocx.ts`) and save it
// with `saveBytesAs`; printing opens the system print dialog (`page_print`) and keeps the drawn page until the user is
// back in the app. One export runs at a time, drawn by `PrintHost` beside the shell, so a second export cannot add
// its page to the first one's PDF and switching tabs does not take the copy away (Codex review of f38e4c3, P1 and P2).
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { treeQuery } from "../../documents/io";
import type { FileRef } from "../../documents/keys";
import { classify } from "../../lib/errors";
import { exportPagePdf, inlineImage, isLoose, printPage, saveBytesAs } from "../../lib/opens";
import { fileName, pageTitle } from "../../lib/notebooks";
import { toast } from "../../ui/toast";
import type { EmbedPage } from "../editor/rich/context";
import { buildDocx } from "./exportDocx";
import { mathFont } from "./exportFonts";
import { buildHtml } from "./exportHtml";
import { decodePicture, snapshotSvg } from "./exportImages";
import { ExportedReport, useExportReport } from "./exportReport";
import { PageView, type Follow, type Pictures } from "./PageView";

/** What an export makes, or "print" for the print dialog. */
export type ExportKind = "pdf" | "html" | "docx" | "print";
const KIND_NAME: Record<ExportKind, string> = { pdf: "PDF", html: "HTML", docx: "Word", print: "print" };

/** The tab the palette asked to export, and as what; the tab itself starts the export, since only it has the page's
 *  pictures and embeds. */
export const usePrintIntent = create<{ tabId: string | null; kind: ExportKind; request: (tabId: string, kind?: ExportKind) => void; clear: () => void }>((set) => ({
  tabId: null,
  kind: "pdf",
  request: (tabId, kind = "pdf") => set({ tabId, kind }),
  clear: () => set({ tabId: null }),
}));

/** One page to export, as the tab had it when the export started. `text` is the page's Markdown (for a `.hmdoc` page,
 *  its export to Markdown) and `notes` what that conversion could not keep, which the export's report starts with. */
export interface PrintJob {
  kind: ExportKind; notebook: string;
  text: string; tabId: string; path: string; onLink: Follow;
  pictures?: Pictures; embed?: (target: string) => Promise<EmbedPage | null>; notes?: string[];
}

let jobs = 0;
export const usePrintJob = create<{ job: (PrintJob & { id: number }) | null }>(() => ({ job: null }));

/** What the job that is running is doing, for the message to a second request. */
export const runningJob = () => {
  const kind = usePrintJob.getState().job?.kind ?? "pdf";
  return kind === "print" ? "printed" : `exported to ${KIND_NAME[kind]}`;
};

/** Ends the wait of a print job that has opened its dialog, or null when none is waiting. */
let letGo: (() => void) | null = null;

/** Resolve when the user is back in the page: while the print dialog is open the page gets no pointer or key input. The
 *  browser print preview redraws from the page whenever a setting changes, so the drawn copy stays until then. A new job
 *  also ends the wait. */
function untilBackInPage(): Promise<void> {
  return new Promise((resolve) => {
    const events = ["pointerdown", "keydown"] as const;
    const end = () => {
      for (const e of events) window.removeEventListener(e, end, true);
      letGo = null;
      resolve();
    };
    for (const e of events) window.addEventListener(e, end, true);
    letGo = end;
  });
}

/** Start exporting `job`; false while another export is still running. A print waiting for its dialog to close does not
 *  count: it is let go and replaced. */
export function startPrint(job: PrintJob): boolean {
  if (usePrintJob.getState().job && !letGo) return false;
  letGo?.();
  usePrintJob.setState({ job: { ...job, id: ++jobs } });
  return true;
}

/** How long the page may take to draw before the export gives up. */
const DRAW_LIMIT = 20_000;
const POLL = 100;

/** What inside `root` has not finished drawing yet, or null when everything has. */
export function stillDrawing(root: ParentNode): string | null {
  const muted = [...root.querySelectorAll("p.muted")].map((p) => p.textContent);
  if (muted.includes("Loading…")) return "an embedded page";
  if (muted.includes("Running the query…")) return "a query";
  // A diagram shows its source until it has drawn; one that cannot be drawn shows a note after the source.
  for (const code of root.querySelectorAll("pre > code.language-mermaid")) {
    if (!code.parentElement!.nextElementSibling?.classList.contains("muted")) return "a diagram";
  }
  // A PDF page, a drawing, a note card, a code range or a diagram is drawn by script after the page (MD-1 stage C).
  if (root.querySelector("[data-embed-state='drawing']")) return "an embed";
  // A fenced block is plain text until its language has loaded.
  if (root.querySelector('pre[data-highlight="pending"]')) return "code";
  // KaTeX draws TeX it cannot read as `.katex-error`, which Reading view shows too (Codex review of f38e4c3, P2).
  for (const math of root.querySelectorAll(".math-inline, .math-display")) {
    if (!math.querySelector(".katex, .katex-error")) return "math";
  }
  for (const img of root.querySelectorAll("img")) {
    if (!img.complete) return "a picture";
  }
  return null;
}

/** Resolve when everything in `root` has drawn and the fonts are loaded; reject after `limit` milliseconds. */
export function whenRendered(root: ParentNode, limit = DRAW_LIMIT): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      const waiting = stillDrawing(root);
      if (!waiting) {
        (document.fonts?.ready ?? Promise.resolve()).then(() => resolve(), () => resolve());
      } else if (Date.now() - started >= limit) {
        reject(new Error(`The page did not finish drawing (${waiting}), so it was not exported`));
      } else {
        setTimeout(check, POLL);
      }
    };
    check();
  });
}

/** The file name the save dialog suggests: the page's name with `ext`. */
export const exportName = (path: string, ext: string) => `${(path.split(/[\\/]/).pop() ?? "Page").replace(/\.(md|markdown|hmdoc)$/i, "")}.${ext}`;
export const pdfName = (path: string) => exportName(path, "pdf");

/** Make the file from the drawn page `root`, save it, and say what it could not carry over. `saved` is null when the
 *  user cancelled the save dialog. */
async function exportDrawn(root: HTMLElement, job: PrintJob): Promise<{ saved: FileRef | null; report: string[] }> {
  if (job.kind === "print") {
    await printPage();
    await untilBackInPage();
    return { saved: null, report: [] };
  }
  if (job.kind === "pdf") return { saved: await exportPagePdf(pdfName(job.path)), report: [] };
  const image = (path: string) => inlineImage(job.notebook, path, job.path);
  const title = pageTitle(job.path);
  const built = job.kind === "html"
    ? await buildHtml(root, { title, base: job.pictures?.base }, { image, font: mathFont })
    : await buildDocx({ text: job.text, title, folder: job.pictures?.folder ?? "", files: job.pictures?.files ?? [], drawn: root },
      { image, decode: decodePicture, snapshot: snapshotSvg });
  const saved = await saveBytesAs(built.bytes, exportName(job.path, job.kind));
  return { saved, report: [...(job.notes ?? []), ...built.report] };
}

/** Draw the page for print, export it once it has drawn, then call `onDone`. */
function PrintPage({ onDone, ...job }: PrintJob & { onDone: () => void }) {
  const { text, tabId, onLink, pictures, embed, kind } = job;
  const client = useQueryClient();
  const root = useRef<HTMLDivElement>(null);
  // Once per mount, though StrictMode runs effects twice.
  const started = useRef(false);
  useEffect(() => {
    if (started.current || !root.current) return;
    started.current = true;
    whenRendered(root.current)
      .then(() => exportDrawn(root.current!, job))
      .then(({ saved, report }) => {
        if (!saved) return;
        // Hivemind's own writes do not reach the watcher, so a file saved into a notebook is shown in its tree here
        // (Codex review of f38e4c3, P3).
        if (!isLoose(saved)) void client.invalidateQueries({ queryKey: treeQuery(saved.notebook).queryKey });
        toast(`Saved ${fileName(saved.path)}`);
        if (report.length) useExportReport.setState({ shown: { title: `Exported to ${KIND_NAME[kind]}`, name: fileName(saved.path), report } });
      })
      .catch((e) => toast(classify(e).message, "error"))
      .finally(onDone);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // White paper, so diagrams and code draw in their light colours whatever the theme.
  return createPortal(
    <div className="print-root" data-paper ref={root}>
      <PageView text={text} tabId={`print-${tabId}`} onLink={onLink} pictures={pictures} embed={embed} eager />
    </div>,
    document.body,
  );
}

/** Draws the export in progress, if any, and the report of the last one that left something out. Mounted once, beside
 *  the shell. */
export function PrintHost() {
  const job = usePrintJob((s) => s.job);
  const shown = useExportReport((s) => s.shown);
  return (
    <>
      {job && <PrintPage key={job.id} {...job} onDone={() => usePrintJob.setState((s) => (s.job?.id === job.id ? { job: null } : s))} />}
      {shown && <ExportedReport {...shown} onClose={() => useExportReport.setState({ shown: null })} />}
    </>
  );
}
