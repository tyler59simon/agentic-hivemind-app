// The data behind the annotation sidebar (PDF-1 Stage D): every annotation of the document, those in the file and those waiting to be
// saved, in reading order and grouped by page, with the text a text markup covers, and the filters over them.
import { annotKind } from "./markup";
import type { PdfAnnotEdit, PdfMarkup } from "./pdfWriter";

/** The parts of a pdf.js annotation the list reads. */
export interface FileAnnot {
  id: string;
  subtype?: string;
  hidden?: boolean;
  rect?: number[];
  color?: ArrayLike<number> | null;
  contentsObj?: { str?: string };
  titleObj?: { str?: string };
  modificationDate?: string | null;
  creationDate?: string | null;
  quadPoints?: ArrayLike<number> | null;
}

/** What the sidebar leaves out: links and form fields are not comments, and a popup is only the window of another annotation. */
const NOT_LISTED = ["Link", "Widget", "Popup"];
export const isListed = (a: FileAnnot): boolean => !a.hidden && !!a.subtype && !NOT_LISTED.includes(a.subtype) && a.rect?.length === 4;

export const YOU = "You";
export const NO_AUTHOR = "(no author)";

export interface ListEntry {
  /** What the viewer selects: the annotation's pdf.js id, or the id of a pending markup. */
  key: string;
  pageId: string;
  /** 0-based position of the page in the document as shown. */
  pageIndex: number;
  subtype: string;
  kind: string;
  author: string;
  date: Date | null;
  /** The annotation's own text (a note's contents, a comment on a highlight). */
  text: string;
  /** The page text under a text markup, best effort. */
  marked: string;
  color: string | null;
  /** Box in user space, [x1, y1, x2, y2]. */
  rect: number[];
  /** Not in the file yet. */
  pending: boolean;
  /** A change to it waits to be saved. */
  changed: boolean;
  deleted: boolean;
}

const hex2 = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
export const rgbHex = (c?: ArrayLike<number> | null): string | null => (c && c.length >= 3 ? `#${hex2(c[0])}${hex2(c[1])}${hex2(c[2])}` : null);

export const kindLabel = (subtype: string): string => { const k = annotKind(subtype); return k.charAt(0).toUpperCase() + k.slice(1); };

/** A PDF date string, `D:YYYYMMDDHHmmSSOHH'mm'` (every part after the year is optional), as a Date; null when it is not one. */
export function parsePdfDate(s?: string | null): Date | null {
  const m = /^(?:D:)?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?(?:([Zz+-])(?:(\d{2})'?(\d{2})?'?)?)?/.exec((s ?? "").trim());
  if (!m) return null;
  const [, y, mo = "01", d = "01", h = "00", mi = "00", se = "00", sign, oh = "00", om = "00"] = m;
  let t = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(se));
  if (sign === "+" || sign === "-") t -= (sign === "+" ? 1 : -1) * (Number(oh) * 60 + Number(om)) * 60000;
  const date = new Date(t);
  return Number.isNaN(date.getTime()) ? null : date;
}

export interface TextItemLike { str: string; transform: number[]; width: number; height: number }

/** The start of the word at or after the estimated character position `at` (a position in white space moves on to the next word). */
function wordStart(s: string, at: number): number {
  let i = Math.min(s.length, Math.max(0, Math.floor(at)));
  while (i < s.length && s[i] === " ") i++;
  while (i > 0 && s[i - 1] !== " ") i--;
  return i;
}

/** The end of the word at or before the estimated position `at`, taken outward to the end of a word it falls inside. */
function wordEnd(s: string, at: number): number {
  let j = Math.min(s.length, Math.max(0, Math.ceil(at)));
  while (j > 0 && s[j - 1] === " ") j--;
  while (j < s.length && s[j] !== " ") j++;
  return j;
}

/** The page text under the quads of a text markup (8 numbers per quad). A text item the quad covers only in part is cut where its
 *  characters would fall if they were all equally wide, widened outward to whole words. Best effort: rotated text is read as if it were
 *  upright. */
