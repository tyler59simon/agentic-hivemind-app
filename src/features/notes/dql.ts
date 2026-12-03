// Dataview queries, the part without JavaScript (OBS-2 stages A and B): the text of a `dataview` fence read as `LIST`, `TABLE` or
// `TASK` with `FROM`, `WHERE`, `SORT`, `GROUP BY`, `FLATTEN` and `LIMIT` (the clauses after `FROM` run in the order written, as in
// Dataview), and run over the pages and tasks the index returns (`index_dql`). The grammar and the rules of null, text, number,
// date and duration values follow Dataview's DQL, as far as the design in docs/notes-studio/obs-2-obsidian-workflows.md says. A
// query that uses anything else (CALENDAR, `FROM [[page]]`, an unknown function) is refused with a plain message and draws
// nothing, so it is never answered with something narrower than it asked.
import { invoke } from "@tauri-apps/api/core";
import { addDur, addDurs, bound, DAY, durIn, formatDate, formatDur, parseDur, scaleDur, totalMs, type Dur } from "./dqlDates";
import { fieldName, lineFields } from "./inlineFields";
import { loadTypes, typeOf, type PropType, type TypeMap } from "./propertyTypes";
import { displayText, marksOf, statusType, type StatusType, type TaskMarks } from "./tasks";

// ---- values ----------------------------------------------------------------------------------------------------------

export interface DateVal { t: "date"; ms: number }
export interface DurVal extends Dur { t: "dur" }
/** `notebook` is set for a link to a page that is known (`file.link`), so a block can open it. */
export interface LinkVal { t: "link"; path: string; display: string | null; notebook?: string }
export interface ObjVal { t: "obj"; fields: Record<string, Val> }
export type Val = null | boolean | number | string | DateVal | DurVal | LinkVal | ObjVal | Val[];

const kindOf = (v: Val) => (typeof v === "object" && v !== null && !Array.isArray(v) ? v.t : null);
const isDate = (v: Val): v is DateVal => kindOf(v) === "date";
const isDur = (v: Val): v is DurVal => kindOf(v) === "dur";
const isLink = (v: Val): v is LinkVal => kindOf(v) === "link";
const isObj = (v: Val): v is ObjVal => kindOf(v) === "obj";

/** A property of a record that the record has itself: a name like `constructor` is not one. */
const own = <T>(rec: Record<string, T>, key: string): T | undefined => (Object.prototype.hasOwnProperty.call(rec, key) ? rec[key] : undefined);

const two = (n: number) => String(n).padStart(2, "0");
const dateOf = (y: number, m: number, d: number, h = 0, min = 0): DateVal | null => {
  const date = new Date(y, m - 1, d, h, min);
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d ? { t: "date", ms: date.getTime() } : null;
};
const dur = (d: Dur): DurVal => ({ t: "dur", years: d.years, months: d.months, days: d.days, ms: d.ms });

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

/** The value a front matter value's text stands for under the property's type (OBS-2 Stage G): a text kind stays text (so `2026`
 *  and `001` are not numbers, and `true` is not a boolean), a checkbox is a boolean whatever its case, and a number or a date is
 *  read as `parseValue` reads it. A link stays a link. No type reads as `parseValue` does. */
export function typedValue(type: PropType | undefined, text: string): Val {
  const v = parseValue(text);
  if (!type || isLink(v)) return v;
  switch (type) {
    case "text": case "multitext": case "tags": case "aliases": return text.trim();
    case "checkbox": { const t = text.trim().toLowerCase(); return t === "true" ? true : t === "false" ? false : v; }
    case "number": return typeof v === "number" ? v : /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/.test(text) ? Number(text) : v;
    default: return v;
  }
}

/** A value as plain text (what `string()` and `+` on text give): a date as `YYYY-MM-DD`, with the time when it has one. */
export function show(v: Val): string {
  if (v === null) return "";
  if (typeof v === "boolean" || typeof v === "number" || typeof v === "string") return String(v);
  if (Array.isArray(v)) return v.map(show).join(", ");
  if (isDate(v)) {
    const d = new Date(v.ms);
    if (Number.isNaN(d.getTime())) return "";
    const day = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
    return d.getHours() || d.getMinutes() ? `${day} ${two(d.getHours())}:${two(d.getMinutes())}` : day;
  }
  if (isDur(v)) return formatDur(v);
  if (isLink(v)) return v.display ?? (v.path.split("/").pop() ?? v.path).replace(/\.(md|markdown)$/i, "");
  return isObj(v) ? Object.entries(v.fields).map(([k, x]) => `${k}: ${show(x)}`).join(", ") : "";
}

/** A value as a block shows it, as Dataview does: a date as `December 01, 2026` (`9:05 AM - December 01, 2026` with a time), a
 *  duration as `1 week, 3 days`, a list joined with commas. */
export function display(v: Val): string {
  if (isDate(v)) {
    const d = new Date(v.ms);
    return formatDate(v.ms, d.getHours() || d.getMinutes() || d.getSeconds() ? "h:mm a - MMMM dd, yyyy" : "MMMM dd, yyyy");
  }
  if (Array.isArray(v)) return v.map(display).join(", ");
  if (isObj(v)) return Object.entries(v.fields).map(([k, x]) => `${k}: ${display(x)}`).join(", ");
  return show(v);
}

/** Dataview's truth: null, false, 0, "" and an empty list are false. */
export const truthy = (v: Val): boolean => v !== null && v !== false && v !== 0 && v !== "" && !(Array.isArray(v) && v.length === 0);

