// The three writes of NS-7B, each one change to one page through `changePage`: ticking a task, setting a property and
// clearing one.
import { readProps, removeProp, setProp, type PropValue } from "./frontmatter";
import { valueForType, type PropType } from "./propertyTypes";
import { changePage, type Written } from "./pageWrite";
import { isoDate, sameTask, tickAnyLines } from "./tasks";

/** A task as a list holds it: where it is and what it was when it was read. */
export interface TaskTarget { notebook: string; path: string; line: number; done: boolean; text: string; sha256?: string }

/** Tick (or clear) one task. Only its line changes (a recurring task also gets its next occurrence on the line above, in the same
 *  edit), and only when the line is still the task that was listed: the same box and the same text at the same line number. Anything
 *  else is refused. */
export function setTaskDone(task: TaskTarget, done: boolean, today: string = isoDate(new Date())): Promise<Written> {
  return changePage({
    ref: { notebook: task.notebook, path: task.path },
    expected: task.sha256,
    change: (text) => {
      const lines = text.split("\n");
      const line = lines[task.line - 1];
      if (!sameTask(line, task)) return null;
      lines.splice(task.line - 1, 1, ...tickAnyLines(line, done, today)!);
      return lines.join("\n");
    },
  });
}

/** Set a property of a page, written back against the hash or revision the list showed it at. */
export function setPageProperty(page: { notebook: string; path: string; hash?: string }, key: string, value: PropValue): Promise<Written> {
  return changePage({ ref: { notebook: page.notebook, path: page.path }, expected: page.hash, change: (text) => setProp(text, key, value) });
}

/** The text of `key` in a page as a table cell shows it: a list's values joined by ", ", nothing when there is none. */
function shownIn(text: string, key: string): string {
  const read = readProps(text);
  const row = read.state === "ok" ? read.props.find((p) => p.key === key) : undefined;
  return !row ? "" : Array.isArray(row.value) ? row.value.join(", ") : String(row.value);
}
const sameShown = (a: string, b: string) => a.trim() === b.trim() || (a.trim() !== "" && b.trim() !== "" && Number(a) === Number(b));

/** The values a list cell holds: the text split at commas that are not inside quotes (a quote opens only at the start of an
 *  item), trimmed, and without the quotes that held an item together. */
export function splitList(raw: string): string[] {
  const items: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (const ch of raw) {
    if (quote) { cur += ch; if (ch === quote) quote = null; }
    else if ((ch === '"' || ch === "'") && !cur.trim()) { quote = ch; cur += ch; }
    else if (ch === ",") { items.push(cur); cur = ""; }
    else cur += ch;
  }
  items.push(cur);
  return items.map((s) => s.trim().replace(/^(["'])(.*)\1$/, "$2")).filter(Boolean);
}

/** What was typed into a table cell, written to the page: the kind of the property is read from the page's own text (a
 *  list stays a list, even with one item), and typing nothing clears it. `was` is what the cell showed; an open page whose
 *  unsaved text now holds something else for the key is refused, so a newer unsaved value is not overwritten. */
export function setPageCell(page: { notebook: string; path: string; hash?: string }, key: string, raw: string, was: string, type?: PropType): Promise<Written> {
  return changePage({
    ref: { notebook: page.notebook, path: page.path },
    expected: page.hash,
    check: (text) => {
      if (!sameShown(shownIn(text, key), was)) throw new Error(`${page.path} has unsaved edits that changed ${key} since the table was read, so nothing was written`);
    },
    change: (text) => {
      if (!raw.trim()) return removeProp(text, key);
      const read = readProps(text);
      const row = read.state === "ok" ? read.props.find((p) => p.key === key) : undefined;
      const listy = type === "multitext" || type === "tags" || type === "aliases";
      return setProp(text, key, row?.kind === "list" || listy ? splitList(raw) : valueForType(type, raw));
    },
  });
}

/** Take a property away from a page (a card dropped in the column for "no value"). */
export function clearPageProperty(page: { notebook: string; path: string; hash?: string }, key: string): Promise<Written> {
  return changePage({ ref: { notebook: page.notebook, path: page.path }, expected: page.hash, change: (text) => removeProp(text, key) });
}
