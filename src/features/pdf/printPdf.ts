// PDF-3 Stage E: print from the PDF tab. The pages of the saved file are drawn by pdf.js, one at a time, at print resolution, with
// the annotations that are set to print, and kept as pictures in a `.print-root` container (hidden on screen; the print rules in App.css
// show only it). Then the browser print dialog opens (`page_print`), as for notes, and the container is thrown away once the user is back
// in the app. The dialog supplies copies, scale and paper; the page selection is ours, because it decides which pages are drawn at all.
import { openPdfJsDocument } from "../../lib/pdfjs";
import { printPage } from "../../lib/opens";
import { untilBackInPage, usePrintJob } from "../notes/printPage";
import { ANNOTATION_MODE_ENABLE } from "./pageLayers";

/** Resolution of the pictures, in dots per inch. */
export const PRINT_DPI = 200;
/** No page picture is wider or taller than this many pixels (a poster-size sheet is drawn smaller). */
export const MAX_SIDE_PX = 3300;
/** At most this many pages in one print; a longer range is refused with the reason. */
export const MAX_PRINT_PAGES = 500;
/** Pages drawn between two pauses that let the window repaint and take a Cancel. */
export const BATCH = 20;

export type Selection = { pages: number[] } | { error: string };

/** Pages from text such as `1-3, 5, 8-`: numbers from 1, ranges with `-`, an open end meaning the last page. */
export function parsePageRange(text: string, count: number): Selection {
  const parts = text.split(",").map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return { error: "Enter the pages to print, for example 1-3, 5" };
  const out = new Set<number>();
  for (const part of parts) {
    const m = /^(\d+)\s*(?:(-)\s*(\d*))?$/.exec(part);
    if (!m) return { error: `"${part}" is not a page or a range` };
    const from = Number(m[1]);
    const to = m[2] ? (m[3] ? Number(m[3]) : count) : from;
    if (from < 1 || to < 1) return { error: "Pages count from 1" };
    if (from > count || to > count) return { error: `This PDF has ${count} ${count === 1 ? "page" : "pages"}` };
    if (to < from) return { error: `"${part}" runs backwards` };
    for (let p = from; p <= to; p++) out.add(p);
  }
  return limited([...out].sort((a, b) => a - b));
}

/** Every page, the current one, or a typed range. */
export function selectPages(how: "all" | "current" | "range", count: number, current: number, text: string): Selection {
  if (how === "all") return limited(Array.from({ length: count }, (_, i) => i + 1));
  if (how === "current") return { pages: [Math.min(Math.max(current, 1), count)] };
  return parsePageRange(text, count);
}

function limited(pages: number[]): Selection {
  if (pages.length > MAX_PRINT_PAGES) return { error: `At most ${MAX_PRINT_PAGES} pages are printed at once; this selection has ${pages.length}. Print a range instead` };
  return { pages };
}

/** The scale that draws a page of `w` by `h` points at `PRINT_DPI`, kept under `MAX_SIDE_PX`. */
export function printScale(w: number, h: number): number {
  const wanted = PRINT_DPI / 72;
  return Math.min(wanted, MAX_SIDE_PX / Math.max(w, h, 1));
}

/** `@page` rules, one named page per distinct page size, so a landscape page and a portrait page each print the way they are. */
export function pageRules(sizes: { w: number; h: number }[]): { css: string; names: string[] } {
  const known = new Map<string, string>();
  const names = sizes.map(({ w, h }) => {
    const label = `${w.toFixed(1)}x${h.toFixed(1)}`;
    if (!known.has(label)) known.set(label, `pdf-p${known.size}`);
    return known.get(label)!;
  });
  const css = [...known.entries()].map(([label, name]) => {
    const [w, h] = label.split("x");
    return `@page ${name} { size: ${w}pt ${h}pt; margin: 0; }`;
  }).join("\n");
  return { css, names };
}

export interface PrintHooks {
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
  /** All pages are drawn and the print dialog is about to open. */
  onReady?: () => void;
}

let busy = false;
/** Whether a PDF print (drawing or dialog) is in progress. */
export const printing = () => busy;

