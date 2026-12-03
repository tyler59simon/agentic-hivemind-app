// PDF-2 Stage E: the highlights of a PDF as a managed region of a Markdown note. Pure text in and out; reading the PDF and writing the
// note are in `extractRead.ts` and `extractActions.ts`. The format is in docs/notes-studio/pdf-2-pdf-in-the-notes.md ("Extract to a note"):
//
//   <!-- hivemind:pdf-extract file="x.pdf" -->
//   <!-- hivemind:item key="12R" page="3" rect="50,600,300,620" -->
//   > The marked text.  [[x.pdf#page=3&annotation=12R|p. 3]]
//
//   Anything the user types here is theirs.
//   <!-- hivemind:end -->
import { buildPdfLink, linkAlias } from "./pdfAnchor";

/** What one annotation of the saved file gives the note. `page` is the file's page number from 1; `rect` is the box in user space. */
export interface ExtractItem {
  key: string;
  page: number;
  rect: number[];
  subtype: string;
  /** The page text a text markup covers. */
  marked: string;
  /** The annotation's own text (a comment on a highlight, the text of a note). */
  text: string;
}

/** The annotations that are extracted: the text markups, sticky notes and text boxes (not freehand or shapes, which have no text). */
export const EXTRACT_KINDS = ["Highlight", "Underline", "StrikeOut", "Squiggly", "Text", "FreeText"] as const;

export const START_MARK = "hivemind:pdf-extract";
export const ITEM_MARK = "hivemind:item";
export const END_LINE = "<!-- hivemind:end -->";
/** The tag a refresh puts at the end of the quote line of an annotation that is no longer in the PDF. */
export const REMOVED_TAG = "(removed from the PDF)";

/** A key the item comment and the link can hold (the same rule as the `annotation=` part of a link). */
export const usableKey = (key: string): boolean => /^[A-Za-z0-9_.-]{1,40}$/.test(key);

const KIND_WORD: Record<string, string> = {
  Highlight: "highlight", Underline: "underline", StrikeOut: "strikeout", Squiggly: "squiggly underline", Text: "note", FreeText: "text box",
};

/** The longest quote or comment kept on one line; the PDF text is not lost, the note only quotes it. */
export const QUOTE_MAX = 600;

/** Text fit for a quote line: one line, and literal. `linkAlias` drops what Markdown reads before anything else (emphasis, code, HTML,
 *  brackets, bars, autolinks, backslashes), which also keeps `-->` and `<!--` out of the line. What is left is neutralised: a `#` before
 *  a word would become a tag, `$` starts math, `==` a highlight, `%%` a comment, `^` a block id, and a line that starts like a list or a
 *  heading would turn the quote into one. */
