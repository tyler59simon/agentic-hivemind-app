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
