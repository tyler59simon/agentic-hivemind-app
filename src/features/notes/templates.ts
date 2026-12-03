// Templates without scripts (NS-7A, OBS-2 Stage F), as pure functions: expanding the core Templates variables and a fixed list of
// Templater calls, finding the prompts a template asks, folder templates, and putting a template into a page (front matter
// merged, one change set). The Templater calls are parsed as data and matched against the list in `interpret`; no template text
// is ever evaluated as JavaScript. A `<% ... %>` that is not on the list is left as written.
import { parse as parseYaml } from "yaml";
import { formatDate, type WeekStart } from "./daily";
import { frontBlock, readStructured, setProp, setStructured, type PropValue } from "./frontmatter";

/** What a template can use. `project` is the picked project's name, or empty. `date` is the day `{{date}}` and the Templater date
 *  calls start from (today, or a periodic note's first day). */
export interface TemplateContext {
  title: string;
  date: Date;
  notebook: string;
  project?: string;
  weekStart?: WeekStart;
  /** The core Templates date and time formats (Hivemind's setting, else `.obsidian/templates.json`); `{{date}}` and `{{time}}` use them. */
  dateFormat?: string | null;
  timeFormat?: string | null;
  /** The folder of the page the template goes into (a notebook path, "" for the top level), for `tp.file.folder`. */
  folder?: string;
  /** When the page was made, for `tp.file.creation_date`; a call that needs it is left as written when this is missing. */
  created?: Date;
  /** The page's front matter, for `tp.frontmatter`. */
  frontmatter?: Record<string, unknown>;
}

/** A question a template asks before it is inserted: a text prompt or a pick from a list. */
export type PromptSpec =
  | { kind: "prompt"; question: string; initial: string; multiline: boolean }
  | { kind: "suggest"; labels: string[]; values: string[]; placeholder: string };

const DEFAULT_DATE = "YYYY-MM-DD";
const DEFAULT_TIME = "HH:mm";

// Reading the arguments of a call ---------------------------------------------------------------------------------------------

const FAIL = Symbol("not a literal");
type Literal = string | number | boolean | null | undefined | Literal[];

/** The arguments of a call written as literals only: strings in single or double quotes, numbers, true, false, null, undefined and
 *  arrays of those. Anything else (a name, a call, an operator, a function) is not read, and the whole call is then left as written. */
function parseArgs(src: string): Literal[] | null {
  let i = 0;
  const ws = () => { while (i < src.length && /\s/.test(src[i])) i++; };
  const literal = (): Literal | typeof FAIL => {
    ws();
    const c = src[i];
    if (c === '"' || c === "'") {
      let out = "";
      i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === "\\") {
          const next = src[i + 1];
          if (next === undefined) return FAIL;
          out += next === "n" ? "\n" : next === "t" ? "\t" : next;
          i += 2;
        } else out += src[i++];
      }
      if (src[i] !== c) return FAIL;
      i++;
      return out;
    }
    if (c === "[") {
      i++;
      const items: Literal[] = [];
      ws();
      if (src[i] === "]") { i++; return items; }
      for (;;) {
        const item = literal();
        if (item === FAIL) return FAIL;
        items.push(item);
        ws();
        if (src[i] === ",") { i++; continue; }
        if (src[i] === "]") { i++; return items; }
        return FAIL;
      }
    }
    const num = /^[+-]?\d+(\.\d+)?/.exec(src.slice(i));
    if (num) { i += num[0].length; return Number(num[0]); }
    const word = /^(true|false|null|undefined)\b/.exec(src.slice(i));
    if (word) { i += word[0].length; return word[0] === "true" ? true : word[0] === "false" ? false : word[0] === "null" ? null : undefined; }
    return FAIL;
  };
  const args: Literal[] = [];
  ws();
  if (i >= src.length) return args;
  for (;;) {
    const v = literal();
    if (v === FAIL) return null;
    args.push(v);
    ws();
    if (i >= src.length) return args;
    if (src[i] !== ",") return null;
    i++;
  }
}

