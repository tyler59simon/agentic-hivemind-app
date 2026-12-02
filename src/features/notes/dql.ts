// Dataview queries, the part without JavaScript (OBS-2 stage A): the text of a `dataview` fence read as `LIST` or `TASK` with
// `FROM`, `WHERE`, `SORT` and `LIMIT`, and run over the pages and tasks the index returns (`index_dql`). The grammar and the rules
// of null, text, number and date values follow Dataview's DQL, as far as the design in docs/notes-studio/obs-2-obsidian-workflows.md
// says. A query that uses anything else (TABLE, GROUP BY, FLATTEN, an unknown function) is refused with a plain message and
// draws nothing, so it is never answered with something narrower than it asked.
import { invoke } from "@tauri-apps/api/core";
import { fieldName, lineFields } from "./inlineFields";
import { displayText } from "./tasks";

// ---- values ----------------------------------------------------------------------------------------------------------

export interface DateVal { t: "date"; ms: number }
export interface LinkVal { t: "link"; path: string; display: string | null }
export interface ObjVal { t: "obj"; fields: Record<string, Val> }
export type Val = null | boolean | number | string | DateVal | LinkVal | ObjVal | Val[];

const isDate = (v: Val): v is DateVal => typeof v === "object" && v !== null && !Array.isArray(v) && (v as { t?: string }).t === "date";
const isLink = (v: Val): v is LinkVal => typeof v === "object" && v !== null && !Array.isArray(v) && (v as { t?: string }).t === "link";
const isObj = (v: Val): v is ObjVal => typeof v === "object" && v !== null && !Array.isArray(v) && (v as { t?: string }).t === "obj";

const two = (n: number) => String(n).padStart(2, "0");
const dateOf = (y: number, m: number, d: number, h = 0, min = 0): DateVal | null => {
  const date = new Date(y, m - 1, d, h, min);
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d ? { t: "date", ms: date.getTime() } : null;
};

/** The value a field's text stands for: `true` or `false`, a number, a `YYYY-MM-DD` date (with an optional `THH:mm`), a `[[link]]`, or the text. */
export function parseValue(text: string): Val {
  const t = text.trim();
  if (t === "true") return true;
  if (t === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(t) && Number.isFinite(Number(t))) return Number(t);
  const d = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/.exec(t);
  if (d) {
    const date = dateOf(Number(d[1]), Number(d[2]), Number(d[3]), Number(d[4] ?? 0), Number(d[5] ?? 0));
    if (date) return date;
  }
  const l = /^\[\[([^\]|]+)(?:\|([^\]]*))?\]\]$/.exec(t);
  if (l) return { t: "link", path: l[1].split("#")[0].trim(), display: l[2]?.trim() || null };
  return text.trim();
}

/** A value as the text a block shows. */
export function show(v: Val): string {
  if (v === null) return "";
  if (typeof v === "boolean" || typeof v === "number" || typeof v === "string") return String(v);
  if (Array.isArray(v)) return v.map(show).join(", ");
  if (isDate(v)) {
    const d = new Date(v.ms);
    const day = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
    return d.getHours() || d.getMinutes() ? `${day} ${two(d.getHours())}:${two(d.getMinutes())}` : day;
  }
  if (isLink(v)) return v.display ?? (v.path.split("/").pop() ?? v.path).replace(/\.(md|markdown)$/i, "");
  return "";
}

/** Dataview's truth: null, false, 0, "" and an empty list are false. */
export const truthy = (v: Val): boolean => v !== null && v !== false && v !== 0 && v !== "" && !(Array.isArray(v) && v.length === 0);

function eq(a: Val, b: Val): boolean {
  if (a === null || b === null) return a === b;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => eq(x, b[i]));
  if (isDate(a) || isDate(b)) return isDate(a) && isDate(b) && a.ms === b.ms;
  if (isLink(a) || isLink(b)) return isLink(a) && isLink(b) && a.path.toLowerCase() === b.path.toLowerCase();
  if (isObj(a) || isObj(b)) return a === b;
  return a === b;
}

/** Order of two values of one kind; null when they cannot be compared (a comparison on them is false). */
function compare(a: Val, b: Val): number | null {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  if (isDate(a) && isDate(b)) return a.ms - b.ms;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  if (isLink(a) && isLink(b)) return compare(a.path.toLowerCase(), b.path.toLowerCase());
  return null;
}

