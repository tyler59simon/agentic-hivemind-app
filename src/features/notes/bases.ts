// Bases (DOCOS-1H Stage E): a `.base` file is the Obsidian Bases YAML, read here as a saved query over a notebook's pages.
// Only a subset is computed (see docs/notes-studio/docos-1h-obsidian-parity.md, Stage E). Everything else stays in the file
// (edits go through the yaml Document, so comments, key order and unknown keys survive) and is named in the view as not
// supported. An expression the subset does not cover is never guessed: it matches every page, so a result is never narrower
// than Obsidian's, and the view says that it can be wider.
import { Document, isMap, isScalar, isSeq, parseDocument, type Pair, type YAMLMap, type YAMLSeq } from "yaml";
import { folderOf } from "../../lib/notebooks";
import { MAX_LIMIT, MAX_SORT, MAX_WHERE, compareValues, newSpec, runQuery, valueOf, type Cond, type Op, type QueryResult, type QueryRow, type QuerySpec } from "./queries";

export const NEW_BASE_TEXT = "views:\n  - type: table\n    name: Table\n";

// ---- the model -------------------------------------------------------------------------------------------------------

export type Lit = { t: "str" | "date"; v: string } | { t: "num"; v: number } | { t: "bool"; v: boolean };
export type Cmp = "==" | "!=" | ">" | "<" | ">=" | "<=";
export type Expr =
  | { k: "tag"; tags: string[] }
  | { k: "folder"; folder: string }
  | { k: "cmp"; prop: string; op: Cmp; lit: Lit };
export type FilterNode =
  | { kind: "leaf"; source: string; expr: Expr | null; reason?: string }
  | { kind: "and" | "or" | "not"; items: FilterNode[] };
export interface SortBy { property: string; dir: "asc" | "desc" }
export interface BaseView {
  type: string; name: string; limit: number | null; filters: FilterNode | null; order: string[]; sort: SortBy[]; groupBy: SortBy | null;
}
export interface Base {
  filters: FilterNode | null;
  formulas: Record<string, string>;
  /** Property id to display name. */
  names: Record<string, string>;
  views: BaseView[];
}
export type BaseRead = { ok: true; base: Base } | { ok: false; error: string };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const FILE_PROPS = ["name", "path", "folder", "ext", "mtime", "ctime", "size", "tags"];
/** The file properties the index can answer; ctime, size and tags it cannot (inline tags are not in a row). */
const FILE_KNOWN = ["name", "path", "folder", "ext", "mtime"];

export type PropRef = { k: "note"; key: string } | { k: "file"; name: string } | { k: "formula"; name: string };
/** What a property id names: a frontmatter property, a file property or a formula. */
export function propRef(id: string): PropRef {
  if (id.startsWith("file.")) return { k: "file", name: id.slice(5) };
  if (id.startsWith("formula.")) return { k: "formula", name: id.slice(8) };
  return { k: "note", key: id.startsWith("note.") ? id.slice(5) : id };
}

// ---- expressions -----------------------------------------------------------------------------------------------------

const unescape = (s: string) => s.replace(/\\(.)/g, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c));
const STRING = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')$/;
const DATE = /^date\(\s*(?:"(\d{4}-\d{2}-\d{2})"|'(\d{4}-\d{2}-\d{2})')\s*\)$/;

function parseLiteral(s: string): Lit | null {
  const t = s.trim();
  const str = STRING.exec(t);
  if (str) return { t: "str", v: unescape(str[1] ?? str[2]) };
  const date = DATE.exec(t);
  if (date) return { t: "date", v: date[1] ?? date[2] };
  if (/^-?\d+(\.\d+)?$/.test(t)) return { t: "num", v: Number(t) };
  if (t === "true" || t === "false") return { t: "bool", v: t === "true" };
  return null;
}

/** The strings of `"a", 'b'`, or null when the text is anything else. */
function parseStrings(inner: string): string[] | null {
  const out: string[] = [];
  const re = /\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')\s*(,|$)/y;
  let at = 0;
  while (at < inner.length) {
    re.lastIndex = at;
    const m = re.exec(inner);
    if (!m) return null;
    out.push(unescape(m[1] ?? m[2]));
    at = re.lastIndex;
    if (!m[3] && at < inner.length) return null;
  }
  return out.length ? out : null;
}

