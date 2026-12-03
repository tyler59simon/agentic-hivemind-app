// Task lines (NS-7B): reading them the way the index and Living Memory do, the Obsidian Tasks emoji fields (`📅 2026-12-01`,
// `⏫`, `✅ 2026-12-01`), and changing one line when a task is ticked. The parse is the twin of `src-tauri/src/notes_index/
// props.rs` (`task_line`, `fields_of`), which is itself the twin of Living Memory's `docs_index.tasks` and `note_format.
// item_fields`, so a row of the index and the line it came from agree on what the task is. `fixtures/task_lines.json` holds the
// cases all three are checked against.

import { addDaysTo, dayNumber, nextDate, parseRecurrence } from "./recurrence";

export type Priority = "highest" | "high" | "medium" | "low" | "lowest";

/** The Tasks plugin's priority emojis, highest first. */
export const PRIORITIES: { emoji: string; priority: Priority }[] = [
  { emoji: "🔺", priority: "highest" }, { emoji: "⏫", priority: "high" }, { emoji: "🔼", priority: "medium" },
  { emoji: "🔽", priority: "low" }, { emoji: "⏬", priority: "lowest" },
];
/** Sorts the highest priority first, and a task with none after them. */
export const priorityRank = (p: Priority | null) => (p ? PRIORITIES.findIndex((x) => x.priority === p) : PRIORITIES.length);

/** How many characters of a task's text the index keeps. */
export const TASK_CHARS = 500;

const TASK = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX/-])\]\s+(.*\S)\s*$/;

export type StatusType = "TODO" | "DONE" | "IN_PROGRESS" | "CANCELLED";
/** The status table (OBS-2 Stage C): the Tasks plugin's defaults. A character outside it is not a task box. The Rust index holds the
 *  same table (`props::status_type`). */
export const STATUSES: { mark: string; type: StatusType; name: string }[] = [
  { mark: " ", type: "TODO", name: "To do" }, { mark: "x", type: "DONE", name: "Done" }, { mark: "X", type: "DONE", name: "Done" },
  { mark: "/", type: "IN_PROGRESS", name: "In progress" }, { mark: "-", type: "CANCELLED", name: "Cancelled" },
];
/** The type of a status character; null when the table does not hold it. */
export const statusType = (mark: string): StatusType | null => STATUSES.find((s) => s.mark === mark)?.type ?? null;
// The tail: a parenthesis group at the very end that holds only `due`, `owner` and `priority` pairs.
const PAIR = String.raw`(?:due|owner|priority)\s*:\s*[^,()]+`;
const TAIL = new RegExp(String.raw`\s*\(\s*(${PAIR}(?:\s*,\s*${PAIR})*)\s*\)\s*$`, "i");
// The Tasks and Dataview forms, read when the tail does not give the field; `due` must start a word.
const DUE_FORM = /(?:\u{1F4C5}️?|(?<![\p{L}\p{N}_])due::)\s*(\d{4}-\d{2}-\d{2})/u;
// The date marks of the Tasks plugin (Stage C), each as its emoji or as the Dataview field; the Rust index reads the same ones.
const DATE_MARKS = {
  due: { emoji: String.raw`\u{1F4C5}`, key: "due" },
  scheduled: { emoji: String.raw`⏳`, key: "scheduled" },
  start: { emoji: String.raw`\u{1F6EB}`, key: "start" },
  created: { emoji: String.raw`➕`, key: "created" },
  done: { emoji: String.raw`✅`, key: "completion" },
  cancelled: { emoji: String.raw`❌`, key: "cancelled" },
} as const;
export type DateMark = keyof typeof DATE_MARKS;
const DATE_KEYS = Object.keys(DATE_MARKS) as DateMark[];
const MARK_RES = Object.fromEntries(DATE_KEYS.map((k) => [k, new RegExp(String.raw`(?:${DATE_MARKS[k].emoji}️?|(?<![\p{L}\p{N}_])${DATE_MARKS[k].key}::)\s*(\d{4}-\d{2}-\d{2})`, "u")])) as Record<DateMark, RegExp>;
// A recurrence: the Tasks emoji and the words after it (letters, digits, commas, spaces and `!`), or the Dataview field `repeat::`.
const RECURRENCE = /(?:\u{1F501}️?|(?<![\p{L}\p{N}_])repeat::)([A-Za-z0-9, !]*?)(?=\s+[A-Za-z]+:|[^A-Za-z0-9, !]|$)/u;
// What the text shown to people drops besides the tail: the dates, the recurrence and the priority, which chips show instead.
const SHOWN_OUT = /\s*(?:[\u{1F4C5}⏳\u{1F6EB}➕✅❌]️?\s*\d{4}-\d{2}-\d{2}|[\u{1F53A}⏫\u{1F53C}\u{1F53D}⏬])/gu;
const SHOWN_RECURRENCE = /\s*\u{1F501}️?([A-Za-z0-9, !]*?)(?=\s+[A-Za-z]+:|[^A-Za-z0-9, !]|$)/gu;
// The same marks in their Dataview form: `[due:: 2026-12-01]`, `(due:: ...)` or bare `due:: ...`, and `repeat::`.
const SHOWN_FIELD_DATES = /\s*(?:[[(](?:due|scheduled|start|created|completion|cancelled)::\s*\d{4}-\d{2}-\d{2}\s*[\])]|(?<![\p{L}\p{N}_])(?:due|scheduled|start|created|completion|cancelled)::\s*\d{4}-\d{2}-\d{2})/gu;
const SHOWN_FIELD_REPEAT = /\s*[[(]repeat::\s*([^\])]*?)\s*[\])]/gu;
const SHOWN_FIELD_REPEAT_BARE = /\s*(?<![\p{L}\p{N}_])repeat::\s*([A-Za-z0-9, !]*?)(?=\s+[A-Za-z]+:|[^A-Za-z0-9, !]|$)/gu;
const DONE_DATE = /\s*✅️?\s*\d{4}-\d{2}-\d{2}/u;