const RANK = (v: Val) => (typeof v === "boolean" ? 0 : typeof v === "number" ? 1 : typeof v === "string" ? 2 : isDate(v) ? 3 : isLink(v) ? 4 : 5);

/** Sort order: a null last; kinds apart by kind; like kinds by value, text without regard to case. */
function order(a: Val, b: Val): number {
  if (a === null || b === null) return a === null ? (b === null ? 0 : 1) : -1;
  if (RANK(a) !== RANK(b)) return RANK(a) - RANK(b);
  if (typeof a === "string" && typeof b === "string") return a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : a < b ? -1 : a > b ? 1 : 0;
  return compare(a, b) ?? 0;
}

// ---- the query -------------------------------------------------------------------------------------------------------

export type Expr =
  | { t: "num"; v: number } | { t: "str"; v: string } | { t: "bool"; v: boolean } | { t: "null" }
  | { t: "id"; name: string }
  | { t: "member"; obj: Expr; name: string }
  | { t: "index"; obj: Expr; idx: Expr }
  | { t: "call"; fn: string; args: Expr[] }
  | { t: "list"; items: Expr[] }
  | { t: "bin"; op: string; l: Expr; r: Expr }
  | { t: "un"; op: "!" | "-"; e: Expr };

export type Source =
  | { t: "folder"; name: string } | { t: "tag"; name: string }
  | { t: "and" | "or"; l: Source; r: Source } | { t: "not"; s: Source };

export interface SortSpec { expr: Expr; desc: boolean }
export interface DqlQuery {
  kind: "list" | "task";
  /** `LIST expression`: shown after each page's link. */
  show: Expr | null;
  from: Source | null;
  where: Expr[];
  sort: SortSpec[];
  limit: number | null;
}

export class DqlError extends Error {}

interface Tok { k: "num" | "str" | "date" | "id" | "tag" | "link" | "op" | "end"; v: string; at: number }

const OPS = ["<=", ">=", "!=", "==", "&&", "||", "=", "<", ">", "+", "-", "*", "/", "%", "!", "(", ")", "[", "]", ",", "."];

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "/" && src[i + 1] === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === '"') {
      let j = i + 1, v = "";
      while (j < src.length && src[j] !== '"') {
        if (src[j] === "\\" && j + 1 < src.length) { j++; v += src[j] === "n" ? "\n" : src[j] === "t" ? "\t" : src[j]; } else v += src[j];
        j++;
      }
      if (j >= src.length) throw new DqlError("A string is not closed: add the closing \"");
      out.push({ k: "str", v, at: i });
      i = j + 1;
      continue;
    }
    if (c === "[" && src[i + 1] === "[") {
      const end = src.indexOf("]]", i + 2);
      if (end < 0) throw new DqlError("A [[link]] is not closed");
      out.push({ k: "link", v: src.slice(i + 2, end), at: i });
      i = end + 2;
      continue;
    }
    const day = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?(?![\d-])/.exec(src.slice(i));
    if (day) { out.push({ k: "date", v: day[0], at: i }); i += day[0].length; continue; }
    const num = /^\d+(\.\d+)?/.exec(src.slice(i));
    if (num) { out.push({ k: "num", v: num[0], at: i }); i += num[0].length; continue; }
    if (c === "#") {
      const tag = /^#[\p{L}\p{N}_/-]+/u.exec(src.slice(i));
      if (!tag) throw new DqlError("A # must be followed by a tag name");
      out.push({ k: "tag", v: tag[0].slice(1), at: i });
      i += tag[0].length;
      continue;
    }
    const id = /^[\p{L}_][\p{L}\p{N}_]*(?:-[\p{L}\p{N}_]+)*/u.exec(src.slice(i));
    if (id) { out.push({ k: "id", v: id[0], at: i }); i += id[0].length; continue; }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (!op) throw new DqlError(`Unexpected "${c}"`);
    out.push({ k: "op", v: op, at: i });
    i += op.length;
  }
  out.push({ k: "end", v: "", at: src.length });
  return out;
}

