// Bases expressions (OBS-2 Stage H): the expression language of a `.base` file, read and evaluated here without running any
// JavaScript. It is a fixed grammar (literals, properties, operators, method calls) and a fixed list of functions; anything
// else is an error that the cell or the filter shows, never a crash.
//
// Values are null, boolean, number, string, a date (`DateV`, local milliseconds), a duration (`DurV`), a link and a list. A
// property read from a row is typed by its Stage G type (a number, a checkbox, a date or a list as typed), and one with no
// type is guessed the way the index compares it (a number, `true` or `false`, else text). Strings compare without regard to
// case, as the index does. A missing property is null and arithmetic or a method on null gives null.
import { folderOf } from "../../lib/notebooks";
import { formatDate as momentFormat } from "./daily";
import { DAY, formatDur, durIn, addDur, parseDur, totalMs, type Dur } from "./dqlDates";
import { dateValue, typeOf, type PropType, type TypeMap } from "./propertyTypes";
import type { QueryRow } from "./queries";

export interface DateV { t: "date"; ms: number }
export interface DurV { t: "dur"; d: Dur }
export interface LinkV { t: "link"; path: string; text: string | null }
export type Val = null | boolean | number | string | DateV | DurV | LinkV | Val[];

/** An expression that cannot be read or run; the message is short enough for a cell. */
export class ExprError extends Error {}
/** Data or a function a Base does not have (tags and links are not in the index; a method it does not know): a filter on it
 *  decides nothing, a cell says so. */
export class Unavailable extends ExprError {}

export type Ast =
  | { n: "lit"; v: Val }
  | { n: "id"; name: string }
  | { n: "mem"; obj: Ast; name: string }
  | { n: "idx"; obj: Ast; idx: Ast }
  | { n: "call"; fn: Ast; args: Ast[] }
  | { n: "un"; op: "!" | "-"; x: Ast }
  | { n: "bin"; op: string; a: Ast; b: Ast }
  | { n: "list"; items: Ast[] };

// ---- reading ---------------------------------------------------------------------------------------------------------

type Tok = { t: "num" | "str" | "id" | "op" | "end"; v: string | number; at: number };
const MAX_SOURCE = 2000;
const MAX_DEPTH = 64;
const OPS = ["==", "!=", ">=", "<=", "&&", "||", ">", "<", "+", "-", "*", "/", "%", "!", "(", ")", "[", "]", ",", "."];

function lex(src: string): Tok[] {
  const out: Tok[] = [];
  for (let i = 0; i < src.length;) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (/\d/.test(c)) {
      const m = /^\d+(?:\.\d+)?(?:[eE][-+]?\d+)?/.exec(src.slice(i))!;
      out.push({ t: "num", v: Number(m[0]), at: i });
      i += m[0].length;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1, text = "";
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\" && j + 1 < src.length) { const e = src[j + 1]; text += e === "n" ? "\n" : e === "t" ? "\t" : e; j += 2; } else text += src[j++];
      }
      if (j >= src.length) throw new ExprError("A string is not closed");
      out.push({ t: "str", v: text, at: i });
      i = j + 1;
      continue;
    }
    const id = /^[A-Za-z_$][\w$]*/.exec(src.slice(i));
    if (id) { out.push({ t: "id", v: id[0], at: i }); i += id[0].length; continue; }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (!op) throw new ExprError(`Unexpected "${c}" at ${i + 1}`);
    out.push({ t: "op", v: op, at: i });
    i += op.length;
  }
  out.push({ t: "end", v: "", at: src.length });
  return out;
}

class Parser {
  private p = 0;
  private depth = 0;
  constructor(private toks: Tok[]) {}
  private get tok() { return this.toks[this.p]; }
  private isOp(v: string) { return this.tok.t === "op" && this.tok.v === v; }
  private eat(v: string) { if (this.isOp(v)) { this.p++; return true; } return false; }
  private expect(v: string) { if (!this.eat(v)) throw new ExprError(`Expected "${v}" at ${this.tok.at + 1}`); }
  private deeper<T>(f: () => T): T {
    if (++this.depth > MAX_DEPTH) throw new ExprError("The expression nests too deeply");
    try { return f(); } finally { this.depth--; }
  }