const CMP = /^([A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)?)\s*(==|!=|>=|<=|>|<)\s*([\s\S]+)$/;
const WHY = "outside the supported subset";

/** The expression a filter string says, or why it is not one the subset computes. */
export function parseExpr(source: string): { expr: Expr } | { reason: string } {
  const s = source.trim();
  const tag = /^file\.hasTag\(([\s\S]*)\)$/.exec(s);
  if (tag) {
    const tags = parseStrings(tag[1]);
    return tags ? { expr: { k: "tag", tags: tags.map((t) => t.replace(/^#/, "").toLowerCase()) } } : { reason: WHY };
  }
  const folder = /^file\.inFolder\(([\s\S]*)\)$/.exec(s);
  if (folder) {
    const args = parseStrings(folder[1]);
    return args?.length === 1 ? { expr: { k: "folder", folder: args[0].replace(/^\/+|\/+$/g, "") } } : { reason: WHY };
  }
  if (/^file\.hasLink\(/.test(s)) return { reason: "links are not read from the index" };
  const m = CMP.exec(s);
  if (!m) return { reason: WHY };
  const [, prop, op, rest] = m;
  const lit = parseLiteral(rest);
  if (!lit) return { reason: WHY };
  if (prop.includes(".") && !/^(note|file|formula)\./.test(prop)) return { reason: WHY };
  const ref = propRef(prop);
  if (ref.k === "formula") return { reason: "formulas are not computed" };
  if (ref.k === "file") {
    if (!FILE_PROPS.includes(ref.name)) return { reason: `${prop} is not a file property` };
    if (!FILE_KNOWN.includes(ref.name)) return { reason: `${prop} is not in the index` };
    if (ref.name === "mtime" && lit.t !== "date") return { reason: "file.mtime is compared with date(\"YYYY-MM-DD\")" };
  }
  return { expr: { k: "cmp", prop, op: op as Cmp, lit } };
}

const leaf = (source: string): FilterNode => {
  const r = parseExpr(source);
  return "expr" in r ? { kind: "leaf", source, expr: r.expr } : { kind: "leaf", source, expr: null, reason: r.reason };
};
const lost = (raw: unknown): FilterNode => ({ kind: "leaf", source: typeof raw === "string" ? raw : JSON.stringify(raw), expr: null, reason: WHY });

/** A filter: a string, or an object with one of and, or, not holding a list of filters. */
export function parseFilter(raw: unknown): FilterNode {
  if (typeof raw === "string") return leaf(raw);
  if (isObject(raw)) {
    const keys = Object.keys(raw);
    const key = keys[0];
    if (keys.length === 1 && (key === "and" || key === "or" || key === "not") && Array.isArray(raw[key])) {
      return { kind: key, items: (raw[key] as unknown[]).map(parseFilter) };
    }
  }
  return lost(raw);
}

const text = (v: unknown) => (typeof v === "string" ? v : undefined);
const dir = (v: unknown): "asc" | "desc" => (typeof v === "string" && v.toLowerCase() === "desc" ? "desc" : "asc");

function parseView(raw: unknown, n: number): BaseView {
  const v = isObject(raw) ? raw : {};
  const sortRaw = Array.isArray(v.sort) ? v.sort : [];
  const group = v.groupBy;
  return {
    type: text(v.type) ?? "table",
    name: text(v.name) ?? `View ${n + 1}`,
    limit: typeof v.limit === "number" && Number.isInteger(v.limit) && v.limit > 0 ? v.limit : null,
    filters: v.filters === undefined || v.filters === null ? null : parseFilter(v.filters),
    order: Array.isArray(v.order) ? v.order.filter((o): o is string => typeof o === "string") : [],
    sort: sortRaw.filter(isObject).filter((s) => typeof s.property === "string").map((s) => ({ property: s.property as string, dir: dir(s.direction) })),
    groupBy: typeof group === "string" ? { property: group, dir: "asc" } : isObject(group) && typeof group.property === "string" ? { property: group.property, dir: dir(group.direction) } : null,
  };
}

/** The base a `.base` text says, or why it cannot be read. */
export function parseBase(source: string): BaseRead {
  const doc = parseDocument(source);
  if (doc.errors.length) return { ok: false, error: `The file is not valid YAML (${doc.errors[0].message.split("\n")[0]})` };
  const raw = doc.toJS({ maxAliasCount: 100 }) as unknown;
  if (raw === null || raw === undefined) return { ok: true, base: { filters: null, formulas: {}, names: {}, views: [] } };
  if (!isObject(raw)) return { ok: false, error: "A base is a map with filters, formulas, properties and views" };
  if (raw.views !== undefined && !Array.isArray(raw.views)) return { ok: false, error: "\"views\" is a list" };
  const formulas: Record<string, string> = {};
  if (isObject(raw.formulas)) for (const [k, v] of Object.entries(raw.formulas)) formulas[k] = typeof v === "string" ? v : JSON.stringify(v);
  const names: Record<string, string> = {};
  if (isObject(raw.properties)) for (const [k, v] of Object.entries(raw.properties)) if (isObject(v) && typeof v.displayName === "string") names[k] = v.displayName;
  return {
    ok: true,
    base: {
      filters: raw.filters === undefined || raw.filters === null ? null : parseFilter(raw.filters),
      formulas, names,
      views: ((raw.views as unknown[] | undefined) ?? []).map(parseView),
    },
  };
}

// ---- evaluating a filter over rows -----------------------------------------------------------------------------------

const NUMBER = /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/;
const num = (v: string) => (NUMBER.test(v) ? Number(v) : null);

/** The index's rule (`structured::matches`): numbers compare by value, other text by lower case; a property with several
 *  values holds when any value does; a missing one is "not equal" to anything. */
function holds(values: string[], op: Cmp, want: string): boolean {
  for (const v of values) {
    const [a, b] = [num(v), num(want)];
    const ord = a !== null && b !== null ? Math.sign(a - b) : v.toLowerCase() < want.toLowerCase() ? -1 : v.toLowerCase() > want.toLowerCase() ? 1 : 0;
    const hit = op === "==" ? ord === 0 : op === "!=" ? ord !== 0 : op === "<" ? ord < 0 : op === "<=" ? ord <= 0 : op === ">" ? ord > 0 : ord >= 0;
    if (hit) return true;
  }
  return op === "!=" && values.length === 0;
}

const OP_OF: Record<Cmp, Op> = { "==": "eq", "!=": "ne", ">": "gt", "<": "lt", ">=": "ge", "<=": "le" };
const wantText = (lit: Lit) => (lit.t === "bool" || lit.t === "num" ? String(lit.v) : lit.v);

/** A file property of a row as text (for mtime, milliseconds), or undefined when the row has none. */
export function fileValue(row: QueryRow, name: string): string | undefined {
  const base = row.path.split("/").pop() ?? row.path;
  switch (name) {
    case "name": return base;
    case "path": return row.path;
    case "folder": return folderOf(row.path);
    case "ext": return base.includes(".") ? base.slice(base.lastIndexOf(".") + 1).toLowerCase() : "";
    case "mtime": return row.mtimeMs === undefined ? undefined : String(row.mtimeMs);
    default: return undefined;
  }
}

const dayStart = (iso: string) => { const [y, m, d] = iso.split("-").map(Number); return new Date(y, m - 1, d).getTime(); };
const present = (row: QueryRow, key: string) => { const v = row.props[key]; return v === undefined ? [] : Array.isArray(v) ? v : [v]; };

type Tri = boolean | null;

function evalExpr(e: Expr, row: QueryRow): Tri {
  if (e.k === "folder") return !e.folder || row.path.startsWith(`${e.folder}/`);
  // A tag test reaches this point only when it could not go to the index; it is not guessed.
  if (e.k === "tag") return null;
  const ref = propRef(e.prop);
  if (ref.k === "note") return holds(present(row, ref.key), e.op, wantText(e.lit));
  if (ref.k === "file" && ref.name === "mtime") {
    if (row.mtimeMs === undefined) return null;
    return holds([String(row.mtimeMs)], e.op, String(dayStart((e.lit as { v: string }).v)));
  }
  const v = ref.k === "file" ? fileValue(row, ref.name) : undefined;
  return v === undefined ? null : holds([v], e.op, wantText(e.lit));
}

/** True, false, or null when an unsupported expression decides it. */
export function evalFilter(n: FilterNode, row: QueryRow): Tri {
  if (n.kind === "leaf") return n.expr ? evalExpr(n.expr, row) : null;
  const rs = n.items.map((i) => evalFilter(i, row));
  if (!rs.length) return true;
  if (n.kind === "and") return rs.includes(false) ? false : rs.includes(null) ? null : true;
  const any = rs.includes(true) ? true : rs.includes(null) ? null : false;
  // `not` holds a list of filters and is true when none of them is.
  return n.kind === "or" ? any : any === null ? null : !any;
}

/** A page stays in unless the filter is certainly false: an unsupported expression widens, never narrows. */
export const keeps = (n: FilterNode | null, row: QueryRow) => n === null || evalFilter(n, row) !== false;

function unsupportedLeaves(n: FilterNode | null, out: string[] = []): string[] {
  if (!n) return out;
  if (n.kind === "leaf") { if (!n.expr) out.push(`${n.source} (${n.reason ?? WHY})`); } else n.items.forEach((i) => unsupportedLeaves(i, out));
  return out;
}

/** A filter with the tests of tags left in it turned into unsupported ones: the index takes one top-level tag only. */
function withoutTags(n: FilterNode): FilterNode {
  if (n.kind !== "leaf") return { kind: n.kind, items: n.items.map(withoutTags) };
  return n.expr?.k === "tag" ? { kind: "leaf", source: n.source, expr: null, reason: "a tag test is applied only as one top-level filter" } : n;
}

// ---- a view as a query -----------------------------------------------------------------------------------------------

export interface BaseColumn { id: string; ref: PropRef; label: string }

export interface Compiled {
  /** The part the index answers: the notebook, the first tag and folder, the property conditions and, when it can, the sort. */
  spec: QuerySpec;
  /** What is left to the webview, applied to the rows the index returned; null when the index answers all of it. */
  clientFilter: FilterNode | null;
  /** Each thing kept in the file but not computed, named. */
  unsupported: string[];
  /** True when a filter was not applied, so the rows can be more than Obsidian shows. */
  wider: boolean;
  type: string;
  name: string;
  /** `table` or `cards`; false for a view type the app does not draw. */
  display: "table" | "cards" | false;
  columns: BaseColumn[];
  sort: SortBy[];
  groupBy: SortBy | null;
  limit: number;
}

const conjuncts = (n: FilterNode | null): FilterNode[] => (!n ? [] : n.kind === "and" ? n.items.flatMap(conjuncts) : [n]);

/** `view` of `base` as a query over the notebook `notebook`. The base's own filters and the view's both apply. */
export function compileView(base: Base, viewIndex: number, notebook: string): Compiled {
  const view = base.views[viewIndex];
  const spec = newSpec();
  spec.from.notebooks = [notebook];
  const unsupported: string[] = [];
  let wider = false;
  const display = view.type === "table" ? "table" : view.type === "cards" ? "cards" : false;
  if (!display) unsupported.push(`View "${view.name}" is of type ${view.type}, which is not supported`);

  // Filters: the top-level tests the index can answer go to it; the rest is evaluated over the rows it returns.
  const rest: FilterNode[] = [];
  for (const c of [...conjuncts(base.filters), ...conjuncts(view.filters)]) {
    const e = c.kind === "leaf" ? c.expr : null;
    if (e?.k === "tag" && e.tags.length === 1 && !spec.from.tag) spec.from.tag = e.tags[0];
    else if (e?.k === "folder" && e.folder && spec.from.folder === null) spec.from.folder = e.folder;
    else if (e?.k === "cmp" && propRef(e.prop).k === "note" && spec.where.length < MAX_WHERE) {
      const cond: Cond = { prop: (propRef(e.prop) as { key: string }).key, op: OP_OF[e.op], value: wantText(e.lit) };
      spec.where.push(cond);
    } else rest.push(withoutTags(c));
  }
  const residual: FilterNode | null = rest.length ? { kind: "and", items: rest } : null;
  const dropped = unsupportedLeaves(residual);
  for (const d of dropped) unsupported.push(`Filter not applied: ${d}`);
  if (dropped.length) wider = true;
  // A residual made only of unsupported tests changes nothing: it keeps every page.
  const clientFilter = residual && rest.some((r) => r.kind !== "leaf" || r.expr) ? residual : null;

  // Columns, with the ones that cannot be shown named.
  const columns: BaseColumn[] = view.order.map((id) => {
    const ref = propRef(id);
    const norm = ref.k === "note" ? ref.key : id;
    return { id, ref, label: base.names[id] ?? base.names[norm] ?? norm };
  });
  for (const c of columns) {
    if (c.ref.k === "formula") unsupported.push(`Column ${c.id} is a formula${base.formulas[c.ref.name] ? ` (${base.formulas[c.ref.name]})` : ""}, which is not computed`);
    else if (c.ref.k === "file" && !FILE_KNOWN.includes(c.ref.name)) unsupported.push(`Column ${c.id} is empty: the index does not have it`);
  }

  // Sort and grouping: a key that is a formula or a file property the index lacks is not applied.
  const sortable = (p: string) => { const r = propRef(p); return r.k === "note" || (r.k === "file" && FILE_KNOWN.includes(r.name)); };
  const sort = view.sort.filter((s) => { if (sortable(s.property)) return true; unsupported.push(`Sort by ${s.property} is not applied`); return false; });
  let groupBy = view.groupBy;
  if (groupBy && !sortable(groupBy.property)) { unsupported.push(`Grouping by ${groupBy.property} is not applied`); groupBy = null; }
  const notes = sort.every((s) => propRef(s.property).k === "note") && sort.length <= MAX_SORT;
  spec.sort = notes ? sort.map((s) => ({ prop: (propRef(s.property) as { key: string }).key, dir: s.dir })) : [];

  let limit = view.limit ?? MAX_LIMIT;
  if (limit > MAX_LIMIT) { unsupported.push(`The limit of ${limit} rows is capped at ${MAX_LIMIT}`); limit = MAX_LIMIT; }
  spec.limit = limit;
  spec.columns = columns.map((c) => (c.ref.k === "note" ? c.ref.key : c.id));
  return { spec, clientFilter, unsupported, wider, type: view.type, name: view.name, display, columns, sort, groupBy, limit };
}

// ---- running a compiled view -----------------------------------------------------------------------------------------

/** A property of a row as text to sort and group by: the first value of a frontmatter property, or a file property. */
export function sortValue(row: QueryRow, id: string): string | undefined {
  const r = propRef(id);
  return r.k === "note" ? valueOf(row, r.key) : r.k === "file" ? fileValue(row, r.name) : undefined;
}

/** What a cell shows for a property of a row; the modified time is a date and time. */
export function cellText(row: QueryRow, id: string): string {
  const r = propRef(id);
  if (r.k === "file" && r.name === "mtime") {
    if (row.mtimeMs === undefined) return "";
    const d = new Date(row.mtimeMs);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  if (r.k === "note") { const v = row.props[r.key]; return Array.isArray(v) ? v.join(", ") : v ?? ""; }
  return r.k === "file" ? fileValue(row, r.name) ?? "" : "";
}

/** `rows` sorted by the keys, last key first and each pass stable, a row without the value last. */
export function sortBase(rows: QueryRow[], sort: SortBy[]): QueryRow[] {
  let out = rows;
  for (const s of [...sort].reverse()) {
    const have = out.filter((r) => sortValue(r, s.property) !== undefined);
    const none = out.filter((r) => sortValue(r, s.property) === undefined);
    have.sort((a, b) => (s.dir === "desc" ? -1 : 1) * compareValues(sortValue(a, s.property)!, sortValue(b, s.property)!));
    out = [...have, ...none];
  }
  return out;
}

/** Run the view. The index answers it whole when it can; otherwise it returns up to 1,000 pages, and the filter, the sort and
 *  the limit are applied here (the cap on rows is then the cap on what the filter sees). */
export async function runBase(c: Compiled): Promise<QueryResult> {
  const clientWork = c.clientFilter !== null || (c.sort.length > 0 && c.spec.sort.length === 0);
  if (!clientWork) return runQuery(c.spec);
  const got = await runQuery({ ...c.spec, sort: [], limit: MAX_LIMIT });
  const rows = sortBase(got.rows.filter((r) => keeps(c.clientFilter, r)), c.sort).slice(0, c.limit);
  return { rows, problems: got.problems };
}

/** `rows` in groups by a property, the groups ordered by its value, those without a value last; rows keep their order. */
export function groupRows(rows: QueryRow[], by: SortBy): { name: string; rows: QueryRow[] }[] {
  const groups = new Map<string, QueryRow[]>();
  for (const r of rows) {
    const name = cellText(r, by.property);
    groups.set(name, [...(groups.get(name) ?? []), r]);
  }
  const names = [...groups.keys()].filter(Boolean).sort((a, b) => (by.dir === "desc" ? -1 : 1) * compareValues(a, b));
  if (groups.has("")) names.push("");
  return names.map((name) => ({ name, rows: groups.get(name)! }));
}

// ---- edits -----------------------------------------------------------------------------------------------------------
// The yaml Document says where each node is; an edit then changes only the bytes of the node it is about and copies every
// other byte of the file, so comments, spacing, quoting, flow lists, key order and keys the app does not know stay as written.
// Writing the Document out again would restyle all of them.

const IN_SOURCE = "That part of the file has a shape the controls do not edit, so edit it in Source";
const FILTER_SHAPE = "This view's filter uses or, not or another shape, so edit it in Source";
const eolOf = (s: string) => (s.includes("\r\n") ? "\r\n" : "\n");
const pad = (n: number) => " ".repeat(n);
const lineStart = (s: string, pos: number) => s.lastIndexOf("\n", pos - 1) + 1;
const nextLine = (s: string, pos: number) => { const i = s.indexOf("\n", pos); return i < 0 ? s.length : i + 1; };
const rangeOf = (node: unknown): [number, number] | null => {
  const r = (node as { range?: [number, number, number] | null } | null)?.range;
  return r ? [r[0], r[1]] : null;
};
/** Where a node's text ends, without the line ending a block collection's range includes. */
function contentEnd(s: string, node: unknown, floor: number) {
  let e = rangeOf(node)?.[1] ?? floor;
  while (e > floor && /\s/.test(s[e - 1])) e--;
  return Math.max(e, floor);
}
const scalarText = (v: string) => new Document(v.replace(/\r?\n/g, " ")).toString({ lineWidth: 0 }).trimEnd();
const quoted = (v: string) => `'${v.replace(/'/g, "''")}'`;
const flowList = (items: string[]) => `[${items.map(scalarText).join(", ")}]`;

function insertLines(s: string, at: number, lines: string[]) {
  const eol = eolOf(s);
  const lead = at === s.length && s.length > 0 && !s.endsWith("\n") ? eol : "";
  return s.slice(0, at) + lead + lines.map((l) => l + eol).join("") + s.slice(at);
}

function openDoc(source: string): { top: YAMLMap | null } {
  const doc = parseDocument(source);
  if (doc.errors.length) throw new Error(`The file is not valid YAML (${doc.errors[0].message.split("\n")[0]})`);
  if (doc.contents === null) return { top: null };
  if (!isMap(doc.contents)) throw new Error("A base is a map with filters, formulas, properties and views");
  if (doc.contents.flow) throw new Error(IN_SOURCE);
  return { top: doc.contents };
}

const pairOf = (map: YAMLMap, key: string) => map.items.find((p) => isScalar(p.key) && p.key.value === key);
const pairEnd = (s: string, pair: Pair) => contentEnd(s, pair.value, rangeOf(pair.key)![1]);

type Put = { inline: string } | { lines: string[] };

/** The key of a block map set to a value on its line, or to the lines under it; added after the last key when it is not there. */
function putKey(s: string, map: YAMLMap, key: string, v: Put): string {
  if (map.flow || !map.items.length) throw new Error(IN_SOURCE);
  const pair = pairOf(map, key);
  const col = (r: [number, number]) => r[0] - lineStart(s, r[0]);
  if (!pair) {
    const c = col(rangeOf(map.items[0].key)!);
    const at = nextLine(s, pairEnd(s, map.items[map.items.length - 1]));
    return insertLines(s, at, "inline" in v ? [`${pad(c)}${key}: ${v.inline}`] : [`${pad(c)}${key}:`, ...v.lines.map((l) => pad(c + 2) + l)]);
  }
  const keyRange = rangeOf(pair.key)!;
  const colon = s.indexOf(":", keyRange[1]) + 1;
  const end = Math.max(colon, pairEnd(s, pair));
  const text = "inline" in v ? ` ${v.inline}` : v.lines.map((l) => eolOf(s) + pad(col(keyRange) + 2) + l).join("");
  return s.slice(0, colon) + text + s.slice(end);
}

/** `key` of a block map removed with its lines. */
function removeKey(s: string, map: YAMLMap, key: string): string {
  const pair = pairOf(map, key);
  if (!pair) return s;
  if (map.flow) throw new Error(IN_SOURCE);
  const at = rangeOf(pair.key)![0];
  const start = lineStart(s, at);
  if (s.slice(start, at).trim()) throw new Error(IN_SOURCE);
  return s.slice(0, start) + s.slice(nextLine(s, pairEnd(s, pair)));
}

/** An item added to the end of a list: in the brackets of a flow list, or as lines after the last item of a block list. */
function appendItem(s: string, seq: YAMLSeq, lines: string[], inline: string): string {
  if (seq.flow) {
    const close = rangeOf(seq)![1] - 1;
    if (!seq.items.length) return s.slice(0, close) + inline + s.slice(close);
    const at = rangeOf(seq.items[seq.items.length - 1])![1];
    return s.slice(0, at) + ", " + inline + s.slice(at);
  }
  const first = rangeOf(seq.items[0])![0];
  const dash = s.slice(lineStart(s, first), first).lastIndexOf("-");
  if (dash < 0) throw new Error(IN_SOURCE);
  return insertLines(s, nextLine(s, contentEnd(s, seq, 0)), lines.map((l, i) => pad(dash) + (i === 0 ? "- " : "  ") + l));
}

/** Item `n` of a list removed, with its line or its comma. */
function removeItem(s: string, seq: YAMLSeq, n: number): string {
  const item = seq.items[n];
  const range = rangeOf(item);
  if (!range) return s;
  const [a, b] = range;
  if (seq.flow) {
    if (seq.items.length === 1) return s.slice(0, a) + s.slice(b);
    if (n < seq.items.length - 1) return s.slice(0, a) + s.slice(rangeOf(seq.items[n + 1])![0]);
    return s.slice(0, rangeOf(seq.items[n - 1])![1]) + s.slice(b);
  }
  return s.slice(0, lineStart(s, a)) + s.slice(nextLine(s, contentEnd(s, item, a)));
}

function viewAt(source: string, i: number): YAMLMap {
  const { top } = openDoc(source);
  const views: unknown = top?.get("views", true);
  const view = isSeq(views) ? views.get(i, true) : undefined;
  if (!isMap(view)) throw new Error("That view is not a map, so edit it in Source");
  return view;
}

export function addView(source: string, name: string, type = "table"): string {
  const { top } = openDoc(source);
  const lines = [`type: ${scalarText(type)}`, `name: ${scalarText(name)}`];
  if (!top) return insertLines(source, source.length, ["views:", `  - ${lines[0]}`, `    ${lines[1]}`]);
  const views: unknown = top.get("views", true);
  if (isSeq(views) && !views.flow) return appendItem(source, views, lines, "");
  if (views === undefined || views === null || (isScalar(views) && views.value === null) || (isSeq(views) && views.flow && !views.items.length)) {
    return putKey(source, top, "views", { lines: [`- ${lines[0]}`, `  ${lines[1]}`] });
  }
  throw new Error(IN_SOURCE);
}

export const renameView = (source: string, i: number, name: string) => putKey(source, viewAt(source, i), "name", { inline: scalarText(name) });

export function setOrder(source: string, i: number, ids: string[]): string {
  const view = viewAt(source, i);
  return ids.length ? putKey(source, view, "order", { inline: flowList(ids) }) : removeKey(source, view, "order");
}

export function setSort(source: string, i: number, sort: SortBy[]): string {
  const view = viewAt(source, i);
  if (!sort.length) return removeKey(source, view, "sort");
  return putKey(source, view, "sort", { lines: sort.flatMap((k) => [`- property: ${scalarText(k.property)}`, `  direction: ${k.dir === "desc" ? "DESC" : "ASC"}`]) });
}

/** The expression text of a simple filter row: `status == "done"`, `year >= 2020`, `file.mtime > date("2024-01-01")`. */
export function filterText(prop: string, op: Cmp, value: string): string {
  const v = value.trim();
  const ref = propRef(prop.trim());
  const lit = ref.k === "file" && ref.name === "mtime" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? `date("${v}")`
    : /^-?\d+(\.\d+)?$/.test(v) || v === "true" || v === "false" ? v
    : JSON.stringify(v);
  return `${prop.trim()} ${op} ${lit}`;
}

/** The `and` list a view's filter is, when it is one: `and:` alone as its only key. */
const andSeq = (filters: unknown): YAMLSeq | null => {
  if (!isMap(filters) || filters.items.length !== 1) return null;
  const [pair] = filters.items;
  return isScalar(pair.key) && pair.key.value === "and" && isSeq(pair.value) ? pair.value : null;
};

export function addFilterRow(source: string, i: number, row: { prop: string; op: Cmp; value: string }): string {
  const view = viewAt(source, i);
  const item = quoted(filterText(row.prop, row.op, row.value));
  const old: unknown = view.get("filters", true);
  const seq = andSeq(old);
  if (seq) return appendItem(source, seq, [item], item);
  if (old === undefined || old === null || (isScalar(old) && old.value === null)) return putKey(source, view, "filters", { lines: ["and:", `  - ${item}`] });
  // A filter that is one string becomes the first item of the list.
  if (isScalar(old) && typeof old.value === "string") {
    const [a, b] = rangeOf(old)!;
    return putKey(source, view, "filters", { lines: ["and:", `  - ${source.slice(a, b)}`, `  - ${item}`] });
  }
  throw new Error(FILTER_SHAPE);
}

/** Remove item `n` of the view's `and` list (the only item of a filter that is one string); the filter goes with its last one. */
export function removeFilterRow(source: string, i: number, n: number): string {
  const view = viewAt(source, i);
  const old: unknown = view.get("filters", true);
  const seq = andSeq(old);
  if (seq) return seq.items.length <= 1 ? removeKey(source, view, "filters") : removeItem(source, seq, n);
  if (isScalar(old) && typeof old.value === "string" && n === 0) return removeKey(source, view, "filters");
  throw new Error(FILTER_SHAPE);
}

/** The simple rows of a view's filter, the ones a person can remove: its top-level strings. `index` is the place in the list. */
export function filterRows(view: BaseView): { index: number; source: string }[] {
  const f = view.filters;
  if (!f) return [];
  if (f.kind === "leaf") return [{ index: 0, source: f.source }];
  if (f.kind !== "and") return [];
  return f.items.flatMap((item, index) => (item.kind === "leaf" ? [{ index, source: item.source }] : []));
}