function eq(a: Val, b: Val): boolean {
  if (a === null || b === null) return a === b;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => eq(x, b[i]));
  if (isDate(a) || isDate(b)) return isDate(a) && isDate(b) && a.ms === b.ms;
  if (isDur(a) || isDur(b)) return isDur(a) && isDur(b) && totalMs(a) === totalMs(b);
  if (isLink(a) || isLink(b)) return isLink(a) && isLink(b) && a.path.toLowerCase() === b.path.toLowerCase();
  if (isObj(a) || isObj(b)) return a === b;
  return a === b;
}

/** Order of two values of one kind; null when they cannot be compared (a comparison on them is false). */
function compare(a: Val, b: Val): number | null {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  if (isDate(a) && isDate(b)) return a.ms - b.ms;
  if (isDur(a) && isDur(b)) return totalMs(a) - totalMs(b);
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  if (isLink(a) && isLink(b)) return compare(a.path.toLowerCase(), b.path.toLowerCase());
  return null;
}

const RANK = (v: Val) => (typeof v === "boolean" ? 0 : typeof v === "number" ? 1 : typeof v === "string" ? 2 : isDate(v) ? 3 : isDur(v) ? 4 : isLink(v) ? 5 : 6);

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
/** A `TABLE` column: the expression and the header (`AS "Name"`, else the expression as written). */
export interface Column { expr: Expr; name: string }
/** The clauses after `FROM` run in the order written. */
export type Step =
  | { k: "where"; e: Expr }
  | { k: "sort"; keys: SortSpec[] }
  | { k: "limit"; n: number }
  | { k: "group"; e: Expr; name: string | null }
  | { k: "flatten"; e: Expr; name: string };

export interface DqlQuery {
  kind: "list" | "table" | "task";
  /** `LIST expression`: shown after each page's link. */
  show: Expr | null;
  /** `TABLE a, b AS "B"`. */
  columns: Column[];
  /** `WITHOUT ID`: no link (a list) and no file column (a table). */
  withoutId: boolean;
  from: Source | null;
  steps: Step[];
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

const CLAUSES = new Set(["from", "where", "sort", "limit", "group", "flatten"]);
const UNSUPPORTED = new Map([["calendar", "CALENDAR is not supported. Use LIST, TABLE or TASK."]]);

/** The functions a query may call, with how many arguments each takes (min, max). */
const ARITY: Record<string, [number, number]> = {
  contains: [2, 2], icontains: [2, 2], econtains: [2, 2], containsword: [2, 2], startswith: [2, 2], endswith: [2, 2],
  length: [1, 1], lower: [1, 1], upper: [1, 1], default: [2, 2], choice: [3, 3], regextest: [2, 2], regexmatch: [2, 2],
  regexreplace: [3, 3], replace: [3, 3], split: [2, 3], substring: [2, 3], truncate: [2, 3], padleft: [2, 3], padright: [2, 3],
  link: [1, 2], date: [1, 1], dur: [1, 1], number: [1, 1], string: [1, 1], typeof: [1, 1], dateformat: [2, 2], striptime: [1, 1],
  round: [1, 2], trunc: [1, 1], floor: [1, 1], ceil: [1, 1], abs: [1, 1], min: [1, 8], max: [1, 8],
  sum: [1, 1], product: [1, 1], average: [1, 1], list: [0, 30], array: [0, 30], reverse: [1, 1], sort: [1, 1], unique: [1, 1],
  flat: [1, 2], slice: [1, 3], join: [1, 2], nonnull: [1, 1], all: [1, 8], any: [1, 8], none: [1, 8], firstvalue: [1, 8],
};

class Parser {
  private p = 0;
  constructor(private readonly toks: Tok[], private readonly src: string) {}
  private get cur() { return this.toks[this.p]; }
  private word(): string | null { return this.cur.k === "id" ? this.cur.v.toLowerCase() : null; }
  private eatOp(v: string) { if (this.cur.k === "op" && this.cur.v === v) { this.p++; return true; } return false; }
  private eatWord(w: string) { if (this.word() === w) { this.p++; return true; } return false; }
  private expectOp(v: string) { if (!this.eatOp(v)) throw new DqlError(`Expected "${v}"${this.near()}`); }
  private near() { return this.cur.k === "end" ? " at the end of the query" : ` before "${this.cur.v}"`; }
  private atClause() { const w = this.word(); return this.cur.k === "end" || (w !== null && CLAUSES.has(w)); }

  /** `AS "Name"` or `AS name`. */
  private asName(): string {
    const n = this.cur;
    if (n.k !== "str" && n.k !== "id") throw new DqlError(`AS is followed by a name${this.near()}`);
    this.p++;
    return n.v;
  }