  parse(): Ast {
    const ast = this.or();
    if (this.tok.t !== "end") throw new ExprError(`Unexpected ${this.tok.t === "op" ? `"${this.tok.v}"` : "text"} at ${this.tok.at + 1}`);
    return ast;
  }
  private binary(next: () => Ast, ops: string[]): Ast {
    let a = next();
    for (;;) {
      const op = ops.find((o) => this.isOp(o));
      if (!op) return a;
      this.p++;
      a = { n: "bin", op, a, b: next() };
    }
  }
  private or(): Ast { return this.binary(() => this.and(), ["||"]); }
  private and(): Ast { return this.binary(() => this.eq(), ["&&"]); }
  private eq(): Ast { return this.binary(() => this.cmp(), ["==", "!="]); }
  private cmp(): Ast { return this.binary(() => this.add(), [">=", "<=", ">", "<"]); }
  private add(): Ast { return this.binary(() => this.mul(), ["+", "-"]); }
  private mul(): Ast { return this.binary(() => this.unary(), ["*", "/", "%"]); }
  private unary(): Ast {
    return this.deeper(() => {
      if (this.eat("!")) return { n: "un", op: "!", x: this.unary() };
      if (this.eat("-")) return { n: "un", op: "-", x: this.unary() };
      return this.postfix();
    });
  }
  private postfix(): Ast {
    let a = this.primary();
    for (;;) {
      if (this.eat(".")) {
        const t = this.tok;
        if (t.t !== "id") throw new ExprError(`Expected a name after "." at ${t.at + 1}`);
        this.p++;
        a = { n: "mem", obj: a, name: t.v as string };
      } else if (this.eat("[")) {
        const idx = this.or();
        this.expect("]");
        a = { n: "idx", obj: a, idx };
      } else if (this.isOp("(")) {
        if (a.n !== "id" && a.n !== "mem") throw new ExprError(`Only a function or a method can be called, at ${this.tok.at + 1}`);
        this.p++;
        const args: Ast[] = [];
        if (!this.eat(")")) {
          do args.push(this.or()); while (this.eat(","));
          this.expect(")");
        }
        a = { n: "call", fn: a, args };
      } else return a;
    }
  }
  private primary(): Ast {
    return this.deeper(() => {
      const t = this.tok;
      if (t.t === "num") { this.p++; return { n: "lit", v: t.v as number }; }
      if (t.t === "str") { this.p++; return { n: "lit", v: t.v as string }; }
      if (t.t === "id") {
        this.p++;
        if (t.v === "true" || t.v === "false") return { n: "lit", v: t.v === "true" };
        if (t.v === "null") return { n: "lit", v: null };
        return { n: "id", name: t.v as string };
      }
      if (this.eat("(")) { const e = this.or(); this.expect(")"); return e; }
      if (this.eat("[")) {
        const items: Ast[] = [];
        if (!this.eat("]")) {
          do items.push(this.or()); while (this.eat(","));
          this.expect("]");
        }
        return { n: "list", items };
      }
      throw new ExprError(t.t === "end" ? "The expression ends too soon" : `Unexpected "${t.v}" at ${t.at + 1}`);
    });
  }
}

/** The expression `source` says; throws an `ExprError` that names the place when it is not one. */
export function parseBasesExpr(source: string): Ast {
  if (source.length > MAX_SOURCE) throw new ExprError("The expression is too long");
  if (!source.trim()) throw new ExprError("The expression is empty");
  return new Parser(lex(source)).parse();
}

// ---- values ----------------------------------------------------------------------------------------------------------

const NUMBER = /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/;
const p2 = (n: number) => String(n).padStart(2, "0");

/** Local milliseconds of `YYYY-MM-DD` or `YYYY-MM-DD[T ]HH:mm[:ss]`, or null when the text is not a real day and time. */
export function parseLocal(text: string): number | null {
  if (dateValue(text) === null) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(text.trim());
  if (!m) return null;
  const d = new Date(2000, 0, 1);
  d.setFullYear(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  d.setHours(Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0), 0);
  return d.getTime();
}

const isDate = (v: Val): v is DateV => typeof v === "object" && v !== null && !Array.isArray(v) && v.t === "date";
const isDur = (v: Val): v is DurV => typeof v === "object" && v !== null && !Array.isArray(v) && v.t === "dur";
const isLink = (v: Val): v is LinkV => typeof v === "object" && v !== null && !Array.isArray(v) && v.t === "link";
export const date = (ms: number): DateV => ({ t: "date", ms });
const dur = (ms: number): DurV => ({ t: "dur", d: { years: 0, months: 0, days: 0, ms } });

export function typeName(v: Val): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "list";
  if (typeof v === "object") return v.t === "dur" ? "duration" : v.t;
  return typeof v;
}