// The fixed list of Templater calls ---------------------------------------------------------------------------------------------

/** What a call stands for: a question to ask, a value worked out from the context (null from `run` when the context cannot say), or
 *  a caret position (`n` is Templater's cursor number, the lowest one wins). */
type Interpreted =
  | { type: "prompt"; spec: PromptSpec }
  | { type: "value"; run: (ctx: TemplateContext) => string | null }
  | { type: "cursor"; n: number };

const isStr = (v: Literal): v is string => typeof v === "string";
/** `d` moved by whole calendar days, keeping the time of day (a change of clocks does not move it). */
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds());
const monthsLater = (d: Date, n: number) => {
  const target = new Date(d.getFullYear(), d.getMonth() + n, 1);
  return new Date(target.getFullYear(), target.getMonth(), Math.min(d.getDate(), new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate()), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds());
};

/** `base` moved by `offset`: a whole number of days, or an ISO 8601 duration of years, months, weeks and days (`P1M`, `-P1W`).
 *  Null when the offset is neither. */
function offsetBy(base: Date, offset: Literal): Date | null {
  if (offset === undefined || offset === null) return base;
  if (typeof offset === "number") return Number.isInteger(offset) ? addDays(base, offset) : null;
  if (!isStr(offset)) return null;
  const m = /^([+-])?P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?$/.exec(offset.trim());
  if (!m || m.slice(2).every((p) => p === undefined)) return null;
  const sign = m[1] === "-" ? -1 : 1;
  const [years, months, weeks, days] = m.slice(2).map((p) => (p ? Number(p) : 0));
  return addDays(monthsLater(base, sign * (years * 12 + months)), sign * (weeks * 7 + days));
}

/** The text of a front matter value as Templater writes it into a page. */
const shown = (v: unknown): string => (v === undefined || v === null ? "" : Array.isArray(v) ? v.map(shown).join(",") : typeof v === "object" ? JSON.stringify(v) : String(v));