const cut = (text: string) => Array.from(text).slice(0, TASK_CHARS).join("");

/** A task line: whether it is done (the `DONE` status type), its status character and type, and its text (cut as the index cuts
 *  it); null for any other line. */
export function parseTask(line: string): { done: boolean; text: string; status: string; type: StatusType } | null {
  const m = TASK.exec(line);
  if (!m) return null;
  const type = statusType(m[1])!;
  return { done: type === "DONE", text: cut(m[2]), status: m[1], type };
}

/** Whether `value` is a real `YYYY-MM-DD` date (year 1 or later). */
function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
  return y >= 1 && m >= 1 && m <= 12 && d >= 1 && d <= days;
}

export interface TaskFields { due: string | null; owner: string | null; priority: Priority | null }

/** The text without its tail, and the fields the tail gives. A tail at the very end, `(due: YYYY-MM-DD, owner: NAME, priority:
 *  high)`, gives them in any order, with the keys in any case; a bad value is ignored and the first of a repeated key wins. A group
 *  holding anything else is plain text. */
function splitTail(text: string): { rest: string; fields: TaskFields } {
  text = text.trim();
  const fields: TaskFields = { due: null, owner: null, priority: null };
  const tail = TAIL.exec(text);
  if (!tail) return { rest: text, fields };
  const seen = new Set<string>();
  for (const pair of tail[1].split(",")) {
    const at = pair.indexOf(":");
    const key = pair.slice(0, at).trim().toLowerCase();
    const value = pair.slice(at + 1).split(/\s+/).filter(Boolean).join(" ");
    if (seen.has(key)) continue;
    seen.add(key);
    if (key === "due" && validDate(value)) fields.due = value;
    else if (key === "owner") fields.owner = value;
    else if (key === "priority" && PRIORITIES.some((p) => p.priority === value.toLowerCase())) fields.priority = value.toLowerCase() as Priority;
  }
  return { rest: text.slice(0, tail.index).trimEnd(), fields };
}

/** The due date, owner and priority of a task's text: the one rule. What the tail does not give comes from the text: the due date
 *  from the first `📅 YYYY-MM-DD` or `due:: YYYY-MM-DD`, the priority from the first priority emoji. The owner is the tail's only. */
export function fieldsOf(text: string): TaskFields {
  const { rest, fields } = splitTail(text);
  if (fields.due === null) {
    const found = DUE_FORM.exec(rest)?.[1];
    if (found && validDate(found)) fields.due = found;
  }
  if (fields.priority === null) {
    for (const ch of rest) {
      const hit = PRIORITIES.find((p) => p.emoji === ch);
      if (hit) { fields.priority = hit.priority; break; }
    }
  }
  return fields;
}

