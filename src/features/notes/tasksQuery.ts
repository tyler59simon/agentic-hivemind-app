// A `tasks` block (OBS-2 Stage D): the Obsidian Tasks plugin's query language, a subset, read here and run over the task rows the index
// returns (`index_tasks`). One instruction per line: filters (all of them must hold), `sort by`, `group by`, `limit`, `hide` and
// `show`, `short mode` and `explain`. The grammar and the order of the lists follow the plugin; what is left out is in
// `docs/notes-studio/obs-2-obsidian-workflows.md`. Pure: dates the query names ("tomorrow") are turned into days against the `today`
// the caller gives, so a test fixes it.
import { tagSpans } from "../tags/tagRule";
import { addDaysTo, dayNumber } from "./recurrence";
import { displayText, type Priority, type StatusType } from "./tasks";
import type { IndexTask } from "../../lib/noteindex";

/** The most task rows one block reads (the index's own cap); a block that gets this many says its answer may be short. */
export const TASKS_CAP = 5000;

/** A task row as the index gives it. */
export type QTask = IndexTask;

export type DateField = "due" | "scheduled" | "start" | "created" | "done" | "cancelled" | "happens";
const DATE_FIELDS: DateField[] = ["due", "scheduled", "start", "created", "done", "cancelled", "happens"];
export type DateCmp = "before" | "after" | "on" | "onOrBefore" | "onOrAfter";
export type TextField = "path" | "folder" | "filename" | "description" | "heading";
type Pri = Priority | "none";
/** The plugin's priority order, highest first; a task with none sits between medium and low. */
const PRI_ORDER: Pri[] = ["highest", "high", "medium", "none", "low", "lowest"];
const TYPES: StatusType[] = ["IN_PROGRESS", "TODO", "DONE", "CANCELLED"];

export type Filter =
  | { k: "done"; yes: boolean }
  /** `date` to `end` is the span the filter names: one day for most dates, a week, month or year for `next week` and the like. */
  | { k: "date"; field: DateField; cmp: DateCmp; date: string; end: string; spoken: string }
  | { k: "has"; field: DateField; yes: boolean }
  | { k: "statusType"; type: StatusType; not: boolean }
  | { k: "priority"; cmp: "is" | "isNot" | "above" | "below"; value: Pri }
  | { k: "recurring"; yes: boolean }
  | { k: "text"; field: TextField; needle: string; not: boolean }
  | { k: "tag"; needle: string; not: boolean }
  | { k: "hasTags"; yes: boolean }
  | { k: "and" | "or"; items: Filter[] }
  | { k: "not"; item: Filter };

export type SortKey = DateField | "priority" | "status" | "status.type" | "path" | "filename" | "description" | "heading";
const SORT_KEYS: SortKey[] = [...DATE_FIELDS, "priority", "status", "status.type", "path", "filename", "description", "heading"];
export type GroupKey = DateField | "priority" | "status" | "status.type" | "path" | "filename" | "folder" | "heading";
const GROUP_KEYS: GroupKey[] = [...DATE_FIELDS, "priority", "status", "status.type", "path", "filename", "folder", "heading"];
/** What `hide` and `show` name. Hivemind draws every one of these but `urgency`, which it has no value for. */
export const HIDE_KEYS = ["task count", "backlink", "priority", "created date", "start date", "scheduled date", "due date", "done date", "cancelled date", "recurrence rule", "edit button", "urgency", "tags"] as const;
export type HideKey = (typeof HIDE_KEYS)[number];

export interface TasksQuery {
  filters: Filter[];
  sorts: { key: SortKey; reverse: boolean }[];
  groups: { key: GroupKey; reverse: boolean }[];
  limit: number | null;
  /** `limit groups to N tasks`: at most N tasks in each group; nothing without a `group by`. */
  limitPerGroup: number | null;
  hidden: HideKey[];
  short: boolean;
  explain: boolean;
}

export type ParsedTasks = { ok: true; query: TasksQuery } | { ok: false; line: number; text: string; error: string };

// ---- dates ---------------------------------------------------------------------------------------------------------------