const fmtNum = (n: number) => (Number.isInteger(n) || !Number.isFinite(n) ? String(n) : String(Math.round(n * 1e6) / 1e6));
/** A value as the text a cell shows. */
export function show(v: Val): string {
  if (v === null) return "";
  if (typeof v === "number") return fmtNum(v);
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return v.map(show).join(", ");
  if (v.t === "date") {
    const d = new Date(v.ms);
    if (Number.isNaN(d.getTime())) return "";
    const day = `${String(d.getFullYear()).padStart(4, "0")}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
    return d.getHours() || d.getMinutes() || d.getSeconds() ? `${day} ${p2(d.getHours())}:${p2(d.getMinutes())}` : day;
  }
  if (v.t === "dur") return formatDur(v.d);
  return v.text ?? v.path.split("/").pop() ?? v.path;
}

/** JavaScript's rule, for what a filter or `if` accepts as true: null, false, 0, NaN and "" are false. */
export const truthy = (v: Val): boolean => !(v === null || v === false || v === 0 || v === "" || (typeof v === "number" && Number.isNaN(v)));

/** A scalar read from text under a property type; with no type it is a number or a boolean when it looks like one. */
function scalar(s: string, type: PropType | undefined): Val {
  switch (type) {
    case "number": return NUMBER.test(s) ? Number(s) : s;
    case "checkbox": { const t = s.trim().toLowerCase(); return t === "true" ? true : t === "false" ? false : s; }
    case "date": case "datetime": { const ms = parseLocal(s); return ms === null ? s : date(ms); }
    case undefined: { if (NUMBER.test(s)) return Number(s); const t = s.trim().toLowerCase(); return t === "true" ? true : t === "false" ? false : s; }
    default: return s;
  }
}

/** The value of a property as the index holds it, by the property's type. */
export function propValue(raw: string | string[] | undefined, type: PropType | undefined): Val {
  if (raw === undefined) return null;
  const list = type === "multitext" || type === "tags" || type === "aliases";
  if (Array.isArray(raw)) return raw.map((s) => (type === undefined ? s : scalar(s, type)));
  if (list) return raw === "" ? [] : [raw];
  return scalar(raw, type);
}

/** A strict order on two values of one kind (a date and a text that reads as a date count as dates), or null when they do not
 *  compare. Text compares without regard to case. */
export function order(a: Val, b: Val): number | null {
  if (a === null || b === null) return null;
  const asMs = (v: Val): number | null => (isDate(v) ? v.ms : isDur(v) ? totalMs(v.d) : typeof v === "number" ? v : null);
  if (typeof a === "number" && typeof b === "number") return a === b ? 0 : a < b ? -1 : a > b ? 1 : null;
  if (typeof a === "string" && typeof b === "string") { const [x, y] = [a.toLowerCase(), b.toLowerCase()]; return x < y ? -1 : x > y ? 1 : 0; }
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  if (isDate(a) && typeof b === "string") { const m = parseLocal(b); return m === null ? null : Math.sign(a.ms - m); }
  if (typeof a === "string" && isDate(b)) { const m = parseLocal(a); return m === null ? null : Math.sign(m - b.ms); }
  if ((isDate(a) && isDate(b)) || (isDur(a) && (isDur(b) || typeof b === "number")) || (typeof a === "number" && isDur(b))) return Math.sign(asMs(a)! - asMs(b)!);
  if (isLink(a) && isLink(b)) return a.path === b.path ? 0 : a.path < b.path ? -1 : 1;
  return null;
}

export function equal(a: Val, b: Val): boolean {
  if (a === null || b === null) return a === b;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => equal(x, b[i]));
  return order(a, b) === 0;
}

/** The place of a kind of value in a sort: null, booleans, numbers and durations, dates, text, links, lists. */
const rank = (v: Val): number => (v === null ? 0 : typeof v === "boolean" ? 1 : typeof v === "number" || isDur(v) ? 2 : isDate(v) ? 3 : typeof v === "string" ? 4 : isLink(v) ? 5 : 6);

/** A total order for sorting (it is transitive): values are ordered by kind first, then within the kind (numbers by value with
 *  NaN last, text without regard to case, lists by what they show as). */
export function compareVal(a: Val, b: Val): number {
  const r = rank(a) - rank(b);
  if (r !== 0) return r;
  if (typeof a === "number" && typeof b === "number" && (Number.isNaN(a) || Number.isNaN(b))) return Number(Number.isNaN(a)) - Number(Number.isNaN(b));
  const o = rank(a) === 6 ? null : order(a, b);
  if (o !== null) return o;
  const [x, y] = [show(a).toLowerCase(), show(b).toLowerCase()];
  return x < y ? -1 : x > y ? 1 : 0;
}

/** The duration `text` says in the units Bases uses (`M` is a month, `m` a minute), or null. */
export function parseDuration(text: string): Dur | null {
  return parseDur(text.trim().replace(/(-?\d+(?:\.\d+)?)\s*M(?![a-zA-Z])/g, "$1 mo"));
}

// ---- running ---------------------------------------------------------------------------------------------------------

/** The formulas of a base, read once, and the property types the rows are read with. */
export interface Formulas {
  defs: Record<string, { ast: Ast } | { error: string }>;
  types?: TypeMap;
}
const has = (rec: object, key: string) => Object.prototype.hasOwnProperty.call(rec, key);

export function makeFormulas(source: Record<string, string>, types?: TypeMap): Formulas {
  const defs: Formulas["defs"] = {};
  for (const [name, text] of Object.entries(source)) {
    try { defs[name] = { ast: parseBasesExpr(text) }; } catch (e) { defs[name] = { error: e instanceof Error ? e.message : String(e) }; }
  }
  return { defs, types };
}

/** The steps (nodes run, items made) one row's evaluation may take, all its formulas together. */
const MAX_STEPS = 200_000;
const MAX_TEXT = 100_000;
const NO_ROW: QueryRow = { notebook: "", path: "", title: "", hash: "", props: {} };
const UNAVAILABLE = ["tags", "links", "embeds", "backlinks", "properties"];

class Ctx {
  private cache = new Map<string, { v: Val } | { e: ExprError }>();
  private stack = new Set<string>();
  locals: Record<string, Val>[] = [];
  readonly now = Date.now();
  /** What is left of the row's budget of steps and produced items; nested list callbacks cannot run past it. */
  private left = MAX_STEPS;
  constructor(readonly row: QueryRow, readonly fx: Formulas) {}

  tick(n = 1) {
    this.left -= n;
    if (this.left < 0) throw new ExprError("The expression is too large to compute");
  }

  formula(name: string): Val {
    const def = has(this.fx.defs, name) ? this.fx.defs[name] : undefined;
    if (!def) throw new ExprError(`Formula "${name}" is not defined`);
    if ("error" in def) throw new ExprError(def.error);
    const hit = this.cache.get(name);
    if (hit) { if ("e" in hit) throw hit.e; return hit.v; }
    if (this.stack.has(name)) throw new ExprError(`Formula "${name}" refers to itself`);
    this.stack.add(name);
    const saved = this.locals;
    this.locals = [];
    try {
      const v = run(def.ast, this);
      this.cache.set(name, { v });
      return v;
    } catch (e) {
      if (e instanceof ExprError) this.cache.set(name, { e });
      throw e;
    } finally {
      this.locals = saved;
      this.stack.delete(name);
    }
  }
}

const fileLink = (row: QueryRow): LinkV => ({ t: "link", path: row.path, text: null });

function fileProp(c: Ctx, name: string): Val {
  const { row } = c;
  const base = row.path.split("/").pop() ?? row.path;
  switch (name) {
    case "name": return base;
    case "basename": return base.includes(".") ? base.slice(0, base.lastIndexOf(".")) : base;
    case "path": return row.path;
    case "folder": return folderOf(row.path);
    case "ext": return base.includes(".") ? base.slice(base.lastIndexOf(".") + 1).toLowerCase() : "";
    case "mtime": return row.mtimeMs === undefined ? null : date(row.mtimeMs);
    case "ctime": return row.ctimeMs === undefined || row.ctimeMs <= 0 ? null : date(row.ctimeMs);
    case "size": return row.size === undefined ? null : row.size;
    default:
      if (UNAVAILABLE.includes(name)) throw new Unavailable(`file.${name} is not read from the index`);
      throw new Unavailable(`file.${name} is not a file property`);
  }
}

const asciiLower = (s: string) => s.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
const NAMESPACES = ["note", "file", "formula"];
const nsOf = (n: Ast, c: Ctx): string | null => (n.n === "id" && NAMESPACES.includes(n.name) && !c.locals.some((l) => has(l, n.name)) ? n.name : null);

function lookup(c: Ctx, name: string): Val {
  for (let i = c.locals.length - 1; i >= 0; i--) if (has(c.locals[i], name)) return c.locals[i][name];
  if (name === "file") return fileLink(c.row);
  if (name === "note" || name === "formula") throw new ExprError(`${name} needs a property name: ${name}.name`);
  if (name === "this") throw new Unavailable("this is not supported here");
  return noteValue(c, name);
}

/** A property of the page, read as its own property only (`constructor` and `__proto__` are not properties). */
const noteValue = (c: Ctx, key: string): Val => (has(c.row.props, key) ? propValue(c.row.props[key], typeOf(c.fx.types, key)) : null);

function member(c: Ctx, space: string, name: string): Val {
  if (space === "note") return noteValue(c, name);
  if (space === "file") return fileProp(c, name);
  return c.formula(name);
}

const DATE_FIELDS: Record<string, (d: Date) => number> = {
  year: (d) => d.getFullYear(), month: (d) => d.getMonth() + 1, day: (d) => d.getDate(),
  hour: (d) => d.getHours(), minute: (d) => d.getMinutes(), second: (d) => d.getSeconds(), millisecond: (d) => d.getMilliseconds(),
};

function field(v: Val, name: string): Val {
  if (v === null) return null;
  if (name === "length" && (typeof v === "string" || Array.isArray(v))) return v.length;
  if (isDate(v) && has(DATE_FIELDS, name)) return DATE_FIELDS[name](new Date(v.ms));
  if (isDur(v)) { const n = durIn(v.d, name); if (n !== null) return n; }
  if (isLink(v) && name === "path") return v.path;
  throw new Unavailable(`${typeName(v)} has no field "${name}"`);
}

const num = (v: Val, what: string): number => {
  if (typeof v === "number") return v;
  if (isDur(v)) return totalMs(v.d);
  throw new ExprError(`${what} needs a number, not ${typeName(v)}`);
};
const str = (v: Val): string => (typeof v === "string" ? v : show(v));

function toDur(v: Val): Dur {
  if (isDur(v)) return v.d;
  if (typeof v === "number") return { years: 0, months: 0, days: 0, ms: v };
  if (typeof v === "string") { const d = parseDuration(v); if (d) return d; throw new ExprError(`"${v}" is not a duration`); }
  throw new ExprError(`${typeName(v)} is not a duration`);
}

function arith(op: string, a: Val, b: Val): Val {
  if (a === null || b === null) return null;
  if (isDate(a) && (op === "+" || op === "-")) {
    if (op === "-" && isDate(b)) return dur(a.ms - b.ms);
    if (op === "+" && typeof b === "string" && !parseDuration(b)) return str(a) + b;
    const ms = addDur(a.ms, toDur(b), op === "+" ? 1 : -1);
    if (Number.isNaN(ms) || Math.abs(ms) > 8.64e15) throw new ExprError("The date is out of range");
    return date(ms);
  }
  if (isDur(a) && (isDur(b) || typeof b === "number") && (op === "+" || op === "-")) {
    const [x, y] = [totalMs(a.d), num(b, op)];
    return dur(op === "+" ? x + y : x - y);
  }
  if (isDur(a) && typeof b === "number" && (op === "*" || op === "/")) {
    if (op === "/" && b === 0) throw new ExprError("Division by zero");
    return dur(op === "*" ? totalMs(a.d) * b : totalMs(a.d) / b);
  }
  if (op === "+" && (typeof a === "string" || typeof b === "string")) {
    const joined = str(a) + str(b);
    if (joined.length > MAX_TEXT) throw new ExprError("The text is too long");
    return joined;
  }
  if (typeof a === "number" && typeof b === "number") {
    if ((op === "/" || op === "%") && b === 0) throw new ExprError("Division by zero");
    return op === "+" ? a + b : op === "-" ? a - b : op === "*" ? a * b : op === "/" ? a / b : a % b;
  }
  throw new ExprError(`Cannot use ${op} on ${typeName(a)} and ${typeName(b)}`);
}

function run(n: Ast, c: Ctx): Val {
  c.tick();
  switch (n.n) {
    case "lit": return n.v;
    case "id": return lookup(c, n.name);
    case "list": return n.items.map((i) => run(i, c));
    case "mem": {
      const space = nsOf(n.obj, c);
      return space ? member(c, space, n.name) : field(run(n.obj, c), n.name);
    }
    case "idx": {
      const space = nsOf(n.obj, c);
      const i = run(n.idx, c);
      if (space) return member(c, space, str(i));
      const o = run(n.obj, c);
      if (o === null) return null;
      if (Array.isArray(o) && typeof i === "number") return o[i] ?? null;
      if (typeof o === "string" && typeof i === "number") return o[i] ?? null;
      throw new ExprError(`Cannot index ${typeName(o)} by ${typeName(i)}`);
    }
    case "un": {
      const v = run(n.x, c);
      if (n.op === "!") return !truthy(v);
      return v === null ? null : isDur(v) ? dur(-totalMs(v.d)) : -num(v, "-");
    }
    case "bin": {
      if (n.op === "&&") { const a = run(n.a, c); return truthy(a) ? run(n.b, c) : a; }
      if (n.op === "||") { const a = run(n.a, c); return truthy(a) ? a : run(n.b, c); }
      const [a, b] = [run(n.a, c), run(n.b, c)];
      switch (n.op) {
        case "==": return equal(a, b);
        case "!=": return !equal(a, b);
        case ">": case "<": case ">=": case "<=": {
          const o = order(a, b);
          return o === null ? false : n.op === ">" ? o > 0 : n.op === "<" ? o < 0 : n.op === ">=" ? o >= 0 : o <= 0;
        }
        default: return arith(n.op, a, b);
      }
    }
    case "call": return call(n, c);
  }
}

// ---- functions and methods -------------------------------------------------------------------------------------------

const dayStart = (ms: number) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
const flat = (args: Val[]): Val[] => args.flatMap((a) => (Array.isArray(a) ? a : [a]));
const numbers = (args: Val[], fn: string): number[] => flat(args).filter((v) => v !== null).map((v) => num(v, fn));

function argCount(name: string, args: unknown[], min: number, max = min) {
  if (args.length < min || args.length > max) throw new ExprError(`${name}() takes ${min === max ? min : `${min} to ${max}`} argument${max === 1 ? "" : "s"}`);
}

function globalFn(name: string, a: Val[], c: Ctx): Val {
  switch (name) {
    case "now": argCount(name, a, 0); return date(c.now);
    case "today": argCount(name, a, 0); return date(dayStart(c.now));
    case "date": {
      argCount(name, a, 1);
      const v = a[0];
      if (v === null || isDate(v)) return v;
      if (typeof v === "number") return date(v);
      const ms = typeof v === "string" ? parseLocal(v) : null;
      if (ms === null) throw new ExprError(`"${show(v)}" is not a date`);
      return date(ms);
    }
    case "duration": { argCount(name, a, 1); if (a[0] === null) return null; return { t: "dur", d: toDur(a[0]) }; }
    case "number": {
      argCount(name, a, 1);
      const v = a[0];
      if (v === null || typeof v === "number") return v;
      if (typeof v === "boolean") return v ? 1 : 0;
      if (isDate(v)) return v.ms;
      if (isDur(v)) return totalMs(v.d);
      if (typeof v === "string" && NUMBER.test(v)) return Number(v);
      throw new ExprError(`"${show(v)}" is not a number`);
    }
    case "list": argCount(name, a, 1); return a[0] === null ? [] : Array.isArray(a[0]) ? a[0] : [a[0]];
    case "link": {
      argCount(name, a, 1, 2);
      if (a[0] === null) return null;
      const text = a[1] === undefined || a[1] === null ? null : str(a[1]);
      return { t: "link", path: isLink(a[0]) ? a[0].path : str(a[0]), text: text ?? (isLink(a[0]) ? a[0].text : null) };
    }
    case "min": case "max": {
      const ns = numbers(a, name);
      return ns.length ? (name === "min" ? Math.min(...ns) : Math.max(...ns)) : null;
    }
    case "escapeHTML": case "html": case "image": case "icon": case "file": case "random":
      throw new Unavailable(`${name}() is not supported here`);
    default: throw new Unavailable(`Unknown function ${name}()`);
  }
}

const RELATIVE: [string, number][] = [["year", 365 * DAY], ["month", 30 * DAY], ["day", DAY], ["hour", 3_600_000], ["minute", 60_000]];
function relative(ms: number, now: number): string {
  const diff = ms - now;
  const abs = Math.abs(diff);
  for (const [unit, size] of RELATIVE) {
    if (abs >= size) { const n = Math.floor(abs / size); const text = `${n} ${unit}${n === 1 ? "" : "s"}`; return diff < 0 ? `${text} ago` : `in ${text}`; }
  }
  return "just now";
}

function methodOn(o: Val, name: string, a: Val[], c: Ctx): Val {
  // Methods of every value.
  if (name === "isTruthy") return truthy(o);
  if (name === "toString") return show(o);
  if (name === "isType") { argCount(name, a, 1); return typeName(o) === str(a[0]); }
  if (name === "isEmpty") return o === null || o === "" || (Array.isArray(o) && o.length === 0);
  if (o === null) return null;
  if (typeof o === "string") {
    switch (name) {
      case "contains": argCount(name, a, 1); return o.includes(str(a[0]));
      case "containsAll": return flat(a).every((x) => o.includes(str(x)));
      case "containsAny": return flat(a).some((x) => o.includes(str(x)));
      case "startsWith": argCount(name, a, 1); return o.startsWith(str(a[0]));
      case "endsWith": argCount(name, a, 1); return o.endsWith(str(a[0]));
      case "lower": return o.toLowerCase();
      case "upper": return o.toUpperCase();
      case "title": return o.toLowerCase().replace(/(^|\s)(\S)/g, (_, s: string, ch: string) => s + ch.toUpperCase());
      case "trim": return o.trim();
      case "replace": argCount(name, a, 2); return o.split(str(a[0])).join(str(a[1]));
      case "repeat": { argCount(name, a, 1); const n = num(a[0], name); if (!Number.isInteger(n) || n < 0 || n * o.length > 10_000) throw new ExprError("repeat() is out of range"); return o.repeat(n); }
      case "reverse": return [...o].reverse().join("");
      case "slice": argCount(name, a, 1, 2); return o.slice(num(a[0], name), a[1] === undefined ? undefined : num(a[1], name));
      case "split": argCount(name, a, 1); return o.split(str(a[0]));
    }
  } else if (typeof o === "number") {
    switch (name) {
      case "abs": return Math.abs(o);
      case "ceil": return Math.ceil(o);
      case "floor": return Math.floor(o);
      case "round": { argCount(name, a, 0, 1); const k = 10 ** (a[0] === undefined ? 0 : Math.min(15, Math.max(0, num(a[0], name)))); return Math.round(o * k) / k; }
      case "toFixed": { argCount(name, a, 1); const d = num(a[0], name); if (!(d >= 0 && d <= 20)) throw new ExprError("toFixed() is out of range"); return o.toFixed(Math.floor(d)); }
    }
  } else if (isDate(o)) {
    switch (name) {
      case "date": return date(dayStart(o.ms));
      case "time": { const d = new Date(o.ms); return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`; }
      case "format": argCount(name, a, 1); return momentFormat(new Date(o.ms), str(a[0]));
      case "relative": return relative(o.ms, c.now);
    }
  } else if (Array.isArray(o)) {
    switch (name) {
      case "contains": argCount(name, a, 1); return o.some((x) => equal(x, a[0]));
      case "containsAll": return flat(a).every((y) => o.some((x) => equal(x, y)));
      case "containsAny": return flat(a).some((y) => o.some((x) => equal(x, y)));
      case "join": argCount(name, a, 0, 1); return o.map(show).join(a[0] === undefined ? "," : str(a[0]));
      case "reverse": return [...o].reverse();
      case "slice": argCount(name, a, 1, 2); return o.slice(num(a[0], name), a[1] === undefined ? undefined : num(a[1], name));
      case "sort": return [...o].sort(compareVal);
      case "unique": return o.filter((x, i) => o.findIndex((y) => equal(x, y)) === i);
      case "flat": return o.flatMap((x) => (Array.isArray(x) ? x : [x]));
      case "sum": return numbers([o], name).reduce((s, x) => s + x, 0);
      case "mean": { const ns = numbers([o], name); return ns.length ? ns.reduce((s, x) => s + x, 0) / ns.length : null; }
      case "min": case "max": { const ns = numbers([o], name); return ns.length ? (name === "min" ? Math.min(...ns) : Math.max(...ns)) : null; }
    }
  } else if (isLink(o)) {
    if (name === "asString") return o.path;
  }
  throw new Unavailable(`${typeName(o)} has no method ${name}()`);
}

