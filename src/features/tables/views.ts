// Saved views of a table (MD-1 stage E). A table carries a block id (`^costs`, a paragraph after the table), and its views
// are a list in the page's front matter under `table-views.costs`. A view is a sort and a filter by column name; it draws a
// sorted and filtered copy and never moves a stored row.
import { readStructured, removeProp, setStructured } from "../notes/frontmatter";
import { blockMarker } from "../editor/rich/parse";
import { plainNumber } from "./formulas";
import { plainText, type Shown } from "./sheet";

export const VIEWS_KEY = "table-views";
export const FILTER_OPS = ["contains", "equals", "greater", "less", "empty", "filled"] as const;
export type FilterOp = (typeof FILTER_OPS)[number];

export interface Sort { column: string; dir: "asc" | "desc" }
export interface Filter { column: string; op: FilterOp; value: string }
export interface View { name: string; sort: Sort[]; filter: Filter[] }
/** The views of a page by table id. */
export type PageViews = Record<string, View[]>;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const asList = (v: unknown): unknown[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
const scalar = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : null);

function parseView(raw: unknown): View | null {
  if (!isObject(raw)) return null;
  const name = scalar(raw.name)?.trim();
  if (!name) return null;
  const sort: Sort[] = [];
  for (const s of asList(raw.sort)) {
    const column = isObject(s) ? scalar(s.column)?.trim() : null;
    const dir = isObject(s) ? (s.dir === undefined ? "asc" : s.dir) : null;
    if (column && (dir === "asc" || dir === "desc")) sort.push({ column, dir });
  }
  const filter: Filter[] = [];
  for (const f of asList(raw.filter)) {
    if (!isObject(f)) continue;
    const column = scalar(f.column)?.trim();
    const op = (FILTER_OPS as readonly unknown[]).includes(f.op) ? (f.op as FilterOp) : null;
    if (column && op) filter.push({ column, op, value: scalar(f.value) ?? "" });
  }
  return { name, sort, filter };
}

/** The views in the value of `table-views`. Whatever is malformed is left out: a view without a name, a sort with a bad
 *  direction, a filter with an unknown operator. Never throws. */
export function parseViews(raw: unknown): PageViews {
  const out: PageViews = Object.create(null);
  if (!isObject(raw)) return out;
  for (const [id, list] of Object.entries(raw)) {
    const views = asList(list).map(parseView).filter((v): v is View => !!v);
    if (views.length) out[id] = views;
  }
  return out;
}

/** The views of table `id`: only an own key counts, so an id such as `constructor` has none. */
export const viewsOf = (views: PageViews, id: string): View[] => (Object.prototype.hasOwnProperty.call(views, id) ? views[id] : []);

/** The views a page's front matter holds. */
export function readViews(text: string): PageViews {
  try { return parseViews(readStructured(text, VIEWS_KEY)); } catch { return parseViews(null); }
}

const toRaw = (v: View) => ({ name: v.name, ...(v.sort.length ? { sort: v.sort } : {}), ...(v.filter.length ? { filter: v.filter } : {}) });

/** `text` with the views of table `id` replaced by `views` (none removes them, and the `table-views` key when it is the
 *  last). The views of other tables are kept as they were read. Throws when the front matter cannot be edited. */
export function writeViews(text: string, id: string, views: View[]): string {
  const raw = readStructured(text, VIEWS_KEY);
  const map: Record<string, unknown> = isObject(raw) ? { ...raw } : {};
  if (views.length) map[id] = views.map(toRaw);
  else delete map[id];
  return Object.keys(map).length ? setStructured(text, VIEWS_KEY, map) : removeProp(text, VIEWS_KEY);
}

const ID_LINE = /^\^([A-Za-z0-9-]+)[ \t]*$/;

/** The block id named by the lines after a table: the next paragraph, which is only `^id`. A line directly under the table is
 *  one of its rows (Markdown ends a table at a blank line), so one blank line comes first. */