const CLAUSES = new Set(["from", "where", "sort", "limit", "group", "flatten", "without"]);
const UNSUPPORTED: Record<string, string> = {
  table: "TABLE is not supported yet. Use LIST or TASK.",
  calendar: "CALENDAR is not supported. Use LIST or TASK.",
  group: "GROUP BY is not supported yet.",
  flatten: "FLATTEN is not supported yet.",
  without: "WITHOUT ID is not supported yet.",
};

/** The functions a query may call, with how many arguments each takes (min, max). */
const ARITY: Record<string, [number, number]> = {
  contains: [2, 2], icontains: [2, 2], startswith: [2, 2], endswith: [2, 2], length: [1, 1], lower: [1, 1], upper: [1, 1],
  default: [2, 2], choice: [3, 3], regextest: [2, 2], regexmatch: [2, 2], link: [1, 2], date: [1, 1], number: [1, 1], string: [1, 1],
  round: [1, 2], floor: [1, 1], ceil: [1, 1], min: [1, 8], max: [1, 8],
};

class Parser {
  private p = 0;
  constructor(private readonly toks: Tok[]) {}
  private get cur() { return this.toks[this.p]; }
  private word(): string | null { return this.cur.k === "id" ? this.cur.v.toLowerCase() : null; }
  private eatOp(v: string) { if (this.cur.k === "op" && this.cur.v === v) { this.p++; return true; } return false; }
  private eatWord(w: string) { if (this.word() === w) { this.p++; return true; } return false; }
  private expectOp(v: string) { if (!this.eatOp(v)) throw new DqlError(`Expected "${v}"${this.near()}`); }
  private near() { return this.cur.k === "end" ? " at the end of the query" : ` before "${this.cur.v}"`; }
  private atClause() { const w = this.word(); return this.cur.k === "end" || (w !== null && CLAUSES.has(w)); }

  query(): DqlQuery {
    const head = this.word();
    if (head === null) throw new DqlError("A query starts with LIST or TASK");
    const bad = UNSUPPORTED[head];
    if (bad) throw new DqlError(bad);
    if (head !== "list" && head !== "task") throw new DqlError("A query starts with LIST or TASK");
    this.p++;
    const q: DqlQuery = { kind: head, show: null, from: null, where: [], sort: [], limit: null };
    if (head === "list" && !this.atClause()) q.show = this.expr();
    while (this.cur.k !== "end") {
      const w = this.word();
      if (w === null || !CLAUSES.has(w)) throw new DqlError(`Unexpected "${this.cur.v}": a clause is FROM, WHERE, SORT or LIMIT`);
      if (UNSUPPORTED[w]) throw new DqlError(UNSUPPORTED[w]);
      this.p++;
      if (w === "from") {
        if (q.from) throw new DqlError("A query has one FROM");
        q.from = this.sourceOr();
      } else if (w === "where") q.where.push(this.expr());
      else if (w === "sort") {
        do {
          const expr = this.expr();
          const dir = this.word();
          let desc = false;
          if (dir === "asc" || dir === "ascending") this.p++;
          else if (dir === "desc" || dir === "descending") { this.p++; desc = true; }
          q.sort.push({ expr, desc });
        } while (this.eatOp(","));
      } else {
        const n = this.cur;
        if (n.k !== "num" || !Number.isInteger(Number(n.v))) throw new DqlError("LIMIT is followed by a whole number");
        this.p++;
        q.limit = Number(n.v);
      }
    }
    return q;
  }

  // ---- FROM
  private sourceOr(): Source {
    let l = this.sourceAnd();
    while (this.eatWord("or") || this.eatOp("||")) l = { t: "or", l, r: this.sourceAnd() };
    return l;
  }
  private sourceAnd(): Source {
    let l = this.sourceUnary();
    while (this.eatWord("and") || this.eatOp("&&")) l = { t: "and", l, r: this.sourceUnary() };
    return l;
  }
  private sourceUnary(): Source {
    if (this.eatOp("-") || this.eatOp("!")) return { t: "not", s: this.sourceUnary() };
    const c = this.cur;
    if (c.k === "str") { this.p++; return { t: "folder", name: c.v.replace(/^\/+|\/+$/g, "") }; }
    if (c.k === "tag") { this.p++; return { t: "tag", name: c.v.toLowerCase() }; }
    if (c.k === "link") throw new DqlError("FROM [[page]] is not supported yet. Use a \"folder\" or a #tag.");
    if (this.eatOp("(")) { const s = this.sourceOr(); this.expectOp(")"); return s; }
    throw new DqlError(`FROM is followed by a "folder", a #tag or a group in parentheses${this.near()}`);
  }