export function markedText(quads: ArrayLike<number>, items: readonly TextItemLike[]): string {
  const parts: string[] = [];
  for (let q = 0; q + 7 < quads.length; q += 8) {
    const xs = [0, 2, 4, 6].map((o) => quads[q + o]), ys = [1, 3, 5, 7].map((o) => quads[q + o]);
    const [x1, x2, y1, y2] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const line: string[] = [];
    for (const it of items) {
      if (!it.str.trim() || it.transform.length < 6 || !(it.width > 0)) continue;
      const ix = it.transform[4], iy = it.transform[5], ih = Math.max(1, it.height || Math.abs(it.transform[3]));
      // On the same line: the item's height band overlaps the quad's by at least half of the smaller.
      const overlapY = Math.min(iy + ih, y2) - Math.max(iy, y1);
      if (overlapY < Math.min(ih, y2 - y1) / 2) continue;
      const from = Math.max(ix, x1), to = Math.min(ix + it.width, x2);
      if (to <= from) continue;
      if (from <= ix + 0.5 && to >= ix + it.width - 0.5) { line.push(it.str); continue; }
      const n = it.str.length;
      const a = wordStart(it.str, ((from - ix) / it.width) * n), b = wordEnd(it.str, ((to - ix) / it.width) * n);
      if (b > a) line.push(it.str.slice(a, b));
    }
    const t = line.join(" ").replace(/\s+/g, " ").trim();
    if (t) parts.push(t);
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

function boundsOf(points: number[]): number[] {
  const xs = points.filter((_, i) => i % 2 === 0), ys = points.filter((_, i) => i % 2 === 1);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** The box of a pending markup, in user space. */
export function markupRect(m: PdfMarkup): number[] {
  if (m.rect) return m.rect;
  if (m.subtype === "Ink") {
    const all = (m.ink ?? []).flat();
    return all.length >= 2 ? boundsOf(all) : [0, 0, 0, 0];
  }
  return m.quads.length >= 8 ? boundsOf(m.quads) : [0, 0, 0, 0];
}

export interface PageAnnots {
  pageId: string;
  pageIndex: number;
  annots: readonly FileAnnot[];
  /** The text under each text markup of the page, by annotation id. */
  marked: ReadonlyMap<string, string>;
}

const TEXT_MARKUP = ["Highlight", "Underline", "StrikeOut", "Squiggly"];
export const isTextMarkup = (subtype?: string): boolean => !!subtype && TEXT_MARKUP.includes(subtype);

/** Every annotation of the document as a list in reading order: by page, then top to bottom, then left to right. The file's own come with
 *  the changes waiting for them applied; a markup not saved yet is in the list too. */
export function buildEntries(pages: readonly PageAnnots[], markups: readonly PdfMarkup[], edits: readonly PdfAnnotEdit[], pageIndexOf: (pageId: string) => number): ListEntry[] {
  const out: ListEntry[] = [];
  for (const p of pages) {
    for (const a of p.annots) {
      if (!isListed(a)) continue;
      const ch = edits.find((e) => e.id === a.id);
      out.push({
        key: a.id, pageId: p.pageId, pageIndex: p.pageIndex, subtype: a.subtype!, kind: kindLabel(a.subtype!), author: a.titleObj?.str || NO_AUTHOR,
        date: parsePdfDate(a.modificationDate) ?? parsePdfDate(a.creationDate), text: ch?.contents ?? a.contentsObj?.str ?? "", marked: p.marked.get(a.id) ?? "",
        color: ch?.color ?? rgbHex(a.color), rect: ch?.rect ?? a.rect!, pending: false, changed: !!ch, deleted: !!ch?.delete,
      });
    }
  }
  for (const m of markups) {
    const pageIndex = pageIndexOf(m.pageId);
    if (pageIndex < 0) continue;
    const textual = m.subtype === "Text" || m.subtype === "FreeText";
    out.push({
      key: m.id, pageId: m.pageId, pageIndex, subtype: m.subtype, kind: kindLabel(m.subtype), author: YOU, date: new Date(m.created),
      text: textual ? m.text : "", marked: textual ? "" : m.text, color: m.color, rect: markupRect(m), pending: true, changed: false, deleted: false,
    });
  }
  return out.sort((a, b) => a.pageIndex - b.pageIndex || b.rect[3] - a.rect[3] || a.rect[0] - b.rect[0]);
}

export interface PageGroup { pageId: string; pageIndex: number; entries: ListEntry[] }

export function groupByPage(entries: readonly ListEntry[]): PageGroup[] {
  const groups: PageGroup[] = [];
  for (const e of entries) {
    const last = groups[groups.length - 1];
    if (last && last.pageId === e.pageId) last.entries.push(e);
    else groups.push({ pageId: e.pageId, pageIndex: e.pageIndex, entries: [e] });
  }
  return groups;
}

export interface ListFilter { type: string; author: string; query: string }
export const NO_FILTER: ListFilter = { type: "", author: "", query: "" };

export function filterEntries(entries: readonly ListEntry[], f: ListFilter): ListEntry[] {
  const q = f.query.trim().toLowerCase();
  return entries.filter((e) =>
    (!f.type || e.subtype === f.type) && (!f.author || e.author === f.author) &&
    (!q || `${e.text}\n${e.marked}\n${e.author}`.toLowerCase().includes(q)));
}