export function quoteText(text: string, max = QUOTE_MAX): string {
  return linkAlias(text, max)
    .replace(/[#$=%^]/g, "\\$&")
    .replace(/^([-+]|\d+[.)])/, "\\$1");
}

/** The words after `> `: the marked text, then the comment in parentheses. An annotation with neither is named by its kind. */
export function quoteBody(item: Pick<ExtractItem, "subtype" | "marked" | "text">): string {
  const marked = quoteText(item.marked);
  const comment = quoteText(item.text);
  const parts = [marked, comment ? `(comment: ${comment})` : ""].filter(Boolean);
  return parts.length ? parts.join(" ") : `(${KIND_WORD[item.subtype] ?? "annotation"})`;
}

/** The managed line of an item: the quote and the link back to the annotation. */
export const quoteLine = (name: string, item: ExtractItem): string =>
  `> ${quoteBody(item)}  ${buildPdfLink(name, { page: item.page, annotation: item.key }, `p. ${item.page}`)}`;

/** A value inside a `"..."` of a marker comment: no quote, no angle bracket and no line break can end the comment or the value. */
export const attrValue = (v: string): string => v.replace(/[\r\n]+/g, " ").replace(/"/g, "%22").replace(/</g, "%3C").replace(/>/g, "%3E");

/** Read back what `attrValue` wrote. */
export const attrText = (v: string): string => v.replace(/%22/g, '"').replace(/%3C/g, "<").replace(/%3E/g, ">");

const round = (n: number) => Number(n.toFixed(2));
export const rectText = (rect: readonly number[]): string => rect.map(round).join(",");

export const startLine = (file: string): string => `<!-- ${START_MARK} file="${attrValue(file)}" -->`;
export const itemLine = (item: Pick<ExtractItem, "key" | "page" | "rect">): string =>
  `<!-- ${ITEM_MARK} key="${item.key}" page="${item.page}" rect="${rectText(item.rect)}" -->`;

/** The lines of one item: its comment, the managed quote line and a blank line for the reader's own text. */
export const itemLines = (name: string, item: ExtractItem): string[] => [itemLine(item), quoteLine(name, item), ""];

/** The whole region for `file`. `name` is how a link names the PDF (`pdfLinkName`). Items are written in the order given, which is page
 *  order (`extractItems` sorts). */
export function buildRegion(file: string, name: string, items: readonly ExtractItem[], eol = "\n"): string {
  return [startLine(file), ...items.flatMap((i) => itemLines(name, i)), END_LINE].join(eol);
}

/** The text of a new note that holds the region. */
export const newNoteText = (title: string, file: string, name: string, items: readonly ExtractItem[]): string =>
  `# ${title}\n\n${buildRegion(file, name, items)}\n`;

/** Where the note of `pdfPath` goes by default: `x highlights.md` next to the PDF. */
export function extractNotePath(pdfPath: string): string {
  const at = pdfPath.lastIndexOf("/");
  const folder = at < 0 ? "" : pdfPath.slice(0, at + 1);
  const base = pdfPath.slice(at + 1).replace(/\.pdf$/i, "");
  return `${folder}${base} highlights.md`;
}

/** The title of that note: its file name without the extension. */
export const extractNoteTitle = (pdfPath: string): string => extractNotePath(pdfPath).split("/").pop()!.replace(/\.md$/, "");

/** The items of a page's annotations in page order (then top to bottom, left to right), without those that cannot be written. */
export function sortItems(items: readonly ExtractItem[]): ExtractItem[] {
  return items.filter((i) => usableKey(i.key)).sort((a, b) => a.page - b.page || b.rect[3] - a.rect[3] || a.rect[0] - b.rect[0]);
}

// ---- Stage F: refresh ----------------------------------------------------------------------------------------------------------------

export interface RefreshCounts {
  /** Annotations that were not in the note and were appended. */
  added: number;
  /** Items whose quote line or box changed. */
  updated: number;
  /** Items that took the key of the annotation the file rewrite renumbered. */
  rekeyed: number;
  /** Items whose annotation is gone and that were tagged `(removed from the PDF)` now. */
  removed: number;
  /** Items that were left alone because their markers or quote line were edited or doubled. */
  skipped: number;
}

export type Refresh =
  | { kind: "ok"; text: string; counts: RefreshCounts; changed: boolean }
  /** The note's markers cannot be read safely; `reason` says what is wrong. Nothing is to be written. */
  | { kind: "damaged"; reason: string };

const START_RE = /^<!--\s*hivemind:pdf-extract\b([\s\S]*?)-->\s*$/;
const ITEM_RE = /^<!--\s*hivemind:item\b([\s\S]*?)-->\s*$/;
const END_RE = /^<!--\s*hivemind:end\s*-->\s*$/;
const FENCE_RE = /^ {0,3}(```|~~~)/;

const bare = (line: string): string => line.replace(/\r$/, "");

function attrsOf(source: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of source.matchAll(/([A-Za-z][\w-]*)="([^"]*)"/g)) if (!out.has(m[1])) out.set(m[1], m[2]);
  return out;
}

/** Which lines are inside a fenced code block (the fence lines too): a marker written there is an example, not a marker. */
function fencedLines(lines: readonly string[]): boolean[] {
  const out: boolean[] = [];
  let fence: string | null = null;
  for (const line of lines) {
    const m = FENCE_RE.exec(bare(line));
    if (fence === null) {
      out.push(!!m);
      if (m) fence = m[1];
    } else {
      out.push(true);
      if (m && m[1] === fence && bare(line).trim() === fence) fence = null;
    }
  }
  return out;
}

interface Region { start: number; end: number; file: string }

interface Found { regions: Region[]; fenced: boolean[]; damaged: string | null }

function findRegions(lines: readonly string[]): Found {
  const fenced = fencedLines(lines);
  const regions: Region[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (fenced[i]) continue;
    const start = START_RE.exec(bare(lines[i]));
    if (!start) continue;
    const file = attrText(attrsOf(start[1]).get("file") ?? "");
    let end = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (fenced[j]) continue;
      if (END_RE.test(bare(lines[j]))) { end = j; break; }
      if (START_RE.test(bare(lines[j]))) break;
    }
    if (end < 0) return { regions, fenced, damaged: `The extract that starts on line ${i + 1} has no closing "<!-- hivemind:end -->" comment before the next extract or the end of the note.` };
    regions.push({ start: i, end, file });
    i = end;
  }
  return { regions, fenced, damaged: null };
}

/** The short text Live shows in place of a marker line ("PDF extract: x.pdf", "p. 3", "end of PDF extract"), or null when `line` is not
 *  one of the three marker comments. */
export function markerLabel(line: string): string | null {
  const t = bare(line);
  const start = START_RE.exec(t);
  if (start) return `PDF extract: ${attrText(attrsOf(start[1]).get("file") ?? "").split("/").pop() || "PDF"}`;
  const item = ITEM_RE.exec(t);
  if (item) { const page = attrsOf(item[1]).get("page"); return page ? `p. ${page}` : "PDF item"; }
  return END_RE.test(t) ? "end of PDF extract" : null;
}

/** The PDFs the extract regions of a note name (the `file` of each), in order, or what is wrong with the markers. */
export function extractFilesOf(text: string): { files: string[]; damaged: string | null } {
  const found = findRegions(text.split("\n"));
  return { files: [...new Set(found.regions.map((r) => r.file).filter(Boolean))], damaged: found.damaged };
}

interface NoteItem {
  key: string;
  page: number;
  rect: number[] | null;
  marker: number;
  /** The line of the quote, or -1 when the line after the marker is not one. */
  quote: number;
  /** Another item of the region has this key: it is left alone. */
  dup: boolean;
}

function itemsIn(lines: readonly string[], fenced: readonly boolean[], region: Region): NoteItem[] {
  const out: NoteItem[] = [];
  const seen = new Set<string>();
  for (let i = region.start + 1; i < region.end; i++) {
    if (fenced[i]) continue;
    const m = ITEM_RE.exec(bare(lines[i]));
    if (!m) continue;
    const a = attrsOf(m[1]);
    const key = a.get("key") ?? "";
    const page = Number(a.get("page"));
    if (!usableKey(key) || !Number.isInteger(page) || page < 1) continue;
    const parts = (a.get("rect") ?? "").split(",").map(Number);
    const rect = parts.length === 4 && parts.every(Number.isFinite) ? parts : null;
    const next = i + 1 < region.end ? bare(lines[i + 1]) : "";
    out.push({ key, page, rect, marker: i, quote: next.startsWith(">") && !fenced[i + 1] ? i + 1 : -1, dup: seen.has(key) });
    seen.add(key);
  }
  return out;
}

/** `marker` with the value of `name` set, in place: other attributes and the spacing around them stay. */
function withAttr(marker: string, name: string, value: string): string {
  const re = new RegExp(`(\\b${name}=")[^"]*(")`);
  return re.test(marker) ? marker.replace(re, (_, a: string, b: string) => `${a}${value}${b}`) : marker.replace(/\s*-->\s*$/, ` ${name}="${value}" -->`);
}

const norm = (r: readonly number[]) => [Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])];
const area = (r: readonly number[]) => Math.max(0, r[2] - r[0]) * Math.max(0, r[3] - r[1]);

/** How much of the larger box the two share, 0 to 1: the area of the overlap over the area of the larger. */
export function overlap(a: readonly number[], b: readonly number[]): number {
  const [p, q] = [norm(a), norm(b)];
  const shared = area([Math.max(p[0], q[0]), Math.max(p[1], q[1]), Math.min(p[2], q[2]), Math.min(p[3], q[3])]);
  const big = Math.max(area(p), area(q));
  return big > 0 ? shared / big : 0;
}

/** The words of a quote line between `> ` and the link, without the removed tag. */
function quoteWords(line: string): string {
  return bare(line).replace(/^>\s?/, "").replace(/\s*\(removed from the PDF\)\s*$/, "").replace(/\s*\[\[[^\]]*\]\]\s*$/, "").trim();
}