/** The call `inner` (the text between `<%` and `%>`), or null when it is not on the list or its arguments are not read as given. */
function interpret(inner: string): Interpreted | null {
  const code = inner.trim();
  const fm = /^tp\.frontmatter(?:\.([A-Za-z_$][\w$]*)|\[(\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*)\])$/.exec(code);
  if (fm) {
    const key = fm[1] ?? (parseArgs(fm[2])?.[0] as string | undefined);
    return typeof key === "string" ? { type: "value", run: (ctx) => shown(ctx.frontmatter?.[key]) } : null;
  }
  const m = /^tp\.([a-z_]+)\.([a-z_]+)(?:\s*\(([\s\S]*)\))?$/.exec(code);
  if (!m) return null;
  const [, space, name, argText] = m;
  const call = argText !== undefined;
  const args = call ? parseArgs(argText) : [];
  if (!args) return null;
  const format = (i: number, fallback: string): string | null => (args[i] === undefined || args[i] === "" ? fallback : isStr(args[i]) ? (args[i] as string) : null);
  const [a0, a1, , a3, a4] = args;
  const at = (day: (ctx: TemplateContext) => Date | null, f: string | null): Interpreted | null => f === null ? null : {
    type: "value", run: (ctx) => { const d = day(ctx); return d ? formatDate(d, f, ctx.weekStart) : null; },
  };
  switch (`${space}.${name}`) {
    case "date.now":
      // A reference date (the third and fourth arguments) is not read.
      if (!call || args.length > 2) return null;
      return at((ctx) => offsetBy(ctx.date, a1), format(0, DEFAULT_DATE));
    case "date.tomorrow":
    case "date.yesterday":
      if (!call || args.length > 1) return null;
      return at((ctx) => addDays(ctx.date, name === "tomorrow" ? 1 : -1), format(0, DEFAULT_DATE));
    case "date.weekday":
      // The day of the week counted from the first day of the week: 0 is that day, 7 the same day next week.
      if (!call || args.length !== 2 || typeof a1 !== "number" || !Number.isInteger(a1)) return null;
      return at((ctx) => addDays(ctx.date, a1 - ((ctx.date.getDay() - (ctx.weekStart ?? 0) + 7) % 7)), format(0, DEFAULT_DATE));
    case "file.title":
      return call ? null : { type: "value", run: (ctx) => ctx.title };
    case "file.folder":
      if (!call || args.length > 1 || (a0 !== undefined && typeof a0 !== "boolean")) return null;
      // The folder's own name, or with `true` its path in the notebook ("/" for the top level).
      return { type: "value", run: (ctx) => { const f = ctx.folder ?? ""; return a0 === true ? f || "/" : f.split("/").pop() ?? ""; } };
    case "file.creation_date": {
      if (!call || args.length > 1) return null;
      const f = format(0, "YYYY-MM-DD HH:mm");
      return f === null ? null : { type: "value", run: (ctx) => (ctx.created ? formatDate(ctx.created, f, ctx.weekStart) : null) };
    }
    case "file.cursor":
      if (!call || args.length > 1 || (a0 !== undefined && (typeof a0 !== "number" || !Number.isInteger(a0)))) return null;
      return { type: "cursor", n: (a0 as number | undefined) ?? 1 };
    case "system.prompt":
      if (!call || !args.length || args.length > 4 || !isStr(a0) || (a1 !== undefined && a1 !== null && !isStr(a1)) || (a3 !== undefined && typeof a3 !== "boolean")) return null;
      return { type: "prompt", spec: { kind: "prompt", question: a0, initial: (a1 as string | undefined | null) ?? "", multiline: a3 === true } };
    case "system.suggester": {
      if (!call || args.length < 2 || args.length > 5 || !Array.isArray(a0) || !Array.isArray(a1) || a0.length === 0 || a0.length !== a1.length) return null;
      const flat = (list: Literal[]) => (list.every((v) => v === null || ["string", "number", "boolean"].includes(typeof v)) ? list.map(String) : null);
      const labels = flat(a0), values = flat(a1);
      if (!labels || !values || (a3 !== undefined && !isStr(a3)) || (a4 !== undefined && typeof a4 !== "number")) return null;
      return { type: "prompt", spec: { kind: "suggest", labels, values, placeholder: (a3 as string | undefined) ?? "" } };
    }
    default:
      return null;
  }
}

// Expanding ---------------------------------------------------------------------------------------------------------------------

const VARIABLE = /\{\{(title|date|time|notebook|project|cursor|yesterday|tomorrow)(?::([^{}]*))?\}\}/;
const TAG = /<%([-_*+=]?)([\s\S]*?)([-_]?)%>/;
const TOKENS = new RegExp(`${VARIABLE.source}|${TAG.source}`, "g");

/** The Templater calls in `template`, in order, with what each stands for (null when it is not on the list). */
function tagsOf(template: string) {
  return [...template.matchAll(new RegExp(TAG.source, "g"))].map((m) => ({ whole: m[0], mod: m[1], inner: m[2], trail: m[3], call: m[1] === "*" || m[1] === "+" || m[1] === "=" ? null : interpret(m[2]) }));
}

/** The questions `template` asks, in the order it asks them. Answer them (see `askAll`), then pass the answers to `expandTemplate`. */
export function promptsOf(template: string): PromptSpec[] {
  return tagsOf(template).flatMap((t) => (t.call?.type === "prompt" ? [t.call.spec] : []));
}

/** A template with its variables and calls filled. Core variables: `{{title}}`, `{{date}}` and `{{time}}` (each with `:FORMAT`; the
 *  formats of `ctx` or YYYY-MM-DD and HH:mm), `{{yesterday}}`, `{{tomorrow}}`, `{{notebook}}`, `{{project}}`, and `{{cursor}}`, which is
 *  removed and says where the cursor goes. A variable that is not known, or a known one given a format it does not take, is left
 *  as written. Templater calls: see `interpret`. `answers` are the replies to `promptsOf`, in its order; a missing reply is the
 *  prompt's default (the first value for a list). `cursor` is a position in the returned text, or null when the template has none;
 *  `unsupported` lists the tags that were left as written. */
