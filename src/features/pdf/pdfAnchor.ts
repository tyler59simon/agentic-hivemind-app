// PDF-2 Stage A: where in a PDF a Markdown link points. The forms follow the Obsidian PDF++ plugin:
//   [[x.pdf#page=3]]                          a page (since MD-0)
//   [[x.pdf#page=3&selection=12,0,14,18]]     text: first item and character offset, last item and offset (exclusive)
//   [[x.pdf#page=3&annotation=12R]]           an annotation, by its pdf.js id
// Items are numbered as the pdf.js text layer does (`textDivs`, empty items included). Unknown keys are ignored.

/** `[firstItem, firstOffset, lastItem, lastOffset]`; the last offset is exclusive. */
export type PdfSelection = readonly [number, number, number, number];

export interface PdfPlace {
  /** From 1. */
  page: number;
  selection?: PdfSelection;
  annotation?: string;
}

const PAGE = /^[1-9]\d{0,5}$/;
const ANNOT = /^[A-Za-z0-9_.-]{1,40}$/;

/** The selection `a,b,c,d` names, or null when it is not four whole numbers that run forward. */
export function parseSelection(value: string): PdfSelection | null {
  const parts = value.split(",").map((n) => n.trim());
  if (parts.length !== 4 || !parts.every((n) => /^\d{1,7}$/.test(n))) return null;
  const [bi, bo, ei, eo] = parts.map(Number);
  if (bi > ei || (bi === ei && bo >= eo)) return null;
  return [bi, bo, ei, eo];
}

/** The place a fragment (the text after `#`) names. Null without a valid page. A selection or annotation that cannot be read is left
 *  out, so the link still opens the page. */
export function parsePdfPlace(fragment: string): PdfPlace | null {
  let page: number | null = null;
  let selection: PdfSelection | undefined;
  let annotation: string | undefined;
  for (const part of fragment.split("&")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const value = part.slice(eq + 1).trim();
    if (key === "page") page = PAGE.test(value) ? Number(value) : null;
    else if (key === "selection") selection = parseSelection(value) ?? undefined;
    else if (key === "annotation") annotation = ANNOT.test(value) ? value : undefined;
  }
  if (page === null) return null;
  return { page, ...(selection ? { selection } : {}), ...(annotation ? { annotation } : {}) };
}

/** The place a link target (`x.pdf#page=3&selection=...|alias`) names; null for a target with no page. */
export function pdfPlaceOf(target: string): PdfPlace | null {
  const bare = target.split("|")[0];
  const at = bare.indexOf("#");
  return at < 0 ? null : parsePdfPlace(bare.slice(at + 1).trim());
}

/** Does a link fragment name a place in a PDF (`page=3`, with other keys after it)? */
export const isPdfFragment = (fragment: string): boolean => parsePdfPlace(fragment.trim()) !== null;

/** The fragment for `place`, without the `#`. */
export function pdfFragment(place: PdfPlace): string {
  return [`page=${place.page}`, place.selection ? `selection=${place.selection.join(",")}` : "", place.annotation ? `annotation=${place.annotation}` : ""].filter(Boolean).join("&");
}

/** Text fit for the alias of a wiki link: one line, cut at `max` characters, and literal. Characters that Markdown reads before the wiki
 *  link is (emphasis, code, HTML, escapes, autolinks) are dropped, as are brackets and bars, so Reading shows the text as it is. */
