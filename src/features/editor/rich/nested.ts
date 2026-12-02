// Where a block inside a list item or quote keeps its container marks (MD-1 stage B). The marks (`> `, a list item's
// marker and indent) stay part of the page's text; this finds how much of each line of a block they take, so Live can
// draw the block over its whole lines and write it back with the same marks.
import type { EditorState } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { parseCallout } from "./parse";
import type { Level } from "./widgets";

/** The marks of a quote line: up to three spaces, `>` and one optional space. */
const QUOTE_MARK = /^ {0,3}> ?/;
/** What can stand in front of a block on its first line: quote marks and list markers. */
const FIRST_PREFIX = /^[ \t]*(?:(?:>|[-*+]|\d{1,9}[.)])[ \t]*)*$/;

/** The first line's text from a container's start, for `parseCallout`. */
export const headOf = (state: EditorState, node: SyntaxNode) => state.sliceDoc(node.from, state.doc.lineAt(node.from).to);

/** The column (tabs go to the next multiple of 4, as CommonMark has it) at the character `idx` of `text`. */
function colOf(text: string, idx: number): number {
  let col = 0;
  for (let i = 0; i < idx && i < text.length; i++) col += text[i] === "\t" ? 4 - (col % 4) : 1;
  return col;
}

/** Where a container's own content starts on its first line: after the quote's `>` and its space, after a list item's
 *  marker and the spaces that follow it. */
function contentStart(state: EditorState, c: SyntaxNode): number {
  const line = state.doc.lineAt(c.from);
  if (c.name === "Blockquote") {
    const mark = c.getChild("QuoteMark");
    if (!mark) return c.from;
    return state.sliceDoc(mark.to, mark.to + 1) === " " ? mark.to + 1 : mark.to;
  }
  const mark = c.getChild("ListMark");
  if (!mark) return c.from;
  const next = mark.nextSibling;
  if (next && next.from <= line.to) return next.from;
  return Math.min(line.to, mark.to + 1);
}

type Row = { from: number; to: number; text: string };

/** How many characters of `line` the first `upto` containers of `chain` take, given the list items' `widths` (columns).
 *  A container that starts on the line takes everything up to its content; one that began earlier takes its quote mark
 *  or its indent. Null when a nonblank line does not carry the marks of a container (a lazy continuation, which Reading
 *  does not put in the block). */
function consumed(state: EditorState, chain: readonly SyntaxNode[], upto: number, line: Row, widths: readonly (number | null)[]): number | null {
  let at = line.from;
  for (let j = 0; j < upto; j++) {
    const c = chain[j];
    if (c.from >= line.from && c.from <= line.to) {
      if (c.from < at) return null;
      at = contentStart(state, c);
    } else if (c.name === "Blockquote") {
      const m = QUOTE_MARK.exec(line.text.slice(at - line.from));
      if (!m) return null;
      at += m[0].length;
    } else {
      const width = widths[j];
      if (width === null || width === undefined) return null;
      const rest = line.text.slice(at - line.from);
      if (rest.trim() === "") { at = line.to; continue; }
      // The line must be indented to the item's content column, in columns.
      const start = colOf(line.text, at - line.from);
      let i = 0, col = start;
      while (col - start < width && (rest[i] === " " || rest[i] === "\t")) { col += rest[i] === "\t" ? 4 - (col % 4) : 1; i++; }
      if (col - start < width) return null;
      at += i;
    }
  }
  return at - line.from;
}

/** The width in columns of every list item of `chain` (marker and indent, as a line inside the containers before it sees
 *  it; 0 for quotes), from the outermost inward so each is worked out once. */
function widthsOf(state: EditorState, chain: readonly SyntaxNode[]): (number | null)[] {
  const widths: (number | null)[] = [];
  for (let j = 0; j < chain.length; j++) {
    const item = chain[j];
    if (item.name === "Blockquote") { widths.push(0); continue; }
    const line = state.doc.lineAt(item.from);
    const before = consumed(state, chain, j, line, widths);
    if (before === null) { widths.push(null); continue; }
    const mark = item.getChild("ListMark");
    const next = mark?.nextSibling;
    // Content on the marker's line starts at its column; otherwise (a bare marker) one column after the marker.
    const end = next && next.from <= line.to ? next.from : (mark?.to ?? item.from) + 1;
    const markCol = colOf(line.text, (mark?.to ?? item.from) - line.from);
    const contentCol = next && next.from <= line.to ? colOf(line.text, end - line.from) : markCol + 1;
    widths.push(contentCol - colOf(line.text, before));
  }
  return widths;
}

export interface Nested {
  /** The block's whole lines. */
  from: number;
  to: number;
  /** The length of the container marks at the start of each line. */
  lens: number[];
  /** The containers around the block, outermost first. */
  levels: Level[];
}

/** The containers a block sits in as drawing levels. */
export function levelsOf(state: EditorState, chain: readonly SyntaxNode[], leafFrom: number, widths = widthsOf(state, chain)): Level[] | null {
  const startLine = state.doc.lineAt(leafFrom);
  const out: Level[] = [];
  for (let j = 0; j < chain.length; j++) {
    const c = chain[j];
    if (c.name === "Blockquote") {
      out.push({ kind: "quote", callout: parseCallout(headOf(state, c))?.type ?? null });
      continue;
    }
    const width = widths[j];
    if (width === null) return null;
    const first = state.doc.lineAt(c.from).number === startLine.number;
    const mark = c.getChild("ListMark");
    const text = mark ? state.sliceDoc(mark.from, mark.to) : "";
    out.push({ kind: "list", width, marker: first ? (/^\d/.test(text) ? text : "•") : "" });
  }
  return out;
}

/** The container marks of every line of the block `leaf`, which sits inside `chain`; null when the lines do not read as
 *  the block with its containers' marks, so it is left as source. */
export function nestedBlock(state: EditorState, chain: readonly SyntaxNode[], leaf: SyntaxNode): Nested | null {
  const first = state.doc.lineAt(leaf.from), last = state.doc.lineAt(leaf.to);
  if (!FIRST_PREFIX.test(state.sliceDoc(first.from, leaf.from))) return null;
  const lens = [leaf.from - first.from];
  const widths = widthsOf(state, chain);
  for (let n = first.number + 1; n <= last.number; n++) {
    const len = consumed(state, chain, chain.length, state.doc.line(n), widths);
    if (len === null) return null;
    lens.push(len);
  }
  const levels = levelsOf(state, chain, leaf.from, widths);
  return levels && { from: first.from, to: last.to, lens, levels };
}

/** How much of `line` the containers `chain` take (the marks in front of what a block in them says). */
export const marksOf = (state: EditorState, chain: readonly SyntaxNode[], line: Row, widths = widthsOf(state, chain)) =>
  consumed(state, chain, chain.length, line, widths);

/** How much of `line` the containers before the last one take: where the last one's own marks start. */
export const outerMarksOf = (state: EditorState, chain: readonly SyntaxNode[], line: Row, widths = widthsOf(state, chain)) =>
  consumed(state, chain, chain.length - 1, line, widths);

/** The list item widths of `chain`, to pass to `marksOf` for every line of one callout. */
export const chainWidths = widthsOf;
