// Bases summaries (OBS-2 Stage H): the footer value of a column in a table view. `summaries:` in a view maps a property to the
// name of a built-in summary or of a custom one; a custom summary is a formula in the base's own `summaries:` map that reads
// the column's values as `values`, for example `values.mean().round(2)`.
import { type Ast, type Formulas, type Val, ExprError, date, evalAst, parseBasesExpr, parseLocal, show, shortError } from "./basesExpr";

export const BUILTIN_SUMMARIES = ["Count", "Sum", "Average", "Min", "Max", "Median", "Range", "Stddev", "Empty", "Filled", "Unique", "Earliest", "Latest", "Checked", "Unchecked"] as const;

const empty = (v: Val) => v === null || v === "" || (Array.isArray(v) && v.length === 0);
const numbers = (values: Val[]) => values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
/** A date value, or text that reads as a day, as milliseconds. */
const dateMs = (v: Val): number | null => (typeof v === "string" ? parseLocal(v) : typeof v === "object" && v !== null && !Array.isArray(v) && v.t === "date" ? v.ms : null);
const dates = (values: Val[]) => values.map(dateMs).filter((m): m is number => m !== null);

function builtin(name: string, values: Val[]): Val {
  const ns = numbers(values);
  switch (name) {
    case "Count": return values.length;
    case "Sum": return ns.reduce((s, x) => s + x, 0);
    case "Average": return ns.length ? ns.reduce((s, x) => s + x, 0) / ns.length : null;
    case "Min": return ns.length ? Math.min(...ns) : null;
    case "Max": return ns.length ? Math.max(...ns) : null;
    case "Median": {
      if (!ns.length) return null;
      const s = [...ns].sort((a, b) => a - b);
      const mid = s.length >> 1;
      return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
    }
    case "Range": {
      if (ns.length) return Math.max(...ns) - Math.min(...ns);
      const ds = dates(values);
      return ds.length ? { t: "dur", d: { years: 0, months: 0, days: 0, ms: Math.max(...ds) - Math.min(...ds) } } : null;
    }
    case "Stddev": {
      if (!ns.length) return null;
      const mean = ns.reduce((s, x) => s + x, 0) / ns.length;
      return Math.sqrt(ns.reduce((s, x) => s + (x - mean) ** 2, 0) / ns.length);
    }
    case "Empty": return values.filter(empty).length;
    case "Filled": return values.filter((v) => !empty(v)).length;
    case "Unique": return new Set(values.filter((v) => !empty(v)).map((v) => show(v).toLowerCase())).size;
    case "Earliest": case "Latest": {
      const ds = dates(values);
      return ds.length ? date(name === "Earliest" ? Math.min(...ds) : Math.max(...ds)) : null;
    }
    case "Checked": return values.filter((v) => v === true).length;
    default: return values.filter((v) => v === false).length;
  }
}

/** The canonical name of a built-in summary, whatever its case, or null. */
export const builtinName = (name: string): string | null => BUILTIN_SUMMARIES.find((b) => b.toLowerCase() === name.trim().toLowerCase()) ?? null;

/** The custom summaries of a base, parsed; a formula that does not parse keeps its error. */
export function parseCustom(source: Record<string, string>): Record<string, Ast | string> {
  const out: Record<string, Ast | string> = {};
  for (const [k, v] of Object.entries(source)) {
    try { out[k] = parseBasesExpr(v); } catch (e) { out[k] = e instanceof Error ? e.message : String(e); }
  }
  return out;
}

/** The text of summary `name` over a column's values, or null when no summary of that name is known. A failing custom summary
 *  gives a short error text. */
export function summaryText(name: string, values: Val[], custom: Record<string, Ast | string>, fx: Formulas): string | null {
  const known = builtinName(name);
  if (known) return show(builtin(known, values));
  const c = Object.prototype.hasOwnProperty.call(custom, name) ? custom[name] : undefined;
  if (c === undefined) return null;
  if (typeof c === "string") return shortError(new ExprError(c));
  try { return show(evalAst(c, null, fx, { values })); } catch (e) {
    if (e instanceof ExprError) return shortError(e);
    throw e;
  }
}