const NUMBER_WORDS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const weekdayOf = (iso: string) => new Date(dayNumber(iso) * 86_400_000).getUTCDay();

function validIso(text: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return y >= 1 && date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

/** `iso` plus `n` months or years' worth of months, the day cut back to the end of a shorter month. */
function addMonths(iso: string, n: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const total = y * 12 + (m - 1) + n;
  const year = Math.floor(total / 12), month = total % 12;
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const two = (v: number) => String(v).padStart(2, "0");
  return `${String(year).padStart(4, "0")}-${two(month + 1)}-${two(Math.min(d, last))}`;
}

const move = (today: string, unit: string, n: number) => unit === "day" ? addDaysTo(today, n) : unit === "week" ? addDaysTo(today, 7 * n) : addMonths(today, unit === "month" ? n : 12 * n);

export interface Span { from: string; to: string }

/** The week (Monday to Sunday, as the plugin counts it), month or year that holds `day`. */
function spanOf(day: string, unit: string): Span {
  if (unit === "week") {
    const from = addDaysTo(day, -((weekdayOf(day) + 6) % 7));
    return { from, to: addDaysTo(from, 6) };
  }
  const [y, m] = day.split("-").map(Number);
  const two = (v: number) => String(v).padStart(2, "0");
  const year = String(y).padStart(4, "0");
  if (unit === "year") return { from: `${year}-01-01`, to: `${year}-12-31` };
  return { from: `${year}-${two(m)}-01`, to: `${year}-${two(m)}-${two(new Date(Date.UTC(y, m, 0)).getUTCDate())}` };
}

/** What a filter's date names. `next week`, `last week`, `this week` and the month and year forms are ranges (a week is Monday to
 *  Sunday); everything else is one day: `YYYY-MM-DD`, `today`, `tomorrow`, `yesterday`, `in 3 days` (or `in three days`, weeks,
 *  months, years), `2 weeks ago`, and a weekday (`monday` is the first one from today on, `next monday` the first after today,
 *  `last monday` the one before). Null when it is none of these. */
export function parseSpan(text: string, today: string): Span | null {
  const day = (d: string | null): Span | null => (d === null ? null : { from: d, to: d });
  const t = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (validIso(t)) return day(t);
  if (t === "today") return day(today);
  if (t === "tomorrow") return day(addDaysTo(today, 1));
  if (t === "yesterday") return day(addDaysTo(today, -1));
  const count = (w: string) => (/^\d+$/.test(w) ? Number(w) : NUMBER_WORDS[w]);
  let m = /^in (\d+|[a-z]+) (day|week|month|year)s?$/.exec(t);
  if (m && count(m[1]) !== undefined) return day(move(today, m[2], count(m[1])));
  m = /^(\d+|[a-z]+) (day|week|month|year)s? ago$/.exec(t);
  if (m && count(m[1]) !== undefined) return day(move(today, m[2], -count(m[1])));
  m = /^(next|last|this) (week|month|year)$/.exec(t);
  if (m) return spanOf(m[1] === "this" ? today : move(today, m[2], m[1] === "next" ? 1 : -1), m[2]);
  m = /^(?:(next|last|this) )?([a-z]+)$/.exec(t);
  const wd = m ? WEEKDAYS.findIndex((w) => w === m![2] || w.slice(0, 3) === m![2]) : -1;
  if (m && wd >= 0) {
    const here = weekdayOf(today);
    if (m[1] === "last") return day(addDaysTo(today, -(((here - wd + 7) % 7) || 7)));
    if (m[1] === "next") return day(addDaysTo(today, ((wd - here + 7) % 7) || 7));
    return day(addDaysTo(today, (wd - here + 7) % 7));
  }
  return null;
}

/** The first day of what `parseSpan` reads. */
export const parseDay = (text: string, today: string): string | null => parseSpan(text, today)?.from ?? null;

const dayName = (iso: string) => `${iso} ${WEEKDAYS[weekdayOf(iso)][0].toUpperCase()}${WEEKDAYS[weekdayOf(iso)].slice(1)}`;

// ---- parsing -------------------------------------------------------------------------------------------------------------

class Bad extends Error {}

const FIELD = "(due|scheduled|starts?|created|done|cancelled|happens)";
const field = (word: string): DateField => (word === "starts" ? "start" : word) as DateField;
const CMPS: Record<string, DateCmp> = { before: "before", after: "after", on: "on", "on or before": "onOrBefore", "on or after": "onOrAfter" };

/** One filter, from a line without boolean operators; throws `Bad` with the reason when the text is not one. */
function leaf(text: string, today: string): Filter {
  const s = text.trim().replace(/\s+/g, " ");
  const low = s.toLowerCase();
  let m: RegExpExecArray | null;
  if (low === "done") return { k: "done", yes: true };
  if (low === "not done") return { k: "done", yes: false };
  if ((m = new RegExp(`^(has|no) ${FIELD} date$`).exec(low))) return { k: "has", field: field(m[2]), yes: m[1] === "has" };
  if (low === "has tags" || low === "has tag") return { k: "hasTags", yes: true };
  if (low === "no tags" || low === "no tag") return { k: "hasTags", yes: false };
  if (low === "is recurring") return { k: "recurring", yes: true };
  if (low === "is not recurring") return { k: "recurring", yes: false };
  if ((m = /^status\.type (is|is not) (\S+)$/.exec(low))) {
    const type = m[2].toUpperCase() as StatusType;
    if (!TYPES.includes(type)) throw new Bad(`"${s.split(" ").pop()}" is not a status type (TODO, IN_PROGRESS, DONE or CANCELLED)`);
    return { k: "statusType", type, not: m[1] === "is not" };
  }
  if ((m = /^priority (is not|is above|is below|is|above|below) (\S+)$/.exec(low))) {
    if (!PRI_ORDER.includes(m[2] as Pri)) throw new Bad(`"${m[2]}" is not a priority (highest, high, medium, none, low or lowest)`);
    const cmp = m[1] === "is not" ? "isNot" : m[1].replace("is ", "");
    return { k: "priority", cmp: cmp as "is" | "isNot" | "above" | "below", value: m[2] as Pri };
  }
  if ((m = /^(path|folder|filename|description|heading) (includes|does not include) (.+)$/i.exec(s))) {
    return { k: "text", field: m[1].toLowerCase() as TextField, needle: m[3], not: /not/i.test(m[2]) };
  }
  if ((m = /^tags? (includes?|do not include|does not include) (.+)$/i.exec(s))) return { k: "tag", needle: m[2], not: /not/i.test(m[1]) };
  if ((m = new RegExp(`^${FIELD}(?: (before|after|on or before|on or after|on))? (.+)$`).exec(low))) {
    const span = parseSpan(m[3], today);
    if (span === null) throw new Bad(`cannot read the date "${m[3]}" (write YYYY-MM-DD, today, tomorrow, in 3 days, next week, a weekday)`);
    return { k: "date", field: field(m[1]), cmp: CMPS[m[2] ?? "on"], date: span.from, end: span.to, spoken: m[3] };
  }
  throw new Bad("this is not an instruction the Tasks query reads here");
}

/** A boolean line: `(a) AND (b)`, `(a) OR NOT (b)`, `NOT (a)`, groups inside groups. AND binds tighter than OR. */
function boolean(text: string, today: string): Filter {
  let at = 0;
  const skip = () => { while (text[at] === " ") at++; };
  const word = (w: string) => { skip(); if (text.startsWith(w, at) && /[ (]/.test(text[at + w.length] ?? "")) { at += w.length; return true; } return false; };
  const group = (): Filter => {
    skip();
    if (text[at] !== "(") throw new Bad(`expected "(" at "${text.slice(at, at + 12)}"`);
    let depth = 0, end = at;
    for (; end < text.length; end++) {
      if (text[end] === "(") depth++;
      else if (text[end] === ")" && --depth === 0) break;
    }
    if (depth !== 0) throw new Bad('a "(" is never closed');
    const inner = text.slice(at + 1, end).trim();
    at = end + 1;
    return /^(\(|NOT[ (])/.test(inner) ? boolean(inner, today) : leaf(inner, today);
  };
  const unary = (): Filter => (word("NOT") ? { k: "not", item: unary() } : group());
  const and = (): Filter => {
    const items = [unary()];
    while (word("AND")) items.push(unary());
    return items.length === 1 ? items[0] : { k: "and", items };
  };
  const or = (): Filter => {
    const items = [and()];
    while (word("OR")) items.push(and());
    return items.length === 1 ? items[0] : { k: "or", items };
  };
  const out = or();
  skip();
  if (at < text.length) throw new Bad(`cannot read "${text.slice(at, at + 20)}" (join filters with AND, OR or NOT, each in parentheses)`);
  return out;
}

/** The query of a block's text. Lines are read one by one; the first that is not an instruction ends the read with its number. */
export function parseTasksQuery(source: string, today: string): ParsedTasks {
  const query: TasksQuery = { filters: [], sorts: [], groups: [], limit: null, limitPerGroup: null, hidden: [], short: false, explain: false };
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i].trim().replace(/\s+/g, " ");
    if (!s || s.startsWith("#")) continue;
    const low = s.toLowerCase();
    try {
      let m: RegExpExecArray | null;
      if (low === "explain") query.explain = true;
      else if (low === "short mode") query.short = true;
      else if (low === "full mode") query.short = false;
      else if (low === "ignore global query") continue;
      else if ((m = /^(hide|show) (.+)$/.exec(low))) {
        const key = HIDE_KEYS.find((k) => k === m![2]);
        if (!key) throw new Bad(`"${m[2]}" is not something to ${m[1]} (${HIDE_KEYS.join(", ")})`);
        query.hidden = query.hidden.filter((k) => k !== key);
        if (m[1] === "hide") query.hidden.push(key);
      } else if ((m = /^limit groups to (\d+)(?: tasks?)?$/.exec(low))) query.limitPerGroup = Number(m[1]);
      else if ((m = /^limit(?: to)? (\d+)(?: tasks?)?$/.exec(low))) query.limit = Number(m[1]);
      else if ((m = /^sort by (\S+?)( reverse)?$/.exec(low))) {
        if (!SORT_KEYS.includes(m[1] as SortKey)) throw new Bad(`cannot sort by "${m[1]}" (${SORT_KEYS.join(", ")})`);
        query.sorts.push({ key: m[1] as SortKey, reverse: !!m[2] });
      } else if ((m = /^group by (\S+?)( reverse)?$/.exec(low))) {
        if (!GROUP_KEYS.includes(m[1] as GroupKey)) throw new Bad(`cannot group by "${m[1]}" (${GROUP_KEYS.join(", ")})`);
        query.groups.push({ key: m[1] as GroupKey, reverse: !!m[2] });
      } else query.filters.push(/^(\(|NOT[ (])/.test(s) ? boolean(s, today) : leaf(s, today));
    } catch (e) {
      if (e instanceof Bad) return { ok: false, line: i + 1, text: lines[i].trim(), error: e.message };
      throw e;
    }
  }
  return { ok: true, query };
}

// ---- reading a task ------------------------------------------------------------------------------------------------------

const fileName = (path: string) => path.split("/").pop() ?? path;
const baseName = (path: string) => fileName(path).replace(/\.md$/i, "");
const folderOf = (path: string) => (path.includes("/") ? `${path.slice(0, path.lastIndexOf("/"))}/` : "/");
const isOpenType = (t: QTask) => t.statusType === "TODO" || t.statusType === "IN_PROGRESS";

/** The earliest of a task's start, scheduled and due dates: what the plugin calls when it happens. */
function happens(t: QTask): string | null {
  const dates = [t.start, t.scheduled, t.due].filter((d): d is string => !!d);
  return dates.length ? dates.reduce((a, b) => (a < b ? a : b)) : null;
}

/** A task's date for a field; null when it has none. */
export function dateOf(t: QTask, f: DateField): string | null {
  switch (f) {
    case "due": return t.due ?? null;
    case "scheduled": return t.scheduled ?? null;
    case "start": return t.start ?? null;
    case "created": return t.created ?? null;
    case "done": return t.doneDate ?? null;
    case "cancelled": return t.cancelled ?? null;
    case "happens": return happens(t);
  }
}

const textOf = (t: QTask, f: TextField): string => f === "path" ? t.path : f === "folder" ? folderOf(t.path) : f === "filename" ? fileName(t.path) : f === "heading" ? t.heading ?? "" : displayText(t.text);
export const tagsOf = (t: QTask): string[] => tagSpans(t.text).map((s) => s.tag);
const priorityOf = (t: QTask): Pri => (t.priority as Priority | null) ?? "none";

/** Whether a day meets a date filter: `before` the start of its span, `after` its end, `on` inside it. */
const inSpan = (d: string, f: Extract<Filter, { k: "date" }>): boolean =>
  f.cmp === "before" ? d < f.date : f.cmp === "after" ? d > f.end : f.cmp === "on" ? d >= f.date && d <= f.end : f.cmp === "onOrBefore" ? d <= f.end : d >= f.date;

/** Whether a task meets a filter. */
export function matches(f: Filter, t: QTask): boolean {
  switch (f.k) {
    // The plugin counts a cancelled task as done; `status.type is DONE` is for completed ones only.
    case "done": return f.yes ? !isOpenType(t) : isOpenType(t);
    case "has": return (dateOf(t, f.field) !== null) === f.yes;
    case "date": {
      // `happens` holds when any of the start, scheduled and due dates does; a task with no start date can start at any time.
      if (f.field === "happens") return [t.start, t.scheduled, t.due].some((d) => !!d && inSpan(d, f));
      const d = dateOf(t, f.field);
      return d === null ? f.field === "start" : inSpan(d, f);
    }
    case "statusType": return (t.statusType === f.type) !== f.not;
    case "priority": {
      const have = PRI_ORDER.indexOf(priorityOf(t)), want = PRI_ORDER.indexOf(f.value);
      return f.cmp === "is" ? have === want : f.cmp === "isNot" ? have !== want : f.cmp === "above" ? have < want : have > want;
    }
    case "recurring": return (!!t.recurrence) === f.yes;
    case "text": return textOf(t, f.field).toLowerCase().includes(f.needle.toLowerCase()) !== f.not;
    case "tag": {
      // The `#` is part of the text: `#work` is in `#work` and `#work/sub` but not in `#homework` or `#area/work`.
      const needle = f.needle.toLowerCase();
      return tagsOf(t).some((tag) => `#${tag}`.includes(needle)) !== f.not;
    }
    case "hasTags": return (tagsOf(t).length > 0) === f.yes;
    case "and": return f.items.every((x) => matches(x, t));
    case "or": return f.items.some((x) => matches(x, t));
    case "not": return !matches(f.item, t);
  }
}

// ---- sorting and grouping ------------------------------------------------------------------------------------------------

type Sortable = string | number | null;

function sortValue(t: QTask, key: SortKey): Sortable {
  switch (key) {
    case "priority": return PRI_ORDER.indexOf(priorityOf(t));
    case "status": return isOpenType(t) ? 0 : 1;
    case "status.type": return TYPES.indexOf(t.statusType as StatusType);
    case "path": return t.path.toLowerCase();
    case "filename": return baseName(t.path).toLowerCase();
    case "description": return displayText(t.text).toLowerCase();
    case "heading": return t.heading ? t.heading.toLowerCase() : null;
    default: return dateOf(t, key);
  }
}

/** Nothing sorts last, in either direction of the value; `reverse` turns the whole order round, nothing included. */
function compare(a: Sortable, b: Sortable): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b));
}

/** What the plugin falls back to after the sorts a query names: status type (in progress, to do, done, cancelled), then due date,
 *  then page, then line. */
const DEFAULT_SORTS: { key: SortKey; reverse: boolean }[] = [{ key: "status.type", reverse: false }, { key: "due", reverse: false }, { key: "path", reverse: false }];

export function sortTasks(tasks: QTask[], sorts: TasksQuery["sorts"]): QTask[] {
  const chain = [...sorts, ...DEFAULT_SORTS];
  return [...tasks].sort((a, b) => {
    for (const { key, reverse } of chain) {
      const c = compare(sortValue(a, key), sortValue(b, key));
      if (c) return reverse ? -c : c;
    }
    return a.notebook.localeCompare(b.notebook) || a.line - b.line;
  });
}

/** The name of the group a task falls in for a key, and where that group sorts (nothing sorts last). */
function groupOf(t: QTask, key: GroupKey): { label: string; order: Sortable } {
  switch (key) {
    case "filename": return { label: baseName(t.path), order: baseName(t.path).toLowerCase() };
    case "folder": return { label: folderOf(t.path), order: folderOf(t.path).toLowerCase() };
    case "path": return { label: t.path, order: t.path.toLowerCase() };
    case "heading": return { label: t.heading ?? "(No heading)", order: t.heading ? t.heading.toLowerCase() : null };
    case "status.type": return { label: t.statusType, order: TYPES.indexOf(t.statusType as StatusType) };
    case "status": return { label: isOpenType(t) ? "Todo" : "Done", order: isOpenType(t) ? 0 : 1 };
    case "priority": {
      const p = priorityOf(t);
      return { label: p === "none" ? "No priority" : `${p[0].toUpperCase()}${p.slice(1)} priority`, order: PRI_ORDER.indexOf(p) };
    }
    default: {
      const d = dateOf(t, key);
      return { label: d ? dayName(d) : `No ${key} date`, order: d };
    }
  }
}

export interface TaskGroup { label: string; tasks: QTask[]; groups: TaskGroup[] }

function build(tasks: QTask[], keys: TasksQuery["groups"]): TaskGroup[] {
  if (!keys.length) return [];
  const [{ key, reverse }, ...rest] = keys;
  const found = new Map<string, { order: Sortable; tasks: QTask[] }>();
  for (const t of tasks) {
    const g = groupOf(t, key);
    const entry = found.get(g.label) ?? { order: g.order, tasks: [] };
    entry.tasks.push(t);
    found.set(g.label, entry);
  }
  const out = [...found].sort(([, a], [, b]) => (reverse ? -1 : 1) * compare(a.order, b.order));
  return out.map(([label, g]) => rest.length ? { label, tasks: [], groups: build(g.tasks, rest) } : { label, tasks: g.tasks, groups: [] });
}

/** At most `n` tasks in each group (the groups that hold tasks directly; an outer group holds only its inner groups). */
function capGroups(groups: TaskGroup[], n: number): TaskGroup[] {
  return groups.map((g) => ({ label: g.label, tasks: g.tasks.slice(0, n), groups: capGroups(g.groups, n) }));
}

export interface TasksAnswer {
  /** The tasks that matched, sorted and limited, in the order shown. */
  tasks: QTask[];
  /** The groups of `group by`, nested for more than one; empty when the query does not group. */
  groups: TaskGroup[];
  /** How many tasks matched before `limit`. */
  matched: number;
}

const flat = (groups: TaskGroup[]): QTask[] => groups.flatMap((g) => [...g.tasks, ...flat(g.groups)]);

/** Run a query over task rows as the plugin does: filter, sort, `limit`, group, then `limit groups`. */
export function runTasksQuery(query: TasksQuery, rows: QTask[]): TasksAnswer {
  const matched = sortTasks(rows.filter((t) => query.filters.every((f) => matches(f, t))), query.sorts);
  const limited = query.limit !== null ? matched.slice(0, query.limit) : matched;
  let groups = build(limited, query.groups);
  if (query.limitPerGroup !== null) groups = capGroups(groups, query.limitPerGroup);
  return { tasks: groups.length ? flat(groups) : limited, groups, matched: matched.length };
}

// ---- the index's share of the work ---------------------------------------------------------------------------------------

/** One condition `index_tasks` narrows its rows with. */
export interface TaskCond { field: string; op: string; value?: string }

const ASCII = /^[\x20-\x7e]+$/;

/** The conditions of a query's top-level filters that the index can check (`AND` lists are opened; `OR` and `NOT` are left to the
 *  webview). The index may keep more than a filter keeps, never less, and `runTasksQuery` checks every filter again. */
export function indexConds(filters: Filter[]): TaskCond[] {
  const out: TaskCond[] = [];
  const add = (f: Filter) => {
    switch (f.k) {
      case "and": f.items.forEach(add); return;
      case "done":
        if (f.yes) out.push({ field: "statusType", op: "isNot", value: "TODO" }, { field: "statusType", op: "isNot", value: "IN_PROGRESS" });
        else out.push({ field: "statusType", op: "isNot", value: "DONE" }, { field: "statusType", op: "isNot", value: "CANCELLED" });
        return;
      case "has": if (f.field !== "happens") out.push({ field: f.field, op: f.yes ? "has" : "none" }); return;
      case "date":
        if (f.field === "happens") return;
        // A range (`next week`) is two bounds for `on`, and the bound that matters for the others.
        if (f.cmp === "on" && f.end !== f.date) out.push({ field: f.field, op: "onOrAfter", value: f.date }, { field: f.field, op: "onOrBefore", value: f.end });
        else out.push({ field: f.field, op: f.cmp, value: f.cmp === "after" || f.cmp === "onOrBefore" ? f.end : f.date });
        return;
      case "statusType": out.push({ field: "statusType", op: f.not ? "isNot" : "is", value: f.type }); return;
      case "priority": if (f.cmp === "is" || f.cmp === "isNot") out.push({ field: "priority", op: f.cmp, value: f.value }); return;
      case "recurring": if (f.yes) out.push({ field: "recurrence", op: "has" }); return;
      case "text": if (!f.not && (f.field === "path" || f.field === "heading") && ASCII.test(f.needle)) out.push({ field: f.field, op: "includes", value: f.needle }); return;
      case "tag": if (!f.not && ASCII.test(f.needle)) out.push({ field: "tag", op: "includes", value: f.needle }); return;
      default: return;
    }
  };
  filters.forEach(add);
  return out.slice(0, 40);
}

// ---- explain -------------------------------------------------------------------------------------------------------------

function describeFilter(f: Filter): string {
  switch (f.k) {
    case "done": return f.yes ? "done" : "not done";
    case "has": return `${f.yes ? "has" : "no"} ${f.field} date`;
    case "date": {
      const cmp = { before: "before", after: "after", on: "on", onOrBefore: "on or before", onOrAfter: "on or after" }[f.cmp];
      const day = f.cmp === "after" || f.cmp === "onOrBefore" ? f.end : f.cmp === "on" && f.end !== f.date ? `${f.date} to ${f.end}` : f.date;
      return `${f.field} ${cmp} ${day}${f.spoken.toLowerCase() === day ? "" : ` (${f.spoken})`}`;
    }
    case "statusType": return `status.type ${f.not ? "is not" : "is"} ${f.type}`;
    case "priority": return `priority ${f.cmp === "isNot" ? "is not" : f.cmp} ${f.value}`;
    case "recurring": return f.yes ? "is recurring" : "is not recurring";
    case "text": return `${f.field} ${f.not ? "does not include" : "includes"} ${f.needle}`;
    case "tag": return `tag ${f.not ? "does not include" : "includes"} ${f.needle}`;
    case "hasTags": return f.yes ? "has tags" : "no tags";
    case "and": return f.items.map((x) => `(${describeFilter(x)})`).join(" AND ");
    case "or": return f.items.map((x) => `(${describeFilter(x)})`).join(" OR ");
    case "not": return `NOT (${describeFilter(f.item)})`;
  }
}

/** The text `explain` prints: every instruction as it was read, with relative dates turned into days. */
export function explainQuery(q: TasksQuery): string {
  const out = q.filters.length ? q.filters.map(describeFilter) : ["No filters: every task matches."];
  for (const s of q.sorts) out.push(`sort by ${s.key}${s.reverse ? " reverse" : ""}`);
  for (const g of q.groups) out.push(`group by ${g.key}${g.reverse ? " reverse" : ""}`);
  if (q.limitPerGroup !== null) out.push(`limit groups to ${q.limitPerGroup} tasks`);
  if (q.limit !== null) out.push(`limit ${q.limit}`);
  if (q.short) out.push("short mode");
  for (const h of q.hidden) out.push(`hide ${h}`);
  return out.join("\n");
}
