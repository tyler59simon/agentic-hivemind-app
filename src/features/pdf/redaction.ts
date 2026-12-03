// PDF-3 Stage D: the helpers of the redaction tool. The marks are drawn in the viewer; applying them is `pdf_redact` in Rust.
import type { RedactionMark, RedactionReport } from "../../lib/pdf";
import type { PdfPageSpec } from "./pdfWriter";
import type { RedactMark } from "./store";

type Rect4 = [number, number, number, number];

/** The box of each quad (8 numbers: top-left, top-right, bottom-left, bottom-right) of a text selection, pulled in a little from the
 *  sides so a letter that only touches the selection is not taken with it. */
export function quadRects(quads: number[], inset = 0.4): Rect4[] {
  const out: Rect4[] = [];
  for (let i = 0; i + 8 <= quads.length; i += 8) {
    const xs = [quads[i], quads[i + 2], quads[i + 4], quads[i + 6]];
    const ys = [quads[i + 1], quads[i + 3], quads[i + 5], quads[i + 7]];
    const x1 = Math.min(...xs), x2 = Math.max(...xs), y1 = Math.min(...ys), y2 = Math.max(...ys);
    const pad = x2 - x1 > inset * 4 ? inset : 0;
    out.push([x1 + pad, y1, x2 - pad, y2]);
  }
  return out;
}

/** The marks that still point at a page of the file as it is on disk, in the shape Rust takes, and how many do not (the page was
 *  deleted here, or is not a page of the file yet). */
export function liveMarks(marks: RedactMark[], pages: PdfPageSpec[]): { marks: RedactionMark[]; ignored: number } {
  const base = new Map(pages.filter((p) => p.source === "base").map((p) => [p.id, (p.sourcePageIndex ?? 0) + 1]));
  const live = marks.filter((m) => base.has(m.pageId));
  return { marks: live.map((m) => ({ page: base.get(m.pageId)!, rect: m.rect })), ignored: marks.length - live.length };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What a finished redaction did, one line a part. */
export function redactionLines(r: RedactionReport): string[] {
  const out: string[] = [];
  const parts = [
    r.charsRemoved ? `${plural(r.charsRemoved, "character")} of text` : "",
    r.imagesEdited ? `pixels of ${plural(r.imagesEdited, "picture")}` : "",
    r.objectsRemoved ? `${plural(r.objectsRemoved, "whole object")}` : "",
    r.annotationsRemoved ? plural(r.annotationsRemoved, "annotation") : "",
    r.fieldsCleared ? plural(r.fieldsCleared, "form field") : "",
  ].filter(Boolean);
  out.push(`Removed ${parts.length ? parts.join(", ") : "nothing but the marked area (no text or picture was under the marks)"} from ${plural(r.pages, "page")}.`);
  if (r.signaturesRemoved) out.push("The digital signatures were removed.");
  if (r.metadataStripped) out.push("The document information and metadata were cleared.");
  return out;
}