  // ---- expressions
  expr(): Expr { return this.or(); }
  private or(): Expr {
    let l = this.and();
    while (this.eatWord("or") || this.eatOp("||")) l = { t: "bin", op: "or", l, r: this.and() };
    return l;
  }
  private and(): Expr {
    let l = this.equality();
    while (this.eatWord("and") || this.eatOp("&&")) l = { t: "bin", op: "and", l, r: this.equality() };
    return l;
  }
  private equality(): Expr {
    let l = this.relation();
    for (;;) {
      const op = ["=", "==", "!="].find((o) => this.cur.k === "op" && this.cur.v === o);
      if (!op) return l;
      this.p++;
      l = { t: "bin", op: op === "!=" ? "!=" : "=", l, r: this.relation() };
    }
  }
  private relation(): Expr {
    let l = this.sum();
    for (;;) {
      const op = ["<=", ">=", "<", ">"].find((o) => this.cur.k === "op" && this.cur.v === o);
      if (!op) return l;
      this.p++;
      l = { t: "bin", op, l, r: this.sum() };
    }
  }
  private sum(): Expr {
    let l = this.product();
    for (;;) {
      const op = ["+", "-"].find((o) => this.cur.k === "op" && this.cur.v === o);
      if (!op) return l;
      this.p++;
      l = { t: "bin", op, l, r: this.product() };
    }
  }
  private product(): Expr {
    let l = this.unary();
    for (;;) {
      const op = ["*", "/", "%"].find((o) => this.cur.k === "op" && this.cur.v === o);
      if (!op) return l;
      this.p++;
      l = { t: "bin", op, l, r: this.unary() };
    }
  }
  private unary(): Expr {
    if (this.eatOp("!")) return { t: "un", op: "!", e: this.unary() };
    if (this.eatOp("-")) return { t: "un", op: "-", e: this.unary() };
    return this.postfix();
  }
  private postfix(): Expr {
    let e = this.primary();
    for (;;) {
      if (this.eatOp(".")) {
        const n = this.cur;
        if (n.k !== "id") throw new DqlError(`A name must follow "."${this.near()}`);
        this.p++;
        e = { t: "member", obj: e, name: n.v };
      } else if (this.eatOp("[")) {
        const idx = this.expr();
        this.expectOp("]");
        e = { t: "index", obj: e, idx };
      } else return e;
    }
  }
  private primary(): Expr {
    const c = this.cur;
    if (c.k === "num") { this.p++; return { t: "num", v: Number(c.v) }; }
    if (c.k === "str") { this.p++; return { t: "str", v: c.v }; }
    if (c.k === "date") { this.p++; return { t: "call", fn: "date", args: [{ t: "str", v: c.v }] }; }
    if (c.k === "link") { this.p++; return { t: "call", fn: "link", args: [{ t: "str", v: c.v }] }; }
    if (c.k === "id") {
      const w = c.v.toLowerCase();
      if (w === "true" || w === "false") { this.p++; return { t: "bool", v: w === "true" }; }
      if (w === "null") { this.p++; return { t: "null" }; }
      this.p++;
      if (this.eatOp("(")) {
        const args: Expr[] = [];
        if (!this.eatOp(")")) {
          do args.push(this.expr()); while (this.eatOp(","));
          this.expectOp(")");
        }
        return { t: "call", fn: w, args };
      }
      return { t: "id", name: c.v };
    }
    if (this.eatOp("(")) { const e = this.expr(); this.expectOp(")"); return e; }
    if (this.eatOp("[")) {
      const items: Expr[] = [];
      if (!this.eatOp("]")) {
        do items.push(this.expr()); while (this.eatOp(","));
        this.expectOp("]");
      }
      return { t: "list", items };
    }
    throw new DqlError(`An expression is expected${this.near()}`);
  }
}