export function expandTemplate(template: string, ctx: TemplateContext, answers: string[] = []): { text: string; cursor: number | null; unsupported: string[] } {
  let out = "";
  let last = 0;
  let cursor: number | null = null;
  let cursorN = Infinity;
  let asked = 0;
  const unsupported = new Set<string>();
  const place = (n: number) => { if (n < cursorN) { cursor = out.length; cursorN = n; } };
  const dateFormat = ctx.dateFormat || DEFAULT_DATE;
  const timeFormat = ctx.timeFormat || DEFAULT_TIME;
  for (const m of template.matchAll(TOKENS)) {
    const [whole, name, format, mod, inner, trail] = m;
    out += template.slice(last, m.index);
    last = m.index + whole.length;
    if (name !== undefined) {
      if (name === "date") out += formatDate(ctx.date, format || dateFormat, ctx.weekStart);
      else if (name === "time") out += formatDate(ctx.date, format || timeFormat, ctx.weekStart);
      else if (name === "yesterday" || name === "tomorrow") out += formatDate(addDays(ctx.date, name === "tomorrow" ? 1 : -1), format || DEFAULT_DATE, ctx.weekStart);
      else if (format !== undefined) out += whole;
      else if (name === "cursor") place(1);
      else out += name === "title" ? ctx.title : name === "notebook" ? ctx.notebook : ctx.project ?? "";
      continue;
    }
    const call = mod === "*" || mod === "+" || mod === "=" ? null : interpret(inner);
    let text: string | null = null;
    if (call?.type === "cursor") text = "";
    else if (call?.type === "value") text = call.run(ctx);
    else if (call?.type === "prompt") text = answers[asked++] ?? (call.spec.kind === "prompt" ? call.spec.initial : call.spec.values[0]);
    if (text === null) {
      out += whole;
      unsupported.add(whole.trim());
      continue;
    }
    // `<%_` and `_%>` take the white space around the tag with them, `<%-` and `-%>` one line break.
    if (mod === "_") out = out.trimEnd();
    else if (mod === "-") out = out.replace(/\r?\n$/, "");
    // A caret saved inside the white space that just went moves back with it.
    if (cursor !== null && cursor > out.length) cursor = out.length;
    if (call?.type === "cursor") place(call.n);
    else out += text;
    const rest = template.slice(last);
    last += trail === "_" ? /^\s*/.exec(rest)![0].length : trail === "-" ? /^\r?\n/.exec(rest)?.[0].length ?? 0 : 0;
  }
  return { text: out + template.slice(last), cursor, unsupported: [...unsupported] };
}

// Front matter ------------------------------------------------------------------------------------------------------------------

/** A page split into its front matter block (with its closing line and line break) and the rest. `data` is the front matter as plain
 *  data, null when there is none, and `error` says why a block could not be read. */