export function linkAlias(text: string, max = 60): string {
  const one = text
    .replace(/\b(?:https?|ftp):\/\//gi, "").replace(/\bwww\./gi, "").replace(/@/g, " ")
    .replace(/[[\]|*_`~<>\\]/g, "").replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max).trimEnd()}...` : one;
}

/** Can a wiki link hold the file name `name`? `#` starts the place, `|` the alias, and brackets end the link (Obsidian has the same limit). */
export const linkableName = (name: string): boolean => !/[#|[\]]/.test(name);

/** The name a link to `path` uses: the shortest trailing part of the path that no other file of `files` ends with (the file name when it
 *  is unique), else the whole path. `files` undefined (the tree is still loading) gives the whole path. `nearest` is true when the
 *  file sits in the root and another file has its name: a link then opens the one nearest the note, which the link cannot prevent. */
export function pdfLinkName(path: string, files: readonly string[] | undefined): { name: string; nearest: boolean } {
  if (!files) return { name: path, nearest: false };
  const others = files.filter((f) => f.toLowerCase() !== path.toLowerCase()).map((f) => f.toLowerCase());
  const parts = path.split("/");
  for (let n = 1; n <= parts.length; n++) {
    const tail = parts.slice(-n).join("/");
    const low = tail.toLowerCase();
    if (!others.some((o) => o === low || o.endsWith(`/${low}`))) return { name: tail, nearest: false };
  }
  return { name: path, nearest: parts.length === 1 };
}

/** The wiki link to a place in the file `name` (as `wikiName` writes it). */
export function buildPdfLink(name: string, place: PdfPlace, alias?: string): string {
  const shown = alias ? linkAlias(alias) : "";
  return `[[${name}#${pdfFragment(place)}${shown ? `|${shown}` : ""}]]`;
}

/** The alias a link to a place gets when the PDF gives none. */
export const pageAlias = (name: string, page: number): string => `${name.split("/").pop() ?? name}, p. ${page}`;

/** Does `selection` fit the page's text items `strings` (the text layer's `textContentItemsStr`)? A file that changed under the link
 *  fails here: an item past the end, or an offset past the end of its item. */
export function selectionFits(selection: PdfSelection, strings: readonly string[]): boolean {
  const [bi, bo, ei, eo] = selection;
  return ei < strings.length && bo <= strings[bi].length && eo <= strings[ei].length;
}

/** The selection a DOM range makes over `divs` (the text layer's elements, in item order); null when it does not touch them. */
export function selectionOfRange(range: Range, divs: readonly HTMLElement[]): PdfSelection | null {
  // Both ends must be in this text layer: a range that runs on into another page is not a selection of this one.
  const host = divs[0]?.parentElement;
  if (!host || !host.contains(range.startContainer) || !host.contains(range.endContainer)) return null;
  const at = (node: Node, offset: number, end: boolean): [number, number] | null => {
    if (node.nodeType === Node.TEXT_NODE) {
      const i = divs.indexOf(node.parentElement as HTMLElement);
      return i < 0 ? null : [i, offset];
    }
    const i = divs.indexOf(node as HTMLElement);
    if (i >= 0) return [i, end && offset > 0 ? divs[i].textContent?.length ?? 0 : 0];
    // The layer itself (or a wrapper): the boundary sits before its child number `offset`.
    const child = node.childNodes[offset];
    if (!child) {
      if (!end) return null;
      const last = divs.length - 1;
      return last < 0 ? null : [last, divs[last].textContent?.length ?? 0];
    }
    if (end) {
      let j = -1;
      divs.forEach((d, n) => { if (child.compareDocumentPosition(d) & Node.DOCUMENT_POSITION_PRECEDING) j = n; });
      return j < 0 ? null : [j, divs[j].textContent?.length ?? 0];
    }
    const j = divs.findIndex((d) => d === child || !!(child.compareDocumentPosition(d) & Node.DOCUMENT_POSITION_FOLLOWING));
    return j < 0 ? null : [j, 0];
  };
  const from = at(range.startContainer, range.startOffset, false);
  const to = at(range.endContainer, range.endOffset, true);
  if (!from || !to) return null;
  let [bi, bo] = from;
  let [ei, eo] = to;
  // A range that ends at the very start of an item does not include that item.
  while (eo === 0 && ei > bi) { ei -= 1; eo = divs[ei].textContent?.length ?? 0; }
  // A start at the very end of an item begins in the next one.
  if (bo >= (divs[bi].textContent?.length ?? 0) && bi < ei) { bi += 1; bo = 0; }
  if (bi > ei || (bi === ei && bo >= eo)) return null;
  return [bi, bo, ei, eo];
}

const HIGHLIGHT = "pdf-link-hit";

/** Mark the characters `selection` names in `divs` for `ms` milliseconds, and return a function that ends the mark now. With the CSS
 *  Custom Highlight API (`::highlight(pdf-link-hit)`) exactly the characters are painted; without it the elements are. */
export function markSelection(selection: PdfSelection, divs: readonly HTMLElement[], ms = 2000): () => void {
  const [bi, bo, ei, eo] = selection;
  const registry = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;
  const HighlightCtor = (globalThis as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
  let clear: () => void;
  if (registry && HighlightCtor) {
    const ranges: Range[] = [];
    for (let i = bi; i <= ei; i++) {
      const text = divs[i]?.firstChild;
      if (!text || text.nodeType !== Node.TEXT_NODE) continue;
      const range = document.createRange();
      range.setStart(text, i === bi ? bo : 0);
      range.setEnd(text, i === ei ? eo : (text.textContent?.length ?? 0));
      ranges.push(range);
    }
    const mine = new HighlightCtor(...ranges);
    registry.set(HIGHLIGHT, mine);
    clear = () => { if (registry.get(HIGHLIGHT) === mine) registry.delete(HIGHLIGHT); };
  } else {
    const marked = divs.slice(bi, ei + 1);
    marked.forEach((d) => d.classList.add("link-hit"));
    clear = () => marked.forEach((d) => d.classList.remove("link-hit"));
  }
  const timer = setTimeout(clear, ms);
  return () => { clearTimeout(timer); clear(); };
}