function checkCalls(e: Expr): void {
  switch (e.t) {
    case "call": {
      const arity = ARITY[e.fn];
      if (!arity) throw new DqlError(`Unknown function ${e.fn}`);
      if (e.args.length < arity[0] || e.args.length > arity[1]) throw new DqlError(`${e.fn} takes ${arity[0] === arity[1] ? arity[0] : `${arity[0]} to ${arity[1]}`} argument${arity[1] === 1 ? "" : "s"}`);
      e.args.forEach(checkCalls);
      return;
    }
    case "member": checkCalls(e.obj); return;
    case "index": checkCalls(e.obj); checkCalls(e.idx); return;
    case "list": e.items.forEach(checkCalls); return;
    case "bin": checkCalls(e.l); checkCalls(e.r); return;
    case "un": checkCalls(e.e); return;
    default:
  }
}

/** The query a `dataview` fence says, or a plain message when it is not one this app runs. */
export function parseDql(source: string): { ok: true; query: DqlQuery } | { ok: false; error: string } {
  try {
    if (!source.trim()) throw new DqlError("The query is empty");
    const query = new Parser(tokenize(source)).query();
    for (const e of [query.show, ...query.where, ...query.sort.map((s) => s.expr)]) if (e) checkCalls(e);
    return { ok: true, query };
  } catch (e) {
    if (e instanceof DqlError) return { ok: false, error: e.message };
    throw e;
  }
}

// ---- running it ------------------------------------------------------------------------------------------------------

/** One page as `index_dql` returns it. */
export interface DqlPage {
  notebook: string; path: string; title: string; sha256: string; mtimeMs: number; tags: string[];
  props: Record<string, string | string[]>;
  fields: { line: number; item: boolean; key: string; value: string }[];
  tasks: { line: number; done: boolean; text: string; due: string | null; owner: string | null; priority: string | null }[];
}
export interface DqlData { pages: DqlPage[]; truncated: boolean }

export interface PageRef { notebook: string; path: string; title: string }
export interface TaskOut {
  page: PageRef; line: number; done: boolean;
  /** The text the index holds (a tick checks it). */
  raw: string;
  /** The text with its tail, markers and bracketed fields left out. */
  text: string;
  /** The task's own inline fields, `[key, value]`. */
  fields: [string, string][];
  sha256: string;
}
export type DqlOutput =
  | { kind: "list"; rows: { page: PageRef; value: Val | undefined }[]; truncated: boolean; limit: number | null }
  | { kind: "task"; groups: { page: PageRef; tasks: TaskOut[] }[]; count: number; truncated: boolean };

interface Scope { get(name: string): Val | undefined }

const fileOf = (p: DqlPage): ObjVal => {
  const base = p.path.split("/").pop() ?? p.path;
  const name = base.replace(/\.(md|markdown)$/i, "");
  const day = parseValue(name);
  return {
    t: "obj",
    fields: {
      name, path: p.path, folder: p.path.includes("/") ? p.path.slice(0, p.path.lastIndexOf("/")) : "", ext: /\.([^.]+)$/.exec(base)?.[1] ?? "",
      link: { t: "link", path: p.path, display: null }, mtime: { t: "date", ms: p.mtimeMs },
      tags: p.tags.flatMap((t) => { const parts = t.split("/"); return parts.map((_, i) => `#${parts.slice(0, i + 1).join("/")}`); }).filter((t, i, all) => all.indexOf(t) === i),
      day: isDate(day) ? day : null,
    },
  };
};

/** The values of a page: its front matter, then the inline fields of lines that are not list items. A front matter key wins; an
 *  inline key given more than once is a list. Keys are read by their Dataview name. */
export function pageScope(p: DqlPage): Scope {
  const map = new Map<string, Val>();
  for (const [key, v] of Object.entries(p.props)) map.set(fieldName(key), Array.isArray(v) ? v.map(parseValue) : parseValue(v));
  const own = new Map<string, Val[]>();
  for (const f of p.fields) {
    if (f.item) continue;
    const name = fieldName(f.key);
    if (map.has(name) && !own.has(name)) continue;
    own.set(name, [...(own.get(name) ?? []), parseValue(f.value)]);
  }
  for (const [name, values] of own) map.set(name, values.length === 1 ? values[0] : values);
  const file = fileOf(p);
  return { get: (name) => (name === "file" ? file : map.get(name)) };
}

const TIME_WORDS = new Set(["today", "now", "tomorrow", "yesterday"]);