/** The page as a `data:` URL: the app's CSP allows `data:` in `img-src` and not `blob:`, so a blob URL would be blocked in an installed build. */
const canvasData = (c: HTMLCanvasElement) => new Promise<string>((resolve, reject) => c.toBlob((b) => {
  if (!b) { reject(new Error("A page could not be drawn for printing")); return; }
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.onerror = () => reject(new Error("A page could not be drawn for printing"));
  reader.readAsDataURL(b);
}, "image/jpeg", 0.92));
const pause = () => new Promise<void>((r) => setTimeout(r, 0));

/** Draw `pages` (from 1) of the file `bytes` and open the print dialog; resolves when the user is back in the app, and the drawn pages are
 *  gone. Rejects when it was cancelled (`AbortError`) or a page could not be drawn. */
export async function printPdfBytes(bytes: Uint8Array, pages: number[], hooks: PrintHooks = {}): Promise<void> {
  if (busy || usePrintJob.getState().job) throw new Error("Another print or export is still running");
  if (!pages.length) throw new Error("There are no pages to print");
  busy = true;
  let root: HTMLElement | null = null;
  let task: Awaited<ReturnType<typeof openPdfJsDocument>> | null = null;
  const aborted = () => { if (hooks.signal?.aborted) throw new DOMException("Printing was cancelled", "AbortError"); };
  try {
    task = await openPdfJsDocument({ data: bytes.slice(), enableXfa: false });
    const doc = await task.promise;
    aborted();
    const box = document.createElement("div");
    box.className = "print-root pdf-print-root";
    box.setAttribute("data-paper", "");
    root = box;
    const sizes: { w: number; h: number }[] = [];
    const images: HTMLImageElement[] = [];
    for (let i = 0; i < pages.length; i++) {
      aborted();
      const page = await doc.getPage(pages[i]);
      const unit = page.getViewport({ scale: 1 });
      sizes.push({ w: unit.width, h: unit.height });
      const vp = page.getViewport({ scale: printScale(unit.width, unit.height) });
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.floor(vp.width));
      canvas.height = Math.max(1, Math.floor(vp.height));
      // "print" asks pdf.js for the annotations that are set to print; the screen-only ones (and form widgets' hover states) stay out.
      const render = page.render({ canvas, viewport: vp, annotationMode: ANNOTATION_MODE_ENABLE, intent: "print", background: "#ffffff" });
      const stop = () => render.cancel();
      hooks.signal?.addEventListener("abort", stop, { once: true });
      try {
        await render.promise;
      } catch (e) {
        // A Cancel cancels the render task, and pdf.js reports that as an exception of its own.
        aborted();
        throw e;
      } finally { hooks.signal?.removeEventListener("abort", stop); }
      aborted();
      const url = await canvasData(canvas);
      // The canvas is the big allocation; only the compressed picture is kept.
      canvas.width = 0;
      canvas.height = 0;
      page.cleanup();
      const img = document.createElement("img");
      img.className = "pdf-print-page";
      img.alt = `Page ${pages[i]}`;
      img.src = url;
      images.push(img);
      hooks.onProgress?.(i + 1, pages.length);
      if ((i + 1) % BATCH === 0) await pause();
    }
    const rules = pageRules(sizes);
    const style = document.createElement("style");
    style.textContent = rules.css;
    // Each page is a block of its own: a named page (`page`) only applies to block-level boxes, and the block ends the sheet.
    const sheets = images.map((img, i) => {
      const sheet = document.createElement("div");
      sheet.className = "pdf-print-sheet";
      sheet.dataset.page = rules.names[i];
      sheet.style.setProperty("page", rules.names[i]);
      sheet.style.width = `${sizes[i].w}pt`;
      sheet.style.height = `${sizes[i].h}pt`;
      sheet.append(img);
      return sheet;
    });
    box.append(style, ...sheets);
    document.body.append(box);
    // A page that cannot be decoded (blocked by the CSP, or broken) stops the job: a preview with a blank page is never opened.
    await Promise.all(images.map(async (img, i) => {
      try { await img.decode?.(); } catch { throw new Error(`Page ${pages[i]} could not be loaded for printing`); }
    }));
    aborted();
    hooks.onReady?.();
    // Let the choice dialog leave the page before the print dialog opens.
    // (A frame, with a timer as well: a window that is not painting never runs animation frames.)
    await new Promise<void>((r) => { requestAnimationFrame(() => setTimeout(r, 0)); setTimeout(r, 100); });
    aborted();
    await printPage();
    await untilBackInPage();
  } finally {
    root?.remove();
    if (task) void task.destroy();
    busy = false;
  }
}