function fileMethod(c: Ctx, name: string, a: Val[]): Val {
  switch (name) {
    case "inFolder": {
      argCount(name, a, 1);
      const folder = str(a[0]).replace(/^\/+|\/+$/g, "");
      return !folder || asciiLower(c.row.path).startsWith(`${asciiLower(folder)}/`);
    }
    case "hasProperty": argCount(name, a, 1); return has(c.row.props, str(a[0]));
    case "asLink": argCount(name, a, 0, 1); return { t: "link", path: c.row.path, text: a[0] === undefined || a[0] === null ? null : str(a[0]) };
    case "hasTag": case "hasLink": throw new Unavailable(`file.${name}() is not read from the index`);
    default: throw new Unavailable(`file has no method ${name}()`);
  }
}

function call(n: Extract<Ast, { n: "call" }>, c: Ctx): Val {
  const fn = n.fn;
  if (fn.n === "id") {
    if (fn.name === "if") {
      if (n.args.length < 2 || n.args.length > 3) throw new ExprError("if() takes 2 or 3 arguments");
      if (truthy(run(n.args[0], c))) return run(n.args[1], c);
      return n.args[2] ? run(n.args[2], c) : null;
    }
    return globalFn(fn.name, n.args.map((x) => run(x, c)), c);
  }
  if (fn.n !== "mem") throw new ExprError("Only a function or a method can be called");
  if (nsOf(fn.obj, c) === "file") return fileMethod(c, fn.name, n.args.map((x) => run(x, c)));
  const o = run(fn.obj, c);
  // These take an expression that runs for each item, with `value`, `index` and (reduce) `acc` in scope.
  if (fn.name === "filter" || fn.name === "map" || fn.name === "reduce") {
    if (o === null) return null;
    if (!Array.isArray(o)) throw new Unavailable(`${typeName(o)} has no method ${fn.name}()`);
    const reduce = fn.name === "reduce";
    if (n.args.length < 1 || n.args.length > (reduce ? 2 : 1)) throw new ExprError(`${fn.name}() takes ${reduce ? "an expression and a start value" : "one expression"}`);
    c.tick(o.length);
    let acc: Val = reduce ? (n.args[1] ? run(n.args[1], c) : null) : null;
    const out: Val[] = [];
    o.forEach((value, index) => {
      c.locals.push(reduce ? { value, index, acc } : { value, index });
      try {
        const r = run(n.args[0], c);
        if (reduce) acc = r; else if (fn.name === "map") out.push(r); else if (truthy(r)) out.push(value);
      } finally { c.locals.pop(); }
    });
    return reduce ? acc : out;
  }
  return methodOn(o, fn.name, n.args.map((x) => run(x, c)), c);
}