function nowWord(name: string, now: Date): Val | undefined {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (name === "now") return { t: "date", ms: now.getTime() };
  if (name === "today") return { t: "date", ms: day.getTime() };
  if (name === "tomorrow") return { t: "date", ms: new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime() };
  if (name === "yesterday") return { t: "date", ms: new Date(day.getFullYear(), day.getMonth(), day.getDate() - 1).getTime() };
  return undefined;
}

const num = (v: Val): number | null => (typeof v === "number" ? v : null);
const str = (v: Val): string | null => (typeof v === "string" ? v : isLink(v) ? v.path : null);

function call(fn: string, a: Val[], now: Date): Val {
  switch (fn) {
    case "contains": case "icontains": {
      const lower = fn === "icontains";
      const [x, y] = a;
      if (typeof x === "string") { const needle = show(y); return lower ? x.toLowerCase().includes(needle.toLowerCase()) : x.includes(needle); }
      if (Array.isArray(x)) return x.some((i) => (lower && typeof i === "string" && typeof y === "string" ? i.toLowerCase() === y.toLowerCase() : eq(i, y)));
      return false;
    }
    case "startswith": case "endswith": {
      const [x, y] = [str(a[0]), str(a[1])];
      return x === null || y === null ? null : fn === "startswith" ? x.startsWith(y) : x.endsWith(y);
    }
    case "length": return Array.isArray(a[0]) ? a[0].length : typeof a[0] === "string" ? Array.from(a[0]).length : null;
    case "lower": return typeof a[0] === "string" ? a[0].toLowerCase() : null;
    case "upper": return typeof a[0] === "string" ? a[0].toUpperCase() : null;
    case "default": return a[0] === null ? a[1] : a[0];
    case "choice": return truthy(a[0]) ? a[1] : a[2];
    case "regextest": case "regexmatch": {
      const [pattern, text] = [str(a[0]), str(a[1])];
      if (pattern === null || text === null || pattern.length > 200) return null;
      try { return new RegExp(fn === "regexmatch" ? `^(?:${pattern})$` : pattern).test(text); } catch { return null; }
    }
    case "link": {
      const path = str(a[0]);
      return path === null ? null : { t: "link", path, display: a[1] === undefined || a[1] === null ? null : show(a[1]) };
    }
    case "date": {
      const v = a[0];
      if (isDate(v)) return v;
      if (typeof v === "string") { const p = parseValue(v); return isDate(p) ? p : (nowWord(v.toLowerCase(), now) ?? null); }
      return null;
    }
    case "number": { if (typeof a[0] === "number") return a[0]; const m = typeof a[0] === "string" ? /-?\d+(\.\d+)?/.exec(a[0]) : null; return m ? Number(m[0]) : null; }
    case "string": return show(a[0]);
    case "round": { const n = num(a[0]); const d = a[1] === undefined ? 0 : num(a[1]); return n === null || d === null ? null : Math.round(n * 10 ** d) / 10 ** d; }
    case "floor": return num(a[0]) === null ? null : Math.floor(a[0] as number);
    case "ceil": return num(a[0]) === null ? null : Math.ceil(a[0] as number);
    case "min": case "max": {
      const flat = a.flatMap((x) => (Array.isArray(x) ? x : [x])).filter((x) => x !== null);
      if (!flat.length) return null;
      return flat.reduce((best, x) => ((order(x, best) < 0) === (fn === "min") ? x : best));
    }
    default: throw new DqlError(`Unknown function ${fn}`);
  }
}

