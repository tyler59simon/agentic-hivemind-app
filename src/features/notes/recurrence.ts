// The Tasks plugin's recurrence rules (OBS-2 Stage C): reading `every week on Monday when done` and finding the next date. The
// plugin builds these with rrule, so the same rules apply here: occurrences are counted from the reference date, a month with no
// such day (the 31st of April, 29 February of a common year) has no occurrence, and the next one is strictly after the reference.
// Dates are `YYYY-MM-DD` and are worked as whole days in UTC, so no clock or time zone changes a result.

export type Freq = "day" | "week" | "month" | "year";

export interface Rule {
  freq: Freq;
  interval: number;
  /** Weekdays for a weekly rule, 0 Monday to 6 Sunday; empty for the weekday of the reference date. */
  weekdays: number[];
  /** Day of the month for a monthly rule: 1 to 31, or -1 for the last day; null for the day of the reference date. */
  monthDay: number | null;
  /** `the 2nd Friday` or `the last Friday` of a monthly rule: n is 1 to 5, or -1 for the last. */
  nth: { n: number; weekday: number } | null;
  /** `when done`: the next date counts from the day the task is done, not from its own date. */
  whenDone: boolean;
}

const DAY_NAMES = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const ORDINAL = /^(\d{1,2})(?:st|nd|rd|th)?$/;
const NTH_WORDS: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, last: -1 };

/** A weekday name, in full or as its first three letters, as 0 (Monday) to 6 (Sunday); -1 when it is not one. */
function weekdayOf(word: string): number {
  const w = word.toLowerCase();
  return DAY_NAMES.findIndex((d) => d === w || (w.length === 3 && d.startsWith(w)));
}

/** A list of weekday names, `Monday, Wednesday and Friday`, as sorted weekdays; null when anything in it is not a weekday. */
function weekdayList(text: string): number[] | null {
  const words = text.split(/\s*,\s*|\s+/).filter((w) => w && w.toLowerCase() !== "and");
  if (!words.length) return null;
  const days = words.map(weekdayOf);
  return days.includes(-1) ? null : [...new Set(days)].sort((a, b) => a - b);
}

/** The rule of a recurrence text (`every 2 weeks`, `every month on the last Friday when done`), or null when it is not one the
 *  Tasks plugin reads. */
export function parseRecurrence(text: string): Rule | null {
  let s = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (!s.startsWith("every ")) return null;
  s = s.slice(6);
  let whenDone = false;
  if (s.endsWith(" when done")) { whenDone = true; s = s.slice(0, -10); }
  const rule: Rule = { freq: "day", interval: 1, weekdays: [], monthDay: null, nth: null, whenDone };

  if (s === "weekday") return { ...rule, freq: "week", weekdays: [0, 1, 2, 3, 4] };
  if (s === "weekend") return { ...rule, freq: "week", weekdays: [5, 6] };
  const days = weekdayList(s);
  if (days) return { ...rule, freq: "week", weekdays: days };

  const m = /^(?:(\d+) )?(day|week|month|year)s?(?: on (.+))?$/.exec(s);
  if (!m) return null;
  const interval = m[1] === undefined ? 1 : Number(m[1]);
  if (!Number.isSafeInteger(interval) || interval < 1 || interval > 1000) return null;
  // A plural needs a number above one: `every 2 week` and `every days` are not rules.
  const plural = /s$/.test(m[0].split(" on ")[0]);
  if (m[1] === undefined ? plural : interval > 1 && !plural) return null;
  rule.freq = m[2] as Freq;
  rule.interval = interval;
  const on = m[3];
  if (on === undefined) return rule;
  if (rule.freq === "week") {
    const list = weekdayList(on);
    return list ? { ...rule, weekdays: list } : null;
  }
  if (rule.freq !== "month") return null;
  const parts = on.replace(/^the /, "").split(" ");
  if (parts.length === 1) {
    if (parts[0] === "last") return { ...rule, monthDay: -1 };
    const day = ORDINAL.exec(parts[0]);
    const n = day ? Number(day[1]) : 0;
    return n >= 1 && n <= 31 ? { ...rule, monthDay: n } : null;
  }
  if (parts.length === 2) {
    const ord = Object.prototype.hasOwnProperty.call(NTH_WORDS, parts[0]) ? NTH_WORDS[parts[0]] : ORDINAL.test(parts[0]) ? Number(ORDINAL.exec(parts[0])![1]) : 0;
    const weekday = weekdayOf(parts[1]);
    if (weekday >= 0 && ((ord >= 1 && ord <= 5) || ord === -1)) return { ...rule, nth: { n: ord, weekday } };
  }
  return null;
}

