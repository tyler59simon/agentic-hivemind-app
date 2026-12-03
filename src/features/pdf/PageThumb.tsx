// Page thumbnails of the Pages panel (PDF-2 Stage G): a small canvas for a row, drawn by pdf.js straight from the document (never copied from
// the page view, so a page colour is not in it), only while the row is in view, two at a time.
import type { PDFDocumentProxy } from "pdfjs-dist";
import { useEffect, useRef, useState } from "react";
import { ANNOTATION_MODE_ENABLE } from "./pageLayers";
import type { PdfPageSpec } from "./pdfWriter";

/** The width of a thumbnail in CSS pixels; pdf.js draws it at the device pixel ratio. */
export const THUMB_WIDTH = 96;
/** How many thumbnails are drawn at once. */
export const THUMB_CONCURRENCY = 2;
/** A document with more pages than this gives a thumbnail's pixels back when its row leaves the view; a shorter one keeps them. */
export const THUMB_KEEP_PAGES = 60;

/** A queue that runs `limit` jobs at a time, in the order they were added. `add` returns what takes the job out again (a job already
 *  running is told it is cancelled and its slot is freed when it ends). */
export function createThumbQueue(limit: number) {
  const waiting: { run: () => Promise<void> }[] = [];
  let running = 0;
  const pump = () => {
    while (running < limit && waiting.length) {
      const job = waiting.shift()!;
      running++;
      void job.run().catch(() => {}).finally(() => { running--; pump(); });
    }
  };
  return {
    add(run: () => Promise<void>): () => void {
      const job = { run };
      waiting.push(job);
      pump();
      return () => { const i = waiting.indexOf(job); if (i >= 0) waiting.splice(i, 1); };
    },
  };
}
export type ThumbQueue = ReturnType<typeof createThumbQueue>;

interface PageThumbProps {
  spec: PdfPageSpec;
  baseDoc: PDFDocumentProxy | null;
  mergedDocs: (PDFDocumentProxy | null)[];
  queue: ThumbQueue;
  /** Pages in the document: a long one releases the thumbnails that are out of view. */
  pageCount: number;
}

/** The thumbnail of one page. A blank page is a white box; every other page is drawn from its document, again when its rotation or document
 *  changes (a rotate, or the file read again after a save) and not when the row only moves (a reorder keeps the row). */
export function PageThumb({ spec, baseDoc, mergedDocs, queue, pageCount }: PageThumbProps) {
  const host = useRef<HTMLSpanElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  // What the canvas holds: the document and rotation it was drawn from. A change makes the next draw start over.
  const drawn = useRef<{ doc: PDFDocumentProxy; index: number; rotation: number } | null>(null);
  const doc = spec.source === "base" ? baseDoc : spec.source === "merged" && spec.mergedIndex !== undefined ? mergedDocs[spec.mergedIndex] ?? null : null;
  const blank = spec.source === "blank";
  const turned = spec.rotation === 90 || spec.rotation === 270;

  useEffect(() => {
    const el = host.current;
    // Without an observer nothing is known to be in view, so nothing is drawn.
    if (!el || typeof IntersectionObserver === "undefined") return;
    const watch = new IntersectionObserver((entries) => { for (const e of entries) setVisible(e.isIntersecting); }, { rootMargin: "120px" });
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  useEffect(() => {
    const c = canvas.current;
    if (blank || !c) return;
    if (!visible) {
      if (pageCount > THUMB_KEEP_PAGES && drawn.current) {
        c.width = 0;
        c.height = 0;
        drawn.current = null;
      }
      return;
    }
    if (!doc || spec.sourcePageIndex === undefined) return;
    const have = drawn.current;
    if (have && have.doc === doc && have.index === spec.sourcePageIndex && have.rotation === spec.rotation) return;
    let cancelled = false;
    let stop!: () => void;
    const stopped = new Promise<null>((resolve) => { stop = () => resolve(null); });
    let task: { cancel: () => void; promise: Promise<unknown> } | null = null;
    const index = spec.sourcePageIndex, rotation = spec.rotation;
    const drop = queue.add(async () => {
      if (cancelled) return;
      // A worker that was stopped never answers: cleanup ends the wait, so the slot of the queue is free for the next row.
      const page = await Promise.race([doc.getPage(index + 1), stopped]);
      if (!page || cancelled) return;
      // The canvas is about to hold something else: until the draw ends it matches nothing.
      drawn.current = null;
      const turnedBy = (page.rotate + rotation) % 360;
      const size = page.getViewport({ scale: 1, rotation: turnedBy });
      const ratio = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
      const vp = page.getViewport({ scale: (THUMB_WIDTH / size.width) * ratio, rotation: turnedBy });
      c.width = Math.floor(vp.width);
      c.height = Math.floor(vp.height);
      c.style.width = `${THUMB_WIDTH}px`;
      c.style.height = `${Math.round(THUMB_WIDTH * (size.height / size.width))}px`;
      // The box takes the page's own proportions once they are known.
      if (host.current) { host.current.style.width = c.style.width; host.current.style.height = c.style.height; }
      task = page.render({ canvas: c, viewport: vp, annotationMode: ANNOTATION_MODE_ENABLE });
      await task.promise;
      if (!cancelled) drawn.current = { doc, index, rotation };
    });
    return () => { cancelled = true; stop(); drop(); task?.cancel(); };
  }, [visible, doc, blank, spec.sourcePageIndex, spec.rotation, queue, pageCount]);

  // A blank page is 612 x 792 points (US Letter), turned with the page.
  const tall = Math.round(THUMB_WIDTH * 792 / 612);
  return (
    <span ref={host} className="pdf-thumb-img" aria-hidden style={{ width: turned ? tall : THUMB_WIDTH, height: turned ? THUMB_WIDTH : tall }}>
      {blank
        ? <span className="pdf-thumb-blank" style={{ width: "100%", height: "100%" }} />
        : <canvas ref={canvas} className="pdf-thumb-canvas" width={0} height={0} />}
    </span>
  );
}
