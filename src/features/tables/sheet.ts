// Markdown tables as grids of text (MD-1 stage E). The first row of the grid is the header row, so `A1` is the first
// header cell and `B2` the second column of the first body row. A formula is a cell whose text starts with `=` and parses;
// it is worked out over the stored rows, in the order the page has them, whatever view a reader has chosen.
import type { TableModel } from "../editor/rich/tables";
import { isFormula, parseFormula, Sheet, showResult, type Grid } from "./formulas";

/** `text` without its inline Markdown (links, emphasis, code, highlights, line breaks, escapes): the value a view's sort and
 *  filter compare, the same in Live (which holds Markdown) and Reading (which holds what is drawn). Only paired marks go. */
export function plainText(text: string): string {
  return text
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "$2")
    .replace(/\*(?=\S)(.+?)(?<=\S)\*/g, "$1")
    .replace(/(?<!\w)_(?=\S)(.+?)(?<=\S)_(?!\w)/g, "$1")
    .replace(/~~(.+?)~~/g, "$1")
    .replace(/==(.+?)==/g, "$1")
    .replace(/\\([\\`*_{}[\]()#+\-.!|=~>])/g, "$1");
}

/** The cell texts of a table, header row first. A pipe is as written in the cell (`|`, not `\|`). */
export type Cells = string[][];

/** What a cell shows: its text, or a formula's result (`formula` is then the cell's own text, `error` says the result is
 *  an error code such as `#REF!`). */
export interface Shown { text: string; formula?: string; error?: boolean }

const unpipe = (cell: string) => cell.replace(/\\\|/g, "|");

/** The grid of a table model: the header row, then the body rows (the delimiter row is not part of it). */
export const cellsOfModel = (m: TableModel): Cells => [m.header, ...m.rows].map((r) => r.map(unpipe));

/** The positions of the mdast table nodes of the readers (the Markdown parser's tree and Reading's). */
interface MdCell { position?: { start: { offset?: number }; end: { offset?: number } } | null }
export interface MdTableLike { children: { children: MdCell[] }[] }

/** The grid of an mdast table, each cell read from the page text `source` by its position, so a formula such as `=A1*B1*2`
 *  is not taken apart by emphasis. Null when a cell has no position. */
export function cellsOfMdast(table: MdTableLike, source: string): Cells | null {
  const out: Cells = [];
  for (const row of table.children) {
    const cells: string[] = [];
    for (const cell of row.children) {
      const from = cell.position?.start.offset, to = cell.position?.end.offset;
      if (from === undefined || to === undefined) return null;
      // A cell's position takes in the pipe before it (and the last one's the pipe after it).
      let raw = source.slice(from, to).trim();
      if (raw.startsWith("|")) raw = raw.slice(1);
      if (raw.endsWith("|") && !raw.endsWith("\\|")) raw = raw.slice(0, -1);
      cells.push(unpipe(raw.trim()));
    }
    out.push(cells);
  }
  // The grid is as wide as its header row, as the Live grid is: a longer row loses its extra cells, a shorter one is padded.
  const width = out[0]?.length ?? 0;
  return out.map((r) => Array.from({ length: width }, (_, c) => r[c] ?? ""));
}

/** What every cell of the grid shows. A cell that starts with `=` but does not parse as a formula shows its text; `\=` at
 *  the start of a cell shows a literal `=`. */
export function showCells(cells: Cells): Shown[][] {
  const cols = Math.max(0, ...cells.map((r) => r.length));
  // A cell that starts with `=` but is not a formula is text, and the functions skip it as they skip any text.
  const text = (r: number, c: number) => {
    const t = cells[r]?.[c] ?? "";
    return isFormula(t) && !parseFormula(t) ? `\\${t}` : t;
  };
  const grid: Grid = { rows: cells.length, cols, text, origin: (r, c) => [r, c] };
  const sheet = new Sheet(grid);
  return cells.map((row, r) => row.map((cell, c): Shown => {
    if (cell.startsWith("\\=")) return { text: cell.slice(1) };
    if (!isFormula(cell) || !parseFormula(cell)) return { text: cell };
    const result = sheet.at(r, c)!;
    return { text: showResult(result), formula: cell, ...("error" in result ? { error: true } : {}) };
  }));
}