// ---- the entry points ------------------------------------------------------------------------------------------------

/** `ast` over a row; throws an `ExprError`. `locals` name extra values (a summary's `values`). */
export function evalAst(ast: Ast, row: QueryRow | null, fx: Formulas, locals: Record<string, Val> = {}): Val {
  const c = new Ctx(row ?? NO_ROW, fx);
  c.locals.push(locals);
  return run(ast, c);
}

/** The value of formula `name` for a row; throws an `ExprError`. */
export function formulaValue(row: QueryRow, name: string, fx: Formulas): Val {
  return new Ctx(row, fx).formula(name);
}

/** The value of a frontmatter property or a file property of a row as a typed value (null when the row has none). */
export function propertyValue(row: QueryRow, space: "note" | "file", name: string, fx: Formulas): Val {
  try { return member(new Ctx(row, fx), space, name); } catch (e) { if (e instanceof ExprError) return null; throw e; }
}

/** True, false, or null when the expression needs what a Base cannot read; an error in it is false for that row. */
export function evalTruth(ast: Ast, row: QueryRow, fx: Formulas): boolean | null {
  try { return truthy(evalAst(ast, row, fx)); } catch (e) {
    if (e instanceof Unavailable) return null;
    if (e instanceof ExprError) return false;
    throw e;
  }
}