export function idAfter(lines: readonly string[]): string | null {
  if (lines[0] === undefined || lines[0].trim() !== "") return null;
  const m = lines[1] === undefined ? null : ID_LINE.exec(lines[1].replace(/\r$/, ""));
  if (!m) return null;
  const next = lines[2];
  return next === undefined || endsParagraph(next) ? m[1] : null;
}

/** Whether a line cannot continue a paragraph: blank, or the start of a heading, fence, list, quote, table or rule. */
const endsParagraph = (line: string) => line.trim() === "" || /^ {0,3}(#{1,6}([ \t]|$)|```|~~~|[-*+][ \t]|\d+[.)][ \t]|>|\||([-*_])([ \t]*\3){2,}[ \t]*$)/.test(line);

/** An id for a new table: a slug of its first header cell, made unique among `taken` (the ids the page has). */
export function newId(header: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map((t) => t.toLowerCase()));
  const slug = header.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "table";
  let id = slug, n = 2;
  while (used.has(id.toLowerCase())) id = `${slug}-${n++}`;
  return id;
}

/** Every block id a page has: the trailing `^id` of a line (by the parser of block ids), and the ids of `table-views`. */
export function idsOf(text: string): string[] {
  const out = text.split("\n").map((l) => blockMarker(l.replace(/\r$/, ""))?.id).filter((id): id is string => !!id);
  return [...out, ...Object.keys(readViews(text))];
}

/** Whether `text` passes a filter. Numbers compare as numbers, everything else as lower-case text. */
export function matches(text: string, op: FilterOp, value: string): boolean {
  const t = text.trim();
  switch (op) {
    case "empty": return t === "";
    case "filled": return t !== "";
    case "contains": return t.toLowerCase().includes(value.trim().toLowerCase());
    case "equals": {
      const a = plainNumber(t), b = plainNumber(value);
      return a !== null && b !== null ? a === b : t.toLowerCase() === value.trim().toLowerCase();
    }
    case "greater": case "less": {
      const a = plainNumber(t), b = plainNumber(value);
      if (a === null || b === null) return false;
      return op === "greater" ? a > b : a < b;
    }
  }
}

/** The column named `name` in the header row, or -1. */
const columnOf = (header: readonly Shown[], name: string) => header.findIndex((h) => plainText(h.text).trim().toLowerCase() === name.trim().toLowerCase());

/** The body rows (row indexes into `shown`, which has the header at 0) that a view shows, in the order it shows them. A sort
 *  or filter that names a column the table does not have is skipped. Blank cells sort last either way, numbers before text. */
export function viewRows(shown: readonly (readonly Shown[])[], view: View): number[] {
  const header = shown[0] ?? [];
  let rows = Array.from({ length: Math.max(0, shown.length - 1) }, (_, i) => i + 1);
  for (const f of view.filter) {
    const c = columnOf(header, f.column);
    if (c >= 0) rows = rows.filter((r) => matches(plainText(shown[r][c]?.text ?? ""), f.op, f.value));
  }
  const sorts = view.sort.map((s) => ({ c: columnOf(header, s.column), sign: s.dir === "asc" ? 1 : -1 })).filter((s) => s.c >= 0);
  if (!sorts.length) return rows;
  const key = (r: number, c: number) => plainText(shown[r][c]?.text ?? "").trim();
  return rows.map((r, i) => ({ r, i })).sort((a, b) => {
    for (const { c, sign } of sorts) {
      const x = key(a.r, c), y = key(b.r, c);
      if (!x || !y) { if (x !== y) return x ? -1 : 1; continue; }
      const nx = plainNumber(x), ny = plainNumber(y);
      const order = nx !== null && ny !== null ? nx - ny : nx !== null ? -1 : ny !== null ? 1 : x.localeCompare(y, undefined, { numeric: true, sensitivity: "base" });
      const signed = order * ((nx !== null) === (ny !== null) ? sign : 1);
      if (signed) return signed;
    }
    return a.i - b.i;
  }).map((o) => o.r);
}