/** Does the quote line `line` say the marked text of `item`? A highlight is known by its marked text (a comment may have changed); a
 *  note or text box has none, so the whole of its words has to match. */
function sameText(line: string, item: ExtractItem): boolean {
  const words = quoteWords(line);
  const marked = quoteText(item.marked);
  return marked ? words === marked || words.startsWith(`${marked} (comment: `) : words === quoteBody(item);
}

const MIN_OVERLAP = 0.9;

/** Bring the extract region of `file` in `text` up to date with `items` (the annotations of the saved PDF, in page order). `name` is how a
 *  link names the PDF. Only managed lines are written: the item comments and the first quote line of each item. Every other line, in the
 *  region and outside it, is returned byte for byte. A note with no region for `file` gets one at its end. A note whose markers cannot be
 *  read safely (no closing comment, two regions for the file) is `damaged` and nothing is to be written. */
export function refreshExtract(text: string, file: string, name: string, items: readonly ExtractItem[]): Refresh {
  const counts: RefreshCounts = { added: 0, updated: 0, rekeyed: 0, removed: 0, skipped: 0 };
  const crlf = text.includes("\r\n");
  const eol = crlf ? "\r\n" : "\n";
  const cr = crlf ? "\r" : "";
  const lines = text.split("\n");
  const found = findRegions(lines);
  if (found.damaged) return { kind: "damaged", reason: found.damaged };
  const mine = found.regions.filter((r) => r.file === file);
  if (mine.length > 1) return { kind: "damaged", reason: `The note has ${mine.length} extracts for ${file}. Remove the extra ones, then refresh.` };

  if (!mine.length) {
    counts.added = items.length;
    const sep = text === "" ? "" : text.endsWith("\n\n") || text.endsWith("\n\r\n") ? "" : text.endsWith("\n") ? eol : eol + eol;
    return { kind: "ok", text: `${text}${sep}${buildRegion(file, name, items, eol)}${eol}`, counts, changed: true };
  }

  const region = mine[0];
  const inNote = itemsIn(lines, found.fenced, region);
  const live = new Map(items.map((i) => [i.key, i]));
  const noteKeys = new Set(inNote.map((n) => n.key));
  const replace = new Map<number, string>();
  const set = (at: number, line: string) => { if (bare(lines[at]) !== line) { replace.set(at, line + cr); return true; } return false; };

  // Each item of the note takes the annotation with its key, or is a candidate for a new key, or is gone.
  const missing: NoteItem[] = [];
  const touch = (n: NoteItem, a: ExtractItem, key: string): boolean => {
    let changed = set(n.quote, quoteLine(name, { ...a, key }));
    let marker = bare(lines[n.marker]);
    marker = withAttr(withAttr(withAttr(marker, "key", key), "page", String(a.page)), "rect", rectText(a.rect));
    if (set(n.marker, marker)) changed = true;
    return changed;
  };
  for (const n of inNote) {
    if (n.dup || n.quote < 0) { counts.skipped++; continue; }
    const a = live.get(n.key);
    if (a) { if (touch(n, a, n.key)) counts.updated++; } else missing.push(n);
  }

  // A file rewrite renumbers objects. A missing item takes the key of the one annotation of the same page that covers 90% of its old box
  // and says the same marked text; if two annotations could be it, or two items want the same annotation, nothing is guessed.
  const fresh = items.filter((a) => !noteKeys.has(a.key));
  const wants = new Map<NoteItem, ExtractItem[]>();
  const claims = new Map<ExtractItem, number>();
  for (const n of missing) {
    const rect = n.rect;
    const cands = rect ? fresh.filter((a) => a.page === n.page && overlap(rect, a.rect) >= MIN_OVERLAP && sameText(lines[n.quote], a)) : [];
    wants.set(n, cands);
    for (const a of cands) claims.set(a, (claims.get(a) ?? 0) + 1);
  }
  const taken = new Set<ExtractItem>();
  for (const n of missing) {
    const cands = wants.get(n)!;
    if (cands.length === 1 && claims.get(cands[0]) === 1) {
      touch(n, cands[0], cands[0].key);
      taken.add(cands[0]);
      counts.rekeyed++;
    } else if (!bare(lines[n.quote]).endsWith(REMOVED_TAG)) {
      replace.set(n.quote, `${bare(lines[n.quote]).trimEnd()} ${REMOVED_TAG}${cr}`);
      counts.removed++;
    }
  }

  // What is new goes at the end of the region, in page order.
  const added = fresh.filter((a) => !taken.has(a));
  counts.added = added.length;
  const out: string[] = [];
  lines.forEach((line, i) => {
    if (i === region.end) for (const a of added) for (const l of itemLines(name, a)) out.push(l + cr);
    out.push(replace.get(i) ?? line);
  });
  const next = out.join("\n");
  return { kind: "ok", text: next, counts, changed: next !== text };
}

/** "3 added, 1 updated, 1 removed from the PDF", or "nothing changed". */
export function describeRefresh(c: RefreshCounts): string {
  const parts = [
    c.added && `${c.added} added`, c.updated && `${c.updated} updated`, c.rekeyed && `${c.rekeyed} re-keyed`,
    c.removed && `${c.removed} removed from the PDF`, c.skipped && `${c.skipped} left alone because their markers or quote line were edited`,
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "nothing changed";
}
