// Bases (DOCOS-1H Stage E): a `.base` file is the Obsidian Bases YAML, read here as a saved query over a notebook's pages.
// Only a subset is computed (see docs/notes-studio/docos-1h-obsidian-parity.md, Stage E). Everything else stays in the file
// (edits go through the yaml Document, so comments, key order and unknown keys survive) and is named in the view as not
// supported. An expression the subset does not cover is never guessed: it matches every page, so a result is never narrower
// than Obsidian's, and the view says that it can be wider.
import { Document, isAlias, isMap, isScalar, isSeq, parseDocument, type Pair, type YAMLMap, type YAMLSeq } from "yaml";
import { folderOf } from "../../lib/notebooks";
import { ExprError, compareVal, evalTruth, formulaValue, makeFormulas, parseBasesExpr, propertyValue, shortError, show, staticProblems, type Ast, type Formulas, type Val } from "./basesExpr";
import { builtinName, parseCustom, summaryText } from "./basesSummary";
import { typeOf, typedNumber, typesFor, type PropType, type TypeMap } from "./propertyTypes";
import { MAX_LIMIT, MAX_SORT, MAX_WHERE, compareValues, newSpec, runQuery, type Cond, type Op, type QueryResult, type QueryRow, type QuerySpec } from "./queries";

export const NEW_BASE_TEXT = "views:\n  - type: table\n    name: Table\n";

// ---- the model -------------------------------------------------------------------------------------------------------

export type Lit = { t: "str" | "date"; v: string } | { t: "num"; v: number } | { t: "bool"; v: boolean };
export type Cmp = "==" | "!=" | ">" | "<" | ">=" | "<=";
export type Expr =
  | { k: "tag"; tags: string[] }
  | { k: "folder"; folder: string }
  | { k: "cmp"; prop: string; op: Cmp; lit: Lit }
  /** Any other expression, run by `basesExpr`: `problems` names what it needs that a Base does not have. */
  | { k: "x"; ast: Ast; problems: string[] };
export type FilterNode =
  | { kind: "leaf"; source: string; expr: Expr | null; reason?: string }
  | { kind: "and" | "or" | "not"; items: FilterNode[] };
export interface SortBy { property: string; dir: "asc" | "desc" }
export interface BaseView {
  type: string; name: string; limit: number | null; filters: FilterNode | null; order: string[]; sort: SortBy[]; groupBy: SortBy | null;
  /** Property id to the name of a summary (built in, or one of the base's `summaries`). */
  summaries: Record<string, string>;
}
export interface Base {
  filters: FilterNode | null;
  formulas: Record<string, string>;
  /** Custom summaries: a name and the formula that reads a column's values as `values`. */
  summaries: Record<string, string>;
  /** Property id to display name. */
  names: Record<string, string>;
  views: BaseView[];
}
export type BaseRead = { ok: true; base: Base } | { ok: false; error: string };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const FILE_PROPS = ["name", "basename", "path", "folder", "ext", "mtime", "ctime", "size", "tags"];
/** The file properties a simple comparison sends to the index or compares as text; the rest go through the expression language. */
const FILE_FAST = ["name", "path", "folder", "ext", "mtime"];
/** The file properties a row holds (for columns, sorts and groups); tags are not in a row (inline tags are not indexed). */
const FILE_KNOWN = ["name", "basename", "path", "folder", "ext", "mtime", "ctime", "size"];

export type PropRef = { k: "note"; key: string } | { k: "file"; name: string } | { k: "formula"; name: string };
/** The keys the saved-query index treats as the page's own (title, path, notebook). In a base they are plain frontmatter keys
 *  when written as properties, so they are never sent to the index and are read from the row's properties. */