export function evalExpr(e: Expr, scope: Scope, now: Date): Val {
  switch (e.t) {
    case "num": case "str": case "bool": return e.v;
    case "null": return null;
    case "id": {
      const name = fieldName(e.name);
      const found = scope.get(name);
      if (found !== undefined) return found;
      return TIME_WORDS.has(name) ? nowWord(name, now) ?? null : null;
    }
    case "member": {
      const o = evalExpr(e.obj, scope, now);
      if (isObj(o)) return o.fields[e.name] ?? o.fields[fieldName(e.name)] ?? null;
      if (isDate(o)) {
        const d = new Date(o.ms);
        const parts: Record<string, number> = { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), hour: d.getHours(), minute: d.getMinutes() };
        return parts[e.name.toLowerCase()] ?? null;
      }
      return null;
    }
    case "index": {
      const i = evalExpr(e.idx, scope, now);
      // `row["Field name"]` reads a field by a name that is not a plain word.
      if (e.obj.t === "id" && e.obj.name === "row" && typeof i === "string") return scope.get(fieldName(i)) ?? null;
      const o = evalExpr(e.obj, scope, now);
      if (Array.isArray(o) && typeof i === "number") return o[i < 0 ? o.length + i : i] ?? null;
      if (isObj(o) && typeof i === "string") return o.fields[i] ?? o.fields[fieldName(i)] ?? null;
      return null;
    }
    case "call": return call(e.fn, e.args.map((x) => evalExpr(x, scope, now)), now);
    case "list": return e.items.map((x) => evalExpr(x, scope, now));
    case "un": {
      const v = evalExpr(e.e, scope, now);
      return e.op === "!" ? !truthy(v) : typeof v === "number" ? -v : null;
    }
    case "bin": {
      if (e.op === "and") return truthy(evalExpr(e.l, scope, now)) && truthy(evalExpr(e.r, scope, now));
      if (e.op === "or") return truthy(evalExpr(e.l, scope, now)) || truthy(evalExpr(e.r, scope, now));
      const l = evalExpr(e.l, scope, now), r = evalExpr(e.r, scope, now);
      switch (e.op) {
        case "=": return eq(l, r);
        case "!=": return !eq(l, r);
        case "<": case ">": case "<=": case ">=": {
          const c = compare(l, r);
          return c === null ? false : e.op === "<" ? c < 0 : e.op === ">" ? c > 0 : e.op === "<=" ? c <= 0 : c >= 0;
        }
        case "+":
          if (typeof l === "number" && typeof r === "number") return l + r;
          if (typeof l === "string" || typeof r === "string") return l === null || r === null ? null : show(l) + show(r);
          if (Array.isArray(l) && Array.isArray(r)) return [...l, ...r];
          return null;
        default: {
          if (typeof l !== "number" || typeof r !== "number") return null;
          if (e.op === "-") return l - r;
          if (e.op === "*") return l * r;
          return r === 0 ? null : e.op === "/" ? l / r : l % r;
        }
      }
    }
  }
}

/** Whether a page is in the source: `"folder"` holds the pages under it (or the page of that path), `#tag` the pages with the
 *  tag or a tag under it. */
export function inSource(s: Source, p: DqlPage): boolean {
  switch (s.t) {
    case "and": return inSource(s.l, p) && inSource(s.r, p);
    case "or": return inSource(s.l, p) || inSource(s.r, p);
    case "not": return !inSource(s.s, p);
    case "folder": {
      const path = p.path.toLowerCase(), name = s.name.toLowerCase();
      return name === "" || path.startsWith(`${name}/`) || path === name || path === `${name}.md` || path === `${name}.markdown`;
    }
    case "tag": return p.tags.some((t) => t === s.name || t.startsWith(`${s.name}/`));
  }
}

/** What the index may narrow its answer to, before it cuts at its page cap: the first folder and the first tag that every page of
 *  the source must have (a plain source, or an `and` of sources). An `or` or a negation narrows nothing; the evaluator still
 *  applies the whole source. A folder named like a page (`"Books/Dune"`) is kept by the index as that page too. */
export function pushedSource(s: Source | null): { folder: string | null; tag: string | null } {
  if (!s) return { folder: null, tag: null };
  if (s.t === "folder") return { folder: s.name && !/\.(md|markdown)$/i.test(s.name) ? s.name : null, tag: null };
  if (s.t === "tag") return { folder: null, tag: s.name };
  if (s.t === "and") {
    const l = pushedSource(s.l), r = pushedSource(s.r);
    return { folder: l.folder ?? r.folder, tag: l.tag ?? r.tag };
  }
  return { folder: null, tag: null };
}

const refOf = (p: DqlPage): PageRef => ({ notebook: p.notebook, path: p.path, title: p.title });

/** A task's text as a block shows it: without its tail and markers, and without its bracketed inline fields (shown apart). */
function shownTaskText(raw: string): string {
  const shown = displayText(raw);
  let text = "", at = 0;
  for (const f of lineFields(shown).fields.filter((x) => !x.bare)) { text += shown.slice(at, f.from); at = f.to; }
  text += shown.slice(at);
  return text.replace(/\s{2,}/g, " ").trim() || shown;
}

