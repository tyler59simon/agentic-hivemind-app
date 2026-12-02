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

/** How many characters of `line` the first `upto` containers of `chain` take. A container that starts on the line
 *  takes everything up to its content; one that began earlier takes its quote mark or its indent. Null when a line does
 *  not carry the marks of a container (a lazy continuation). */
function consumed(state: EditorState, chain: readonly SyntaxNode[], upto: number, line: { from: number; to: number; text: string }): number | null {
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
      const width = columnOf(state, chain, j);
      if (width === null) return null;
      at += /^[ \t]*/.exec(line.text.slice(at - line.from, at - line.from + width))![0].length;
    }
  }
  return at - line.from;
}

/** The width of list item `chain[j]`'s marker and indent, as a line inside the containers before it sees it. */
function columnOf(state: EditorState, chain: readonly SyntaxNode[], j: number): number | null {
  const item = chain[j];
  const line = state.doc.lineAt(item.from);
  const before = consumed(state, chain, j, line);
  if (before === null) return null;
  return contentStart(state, item) - (line.from + before);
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
export function levelsOf(state: EditorState, chain: readonly SyntaxNode[], leafFrom: number): Level[] | null {
  const startLine = state.doc.lineAt(leafFrom);
  const out: Level[] = [];
  for (let j = 0; j < chain.length; j++) {
    const c = chain[j];
    if (c.name === "Blockquote") {
      out.push({ kind: "quote", callout: parseCallout(headOf(state, c))?.type ?? null });
      continue;
    }
    const width = columnOf(state, chain, j);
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
  for (let n = first.number + 1; n <= last.number; n++) {
    const len = consumed(state, chain, chain.length, state.doc.line(n));
    if (len === null) return null;
    lens.push(len);
  }
  const levels = levelsOf(state, chain, leaf.from);
  return levels && { from: first.from, to: last.to, lens, levels };
}

/** How much of `line` the containers `chain` take (the marks in front of what a block in them says). */
export const marksOf = (state: EditorState, chain: readonly SyntaxNode[], line: { from: number; to: number; text: string }) =>
  consumed(state, chain, chain.length, line);

/** How much of `line` the containers before the last one take: where the last one's own marks start. */
export const outerMarksOf = (state: EditorState, chain: readonly SyntaxNode[], line: { from: number; to: number; text: string }) =>
  consumed(state, chain, chain.length - 1, line);