export const PSEUDO_KEYS = ["title", "path", "notebook"];
const BRACKET = /^(note|file|formula)\[(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')\]$/;
/** What a property id names: a frontmatter property, a file property or a formula. `note["a b"]` names a property whose
 *  name is not a plain word. */
export function propRef(id: string): PropRef {
  const b = BRACKET.exec(id);
  if (b) {
    const name = unescape(b[2] ?? b[3]);
    return b[1] === "file" ? { k: "file", name } : b[1] === "formula" ? { k: "formula", name } : { k: "note", key: name };
  }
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
  if (date) return validDate(date[1] ?? date[2]) ? { t: "date", v: date[1] ?? date[2] } : null;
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

const CMP = /^((?:note|file|formula)\[(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\]|[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)?)\s*(==|!=|>=|<=|>|<)\s*([\s\S]+)$/;
const WHY = "outside the supported subset";

/** The expression a filter string says, or why it is not one the subset computes. A comparison of a property with a literal, and
 *  `file.hasTag` and `file.inFolder`, keep their fast forms (the index answers them); any other expression of the language is
 *  an `x` expression, run over the rows. */
export function parseExpr(source: string, defs?: Formulas["defs"]): { expr: Expr } | { reason: string } {
  const simple = parseSimple(source);
  if ("expr" in simple) return simple;
  try {
    const ast = parseBasesExpr(source);
    return { expr: { k: "x", ast, problems: staticProblems(ast, [], defs) } };
  } catch (e) {
    return { reason: e instanceof ExprError ? e.message : WHY };
  }
}

function parseSimple(source: string): { expr: Expr } | { reason: string } {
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
  const m = CMP.exec(s);
  if (!m) return { reason: WHY };
  const [, prop, op, rest] = m;
  const lit = parseLiteral(rest);
  if (!lit) return { reason: WHY };
  if (!prop.includes("[") && prop.includes(".") && !/^(note|file|formula)\./.test(prop)) return { reason: WHY };
  const ref = propRef(prop);
  if (ref.k === "formula") return { reason: "formulas are not computed" };
  if (ref.k === "file") {
    if (!FILE_PROPS.includes(ref.name)) return { reason: `${prop} is not a file property` };
    if (!FILE_FAST.includes(ref.name)) return { reason: `${prop} is not in the index` };
    if (ref.name === "mtime" && lit.t !== "date") return { reason: "file.mtime is compared with date(\"YYYY-MM-DD\")" };
  }
  return { expr: { k: "cmp", prop, op: op as Cmp, lit } };
}

const leaf = (source: string, defs?: Formulas["defs"]): FilterNode => {
  const r = parseExpr(source, defs);
  return "expr" in r ? { kind: "leaf", source, expr: r.expr } : { kind: "leaf", source, expr: null, reason: r.reason };
};
const MAX_DEPTH = 64;
const lost = (raw: unknown): FilterNode => {
  let source: string;
  try { source = typeof raw === "string" ? raw : JSON.stringify(raw); } catch { source = "(a filter that refers to itself)"; }
  return { kind: "leaf", source, expr: null, reason: WHY };
};

/** A filter: a string, or an object with one of and, or, not holding a list of filters. */
export function parseFilter(raw: unknown, depth = 0, defs?: Formulas["defs"]): FilterNode {
  if (depth > MAX_DEPTH) throw new Error("A filter nests too deeply or refers to itself");
  if (typeof raw === "string") return leaf(raw, defs);
  if (isObject(raw)) {
    const keys = Object.keys(raw);
    const key = keys[0];
    if (keys.length === 1 && (key === "and" || key === "or" || key === "not") && Array.isArray(raw[key])) {
      return { kind: key, items: (raw[key] as unknown[]).map((i) => parseFilter(i, depth + 1, defs)) };
    }
  }
  return lost(raw);
}

const text = (v: unknown) => (typeof v === "string" ? v : undefined);
const dir = (v: unknown): "asc" | "desc" => (typeof v === "string" && v.toLowerCase() === "desc" ? "desc" : "asc");

/** The `name: text` pairs of a map whose values are text; anything else is left out. */
function textMap(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (isObject(raw)) for (const [k, v] of Object.entries(raw)) if (typeof v === "string") out[k] = v;
  return out;
}

function parseView(raw: unknown, n: number, defs: Formulas["defs"]): BaseView {
  const v = isObject(raw) ? raw : {};
  const sortRaw = Array.isArray(v.sort) ? v.sort : [];
  const group = v.groupBy;
  return {
    type: text(v.type) ?? "table",
    name: text(v.name) ?? `View ${n + 1}`,
    limit: typeof v.limit === "number" && Number.isInteger(v.limit) && v.limit > 0 ? v.limit : null,
    filters: v.filters === undefined || v.filters === null ? null : parseFilter(v.filters, 0, defs),
    order: Array.isArray(v.order) ? v.order.filter((o): o is string => typeof o === "string") : [],
    sort: sortRaw.filter(isObject).filter((s) => typeof s.property === "string").map((s) => ({ property: s.property as string, dir: dir(s.direction) })),
    groupBy: typeof group === "string" ? { property: group, dir: "asc" } : isObject(group) && typeof group.property === "string" ? { property: group.property, dir: dir(group.direction) } : null,
    summaries: textMap(v.summaries),
  };
}

/** The base a `.base` text says, or why it cannot be read. */
export function parseBase(source: string): BaseRead {
  const doc = parseDocument(source);
  if (doc.errors.length) return { ok: false, error: `The file is not valid YAML (${doc.errors[0].message.split("\n")[0]})` };
  try {
    return readBase(doc.toJS({ maxAliasCount: 100 }) as unknown);
  } catch (e) {
    return { ok: false, error: `The file cannot be read (${(e instanceof Error ? e.message : String(e)).split("\n")[0]})` };
  }
}

function readBase(raw: unknown): BaseRead {
  if (raw === null || raw === undefined) return { ok: true, base: { filters: null, formulas: {}, summaries: {}, names: {}, views: [] } };
  if (!isObject(raw)) return { ok: false, error: "A base is a map with filters, formulas, properties and views" };
  if (raw.views !== undefined && !Array.isArray(raw.views)) return { ok: false, error: "\"views\" is a list" };
  const formulas: Record<string, string> = {};
  if (isObject(raw.formulas)) for (const [k, v] of Object.entries(raw.formulas)) formulas[k] = typeof v === "string" ? v : JSON.stringify(v);
  const names: Record<string, string> = {};
  if (isObject(raw.properties)) for (const [k, v] of Object.entries(raw.properties)) if (isObject(v) && typeof v.displayName === "string") names[k] = v.displayName;
  // Filters know the formulas, so one that reads `file.tags` through a formula is found to be unavailable.
  const defs = makeFormulas(formulas).defs;
  return {
    ok: true,
    base: {
      filters: raw.filters === undefined || raw.filters === null ? null : parseFilter(raw.filters, 0, defs),
      formulas, names, summaries: textMap(raw.summaries),
      views: ((raw.views as unknown[] | undefined) ?? []).map((v, i) => parseView(v, i, defs)),
    },
  };
}

// ---- evaluating a filter over rows -----------------------------------------------------------------------------------

/** The index's rule (`structured::matches`): numbers compare by value, other text by lower case; a property with several
 *  values holds when any value does; a missing one is "not equal" to anything. */
function holds(values: string[], op: Cmp, want: string, type?: PropType): boolean {
  for (const v of values) {
    const [a, b] = [typedNumber(type, v), typedNumber(type, want)];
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
    case "ctime": return row.ctimeMs === undefined || row.ctimeMs <= 0 ? undefined : String(row.ctimeMs);
    case "size": return row.size === undefined ? undefined : String(row.size);
    case "basename": return base.includes(".") ? base.slice(0, base.lastIndexOf(".")) : base;
    default: return undefined;
  }
}

/** Whether `iso` (YYYY-MM-DD) is a day of the calendar: 2024-02-30 is not. */
export function validDate(iso: string): boolean {
  const [y, m, d] = iso.split("-").map(Number);
  const t = new Date(Date.UTC(2000, 0, 1));
  t.setUTCFullYear(y, m - 1, d);
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}
/** Local midnight of a day; `setFullYear` keeps years 0 to 99 from being read as 1900 to 1999. */
const dayStart = (iso: string) => {
  const [y, m, d] = iso.split("-").map(Number);
  const t = new Date(2000, 0, 1);
  t.setFullYear(y, m - 1, d);
  t.setHours(0, 0, 0, 0);
  return t.getTime();
};
const present = (row: QueryRow, key: string) => { const v = row.props[key]; return v === undefined ? [] : Array.isArray(v) ? v : [v]; };

type Tri = boolean | null;
/** The index matches a folder with SQLite LIKE, which ignores the case of ASCII letters only. */
const asciiLower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

const NO_FORMULAS: Formulas = { defs: {} };
const withTypes = (fx: Formulas | undefined, types: TypeMap | undefined): Formulas => (fx ? (fx.types === types ? fx : { ...fx, types }) : types ? { defs: {}, types } : NO_FORMULAS);

function evalExpr(e: Expr, row: QueryRow, types?: TypeMap, fx?: Formulas): Tri {
  if (e.k === "x") return e.problems.length ? null : evalTruth(e.ast, row, withTypes(fx, types));
  if (e.k === "folder") return !e.folder || asciiLower(row.path).startsWith(`${asciiLower(e.folder)}/`);
  // A tag test reaches this point only when it could not go to the index; it is not guessed.
  if (e.k === "tag") return null;
  const ref = propRef(e.prop);
  if (ref.k === "note") return holds(present(row, ref.key), e.op, wantText(e.lit), typeOf(types, ref.key));
  if (ref.k === "file" && ref.name === "mtime") {
    if (row.mtimeMs === undefined) return null;
    return holds([String(row.mtimeMs)], e.op, String(dayStart((e.lit as { v: string }).v)));
  }
  const v = ref.k === "file" ? fileValue(row, ref.name) : undefined;
  return v === undefined ? null : holds([v], e.op, wantText(e.lit));
}

/** True, false, or null when an unsupported expression decides it. */
export function evalFilter(n: FilterNode, row: QueryRow, types?: TypeMap, fx?: Formulas): Tri {
  if (n.kind === "leaf") return n.expr ? evalExpr(n.expr, row, types, fx) : null;
  const rs = n.items.map((i) => evalFilter(i, row, types, fx));
  if (!rs.length) return true;
  if (n.kind === "and") return rs.includes(false) ? false : rs.includes(null) ? null : true;
  const any = rs.includes(true) ? true : rs.includes(null) ? null : false;
  // `not` holds a list of filters and is true when none of them is.
  return n.kind === "or" ? any : any === null ? null : !any;
}

/** A page stays in unless the filter is certainly false: an unsupported expression widens, never narrows. */
export const keeps = (n: FilterNode | null, row: QueryRow, types?: TypeMap, fx?: Formulas) => n === null || evalFilter(n, row, types, fx) !== false;

function unsupportedLeaves(n: FilterNode | null, out: string[] = []): string[] {
  if (!n) return out;
  if (n.kind === "leaf") {
    if (!n.expr) out.push(`${n.source} (${n.reason ?? WHY})`);
    else if (n.expr.k === "x" && n.expr.problems.length) out.push(`${n.source} (${n.expr.problems.join(", ")})`);
  } else n.items.forEach((i) => unsupportedLeaves(i, out));
  return out;
}

/** A filter with the tests of tags left in it turned into unsupported ones: the index takes one top-level tag only. */
function withoutTags(n: FilterNode): FilterNode {
  if (n.kind !== "leaf") return { kind: n.kind, items: n.items.map(withoutTags) };
  return n.expr?.k === "tag" ? { kind: "leaf", source: n.source, expr: null, reason: "a tag test is applied only as one top-level filter" } : n;
}

// ---- a view as a query -----------------------------------------------------------------------------------------------

export interface BaseColumn { id: string; ref: PropRef; label: string }

/** The name a column goes by in the table: its frontmatter key, but `note["title"]` for a key the saved-query index reads as
 *  the page's own, so that column is drawn from the row's properties. */
export const columnKey = (c: BaseColumn) => (c.ref.k !== "note" ? c.id : PSEUDO_KEYS.includes(c.ref.key) ? `note[${JSON.stringify(c.ref.key)}]` : c.ref.key);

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
  /** `table`, `cards` or `list`; false for a view type the app does not draw. */
  display: "table" | "cards" | "list" | false;
  columns: BaseColumn[];
  sort: SortBy[];
  groupBy: SortBy | null;
  limit: number;
  /** The base's formulas as written, read by `makeFormulas` once the property types are known. */
  formulas: Record<string, string>;
  /** The view's summaries (property id to summary name) and the base's custom summary formulas. */
  summaries: Record<string, string>;
  customSummaries: Record<string, string>;
}

const conjuncts = (n: FilterNode | null): FilterNode[] => (!n ? [] : n.kind === "and" ? n.items.flatMap(conjuncts) : [n]);

/** `view` of `base` as a query over the notebook `notebook`. The base's own filters and the view's both apply. */
export function compileView(base: Base, viewIndex: number, notebook: string): Compiled {
  const view = base.views[viewIndex];
  const spec = newSpec();
  spec.from.notebooks = [notebook];
  const unsupported: string[] = [];
  let wider = false;
  const display = view.type === "table" ? "table" : view.type === "cards" ? "cards" : view.type === "list" ? "list" : false;
  if (!display) unsupported.push(`View "${view.name}" is of type ${view.type}, which is not supported`);

  // Filters: the top-level tests the index can answer go to it; the rest is evaluated over the rows it returns. A property
  // named like one of the saved query's own keys (title, path, notebook) is a frontmatter key here, so it is not pushed.
  const rest: FilterNode[] = [];
  for (const c of [...conjuncts(base.filters), ...conjuncts(view.filters)]) {
    const e = c.kind === "leaf" ? c.expr : null;
    const ref = e?.k === "cmp" ? propRef(e.prop) : null;
    if (e?.k === "tag" && e.tags.length === 1 && !spec.from.tag) spec.from.tag = e.tags[0];
    else if (e?.k === "folder" && e.folder && spec.from.folder === null) spec.from.folder = e.folder;
    else if (e?.k === "cmp" && ref?.k === "note" && !PSEUDO_KEYS.includes(ref.key) && spec.where.length < MAX_WHERE) {
      const cond: Cond = { prop: ref.key, op: OP_OF[e.op], value: wantText(e.lit) };
      spec.where.push(cond);
    } else rest.push(withoutTags(c));
  }
  const residual: FilterNode | null = rest.length ? { kind: "and", items: rest } : null;
  const dropped = unsupportedLeaves(residual);
  for (const d of dropped) unsupported.push(`Filter not applied: ${d}`);
  if (dropped.length) wider = true;
  // Only a test that can be false for some page needs the rows: one that is unknown for every page keeps them all.
  const needed = rest.filter(canBeFalse);
  const clientFilter: FilterNode | null = needed.length ? { kind: "and", items: needed } : null;

  // Sort and grouping: a key that is a formula or a file property the index lacks is not applied.
  const sortable = (p: string) => { const r = propRef(p); return r.k === "note" || (r.k === "file" && FILE_KNOWN.includes(r.name)) || (r.k === "formula" && Object.prototype.hasOwnProperty.call(base.formulas, r.name)); };
  const sort = view.sort.filter((s) => { if (sortable(s.property)) return true; unsupported.push(`Sort by ${s.property} is not applied`); return false; });
  let groupBy = view.groupBy;
  if (groupBy && !sortable(groupBy.property)) { unsupported.push(`Grouping by ${groupBy.property} is not applied`); groupBy = null; }

  // Columns: `order`, or, with none, the properties the base's filters, the sort and the grouping ask about, so that display
  // names and file properties are resolved the same way.
  const asked = view.order.length ? view.order : [...new Set([...filterProps(base.filters), ...filterProps(view.filters), ...sort.map((s) => s.property), ...(groupBy ? [groupBy.property] : [])])];
  const columns: BaseColumn[] = asked.map((id) => {
    const ref = propRef(id);
    const norm = ref.k === "note" ? ref.key : id;
    // The display name from `properties:`, else the formula's name or the property's key (a file property keeps its id).
    return { id, ref, label: base.names[id] ?? base.names[norm] ?? (ref.k === "formula" ? ref.name : norm) };
  });
  for (const c of columns) {
    if (c.ref.k === "formula" && !Object.prototype.hasOwnProperty.call(base.formulas, c.ref.name)) unsupported.push(`Column ${c.id} names a formula that the base does not define`);
    else if (c.ref.k === "file" && !FILE_KNOWN.includes(c.ref.name)) unsupported.push(`Column ${c.id} is empty: the index does not have it`);
  }
  // A formula that cannot be read is shown as an error in its cells; it is also named here with its reason.
  for (const [name, def] of Object.entries(makeFormulas(base.formulas).defs)) if ("error" in def) unsupported.push(`Formula ${name} has an error (${def.error})`);
  const customs = parseCustom(base.summaries);
  for (const [prop, name] of Object.entries(view.summaries)) {
    if (!builtinName(name) && !Object.prototype.hasOwnProperty.call(customs, name)) unsupported.push(`Summary ${name} of ${prop} is not known`);
    else if (typeof customs[name] === "string") unsupported.push(`Summary ${name} has an error (${customs[name]})`);
  }

  const index = sort.every((s) => { const r = propRef(s.property); return r.k === "note" && !PSEUDO_KEYS.includes(r.key); }) && sort.length <= MAX_SORT;
  spec.sort = index ? sort.map((s) => ({ prop: (propRef(s.property) as { key: string }).key, dir: s.dir })) : [];

  let limit = view.limit ?? MAX_LIMIT;
  if (limit > MAX_LIMIT) { unsupported.push(`The limit of ${limit} rows is capped at ${MAX_LIMIT}`); limit = MAX_LIMIT; }
  spec.limit = limit;
  spec.columns = columns.map(columnKey);
  return { spec, clientFilter, unsupported, wider, type: view.type, name: view.name, display, columns, sort, groupBy, limit, formulas: base.formulas, summaries: view.summaries, customSummaries: base.summaries };
}

/** Whether a test can be false for some page (it can be true for some page): a test that is unknown can be neither. */
const decides = (n: FilterNode & { kind: "leaf" }) => n.expr !== null && !(n.expr.k === "x" && n.expr.problems.length > 0);
function canBeFalse(n: FilterNode): boolean {
  if (n.kind === "leaf") return decides(n);
  if (n.kind === "and") return n.items.some(canBeFalse);
  if (n.kind === "or") return n.items.length > 0 && n.items.every(canBeFalse);
  return n.items.some(canBeTrue);
}
function canBeTrue(n: FilterNode): boolean {
  if (n.kind === "leaf") return decides(n);
  if (n.kind === "and") return n.items.every(canBeTrue);
  if (n.kind === "or") return n.items.some(canBeTrue);
  return n.items.every(canBeFalse);
}

/** The properties the comparisons of a filter ask about, in order. */
function filterProps(n: FilterNode | null, out: string[] = []): string[] {
  if (!n) return out;
  if (n.kind === "leaf") { if (n.expr?.k === "cmp") out.push(n.expr.prop); } else n.items.forEach((i) => filterProps(i, out));
  return out;
}

// ---- running a compiled view -----------------------------------------------------------------------------------------

/** A property of a row as text to sort and group by: the first value of a frontmatter property, or a file property. */
export function sortValue(row: QueryRow, id: string): string | undefined {
  const r = propRef(id);
  if (r.k === "note") { const v = row.props[r.key]; return Array.isArray(v) ? v[0] : v; }
  return r.k === "file" ? fileValue(row, r.name) : undefined;
}

/** The value of formula `name` of a row, or null when it has none or fails; `fx` holds the formulas. */
function formulaOrNull(row: QueryRow, name: string, fx?: Formulas): Val {
  if (!fx) return null;
  try { return formulaValue(row, name, fx); } catch (e) { if (e instanceof ExprError) return null; throw e; }
}

/** What a cell shows for a property of a row; the modified and created times are a date and time. A formula that fails shows a
 *  short error. */
export function cellText(row: QueryRow, id: string, fx?: Formulas): string {
  const r = propRef(id);
  if (r.k === "formula") {
    if (!fx) return "";
    try { return show(formulaValue(row, r.name, fx)); } catch (e) { if (e instanceof ExprError) return shortError(e); throw e; }
  }
  if (r.k === "file" && (r.name === "mtime" || r.name === "ctime")) {
    const ms = r.name === "mtime" ? row.mtimeMs : row.ctimeMs;
    if (ms === undefined || ms <= 0) return "";
    const d = new Date(ms);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  if (r.k === "note") { const v = row.props[r.key]; return Array.isArray(v) ? v.join(", ") : v ?? ""; }
  return r.k === "file" ? fileValue(row, r.name) ?? "" : "";
}

/** The type of the frontmatter property a sort or filter names; a file property has none. */
const sortType = (id: string, types?: TypeMap) => { const r = propRef(id); return r.k === "note" ? typeOf(types, r.key) : undefined; };

/** `rows` sorted by the keys, last key first and each pass stable, a row without the value last. A property's type decides how its values compare. */
export function sortBase(rows: QueryRow[], sort: SortBy[], types?: TypeMap, fx?: Formulas): QueryRow[] {
  let out = rows;
  for (const s of [...sort].reverse()) {
    const ref = propRef(s.property);
    if (ref.k === "formula") {
      // A formula sorts by what it computes (a number as a number, a date as a date); a row with no value or an error is last.
      const vals = out.map((r) => ({ r, v: formulaOrNull(r, ref.name, fx) }));
      const have = vals.filter((x) => x.v !== null).sort((a, b) => (s.dir === "desc" ? -1 : 1) * compareVal(a.v, b.v));
      out = [...have, ...vals.filter((x) => x.v === null)].map((x) => x.r);
      continue;
    }
    const have = out.filter((r) => sortValue(r, s.property) !== undefined);
    const none = out.filter((r) => sortValue(r, s.property) === undefined);
    have.sort((a, b) => (s.dir === "desc" ? -1 : 1) * compareValues(sortValue(a, s.property)!, sortValue(b, s.property)!, sortType(s.property, types)));
    out = [...have, ...none];
  }
  return out;
}

export interface BaseResult extends QueryResult {
  /** The index returned its cap of rows and a filter or sort was applied here, so pages past the cap were not looked at. */
  incomplete: boolean;
}

/** Run the view. The index answers it whole when it can; otherwise it returns up to 1,000 pages, and the filter, the sort and
 *  the limit are applied here (the cap on rows is then the cap on what the filter sees). */
export async function runBase(c: Compiled): Promise<BaseResult> {
  const clientWork = c.clientFilter !== null || (c.sort.length > 0 && c.spec.sort.length === 0);
  const types = await typesFor(c.spec.from.notebooks);
  if (!clientWork) return { ...(await runQuery(c.spec, types)), types, incomplete: false };
  const fx = makeFormulas(c.formulas, types);
  const got = await runQuery({ ...c.spec, sort: [], limit: MAX_LIMIT }, types);
  const rows = sortBase(got.rows.filter((r) => keeps(c.clientFilter, r, types, fx)), c.sort, types, fx).slice(0, c.limit);
  return { rows, problems: got.problems, types, incomplete: got.rows.length >= MAX_LIMIT };
}

/** The values a property of a row holds, as the group key: a list by its items (so it differs from one text with commas), a
 *  modified time by its exact value; none when the row has no value. */
function groupKey(row: QueryRow, id: string, fx?: Formulas): string[] | undefined {
  const r = propRef(id);
  if (r.k === "formula") { const f = formulaOrNull(row, r.name, fx); return f === null ? undefined : Array.isArray(f) ? (f.length ? f.map(show) : undefined) : [show(f)]; }
  const v = r.k === "note" ? row.props[r.key] : r.k === "file" ? fileValue(row, r.name) : undefined;
  const list = Array.isArray(v) ? v : v === undefined ? [] : [v];
  return list.length ? list : undefined;
}

/** `rows` in groups by a property, the groups ordered by its value, those without a value last; rows keep their order. */
export function groupRows(rows: QueryRow[], by: SortBy, fx?: Formulas): { name: string; key: string; rows: QueryRow[] }[] {
  const groups = new Map<string, { name: string; first: string | undefined; rows: QueryRow[] }>();
  for (const r of rows) {
    const values = groupKey(r, by.property, fx);
    const key = values ? JSON.stringify(values) : "";
    const g = groups.get(key) ?? { name: values ? cellText(r, by.property, fx) : "", first: values?.[0], rows: [] };
    g.rows.push(r);
    groups.set(key, g);
  }
  const keys = [...groups.keys()].filter((k) => k !== "").sort((a, b) => (by.dir === "desc" ? -1 : 1) * (compareValues(groups.get(a)!.first!, groups.get(b)!.first!) || (a < b ? -1 : a > b ? 1 : 0)));
  if (groups.has("")) keys.push("");
  return keys.map((key) => ({ name: groups.get(key)!.name, key, rows: groups.get(key)!.rows }));
}

// ---- summaries -------------------------------------------------------------------------------------------------------

const refName = (r: PropRef) => `${r.k}:${r.k === "note" ? r.key : r.name}`;

/** The typed value of a column for a row (null when it has none or a formula fails). */
function columnValue(row: QueryRow, col: BaseColumn, fx: Formulas): Val {
  const r = col.ref;
  return r.k === "formula" ? formulaOrNull(row, r.name, fx) : propertyValue(row, r.k, r.k === "note" ? r.key : r.name, fx);
}

/** The footer of a table: for each column the view gives a summary, its text over `rows`, by the column's key (`columnKey`). A
 *  summary of a property that is not a column is not drawn. */
export function summaryRow(c: Compiled, rows: QueryRow[], fx: Formulas): Record<string, string> {
  const out: Record<string, string> = {};
  const wanted = new Map(Object.entries(c.summaries).map(([id, name]) => [refName(propRef(id)), name]));
  if (!wanted.size) return out;
  const customs = parseCustom(c.customSummaries);
  for (const col of c.columns) {
    const name = wanted.get(refName(col.ref));
    if (name === undefined) continue;
    const text = summaryText(name, rows.map((r) => columnValue(r, col, fx)), customs, fx);
    // The footer names the summary with its value ("Average 4").
    if (text !== null) out[columnKey(col)] = `${builtinName(name) ?? name} ${text}`.trim();
  }
  return out;
}

// ---- edits -----------------------------------------------------------------------------------------------------------
// The yaml Document says where each node is; an edit then changes only the bytes of the node it is about and copies every
// other byte of the file, so comments, spacing, quoting, flow lists, key order and keys the app does not know stay as written.
// Writing the Document out again would restyle all of them.
// Token surgery is not trusted blindly: an edit that would replace or remove a node holding comments, anchors or aliases, a key
// the app does not know in a sort entry, or explicit `? key` syntax is refused with a reason (the text is left as it was), and
// every edit is read back: the new text must parse, convert and say what the edit meant, with the rest of the base unchanged.

const FILTER_SHAPE = "This view's filter uses or, not or another shape, so edit it in Source";
const refuse = (why: string) => new Error(`${why}, so edit it in Source`);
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
/** A scalar for a block context (a line of a map or list): the yaml package's own quoting. */
const scalarText = (v: string) => new Document(v.replace(/\r?\n/g, " ")).toString({ lineWidth: 0 }).trimEnd();
/** A scalar for a flow context (between brackets or braces): a plain word, else double quoted, since `[`, `]`, `,` and `:`
 *  end or split a plain scalar there. */
const flowText = (v: string) => (/^[A-Za-z_][\w.-]*$/.test(v) && !/^(true|false|null|yes|no|on|off|y|n)$/i.test(v) ? v : JSON.stringify(v.replace(/\r?\n/g, " ")));
const quoted = (v: string) => `'${v.replace(/'/g, "''")}'`;
const flowList = (items: string[]) => `[${items.map(flowText).join(", ")}]`;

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
  if (doc.contents.flow) throw refuse("The file is written as one map in braces");
  return { top: doc.contents };
}

// What an edit may not touch.
function hasAnchor(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  if (isAlias(node) || (node as { anchor?: string }).anchor) return true;
  if (isMap(node)) return node.items.some((p) => hasAnchor(p.key) || hasAnchor(p.value));
  if (isSeq(node)) return node.items.some(hasAnchor);
  return false;
}
function hasComment(node: unknown, self: boolean): boolean {
  if (!node || typeof node !== "object") return false;
  const n = node as { comment?: string | null; commentBefore?: string | null };
  if (self && (n.comment || n.commentBefore)) return true;
  if (isMap(node)) return node.items.some((p) => hasComment(p.key, true) || hasComment(p.value, true));
  if (isSeq(node)) return node.items.some((i) => hasComment(i, true));
  return false;
}
/** A map the controls may add to or change a key of: not anchored, with no `? key` entries. */
function guardMap(s: string, map: YAMLMap) {
  if ((map as { anchor?: string }).anchor) throw refuse("This part of the file has an anchor (&name) that other parts may refer to");
  for (const p of map.items) {
    const at = rangeOf(p.key)?.[0];
    if (at !== undefined && s.slice(lineStart(s, at), at).includes("?")) throw refuse("This part of the file uses explicit keys (? key)");
  }
}
/** The value of `pair` about to be replaced or removed: no anchor or alias inside it, and no comment that would be lost. */
function guardNode(pair: Pair, whole: boolean) {
  const v = pair.value;
  if (hasAnchor(v) || hasAnchor(pair.key)) throw refuse("This part of the file has an anchor (&name) or an alias (*name)");
  const block = (isMap(v) || isSeq(v)) && !v.flow;
  if (hasComment(pair.key, true) || hasComment(v, whole || block)) throw refuse("This part of the file has comments the controls would lose");
}

const pairOf = (map: YAMLMap, key: string) => map.items.find((p) => isScalar(p.key) && p.key.value === key);
const pairEnd = (s: string, pair: Pair) => contentEnd(s, pair.value, rangeOf(pair.key)![1]);

type Put = { inline: string } | { lines: string[] };

/** The key of a map set to a value on its line, or to the lines under it; added after the last key when it is not there. A flow
 *  map (`{ type: table }`) takes inline values only. `whole` refuses a comment anywhere on the replaced value. */
function putKey(s: string, map: YAMLMap, key: string, v: Put, whole = false): string {
  guardMap(s, map);
  if (!map.items.length && !map.flow) throw refuse("That part of the file is empty");
  const pair = pairOf(map, key);
  if (map.flow && !("inline" in v)) throw refuse("This view is written in braces");
  const col = (r: [number, number]) => r[0] - lineStart(s, r[0]);
  if (!pair) {
    if (map.flow) {
      const close = rangeOf(map)![1] - 1;
      if (!map.items.length) return s.slice(0, close) + `${key}: ${(v as { inline: string }).inline}` + s.slice(close);
      const at = pairEnd(s, map.items[map.items.length - 1]);
      return s.slice(0, at) + `, ${key}: ${(v as { inline: string }).inline}` + s.slice(at);
    }
    const c = col(rangeOf(map.items[0].key)!);
    const at = nextLine(s, pairEnd(s, map.items[map.items.length - 1]));
    return insertLines(s, at, "inline" in v ? [`${pad(c)}${key}: ${v.inline}`] : [`${pad(c)}${key}:`, ...v.lines.map((l) => pad(c + 2) + l)]);
  }
  guardNode(pair, whole);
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
  guardMap(s, map);
  if (map.flow) throw refuse("This view is written in braces");
  guardNode(pair, true);
  const at = rangeOf(pair.key)![0];
  const start = lineStart(s, at);
  if (s.slice(start, at).trim()) throw refuse("This key shares its line with a list dash");
  return s.slice(0, start) + s.slice(nextLine(s, pairEnd(s, pair)));
}

/** An item added to the end of a list: in the brackets of a flow list, or as lines after the last item of a block list. */
function appendItem(s: string, seq: YAMLSeq, lines: string[], inline: string): string {
  if ((seq as { anchor?: string }).anchor) throw refuse("This list has an anchor (&name) that other parts may refer to");
  if (seq.flow) {
    const close = rangeOf(seq)![1] - 1;
    if (!seq.items.length) return s.slice(0, close) + inline + s.slice(close);
    const at = rangeOf(seq.items[seq.items.length - 1])![1];
    return s.slice(0, at) + ", " + inline + s.slice(at);
  }
  const first = rangeOf(seq.items[0])![0];
  const dash = s.slice(lineStart(s, first), first).lastIndexOf("-");
  if (dash < 0) throw refuse("This list has its dash on a line of its own");
  return insertLines(s, nextLine(s, contentEnd(s, seq, 0)), lines.map((l, i) => pad(dash) + (i === 0 ? "- " : "  ") + l));
}

/** Item `n` of a list removed, with its line or its comma. */
function removeItem(s: string, seq: YAMLSeq, n: number): string {
  const item = seq.items[n];
  const range = rangeOf(item);
  if (!range) return s;
  if ((seq as { anchor?: string }).anchor || hasAnchor(item)) throw refuse("This list has an anchor (&name) or an alias (*name)");
  if (hasComment(item, true)) throw refuse("This item has a comment the controls would lose");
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
  if (!isMap(view)) throw refuse("That view is not a map");
  return view;
}

/** `next` when it reads back as the edit meant: it parses and converts, `check` finds what was changed, and the rest of the base
 *  (every other view, the filters, formulas and names) is as it was. `check` returns a reason when the edit did not take. */
function verified(before: string, next: string, edited: number | null, check: (b: Base) => string | null, ignore: "formulas" | null = null): string {
  const after = parseBase(next);
  if (!after.ok) throw new Error(`The edit would make the file invalid (${after.error}), so nothing was changed`);
  const why = check(after.base);
  if (why) throw new Error(`The edit would not read back as intended (${why}), so nothing was changed`);
  const was = parseBase(before);
  if (was.ok) {
    const n = was.base.views.length;
    const rest = (x: Base) => JSON.stringify([x.filters, ignore === "formulas" ? null : x.formulas, x.summaries, x.names, edited === null ? x.views.slice(0, n) : x.views.filter((_, j) => j !== edited)]);
    if (rest(after.base) !== rest(was.base)) throw new Error("The edit would change more than it was meant to, so nothing was changed");
  }
  return next;
}

export function addView(source: string, name: string, type = "table"): string {
  const { top } = openDoc(source);
  const lines = [`type: ${scalarText(type)}`, `name: ${scalarText(name)}`];
  const was = parseBase(source);
  const count = was.ok ? was.base.views.length : 0;
  const check = (b: Base) => (b.views.length === count + 1 && b.views[count].name === name && b.views[count].type === type ? null : "the new view is not there");
  if (!top) return verified(source, insertLines(source, source.length, ["views:", `  - ${lines[0]}`, `    ${lines[1]}`]), null, check);
  guardMap(source, top);
  const views: unknown = top.get("views", true);
  if (isSeq(views)) {
    if (!views.items.length && views.flow) return verified(source, putKey(source, top, "views", { lines: [`- ${lines[0]}`, `  ${lines[1]}`] }, true), null, check);
    return verified(source, appendItem(source, views, lines, `{ type: ${flowText(type)}, name: ${flowText(name)} }`), null, check);
  }
  if (views === undefined || views === null || (isScalar(views) && views.value === null)) {
    return verified(source, putKey(source, top, "views", { lines: [`- ${lines[0]}`, `  ${lines[1]}`] }, true), null, check);
  }
  throw refuse("The views are not a list");
}

export function renameView(source: string, i: number, name: string): string {
  const view = viewAt(source, i);
  const next = putKey(source, view, "name", { inline: view.flow ? flowText(name) : scalarText(name) });
  return verified(source, next, i, (b) => (b.views[i]?.name === name ? null : "the name is different"));
}

export function setOrder(source: string, i: number, ids: string[]): string {
  const view = viewAt(source, i);
  const old = pairOf(view, "order")?.value;
  if (isSeq(old) && old.items.some((x) => !isScalar(x))) throw refuse("This view's columns are not all plain names");
  const next = ids.length ? putKey(source, view, "order", { inline: flowList(ids) }) : removeKey(source, view, "order");
  return verified(source, next, i, (b) => (JSON.stringify(b.views[i]?.order) === JSON.stringify(ids) ? null : "the columns are different"));
}

export function setSort(source: string, i: number, sort: SortBy[]): string {
  const view = viewAt(source, i);
  const old = pairOf(view, "sort")?.value;
  // A sort entry may hold keys the app does not keep, so the list is only rebuilt when every entry is just a property and a direction.
  if (old !== undefined && old !== null && !(isScalar(old) && old.value === null)) {
    const plain = isSeq(old) && old.items.every((e) => isMap(e) && e.items.every((p) => isScalar(p.key) && (p.key.value === "property" || p.key.value === "direction")));
    if (!plain) throw refuse("This view's sort has entries with fields the controls do not keep");
  }
  const next = !sort.length ? removeKey(source, view, "sort")
    : putKey(source, view, "sort", { lines: sort.flatMap((k) => [`- property: ${scalarText(k.property)}`, `  direction: ${k.dir === "desc" ? "DESC" : "ASC"}`]) });
  return verified(source, next, i, (b) => (JSON.stringify(b.views[i]?.sort) === JSON.stringify(sort) ? null : "the sort is different"));
}

const WORDS = /^(true|false|null|yes|no|on|off|y|n)$/i;

/** Formula `name` set to `expression` in the base's `formulas`, added when it is not there. Nothing else in the file changes. */
export function setFormula(source: string, name: string, expression: string): string {
  const key = name.trim();
  const text = expression.trim();
  if (!/^[A-Za-z_][\w-]*$/.test(key) || WORDS.test(key)) throw new Error(`"${key}" cannot be a formula name: use letters, digits, _ and -`);
  try { parseBasesExpr(text); } catch (e) { throw new Error(`The formula is not valid (${e instanceof Error ? e.message : String(e)})`); }
  const { top } = openDoc(source);
  const check = (b: Base) => (b.formulas[key] === text ? null : "the formula is different");
  if (!top) return verified(source, insertLines(source, source.length, ["formulas:", `  ${key}: ${quoted(text)}`]), null, check, "formulas");
  const old: unknown = top.get("formulas", true);
  if (isMap(old) && old.items.length) return verified(source, putKey(source, old, key, { inline: quoted(text) }), null, check, "formulas");
  if (old === undefined || old === null || isMap(old) || (isScalar(old) && old.value === null)) {
    return verified(source, putKey(source, top, "formulas", { lines: [`${key}: ${quoted(text)}`] }, true), null, check, "formulas");
  }
  throw refuse("The formulas are not a map");
}

/** Formula `name` removed from the base's `formulas` (the key goes with its last formula). */
export function removeFormula(source: string, name: string): string {
  const { top } = openDoc(source);
  const old: unknown = top?.get("formulas", true);
  if (!top || !isMap(old) || !pairOf(old, name)) return source;
  const next = old.items.length === 1 ? removeKey(source, top, "formulas") : removeKey(source, old, name);
  return verified(source, next, null, (b) => (name in b.formulas ? "the formula is still there" : null), "formulas");
}

/** The view's `summaries` set to `summaries` (property id to summary name); the key goes when the map is empty. */
export function setSummaries(source: string, i: number, summaries: Record<string, string>): string {
  const view = viewAt(source, i);
  const old = pairOf(view, "summaries")?.value;
  if (old !== undefined && old !== null && !(isScalar(old) && old.value === null) && !(isMap(old) && old.items.every((p) => isScalar(p.key) && isScalar(p.value)))) {
    throw refuse("This view's summaries are not a plain list of properties and names");
  }
  const entries = Object.entries(summaries);
  const next = !entries.length ? removeKey(source, view, "summaries") : putKey(source, view, "summaries", { lines: entries.map(([k, v]) => `${scalarText(k)}: ${scalarText(v)}`) });
  return verified(source, next, i, (b) => (JSON.stringify(b.views[i]?.summaries) === JSON.stringify(summaries) ? null : "the summaries are different"));
}

/** The id a person's text names: a plain word, a `note.`, `file.` or `formula.` property, or `note["..."]`; any other text is the
 *  name of a frontmatter property that is not a plain word, so it is written in brackets. */
export function idOf(text: string): string {
  const t = text.trim();
  return /^(?:(?:note|file|formula)\.)?[A-Za-z_][\w-]*$/.test(t) || BRACKET.test(t) ? t : `note[${JSON.stringify(t)}]`;
}

/** The expression text of a simple filter row: `status == "done"`, `year >= 2020`, `file.mtime > date("2024-01-01")`. */
export function filterText(prop: string, op: Cmp, value: string): string {
  const v = value.trim();
  const id = idOf(prop);
  const ref = propRef(id);
  const dated = ref.k === "file" && ref.name === "mtime" && /^\d{4}-\d{2}-\d{2}$/.test(v);
  if (dated && !validDate(v)) throw new Error(`${v} is not a day of the calendar`);
  const lit = dated ? `date("${v}")`
    : /^-?\d+(\.\d+)?$/.test(v) || v === "true" || v === "false" ? v
    : JSON.stringify(v);
  return `${id} ${op} ${lit}`;
}

/** The `and` list a view's filter is, when it is one: `and:` alone as its only key. */
const andSeq = (filters: unknown): YAMLSeq | null => {
  if (!isMap(filters) || filters.items.length !== 1) return null;
  if ((filters as { anchor?: string }).anchor) throw refuse("This filter has an anchor (&name) that other parts may refer to");
  const [pair] = filters.items;
  return isScalar(pair.key) && pair.key.value === "and" && isSeq(pair.value) ? pair.value : null;
};

const rowsOf = (b: Base, i: number) => filterRows(b.views[i]).map((r) => r.source.trim());

export function addFilterRow(source: string, i: number, row: { prop: string; op: Cmp; value: string }): string {
  const view = viewAt(source, i);
  const text = filterText(row.prop, row.op, row.value);
  const item = quoted(text);
  const was = parseBase(source);
  const before = was.ok ? rowsOf(was.base, i) : [];
  const check = (b: Base) => (JSON.stringify(rowsOf(b, i)) === JSON.stringify([...before, text]) ? null : "the filter rows are different");
  const old: unknown = view.get("filters", true);
  const seq = andSeq(old);
  if (seq) return verified(source, appendItem(source, seq, [item], item), i, check);
  if (old === undefined || old === null || (isScalar(old) && old.value === null)) return verified(source, putKey(source, view, "filters", { lines: ["and:", `  - ${item}`] }, true), i, check);
  // A filter that is one string becomes the first item of the list.
  if (isScalar(old) && typeof old.value === "string") {
    const [a, b] = rangeOf(old)!;
    const plain = old.type === "PLAIN" || old.type === "QUOTE_SINGLE" || old.type === "QUOTE_DOUBLE";
    const first = plain && !source.slice(a, b).includes("\n") ? source.slice(a, b) : quoted(old.value.trim());
    return verified(source, putKey(source, view, "filters", { lines: ["and:", `  - ${first}`, `  - ${item}`] }, true), i, check);
  }
  throw new Error(FILTER_SHAPE);
}

/** Remove item `n` of the view's `and` list (the only item of a filter that is one string); the filter goes with its last one. */
export function removeFilterRow(source: string, i: number, n: number): string {
  const view = viewAt(source, i);
  const was = parseBase(source);
  const before = was.ok ? rowsOf(was.base, i) : [];
  const check = (b: Base) => (JSON.stringify(rowsOf(b, i)) === JSON.stringify(before.filter((_, j) => j !== n)) ? null : "the filter rows are different");
  const old: unknown = view.get("filters", true);
  const seq = andSeq(old);
  if (seq) return verified(source, seq.items.length <= 1 ? removeKey(source, view, "filters") : removeItem(source, seq, n), i, check);
  if (isScalar(old) && typeof old.value === "string" && n === 0) return verified(source, removeKey(source, view, "filters"), i, check);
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