/** Run a query over the pages the index returned. Throws a `DqlError` for what only shows while running. */
export function evaluate(q: DqlQuery, data: DqlData, now: Date = new Date()): DqlOutput {
  const pages = data.pages.filter((p) => !q.from || inSource(q.from, p));
  if (q.kind === "list") {
    type Row = { page: DqlPage; scope: Scope };
    let rows: Row[] = pages.map((page) => ({ page, scope: pageScope(page) })).filter((r) => q.where.every((w) => truthy(evalExpr(w, r.scope, now))));
    rows = sortRows(rows, q.sort, now, (r) => r.scope);
    const total = rows.length;
    if (q.limit !== null) rows = rows.slice(0, q.limit);
    return {
      kind: "list", truncated: data.truncated, limit: q.limit !== null && total > q.limit ? q.limit : null,
      rows: rows.map((r) => ({ page: refOf(r.page), value: q.show ? evalExpr(q.show, r.scope, now) : undefined })),
    };
  }
  type TRow = { page: DqlPage; task: DqlPage["tasks"][number]; scope: Scope; own: [string, string][] };
  let rows: TRow[] = [];
  for (const page of pages) {
    const inherited = pageScope(page);
    for (const task of page.tasks) {
      const names = new Map<string, Val[]>();
      const own: [string, string][] = [];
      for (const f of page.fields) {
        if (!f.item || f.line !== task.line) continue;
        own.push([f.key, f.value]);
        names.set(fieldName(f.key), [...(names.get(fieldName(f.key)) ?? []), parseValue(f.value)]);
      }
      const base = new Map<string, Val>([
        ["text", shownTaskText(task.text)], ["completed", task.done], ["checked", task.done], ["status", task.done ? "x" : " "], ["line", task.line],
        ["path", page.path], ["link", { t: "link", path: page.path, display: null }],
      ]);
      if (task.due) base.set("due", parseValue(task.due));
      if (task.owner) base.set("owner", task.owner);
      if (task.priority) base.set("priority", task.priority);
      for (const [k, v] of names) base.set(k, v.length === 1 ? v[0] : v);
      const scope: Scope = { get: (name) => base.get(name) ?? inherited.get(name) };
      rows.push({ page, task, scope, own });
    }
  }
  rows = rows.filter((r) => q.where.every((w) => truthy(evalExpr(w, r.scope, now))));
  rows = sortRows(rows, q.sort, now, (r) => r.scope);
  if (q.limit !== null) rows = rows.slice(0, q.limit);
  const groups: { page: PageRef; tasks: TaskOut[] }[] = [];
  const at = new Map<string, number>();
  for (const r of rows) {
    const key = `${r.page.notebook}:${r.page.path}`;
    if (!at.has(key)) { at.set(key, groups.length); groups.push({ page: refOf(r.page), tasks: [] }); }
    groups[at.get(key)!].tasks.push({ page: refOf(r.page), line: r.task.line, done: r.task.done, raw: r.task.text, text: shownTaskText(r.task.text), fields: r.own, sha256: r.page.sha256 });
  }
  return { kind: "task", groups, count: rows.length, truncated: data.truncated };
}

/** `rows` ordered by the sort keys (the last key first, each pass stable); the first key decides, then the next. */
function sortRows<T>(rows: T[], sort: SortSpec[], now: Date, scopeOf: (r: T) => Scope): T[] {
  if (!sort.length) return rows;
  const keyed = rows.map((r) => ({ r, keys: sort.map((s) => evalExpr(s.expr, scopeOf(r), now)) }));
  keyed.sort((x, y) => {
    for (let i = 0; i < sort.length; i++) {
      const a = x.keys[i], b = y.keys[i];
      // A missing value is last whichever way the order runs.
      if (a === null || b === null) { if (a === b) continue; return a === null ? 1 : -1; }
      const c = order(a, b);
      if (c) return sort[i].desc ? -c : c;
    }
    return 0;
  });
  return keyed.map((k) => k.r);
}

/** Ask the index for what the query reads, and run it. */
export async function runDql(q: DqlQuery): Promise<DqlOutput> {
  const { folder, tag } = pushedSource(q.from);
  const data = await invoke<DqlData>("index_dql", { query: { from: { notebooks: [], folder, tag }, tasks: q.kind === "task" } });
  return evaluate(q, data ?? { pages: [], truncated: false });
}