  query(): DqlQuery {
    const head = this.word();
    if (head === null) throw new DqlError("A query starts with LIST, TABLE or TASK");
    const bad = UNSUPPORTED.get(head);
    if (bad) throw new DqlError(bad);
    if (head !== "list" && head !== "table" && head !== "task") throw new DqlError("A query starts with LIST, TABLE or TASK");
    this.p++;
    const q: DqlQuery = { kind: head, show: null, columns: [], withoutId: false, from: null, steps: [] };
    if (head !== "task" && this.eatWord("without")) {
      if (!this.eatWord("id")) throw new DqlError(`WITHOUT is followed by ID${this.near()}`);
      q.withoutId = true;
    }
    if (head === "list" && !this.atClause()) q.show = this.expr();
    if (head === "list" && q.withoutId && !q.show) throw new DqlError("LIST WITHOUT ID needs an expression to list");
    if (head === "table" && !this.atClause()) {
      do {
        const start = this.cur.at;
        const expr = this.expr();
        let name = this.src.slice(start, this.cur.at).trim();
        if (this.eatWord("as")) name = this.asName();
        q.columns.push({ expr, name });
      } while (this.eatOp(","));
    }
    let grouped = false;
    while (this.cur.k !== "end") {
      const w = this.word();
      if (w === null || !CLAUSES.has(w)) throw new DqlError(`Unexpected "${this.cur.v}": a clause is FROM, WHERE, SORT, GROUP BY, FLATTEN or LIMIT`);
      this.p++;
      if (w === "from") {
        if (q.from) throw new DqlError("A query has one FROM");
        q.from = this.sourceOr();
      } else if (w === "where") q.steps.push({ k: "where", e: this.expr() });
      else if (w === "sort") {
        const keys: SortSpec[] = [];
        do {
          const expr = this.expr();
          const dir = this.word();
          let desc = false;
          if (dir === "asc" || dir === "ascending") this.p++;
          else if (dir === "desc" || dir === "descending") { this.p++; desc = true; }
          keys.push({ expr, desc });
        } while (this.eatOp(","));
        q.steps.push({ k: "sort", keys });
      } else if (w === "group") {
        if (!this.eatWord("by")) throw new DqlError(`GROUP is followed by BY${this.near()}`);
        if (grouped) throw new DqlError("A query has one GROUP BY");
        grouped = true;
        const e = this.expr();
        // The key is `key`, and also the field's own name for a plain field or the `AS` name.
        q.steps.push({ k: "group", e, name: this.eatWord("as") ? this.asName() : e.t === "id" ? e.name : null });
      } else if (w === "flatten") {
        if (q.kind === "task") throw new DqlError("FLATTEN is not supported on TASK queries.");
        const e = this.expr();
        // A plain field is flattened in place; anything else needs the name its items go under.
        let name: string;
        if (this.eatWord("as")) name = this.asName();
        else if (e.t === "id") name = e.name;
        else throw new DqlError("FLATTEN of anything but a plain field needs AS and a name");
        q.steps.push({ k: "flatten", e, name });
      } else {
        const n = this.cur;
        if (n.k !== "num" || !Number.isInteger(Number(n.v))) throw new DqlError("LIMIT is followed by a whole number");
        this.p++;
        q.steps.push({ k: "limit", n: Number(n.v) });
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
        // A duration written without quotes, `dur(3 days)`, is the text between the brackets when it starts like one (a number and
        // a unit); `dur(estimate)` and `dur(string(x))` are expressions whose text is read as a duration when the query runs.
        if (w === "dur" && this.cur.k !== "str" && !(this.cur.k === "op" && this.cur.v === ")")) {
          const first = this.p, at = this.toks[first].v === "-" ? first + 1 : first;
          const intent = this.toks[at].k === "num" && this.toks[at + 1]?.k === "id";
          const start = this.cur.at;
          while (this.cur.k !== "end" && !(this.cur.k === "op" && this.cur.v === ")")) this.p++;
          const text = this.src.slice(start, this.cur.at).trim();
          if (intent || parseDur(text)) {
            this.expectOp(")");
            if (!parseDur(text)) throw new DqlError(`"${text}" is not a duration. Write it like dur(3 days) or dur(1 week, 2 hours)`);
            return { t: "call", fn: "dur", args: [{ t: "str", v: text }] };
          }
          this.p = first;
        }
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
      // An own property only: `constructor` and `toString` are not functions of the language.
      const arity = own(ARITY, e.fn);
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
    const query = new Parser(tokenize(source), source).query();
    const exprs: (Expr | null)[] = [query.show, ...query.columns.map((c) => c.expr)];
    for (const s of query.steps) {
      if (s.k === "where" || s.k === "group" || s.k === "flatten") exprs.push(s.e);
      else if (s.k === "sort") exprs.push(...s.keys.map((k) => k.expr));
    }
    for (const e of exprs) if (e) checkCalls(e);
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
  /** When the file was made, and its size in bytes; a page from an older answer has neither. */
  ctimeMs?: number; size?: number;
  props: Record<string, string | string[]>;
  fields: { line: number; item: boolean; key: string; value: string }[];
  /** `status` and the marks are what the index read from the line (Stage C); an older answer has none, and they are read from `text`. */
  tasks: ({ line: number; done: boolean; text: string; due: string | null; owner: string | null; priority: string | null; status?: string; statusType?: string } & Partial<TaskMarks>)[];
}
export interface DqlData {
  pages: DqlPage[]; truncated: boolean;
  /** The property types of each notebook the pages are from, by notebook id (OBS-2 Stage G); none when no type map was read. */
  types?: Record<string, TypeMap>;
}

export interface PageRef { notebook: string; path: string; title: string }
export interface TaskOut {
  page: PageRef; line: number; done: boolean;
  /** The character in the box and its type (Stage C), and the Tasks plugin dates and recurrence of the line. */
  status: string; statusType: StatusType; marks: TaskMarks;
  /** The due date the index read (the emoji, the field or the tail). */
  due: string | null;
  /** The text the index holds (a tick checks it). */
  raw: string;
  /** The text with its tail, markers and bracketed fields left out. */
  text: string;
  /** The task's own inline fields, `[key, value]`. */
  fields: [string, string][];
  sha256: string;
}
/** A row of a list or table: a page, or (after GROUP BY) a group, whose `key` is the group's. */
export interface RowOut { page: PageRef | null; key: Val | undefined }
export type DqlOutput =
  | { kind: "list"; rows: (RowOut & { value: Val | undefined })[]; withoutId: boolean; truncated: boolean; limit: number | null; resolve: Resolve }
  | { kind: "table"; idHeader: string | null; headers: string[]; rows: (RowOut & { cells: Val[] })[]; truncated: boolean; limit: number | null; resolve: Resolve }
  | { kind: "task"; groups: { page: PageRef | null; key: Val | undefined; tasks: TaskOut[] }[]; count: number; truncated: boolean; resolve: Resolve };
/** The page a link names, among the pages the answer was made from (by path, or by name without its extension). */
export type Resolve = (link: LinkVal) => PageRef | null;

interface Scope {
  get(name: string): Val | undefined;
  entries(): [string, Val][];
}

/** A scope of `map` over `parent`: a name in the map hides the parent's. */
const scopeOf = (map: Map<string, Val>, parent?: Scope): Scope => ({
  get: (name) => (map.has(name) ? map.get(name) : parent?.get(name)),
  entries: () => [...(parent ? parent.entries().filter(([k]) => !map.has(k)) : []), ...map],
});

const fileOf = (p: DqlPage): ObjVal => {
  const base = p.path.split("/").pop() ?? p.path;
  const name = base.replace(/\.(md|markdown)$/i, "");
  const day = parseValue(name);
  const startOfDay = (ms: number): DateVal => { const d = new Date(ms); return { t: "date", ms: new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() }; };
  const ctime = p.ctimeMs ?? p.mtimeMs;
  const tags = p.tags.flatMap((t) => { const parts = t.split("/"); return parts.map((_, i) => `#${parts.slice(0, i + 1).join("/")}`); }).filter((t, i, all) => all.indexOf(t) === i);
  return {
    t: "obj",
    fields: {
      name, path: p.path, folder: p.path.includes("/") ? p.path.slice(0, p.path.lastIndexOf("/")) : "", ext: /\.([^.]+)$/.exec(base)?.[1] ?? "",
      link: { t: "link", path: p.path, display: null, notebook: p.notebook }, size: p.size ?? null,
      ctime: { t: "date", ms: ctime }, cday: startOfDay(ctime), mtime: { t: "date", ms: p.mtimeMs }, mday: startOfDay(p.mtimeMs),
      tags, etags: p.tags.map((t) => `#${t}`),
      day: isDate(day) ? day : null,
    },
  };
};

/** The values of a page: its front matter, then the inline fields of lines that are not list items. A front matter key wins; an
 *  inline key given more than once is a list. Keys are read by their Dataview name. */
export function pageScope(p: DqlPage, types?: TypeMap): Scope {
  const map = new Map<string, Val>();
  for (const [key, v] of Object.entries(p.props)) {
    const type = typeOf(types, key);
    map.set(fieldName(key), Array.isArray(v) ? v.map((x) => typedValue(type, x)) : typedValue(type, v));
  }
  const inline = new Map<string, Val[]>();
  for (const f of p.fields) {
    if (f.item) continue;
    const name = fieldName(f.key);
    if (map.has(name) && !inline.has(name)) continue;
    inline.set(name, [...(inline.get(name) ?? []), parseValue(f.value)]);
  }
  for (const [name, values] of inline) map.set(name, values.length === 1 ? values[0] : values);
  map.set("file", fileOf(p));
  return scopeOf(map);
}

const TIME_WORDS = new Set(["today", "now", "tomorrow", "yesterday", "sow", "eow", "som", "eom", "soy", "eoy"]);

function nowWord(name: string, now: Date): Val | undefined {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const at = (ms: number): DateVal => ({ t: "date", ms });
  switch (name) {
    case "now": return at(now.getTime());
    case "today": return at(day.getTime());
    case "tomorrow": return at(new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime());
    case "yesterday": return at(new Date(day.getFullYear(), day.getMonth(), day.getDate() - 1).getTime());
    case "sow": return at(bound(day.getTime(), "week", false));
    case "eow": return at(bound(day.getTime(), "week", true));
    case "som": return at(bound(day.getTime(), "month", false));
    case "eom": return at(bound(day.getTime(), "month", true));
    case "soy": return at(bound(day.getTime(), "year", false));
    case "eoy": return at(bound(day.getTime(), "year", true));
    default: return undefined;
  }
}

const num = (v: Val): number | null => (typeof v === "number" ? v : null);
const str = (v: Val): string | null => (typeof v === "string" ? v : isLink(v) ? v.path : null);
const list = (v: Val): Val[] | null => (Array.isArray(v) ? v : null);

/** A pattern from a query, with the length limit every regular expression of a query has. */
function pattern(source: string | null, flags = "", max = 200): RegExp | null {
  if (source === null || source.length > max) return null;
  try { return new RegExp(source, flags); } catch { return null; }
}

function call(fn: string, a: Val[], now: Date): Val {
  switch (fn) {
    case "contains": case "icontains": case "econtains": {
      const lower = fn === "icontains";
      const [x, y] = a;
      if (typeof x === "string") {
        const needle = show(y);
        // `econtains` is case-sensitive, as `contains` is: a piece of the text, or (for a list) a whole item.
        return lower ? x.toLowerCase().includes(needle.toLowerCase()) : x.includes(needle);
      }
      if (Array.isArray(x)) return x.some((i) => (lower && typeof i === "string" && typeof y === "string" ? i.toLowerCase() === y.toLowerCase() : eq(i, y)));
      return false;
    }
    case "containsword": {
      if (Array.isArray(a[0])) return a[0].map((item) => call("containsword", [item, a[1]], now));
      const [x, y] = [str(a[0]), str(a[1])];
      if (x === null || y === null || !y.trim()) return null;
      const word = pattern(`(^|[^\\p{L}\\p{N}_])${y.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}_])`, "iu");
      return word ? word.test(x) : null;
    }
    case "startswith": case "endswith": {
      const [x, y] = [str(a[0]), str(a[1])];
      return x === null || y === null ? null : fn === "startswith" ? x.startsWith(y) : x.endsWith(y);
    }
    case "length": return Array.isArray(a[0]) ? a[0].length : typeof a[0] === "string" ? Array.from(a[0]).length : isObj(a[0]) ? Object.keys(a[0].fields).length : null;
    case "lower": return typeof a[0] === "string" ? a[0].toLowerCase() : null;
    case "upper": return typeof a[0] === "string" ? a[0].toUpperCase() : null;
    case "default": return a[0] === null ? a[1] : a[0];
    case "choice": return truthy(a[0]) ? a[1] : a[2];
    case "regextest": case "regexmatch": {
      const [source, text] = [str(a[0]), str(a[1])];
      if (source === null || text === null || source.length > 200) return null;
      const re = pattern(fn === "regexmatch" ? `^(?:${source})$` : source, "", 300);
      return re ? re.test(text) : null;
    }
    case "regexreplace": {
      const [text, source, to] = [str(a[0]), str(a[1]), str(a[2])];
      const re = pattern(source, "g");
      return re && text !== null && to !== null ? text.replace(re, to) : null;
    }
    case "replace": {
      const [text, from, to] = [str(a[0]), str(a[1]), str(a[2])];
      return text === null || from === null || to === null || from === "" ? null : text.split(from).join(to);
    }
    case "split": {
      const [text, by] = [str(a[0]), str(a[1])];
      const re = by === null ? null : pattern(by);
      if (text === null || !re) return null;
      const parts = text.split(re).map((p) => (p === undefined ? "" : p));
      return typeof a[2] === "number" ? parts.slice(0, Math.max(0, a[2])) : parts;
    }
    case "substring": {
      const text = str(a[0]), from = num(a[1]), to = a[2] === undefined ? undefined : num(a[2]);
      return text === null || from === null || to === null ? null : Array.from(text).slice(from, to).join("");
    }
    case "truncate": {
      const text = str(a[0]), n = num(a[1]);
      if (text === null || n === null) return null;
      const suffix = a[2] === undefined ? "..." : show(a[2]);
      const chars = Array.from(text);
      return chars.length <= n ? text : chars.slice(0, Math.max(0, n - Array.from(suffix).length)).join("") + suffix;
    }
    case "padleft": case "padright": {
      const text = str(a[0]), n = num(a[1]);
      if (text === null || n === null) return null;
      const fill = a[2] === undefined ? " " : show(a[2]);
      return fill === "" ? text : fn === "padleft" ? text.padStart(n, fill) : text.padEnd(n, fill);
    }
    case "link": {
      const path = str(a[0]);
      return path === null ? null : { t: "link", path, display: a[1] === undefined || a[1] === null ? null : show(a[1]) };
    }
    case "date": {
      const v = a[0];
      if (isDate(v)) return v;
      if (isLink(v)) { const p = parseValue(v.path.split("/").pop()!.replace(/\.(md|markdown)$/i, "")); return isDate(p) ? p : null; }
      if (typeof v === "string") { const p = parseValue(v); return isDate(p) ? p : (nowWord(v.toLowerCase(), now) ?? null); }
      return null;
    }
    case "dur": {
      if (isDur(a[0])) return a[0];
      const d = typeof a[0] === "string" ? parseDur(a[0]) : null;
      return d ? dur(d) : null;
    }
    case "striptime": {
      if (!isDate(a[0])) return null;
      const d = new Date(a[0].ms);
      return { t: "date", ms: new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() };
    }
    case "dateformat": return isDate(a[0]) && typeof a[1] === "string" ? formatDate(a[0].ms, a[1]) : null;
    case "typeof": {
      const v = a[0];
      return v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "object" ? (v.t === "obj" ? "object" : v.t === "dur" ? "duration" : v.t) : typeof v;
    }
    case "number": { if (typeof a[0] === "number") return a[0]; const m = typeof a[0] === "string" ? /-?\d+(\.\d+)?/.exec(a[0]) : null; return m ? Number(m[0]) : null; }
    case "string": return show(a[0]);
    case "round": { const n = num(a[0]); const d = a[1] === undefined ? 0 : num(a[1]); return n === null || d === null ? null : Math.round(n * 10 ** d) / 10 ** d; }
    case "trunc": return num(a[0]) === null ? null : Math.trunc(a[0] as number);
    case "floor": return num(a[0]) === null ? null : Math.floor(a[0] as number);
    case "ceil": return num(a[0]) === null ? null : Math.ceil(a[0] as number);
    case "abs": return num(a[0]) === null ? null : Math.abs(a[0] as number);
    case "min": case "max": case "firstvalue": {
      const flat = a.flatMap((x) => (Array.isArray(x) ? x : [x])).filter((x) => x !== null);
      if (!flat.length) return null;
      if (fn === "firstvalue") return flat[0];
      return flat.reduce((best, x) => ((order(x, best) < 0) === (fn === "min") ? x : best));
    }
    case "sum": case "product": case "average": {
      const items = list(a[0]) ?? [a[0]];
      const nums = items.filter((x) => x !== null);
      if (nums.some((x) => typeof x !== "number")) return null;
      if (fn === "sum") return (nums as number[]).reduce((s, x) => s + x, 0);
      if (fn === "product") return (nums as number[]).reduce((s, x) => s * x, 1);
      return nums.length ? (nums as number[]).reduce((s, x) => s + x, 0) / nums.length : null;
    }
    case "list": case "array": return a;
    case "reverse": return list(a[0]) ? [...(a[0] as Val[])].reverse() : null;
    case "sort": return list(a[0]) ? [...(a[0] as Val[])].sort(order) : null;
    case "unique": { const l = list(a[0]); return l ? l.filter((x, i) => l.findIndex((y) => eq(x, y)) === i) : null; }
    case "flat": {
      const l = list(a[0]), depth = a[1] === undefined ? 1 : num(a[1]);
      const flatten = (xs: Val[], d: number): Val[] => xs.flatMap((x) => (Array.isArray(x) && d > 0 ? flatten(x, d - 1) : [x]));
      return l && depth !== null ? flatten(l, depth) : null;
    }
    case "slice": {
      const l = list(a[0]), from = a[1] === undefined ? 0 : num(a[1]), to = a[2] === undefined ? undefined : num(a[2]);
      return l && from !== null && to !== null ? l.slice(from, to) : null;
    }
    case "join": { const l = list(a[0]); return l ? l.map(show).join(a[1] === undefined ? ", " : show(a[1])) : null; }
    case "nonnull": { const l = list(a[0]); return l ? l.filter((x) => x !== null) : null; }
    case "all": case "any": case "none": {
      // A list, or the values themselves: `all([1, 2])` and `all(1, 2)`.
      const l = a.length === 1 ? list(a[0]) ?? [a[0]] : a;
      return fn === "all" ? l.every(truthy) : fn === "any" ? l.some(truthy) : !l.some(truthy);
    }
    default: throw new DqlError(`Unknown function ${fn}`);
  }
}

/** One part of a date, or of a duration counted in that unit. */
function memberOf(o: Val, name: string): Val {
  if (isObj(o)) return own(o.fields, name) ?? own(o.fields, fieldName(name)) ?? null;
  if (isDate(o)) {
    const d = new Date(o.ms);
    const parts: Record<string, number> = { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), hour: d.getHours(), minute: d.getMinutes(), second: d.getSeconds(), weekday: d.getDay() || 7 };
    return own(parts, name.toLowerCase()) ?? null;
  }
  if (isDur(o)) return durIn(o, name);
  // A list's member is the member of each item (`rows.file.name`).
  if (Array.isArray(o)) return o.map((x) => memberOf(x, name));
  return null;
}

/** A date for `ms`, or null when it is past the range a date has. */
const moment = (ms: number): DateVal | null => (Number.isFinite(ms) && !Number.isNaN(new Date(ms).getTime()) ? { t: "date", ms } : null);

/** `+ - * /` over dates, durations, numbers, text and lists. A pair it has no meaning for is null. */
function arithmetic(op: string, l: Val, r: Val): Val {
  if (op === "+") {
    if (typeof l === "number" && typeof r === "number") return l + r;
    if (isDate(l) && isDur(r)) return moment(addDur(l.ms, r));
    if (isDur(l) && isDate(r)) return moment(addDur(r.ms, l));
    if (isDur(l) && isDur(r)) return dur(addDurs(l, r));
    if (typeof l === "string" || typeof r === "string") return l === null || r === null ? null : show(l) + show(r);
    if (Array.isArray(l) && Array.isArray(r)) return [...l, ...r];
    return null;
  }
  if (op === "-") {
    if (typeof l === "number" && typeof r === "number") return l - r;
    if (isDate(l) && isDur(r)) return moment(addDur(l.ms, r, -1));
    if (isDur(l) && isDur(r)) return dur(addDurs(l, scaleDur(r, -1)));
    if (isDate(l) && isDate(r)) {
      // Two days with no time in them are a whole number of days apart, whatever the clocks did between them.
      const midnight = (ms: number) => { const d = new Date(ms); return d.getHours() === 0 && d.getMinutes() === 0 && d.getSeconds() === 0 && d.getMilliseconds() === 0; };
      const whole = midnight(l.ms) && midnight(r.ms);
      return dur({ years: 0, months: 0, days: whole ? Math.round((l.ms - r.ms) / DAY) : 0, ms: whole ? 0 : l.ms - r.ms });
    }
    return null;
  }
  if (op === "*") {
    if (typeof l === "number" && typeof r === "number") return l * r;
    if (isDur(l) && typeof r === "number") return dur(scaleDur(l, r));
    if (typeof l === "number" && isDur(r)) return dur(scaleDur(r, l));
    return null;
  }
  if (isDur(l) && typeof r === "number") return r === 0 ? null : dur(scaleDur(l, 1 / r));
  if (typeof l !== "number" || typeof r !== "number" || r === 0) return null;
  return op === "/" ? l / r : l % r;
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
    case "member": return memberOf(evalExpr(e.obj, scope, now), e.name);
    case "index": {
      const i = evalExpr(e.idx, scope, now);
      // `row["Field name"]` reads a field by a name that is not a plain word.
      if (e.obj.t === "id" && e.obj.name === "row" && typeof i === "string") return scope.get(fieldName(i)) ?? null;
      const o = evalExpr(e.obj, scope, now);
      if (Array.isArray(o) && typeof i === "number") return o[i < 0 ? o.length + i : i] ?? null;
      if (isObj(o) && typeof i === "string") return own(o.fields, i) ?? own(o.fields, fieldName(i)) ?? null;
      return null;
    }
    case "call": return call(e.fn, e.args.map((x) => evalExpr(x, scope, now)), now);
    case "list": return e.items.map((x) => evalExpr(x, scope, now));
    case "un": {
      const v = evalExpr(e.e, scope, now);
      if (e.op === "!") return !truthy(v);
      return typeof v === "number" ? -v : isDur(v) ? dur(scaleDur(v, -1)) : null;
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
        default: return arithmetic(e.op, l, r);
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
  const shown = displayText(raw, true);
  let text = "", at = 0;
  for (const f of lineFields(shown).fields.filter((x) => !x.bare)) { text += shown.slice(at, f.from); at = f.to; }
  text += shown.slice(at);
  return text.replace(/\s{2,}/g, " ").trim() || shown;
}

/** The status and marks of a task row: what the index read, else what its text says. */
function markOf(task: DqlPage["tasks"][number]): { status: string; statusType: StatusType; marks: TaskMarks } {
  const status = task.status ?? (task.done ? "x" : " ");
  const read = marksOf(task.text);
  const pick = <K extends keyof TaskMarks>(key: K): TaskMarks[K] => (task[key] !== undefined ? task[key] : read[key]) as TaskMarks[K];
  return {
    status, statusType: statusType(status) ?? (task.done ? "DONE" : "TODO"),
    marks: { scheduled: pick("scheduled"), start: pick("start"), created: pick("created"), doneDate: pick("doneDate"), cancelled: pick("cancelled"), recurrence: pick("recurrence") },
  };
}

/** The most rows a query holds between its clauses (the task cap of the index). */
const MAX_ROWS = 20_000;

type TaskRec = DqlPage["tasks"][number];
/** A row on its way through the clauses: a page, a task of a page, or a group of such rows. */
interface Row {
  scope: Scope;
  page: DqlPage | null;
  task?: TaskRec;
  /** The task's own inline fields. */
  own?: [string, string][];
  /** For a group: its key and the rows in it. */
  key?: Val;
  members?: Row[];
}

const objectOf = (scope: Scope): ObjVal => ({ t: "obj", fields: Object.fromEntries(scope.entries()) });

/** A string that is the same for values that are equal, to put the rows of one group together. */
function signature(v: Val): string {
  if (v === null) return "n";
  if (Array.isArray(v)) return `[${v.map(signature).join(",")}]`;
  if (typeof v !== "object") return `${typeof v}:${String(v)}`;
  if (isDate(v)) return `t:${v.ms}`;
  if (isDur(v)) return `u:${totalMs(v)}`;
  if (isLink(v)) return `l:${v.path.toLowerCase()}`;
  return `o:${JSON.stringify(v.fields)}`;
}

function group(rows: Row[], step: Extract<Step, { k: "group" }>, now: Date): Row[] {
  const groups = new Map<string, { key: Val; members: Row[] }>();
  for (const r of rows) {
    const key = evalExpr(step.e, r.scope, now);
    const sig = signature(key);
    const g = groups.get(sig);
    if (g) g.members.push(r); else groups.set(sig, { key, members: [r] });
  }
  // Groups come out by key, as Dataview's `GROUP BY` does; a missing key is last.
  return [...groups.values()].sort((x, y) => order(x.key, y.key)).map(({ key, members }) => {
    const map = new Map<string, Val>([["key", key], ["rows", members.map((m) => objectOf(m.scope))]]);
    if (step.name) map.set(fieldName(step.name), key);
    return { scope: scopeOf(map), page: null, key, members };
  });
}

/** One row for each item of a list (the row as it was for anything that is not a list), the item under `name`. A list with nothing
 *  in it leaves no row. */
function flatten(rows: Row[], step: Extract<Step, { k: "flatten" }>, now: Date): Row[] {
  const name = fieldName(step.name);
  const out: Row[] = [];
  for (const r of rows) {
    const v = evalExpr(step.e, r.scope, now);
    const items = Array.isArray(v) ? v : [v];
    // Chained FLATTENs multiply rows, so the rows a query holds are bounded.
    if (out.length + items.length > MAX_ROWS) throw new DqlError(`FLATTEN would make more than ${MAX_ROWS.toLocaleString("en-US")} rows. Narrow the query with FROM or WHERE first`);
    for (const item of items) out.push({ ...r, scope: scopeOf(new Map([[name, item]]), r.scope) });
  }
  return out;
}

/** The rows of the clauses, run in the order written. `cut` is set to the limit that dropped rows. */
function runSteps(rows: Row[], steps: Step[], now: Date, cut: { n: number | null }): Row[] {
  for (const s of steps) {
    if (s.k === "where") rows = rows.filter((r) => truthy(evalExpr(s.e, r.scope, now)));
    else if (s.k === "sort") rows = sortRows(rows, s.keys, now, (r) => r.scope);
    else if (s.k === "limit") { if (rows.length > s.n) cut.n = s.n; rows = rows.slice(0, s.n); }
    else if (s.k === "group") rows = group(rows, s, now);
    else rows = flatten(rows, s, now);
  }
  return rows;
}

/** The links of the pages a query read, by path and by name, for the links its answer shows. */
function resolver(pages: DqlPage[]): Resolve {
  const byPath = new Map<string, PageRef>(), byName = new Map<string, PageRef>();
  for (const p of pages) {
    const lower = p.path.toLowerCase(), bare = lower.replace(/\.(md|markdown)$/, "");
    const ref = refOf(p);
    if (!byPath.has(lower)) byPath.set(lower, ref);
    if (!byPath.has(bare)) byPath.set(bare, ref);
    const name = bare.split("/").pop()!;
    if (!byName.has(name)) byName.set(name, ref);
  }
  return (link) => {
    if (link.notebook) return { notebook: link.notebook, path: link.path, title: show(link) };
    const key = link.path.toLowerCase().replace(/\.(md|markdown)$/, "");
    return byPath.get(key) ?? (key.includes("/") ? null : byName.get(key) ?? null);
  };
}

/** Run a query over the pages the index returned. Throws a `DqlError` for what only shows while running. */
export function evaluate(q: DqlQuery, data: DqlData, now: Date = new Date()): DqlOutput {
  const pages = data.pages.filter((p) => !q.from || inSource(q.from, p));
  const scopeOfPage = (p: DqlPage) => pageScope(p, data.types?.[p.notebook]);
  const resolve = resolver(data.pages);
  const cut: { n: number | null } = { n: null };
  let rows: Row[] = [];
  if (q.kind === "task") {
    for (const page of pages) {
      const inherited = scopeOfPage(page);
      for (const task of page.tasks) {
        const names = new Map<string, Val[]>();
        const fields: [string, string][] = [];
        for (const f of page.fields) {
          if (!f.item || f.line !== task.line) continue;
          fields.push([f.key, f.value]);
          names.set(fieldName(f.key), [...(names.get(fieldName(f.key)) ?? []), parseValue(f.value)]);
        }
        const base = new Map<string, Val>([
          ["text", shownTaskText(task.text)], ["completed", task.done], ["checked", markOf(task).status !== " "], ["status", markOf(task).status], ["line", task.line],
          ["path", page.path], ["link", { t: "link", path: page.path, display: null, notebook: page.notebook }],
        ]);
        if (task.due) base.set("due", parseValue(task.due));
        if (task.owner) base.set("owner", task.owner);
        if (task.priority) base.set("priority", task.priority);
        const marks = markOf(task).marks;
        for (const [name, value] of [["scheduled", marks.scheduled], ["start", marks.start], ["created", marks.created], ["completion", marks.doneDate], ["cancelled", marks.cancelled]] as const) {
          if (value) base.set(name, parseValue(value));
        }
        if (marks.recurrence) base.set("repeat", marks.recurrence);
        for (const [k, v] of names) base.set(k, v.length === 1 ? v[0] : v);
        rows.push({ scope: scopeOf(base, inherited), page, task, own: fields });
      }
    }
  } else rows = pages.map((page) => ({ scope: scopeOfPage(page), page }));
  rows = runSteps(rows, q.steps, now, cut);
  const out = (r: Row): RowOut => ({ page: r.page ? refOf(r.page) : null, key: r.members ? r.key : undefined });

  if (q.kind === "list") {
    return {
      kind: "list", truncated: data.truncated, limit: cut.n, withoutId: q.withoutId, resolve,
      rows: rows.map((r) => ({ ...out(r), value: q.show ? evalExpr(q.show, r.scope, now) : undefined })),
    };
  }
  if (q.kind === "table") {
    const grouped = rows.some((r) => r.members) || q.steps.some((s) => s.k === "group");
    return {
      kind: "table", truncated: data.truncated, limit: cut.n, resolve,
      idHeader: q.withoutId ? null : grouped ? "Group" : "File",
      headers: q.columns.map((c) => c.name),
      rows: rows.map((r) => ({ ...out(r), cells: q.columns.map((c) => evalExpr(c.expr, r.scope, now)) })),
    };
  }
  const taskOf = (r: Row): TaskOut => ({ page: refOf(r.page!), line: r.task!.line, done: r.task!.done, due: r.task!.due ?? null, ...markOf(r.task!), raw: r.task!.text, text: shownTaskText(r.task!.text), fields: r.own ?? [], sha256: r.page!.sha256 });
  const groups: { page: PageRef | null; key: Val | undefined; tasks: TaskOut[] }[] = [];
  let count = 0;
  if (rows.some((r) => r.members)) {
    for (const r of rows) {
      const tasks = (r.members ?? []).map(taskOf);
      count += tasks.length;
      groups.push({ page: null, key: r.key, tasks });
    }
  } else {
    const at = new Map<string, number>();
    for (const r of rows) {
      const key = `${r.page!.notebook}:${r.page!.path}`;
      if (!at.has(key)) { at.set(key, groups.length); groups.push({ page: refOf(r.page!), key: undefined, tasks: [] }); }
      groups[at.get(key)!].tasks.push(taskOf(r));
      count++;
    }
  }
  return { kind: "task", groups, count, truncated: data.truncated, resolve };
}

/** `rows` ordered by the sort keys (the first key decides, then the next). */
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
  const data = (await invoke<DqlData>("index_dql", { query: { from: { notebooks: [], folder, tag }, tasks: q.kind === "task" } })) ?? { pages: [], truncated: false };
  // Each notebook's types decide how its pages' properties compare; a map that cannot be read leaves the old reading.
  const ids = [...new Set(data.pages.map((p) => p.notebook))];
  const maps = await Promise.all(ids.map((id) => loadTypes(id).catch(() => ({} as TypeMap))));
  return evaluate(q, { ...data, types: Object.fromEntries(ids.map((id, i) => [id, maps[i]])) });
}