const DAY_MS = 86_400_000;
const parts = (iso: string): [number, number, number] => { const [y, m, d] = iso.split("-").map(Number); return [y, m, d]; };
/** Whole days since 1970-01-01 of a `YYYY-MM-DD` date. */
export const dayNumber = (iso: string): number => { const [y, m, d] = parts(iso); return Math.round(Date.UTC(y, m - 1, d) / DAY_MS); };
/** The `YYYY-MM-DD` date of a day number. */
export function fromDayNumber(n: number): string {
  const d = new Date(n * DAY_MS);
  const two = (v: number) => String(v).padStart(2, "0");
  return `${String(d.getUTCFullYear()).padStart(4, "0")}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())}`;
}
/** 0 Monday to 6 Sunday. */
const weekdayOfDay = (n: number) => (((n + 3) % 7) + 7) % 7;
/** `iso` plus `n` days. */
export const addDaysTo = (iso: string, n: number) => fromDayNumber(dayNumber(iso) + n);

const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** The date of the nth weekday of a month (n 1 to 5, or -1 for the last), or null when the month has no such one. */
function nthWeekday(y: number, m: number, n: number, weekday: number): number | null {
  const first = dayNumber(`${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-01`);
  const last = first + daysInMonth(y, m) - 1;
  if (n === -1) return last - ((weekdayOfDay(last) - weekday + 7) % 7);
  const day = first + ((weekday - weekdayOfDay(first) + 7) % 7) + (n - 1) * 7;
  return day <= last ? day : null;
}

/** The first date of the rule strictly after `reference`, counting its periods from `reference`; null when none comes within a
 *  thousand periods. */
export function nextDate(rule: Rule, reference: string): string | null {
  const ref = dayNumber(reference);
  const [ry, rm, rd] = parts(reference);
  for (let k = 0; k < 1000; k++) {
    if (rule.freq === "day") return fromDayNumber(ref + rule.interval);
    if (rule.freq === "week") {
      const start = ref - weekdayOfDay(ref) + 7 * rule.interval * k;
      const days = rule.weekdays.length ? rule.weekdays : [weekdayOfDay(ref)];
      const hit = days.map((d) => start + d).find((d) => d > ref);
      if (hit !== undefined) return fromDayNumber(hit);
    } else if (rule.freq === "month") {
      const index = ry * 12 + (rm - 1) + k * rule.interval;
      const y = Math.floor(index / 12), m = (index % 12) + 1;
      let day: number | null;
      if (rule.nth) day = nthWeekday(y, m, rule.nth.n, rule.nth.weekday);
      else {
        const want = rule.monthDay === null ? rd : rule.monthDay === -1 ? daysInMonth(y, m) : rule.monthDay;
        day = want <= daysInMonth(y, m) ? dayNumber(`${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(want).padStart(2, "0")}`) : null;
      }
      if (day !== null && day > ref) return fromDayNumber(day);
    } else {
      const y = ry + k * rule.interval;
      if (rd <= daysInMonth(y, rm) && k > 0) return fromDayNumber(dayNumber(`${String(y).padStart(4, "0")}-${String(rm).padStart(2, "0")}-${String(rd).padStart(2, "0")}`));
    }
  }
  return null;
}