export const dueOf = (text: string): string | null => fieldsOf(text).due;

export const priorityOf = (text: string): Priority | null => fieldsOf(text).priority;

export interface TaskMarks {
  scheduled: string | null; start: string | null; created: string | null; doneDate: string | null; cancelled: string | null;
  /** The words of the recurrence (`every week on Monday when done`), spaces collapsed; whether they are a rule is `parseRecurrence`'s to say. */
  recurrence: string | null;
}

/** The first valid date of one mark in `text`, from its emoji or its Dataview field; null when there is none, or when the first one
 *  is not a real date. */
function dateIn(text: string, mark: DateMark): string | null {
  const found = MARK_RES[mark].exec(text)?.[1];
  return found && validDate(found) ? found : null;
}

/** The scheduled, start, created, done and cancelled dates and the recurrence of a task's text (Stage C), as the Tasks plugin
 *  writes them or as Dataview fields (`[scheduled:: 2026-12-01]`, `[completion:: ...]`, `[repeat:: every week]`). The first of each
 *  wins. `props::marks_of` in the index is the twin, and `fixtures/task_marks.json` holds the cases both are checked against. */
export function marksOf(text: string): TaskMarks {
  const words = (RECURRENCE.exec(text)?.[1] ?? "").split(/\s+/).filter(Boolean).join(" ");
  return {
    scheduled: dateIn(text, "scheduled"), start: dateIn(text, "start"), created: dateIn(text, "created"),
    doneDate: dateIn(text, "done"), cancelled: dateIn(text, "cancelled"),
    recurrence: words.length > 6 && words.slice(0, 6).toLowerCase() === "every " ? words : null,
  };
}

/** The task's text as the lists show it: without its tail, dates, recurrence and priority, which the columns and chips show instead,
 *  in the emoji form and in the Dataview form (`[due:: 2026-12-01]`). A Dataview block draws its fields apart, so it passes
 *  `keepFields`. */
export function displayText(text: string, keepFields = false): string {
  const rule = (all: string, words: string) => (parseRecurrence(words.trim()) ? "" : all);
  let shown = splitTail(text).rest.replace(SHOWN_OUT, "").replace(SHOWN_RECURRENCE, rule);
  if (!keepFields) shown = shown.replace(SHOWN_FIELD_DATES, "").replace(SHOWN_FIELD_REPEAT, rule).replace(SHOWN_FIELD_REPEAT_BARE, rule);
  return shown.trim() || text.trim();
}

/** The local date as `YYYY-MM-DD`. */
export function isoDate(d: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** Whether `line` is the task the index described: a task line with the same box and the same text. */
export function sameTask(line: string | undefined, expected: { done: boolean; text: string }): boolean {
  const parsed = line === undefined ? null : parseTask(line);
  return !!parsed && parsed.done === expected.done && parsed.text === expected.text;
}

const COMPLETION_FIELD = /\s*(?:[[\(]completion::\s*\d{4}-\d{2}-\d{2}\s*[\])]|(?<![\p{L}\p{N}_])completion::\s*\d{4}-\d{2}-\d{2})/u;
const BOX = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX/-])(\]\s+)(.*)$/;

/** `line` with its box ticked (or cleared) and nothing else changed, except that clearing the box also takes away a Tasks done
 *  date (`✅ 2026-12-01`), which would otherwise say that an open task was finished. Ticking never adds a done date (`tickLines`
 *  does, for a recurring task). Null when `line` is not a task line. */
export function tickLine(line: string, done: boolean): string | null {
  const m = BOX.exec(line);
  if (!m) return null;
  return `${m[1]}${done ? "x" : " "}${m[3]}${done ? m[4] : m[4].replace(DONE_DATE, "").replace(COMPLETION_FIELD, "")}`;
}

/** The text of the next occurrence of a recurring task: its due, scheduled and start dates moved as the Tasks plugin moves them
 *  (the first of due, scheduled and start is the reference; the next date counts from it, or from `today` with `when done`, and the
 *  others keep their distance from it), without a done or cancelled date. Null when the text has no recurrence the plugin reads,
 *  or no date to count from (a due date that only the `(due: ...)` tail gives is not one). */
