// PDF-1 Stage B: from a text selection in the pdf.js text layer to `/QuadPoints` in the page's default user space.
// The rule: the selection's text is cut into the layer's text nodes, each node's client rectangles are merged per line, and each line
// becomes one quad. The four corners are taken as the reader sees them (top-left, top-right, bottom-left, bottom-right on screen) and
// mapped through the page viewport (`convertToPdfPoint`), which already holds zoom, `/UserUnit`, page rotation and the crop box offset.
// A reader's "bottom edge" of the quad is therefore the bottom of the text on screen, also on a rotated page.
import type { PdfAnnotEdit, PdfMarkup } from "./pdfWriter";

export interface ClientRect { left: number; top: number; right: number; bottom: number }

/** Rectangles narrower than this (CSS pixels) are line-end whitespace, not text. */
const MIN_WIDTH = 0.5;

/** Merge the rectangles of one line into one: same line when they overlap vertically by more than half of the smaller height, and join
 *  when the gap between them is at most one line height (a gap wider than that is another column and stays apart). */
export function mergeLineRects(rects: readonly ClientRect[]): ClientRect[] {
  const lines: ClientRect[] = [];
  const sorted = rects.filter((r) => r.right - r.left >= MIN_WIDTH && r.bottom > r.top).sort((a, b) => a.top - b.top || a.left - b.left);
  for (const r of sorted) {
    const into = lines.find((l) => {
      const overlap = Math.min(l.bottom, r.bottom) - Math.max(l.top, r.top);
      const smaller = Math.min(l.bottom - l.top, r.bottom - r.top);
      const gap = Math.max(l.left, r.left) - Math.min(l.right, r.right);
      return overlap > smaller / 2 && gap <= Math.max(l.bottom - l.top, r.bottom - r.top);
    });
    if (into) {
      into.left = Math.min(into.left, r.left);
      into.top = Math.min(into.top, r.top);
      into.right = Math.max(into.right, r.right);
      into.bottom = Math.max(into.bottom, r.bottom);
    } else {
      lines.push({ ...r });
    }
  }
  return lines;
}

/** Client rectangles to QuadPoints. `origin` is the page card's client box (its top-left), `stretch` the scale the card's content is
 *  drawn at relative to its layout size (the zoom transition), `toPdf` maps a point of the drawn page, in CSS pixels from its top-left,
 *  to user space. */
export function rectsToQuads(
  rects: readonly ClientRect[],
  origin: { left: number; top: number },
  stretch: number,
  toPdf: (vx: number, vy: number) => { x: number; y: number },
): number[] {
  const out: number[] = [];
  const at = (cx: number, cy: number) => toPdf((cx - origin.left) / stretch, (cy - origin.top) / stretch);
  for (const r of mergeLineRects(rects)) {
    for (const [cx, cy] of [[r.left, r.top], [r.right, r.top], [r.left, r.bottom], [r.right, r.bottom]] as const) {
      const p = at(cx, cy);
      out.push(round(p.x), round(p.y));
    }
  }
  return out;
}

const round = (v: number) => Math.round(v * 1000) / 1000;

/** The client rectangles and text of the part of `range` that lies in the text layer `layer`. Each text node of the layer is clipped to the
 *  range on its own, so the boxes of whole elements (which would repeat the text nodes) never enter. */
export function selectionInLayer(range: Range, layer: HTMLElement): { rects: ClientRect[]; text: string } {
  const rects: ClientRect[] = [];
  let text = "";
  for (const span of Array.from(layer.querySelectorAll("span"))) {
    const node = span.firstChild;
    if (!node || node.nodeType !== Node.TEXT_NODE || !range.intersectsNode(node)) continue;
    const part = document.createRange();
    part.selectNodeContents(node);
    if (part.compareBoundaryPoints(Range.START_TO_START, range) < 0) part.setStart(range.startContainer, range.startOffset);
    if (part.compareBoundaryPoints(Range.END_TO_END, range) > 0) part.setEnd(range.endContainer, range.endOffset);
    const piece = part.toString();
    if (!piece) continue;
    text += (text ? " " : "") + piece;
    for (const r of Array.from(part.getClientRects())) rects.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
  }
  return { rects, text };
}

/** Opacity of a new markup: a pastel highlight is drawn at full strength (it multiplies with the text), a dark one is thinned so the text
 *  stays readable; underline and strikeout are lines. */
export function markupOpacity(subtype: PdfMarkup["subtype"], hex: string): number {
  if (subtype !== "Highlight") return 1;
  const h = hex.replace(/^#/, "");
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.75 ? 1 : 0.4;
}

const clip = (t: string) => (t.length > 40 ? `${t.slice(0, 40)}...` : t);

/** One line of the list of unsaved changes. */
export function markupLabel(m: PdfMarkup, pageNumber: number): string {
  const kind = m.subtype === "StrikeOut" ? "Strikethrough" : m.subtype === "Ink" ? "Freehand drawing" : m.subtype === "Text" ? "Sticky note" : m.subtype === "FreeText" ? "Text box" : m.subtype;
  const text = clip(m.text);
  return `${kind}, page ${pageNumber}${text ? `: "${text}"` : ""}`;
}

/** The kind of an annotation as the user knows it. */
export function annotKind(subtype: string): string {
  return subtype === "StrikeOut" ? "strikethrough" : subtype === "Ink" ? "freehand drawing" : subtype === "Text" ? "sticky note" : subtype === "FreeText" ? "text box" : subtype.toLowerCase();
}

/** One line of the list of unsaved changes for a change to an annotation already in the file. */
export function editLabel(e: PdfAnnotEdit, pageNumber: number): string {
  if (e.delete) return `Delete ${annotKind(e.subtype)}, page ${pageNumber}`;
  const what = [e.contents !== undefined ? `text "${clip(e.contents)}"` : "", e.color ? "colour" : "", e.rect ? "position" : ""].filter(Boolean).join(", ");
  return `Change ${annotKind(e.subtype)}, page ${pageNumber}: ${what}`;
}

/** pdf.js writes the id of an indirect object as `12R` (or `12R3` for generation 3): the object number is what the writer needs. Null for
 *  an annotation with no object of its own. */
export function annotTarget(id: string): number | null {
  const m = /^(\d+)R\d*$/.exec(id);
  return m ? Number(m[1]) : null;
}

/** The characters the Helvetica of a text box's appearance can draw (WinAnsi); the writer refuses any other. */
const WIN_ANSI_EXTRA = "\u20ac\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u017d\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u017e\u0178";
export function unsupportedChars(text: string): string[] {
  const bad = new Set<string>();
  for (const c of text) {
    const u = c.codePointAt(0)!;
    const ok = (u >= 0x20 && u <= 0x7e) || (u >= 0xa0 && u <= 0xff) || WIN_ANSI_EXTRA.includes(c) || c === "\n" || c === "\r" || c === "\t";
    if (!ok) bad.add(c);
  }
  return [...bad];
}