export function splitFront(text: string): { head: string; body: string; data: Record<string, unknown> | null; error?: string } {
  const block = frontBlock(text);
  if (!block) return { head: "", body: text, data: null };
  const nl = text.indexOf("\n", block.close);
  const end = nl < 0 ? text.length : nl + 1;
  const head = text.slice(0, end), body = text.slice(end);
  try {
    const data = parseYaml(text.slice(block.from, block.close)) as unknown;
    if (data === null || data === undefined) return { head, body, data: {} };
    if (typeof data !== "object" || Array.isArray(data)) return { head, body, data: null, error: "The properties are not a list of keys and values" };
    return { head, body, data: data as Record<string, unknown> };
  } catch (e) {
    return { head, body, data: null, error: e instanceof Error ? e.message.split("\n")[0] : "The properties are not valid YAML" };
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const plain = (v: unknown): v is PropValue => typeof v === "string" || typeof v === "number" || typeof v === "boolean" || (Array.isArray(v) && v.every((i) => typeof i === "string"));

/** `page` with the properties of `incoming` added. The page wins: a key it has keeps its value, and when both values are lists the
 *  result is the page's items followed by the incoming ones it lacks. Keys the page lacks are added at the end of its front matter
 *  (a page with none gets a block). Only the lines of those keys change. */
export function mergeProperties(page: string, incoming: Record<string, unknown>): string {
  let out = page;
  for (const [key, value] of Object.entries(incoming)) {
    const have = readStructured(out, key);
    if (have === undefined) {
      out = value === null || value === undefined ? setProp(out, key, "") : plain(value) ? setProp(out, key, value) : setStructured(out, key, value);
    } else if (Array.isArray(have) && Array.isArray(value)) {
      const union = [...have, ...value.filter((v) => !have.some((h) => same(h, v)))];
      if (union.length !== have.length) out = plain(union) ? setProp(out, key, union) : setStructured(out, key, union);
    }
  }
  return out;
}

/** The change a template makes to a page, as edits of the page's current text (positions refer to it, none overlap) and where the
 *  caret goes afterwards (a position in the new text). `warn` says what was not done. */
export interface Insertion { changes: { from: number; to: number; insert: string }[]; anchor: number; warn?: string }

/** Insert `expanded` (a template already expanded) into `page` where `sel` is, replacing the selection. The template's front matter
 *  is merged into the page's (`mergeProperties`) and its body goes at the selection, or at the first line after the page's front
 *  matter when the selection starts inside it. The caret goes where the template's cursor was, else after the inserted text. */
export function planInsertion(page: string, sel: { from: number; to: number }, expanded: { text: string; cursor: number | null }): Insertion {
  const tpl = splitFront(expanded.text);
  const have = splitFront(page);
  let warn: string | undefined;
  let body = tpl.body;
  let merged = page;
  if (tpl.error) {
    // A template whose front matter cannot be read goes in as it is.
    body = expanded.text;
    warn = `The template's properties could not be read (${tpl.error}), so they went in as text.`;
  } else if (tpl.data && Object.keys(tpl.data).length) {
    if (have.error) warn = `The page's properties could not be read (${have.error}), so the template's properties were not added.`;
    else {
      try { merged = mergeProperties(page, tpl.data); } catch (e) { warn = `The template's properties were not added: ${e instanceof Error ? e.message : String(e)}`; }
    }
  }
  const oldEnd = have.head.length;
  const newHead = splitFront(merged).head;
  const headChanged = merged !== page;
  const at = Math.max(sel.from, oldEnd), to = Math.max(sel.to, at);
  // A page that is only its front matter has no line break after the closing line; the body starts on a new line.
  const closed = headChanged ? newHead : have.head;
  const lead = body && at === oldEnd && closed && !closed.endsWith("\n") ? "\n" : "";
  const delta = headChanged ? newHead.length - oldEnd : 0;
  // A cursor placed inside the template's front matter has no place in the page.
  const headLen = tpl.error ? 0 : tpl.head.length;
  const cursorIn = expanded.cursor !== null && expanded.cursor >= headLen ? expanded.cursor - headLen : null;
  const anchor = at + delta + lead.length + (cursorIn ?? body.length);
  const changes: Insertion["changes"] = [];
  if (headChanged && at === oldEnd) changes.push({ from: 0, to, insert: newHead + lead + body });
  else {
    if (headChanged) changes.push({ from: 0, to: oldEnd, insert: newHead });
    if (body || to > at) changes.push({ from: at, to, insert: lead + body });
  }
  return { changes, anchor, warn };
}

/** The front matter of `page` as plain data, `{}` when it has none or it cannot be read. */
export const frontmatterOf = (page: string): Record<string, unknown> => splitFront(page).data ?? {};

// Settings ----------------------------------------------------------------------------------------------------------------------

/** A folder and the template a new page in it starts from. */
export interface FolderTemplate { folder: string; template: string }

/** What a notebook's templates are set to besides the templates folder (that is `DailySettings.templates`). `dateFormat` and
 *  `timeFormat` are null when neither Hivemind nor the vault sets one. */
export interface TemplatingSettings { dateFormat: string | null; timeFormat: string | null; folders: FolderTemplate[] }
export type StoredTemplating = Partial<{ dateFormat: string; timeFormat: string; folders: Partial<FolderTemplate>[] }>;

export const DEFAULT_TEMPLATING: TemplatingSettings = { dateFormat: null, timeFormat: null, folders: [] };

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const trimmed = (v: unknown) => str(v)?.trim() || undefined;
const folderName = (v: unknown) => str(v)?.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") ?? "";

function folderList(list: unknown): FolderTemplate[] {
  return (Array.isArray(list) ? list : []).flatMap((e) => {
    const row = obj(e);
    const template = folderName(row.template);
    return template && typeof row.folder === "string" ? [{ folder: folderName(row.folder), template }] : [];
  });
}

/** The settings a notebook works with. Hivemind's own win, then the vault's: the core Templates formats from `.obsidian/templates.json`
 *  (`dateFormat`, `timeFormat`) and the Templater plugin's `folder_templates` from its `data.json` (unless the plugin has folder
 *  templates switched off). A folder Hivemind lists keeps Hivemind's template. */
export function resolveTemplating(stored: unknown, obsidian: { templates?: unknown; templater?: unknown } = {}): TemplatingSettings {
  const mine = obj(stored), core = obj(obsidian.templates), plugin = obj(obsidian.templater);
  const own = folderList(mine.folders);
  const theirs = plugin.enable_folder_templates === false ? [] : folderList(plugin.folder_templates);
  return {
    dateFormat: trimmed(mine.dateFormat) ?? trimmed(core.dateFormat) ?? null,
    timeFormat: trimmed(mine.timeFormat) ?? trimmed(core.timeFormat) ?? null,
    folders: [...own, ...theirs.filter((t) => !own.some((o) => o.folder.toLowerCase() === t.folder.toLowerCase()))],
  };
}

/** The `templating` object to store after the user edited the fields: a blank format or an incomplete row is dropped (so the
 *  vault's setting applies again) and an object left empty is dropped. */
export function templatingPatch(stored: unknown, edits: StoredTemplating): Record<string, unknown> {
  const base = { ...obj(stored) };
  for (const key of ["dateFormat", "timeFormat"] as const) {
    if (!(key in edits)) continue;
    const v = trimmed(edits[key]);
    if (v) base[key] = v; else delete base[key];
  }
  if (edits.folders) {
    const rows = edits.folders.flatMap((r) => (r.template?.trim() ? [{ folder: folderName(r.folder), template: folderName(r.template) }] : []));
    if (rows.length) base.folders = rows; else delete base.folders;
  }
  return base;
}

/** The template a new page in `folder` starts from: the one of the deepest listed folder holding it (a folder "" matches every page
 *  of the notebook), as Templater's folder templates do. Null when none. */
export function folderTemplateFor(folders: FolderTemplate[], folder: string): string | null {
  const here = folder.replace(/^\/+|\/+$/g, "").toLowerCase();
  let best: FolderTemplate | null = null;
  for (const f of folders) {
    const name = f.folder.toLowerCase();
    if ((name === "" || here === name || here.startsWith(`${name}/`)) && (!best || name.length > best.folder.length)) best = f;
  }
  return best?.template ?? null;
}

/** What the picker shows for each template page: its name, or for names that more than one page has (`A/Meeting`, `B/Meeting`) its
 *  path under the templates folder without the extension. */
export function templateLabels(paths: string[], folder: string): Map<string, string> {
  const name = (p: string) => (p.split("/").pop() ?? p).replace(/\.(md|markdown)$/i, "");
  const counts = new Map<string, number>();
  for (const p of paths) counts.set(name(p).toLowerCase(), (counts.get(name(p).toLowerCase()) ?? 0) + 1);
  const prefix = folder ? `${folder.toLowerCase()}/` : "";
  const under = (p: string) => (prefix && p.toLowerCase().startsWith(prefix) ? p.slice(prefix.length) : p).replace(/\.(md|markdown)$/i, "");
  return new Map(paths.map((p) => [p, (counts.get(name(p).toLowerCase()) ?? 0) > 1 ? under(p) : name(p)]));
}