function nextOccurrence(body: string, today: string): string | null {
  const rec = marksOf(body).recurrence;
  const rule = rec === null ? null : parseRecurrence(rec);
  const dates = { due: dateIn(body, "due"), scheduled: dateIn(body, "scheduled"), start: dateIn(body, "start") };
  const ref = dates.due ?? dates.scheduled ?? dates.start;
  if (rule === null || ref === null) return null;
  const next = nextDate(rule, rule.whenDone ? today : ref);
  if (next === null) return null;
  let text = body;
  for (const mark of ["due", "scheduled", "start"] as const) {
    const old = dates[mark];
    if (old === null) continue;
    const moved = addDaysTo(next, dayNumber(old) - dayNumber(ref));
    text = text.replace(MARK_RES[mark], (hit, date: string) => hit.slice(0, hit.length - date.length) + moved);
  }
  // The block id stays with the line that was ticked: links to it must not move to the new occurrence.
  return text.replace(/\s+\^[A-Za-z0-9-]+\s*$/, "").replace(DONE_DATE, "").replace(COMPLETION_FIELD, "").replace(/\s*\u274C\uFE0F?\s*\d{4}-\d{2}-\d{2}/u, "");
}

/** `body` with a done date for `today` at its end (before a block id), written in the form the line already uses: the Tasks emoji,
 *  or a Dataview field when the line uses Dataview fields only. An earlier done date is replaced. */
function withDoneDate(body: string, today: string): string {
  const dataview = /\[(?:due|scheduled|start|created|repeat|cancelled|completion):: /.test(body) && !/[\u{1F4C5}\u23F3\u{1F6EB}\u2795\u{1F501}]/u.test(body);
  const clean = body.replace(DONE_DATE, "").replace(COMPLETION_FIELD, "").trimEnd();
  const stamp = dataview ? ` [completion:: ${today}]` : ` \u2705 ${today}`;
  const block = /\s+\^[A-Za-z0-9-]+$/.exec(clean);
  return block ? clean.slice(0, block.index) + stamp + block[0] : clean + stamp;
}

/** The lines `line` becomes when its box is ticked (`done`) or cleared, as the Tasks plugin does it. A plain task is the one line
 *  of `tickLine`. A recurring task (`🔁 every week`, with a due, scheduled or start date to count from) that is not already done
 *  becomes two: its next occurrence, open, with the dates moved, and above it the line itself, ticked, with `✅ today`. Null when
 *  `line` is not a task line. */
export function tickLines(line: string, done: boolean, today: string): string[] | null {
  const m = BOX.exec(line);
  if (!m) return null;
  const ticked = tickLine(line, done)!;
  if (!done || statusType(m[2]) === "DONE") return [ticked];
  const next = nextOccurrence(m[4], today);
  if (next === null) return [ticked];
  return [`${m[1]} ${m[3]}${next}`, `${m[1]}x${m[3]}${withDoneDate(m[4], today)}`];
}

/** `tickLines` for one line of a page: a task inside any number of `>` quotes included (the new line carries the same quote), and a
 *  line ending kept as it was. */
export function tickAnyLines(line: string, done: boolean, today: string): string[] | null {
  const cr = line.endsWith("\r") ? "\r" : "";
  const body = line.slice(0, line.length - cr.length);
  const quote = /^(?:[ \t]*>)*/.exec(body)![0];
  const next = tickLines(body.slice(quote.length), done, today);
  return next === null ? null : next.map((l) => quote + l + cr);
}

/** `line` (one line of a page, a task inside any number of `>` quotes included) with its box ticked or cleared, keeping a line
 *  ending as it was; null when it is not a task line. */
export function tickAnyLine(line: string, done: boolean): string | null {
  const cr = line.endsWith("\r") ? "\r" : "";
  const body = line.slice(0, line.length - cr.length);
  const quote = /^(?:[ \t]*>)*/.exec(body)![0];
  const next = tickLine(body.slice(quote.length), done);
  return next === null ? null : quote + next + cr;
}

/** `text` with the box of the task on line `line` (from 0) ticked or cleared (a recurring task also gets its next occurrence on
 *  the line above it); null when that line is not a task line. */
export function tickTextLine(text: string, line: number, done: boolean, today: string = isoDate(new Date())): string | null {
  const lines = text.split("\n");
  if (line < 0 || line >= lines.length) return null;
  const next = tickAnyLines(lines[line], done, today);
  if (next === null) return null;
  lines.splice(line, 1, ...next);
  return lines.join("\n");
}