/** A short text for an error shown in a cell. */
export const shortError = (e: unknown): string => {
  const m = e instanceof Error ? e.message : String(e);
  return `Error: ${m.length > 70 ? `${m.slice(0, 67)}...` : m}`;
};

const GLOBALS = ["if", "now", "today", "date", "duration", "number", "list", "link", "min", "max"];
const METHODS = new Set(["isTruthy", "toString", "isType", "isEmpty", "contains", "containsAll", "containsAny", "startsWith", "endsWith", "lower", "upper", "title",
  "trim", "replace", "repeat", "reverse", "slice", "split", "abs", "ceil", "floor", "round", "toFixed", "date", "time", "format", "relative", "join", "sort",
  "unique", "flat", "sum", "mean", "min", "max", "filter", "map", "reduce", "asString"]);
const FILE_METHODS = ["inFolder", "hasProperty", "asLink"];

/** What in the expression a Base cannot run, in words: data it does not read (tags, links), `this`, and functions or methods
 *  outside the list. A filter with any of these cannot be applied to every row. */
export function staticProblems(n: Ast, out: string[] = [], defs?: Formulas["defs"], seen: Set<string> = new Set()): string[] {
  const add = (p: string) => { if (!out.includes(p)) out.push(p); };
  const again = (x: Ast) => staticProblems(x, out, defs, seen);
  /** `file.tags` or `file["tags"]`, and a formula read as `formula.x` or `formula["x"]`: its own problems count too. */
  const named = (obj: Ast, name: string) => {
    if (obj.n !== "id") return;
    if (obj.name === "file" && UNAVAILABLE.includes(name)) add(`file.${name} is not read from the index`);
    if (obj.name === "formula" && defs && has(defs, name) && !seen.has(name)) {
      const def = defs[name];
      seen.add(name);
      if ("ast" in def) again(def.ast);
    }
  };
  switch (n.n) {
    case "lit": break;
    case "id": if (n.name === "this") add("this is not supported here"); break;
    case "mem": named(n.obj, n.name); again(n.obj); break;
    case "idx": if (n.idx.n === "lit" && typeof n.idx.v === "string") named(n.obj, n.idx.v); again(n.obj); again(n.idx); break;
    case "call": {
      const f = n.fn;
      if (f.n === "id") { if (!GLOBALS.includes(f.name)) add(`${f.name}() is not supported`); } else if (f.n === "mem") {
        const onFile = f.obj.n === "id" && f.obj.name === "file";
        if (onFile && (f.name === "hasTag" || f.name === "hasLink")) add(`file.${f.name}() is not read from the index`);
        else if (onFile ? !FILE_METHODS.includes(f.name) : !METHODS.has(f.name)) add(`${f.name}() is not supported`);
        again(f.obj);
      }
      n.args.forEach(again);
      break;
    }
    case "un": again(n.x); break;
    case "bin": again(n.a); again(n.b); break;
    case "list": n.items.forEach(again); break;
  }
  return out;
}
