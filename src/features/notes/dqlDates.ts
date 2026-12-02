// Dates and durations for Dataview queries (OBS-2 stage B): parsing `dur(3 days)`, adding a duration to a date, the text a
// duration or a date is shown as, and `dateformat`. Pure functions over milliseconds; the value types live in `dql.ts`.
//
// A duration keeps three parts so that adding it follows the calendar: years, whole months, days (a week is 7), and the
// rest in milliseconds. A month added to 31 January is the end of February; 30 days added is 30 days.

export const DAY = 86_400_000;

/** `years` count as 365 days when durations are compared or measured and as 12 calendar months when added to a date. */
export interface Dur { years: number; months: number; days: number; ms: number }

const has = (rec: object, key: string) => Object.prototype.hasOwnProperty.call(rec, key);

/** Unit name to the part it counts and how many of that part make one. */
const UNITS: Record<string, [keyof Dur, number]> = {
  y: ["years", 1], yr: ["years", 1], yrs: ["years", 1], year: ["years", 1], years: ["years", 1],
  mo: ["months", 1], month: ["months", 1], months: ["months", 1],
  w: ["days", 7], wk: ["days", 7], wks: ["days", 7], week: ["days", 7], weeks: ["days", 7],
  d: ["days", 1], day: ["days", 1], days: ["days", 1],
  h: ["ms", 3_600_000], hr: ["ms", 3_600_000], hrs: ["ms", 3_600_000], hour: ["ms", 3_600_000], hours: ["ms", 3_600_000],
  m: ["ms", 60_000], min: ["ms", 60_000], mins: ["ms", 60_000], minute: ["ms", 60_000], minutes: ["ms", 60_000],
  s: ["ms", 1000], sec: ["ms", 1000], secs: ["ms", 1000], second: ["ms", 1000], seconds: ["ms", 1000],
  ms: ["ms", 1], msec: ["ms", 1], msecs: ["ms", 1], millisecond: ["ms", 1], milliseconds: ["ms", 1],
};

/** `3 days`, `1 week, 2 hours`, `1d3h`, `1 year and 2 months`: the duration the text says, or null when it is not one. */
export function parseDur(text: string): Dur | null {
  const re = /(-?\d+(?:\.\d+)?)\s*([a-zA-Z]+)/g;
  const out: Dur = { years: 0, months: 0, days: 0, ms: 0 };
  let rest = "", at = 0, found = false;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const unit = m[2].toLowerCase();
    if (!has(UNITS, unit)) return null;
    const [part, size] = UNITS[unit];
    const n = Number(m[1]) * size;
    if (part === "months") { out.months += Math.trunc(n); out.days += (n - Math.trunc(n)) * 30; } else out[part] += n;
    rest += text.slice(at, m.index);
    at = m.index + m[0].length;
    found = true;
  }
  rest += text.slice(at);
  return found && /^[\s,]*(?:and[\s,]*)*$/i.test(rest) ? out : null;
}

export const totalMs = (d: Dur) => d.years * 365 * DAY + d.months * 30 * DAY + d.days * DAY + d.ms;
export const scaleDur = (d: Dur, by: number): Dur => ({ years: d.years * by, months: d.months * by, days: d.days * by, ms: d.ms * by });
export const addDurs = (a: Dur, b: Dur): Dur => ({ years: a.years + b.years, months: a.months + b.months, days: a.days + b.days, ms: a.ms + b.ms });

/** The date `ms` moved by a duration (`sign` -1 takes it away): months by the calendar, then days, then the rest. */
export function addDur(ms: number, dur: Dur, sign: 1 | -1 = 1): number {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return NaN;
  const calendar = (dur.years * 12 + dur.months) * sign;
  const months = Math.trunc(calendar);
  if (months) {
    const day = d.getDate();
    d.setDate(1);
    d.setMonth(d.getMonth() + months);
    d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
  }
  const days = dur.days * sign;
  d.setDate(d.getDate() + Math.trunc(days));
  return d.getTime() + (days - Math.trunc(days)) * DAY + dur.ms * sign + (calendar - months) * 30 * DAY;
}

const plural = (n: number, unit: string) => `${n} ${unit}${Math.abs(n) === 1 ? "" : "s"}`;

/** A duration as Dataview shows it: the units that are not zero, largest first, `1 year, 2 months, 1 week, 3 days, 4 hours`. */
export function formatDur(d: Dur): string {
  if (!Number.isFinite(totalMs(d))) return "";
  let months = d.years * 12 + d.months, rest = d.days * DAY + d.ms;
  // Months and the rest of opposite signs are put together as days (a month is 30 days).
  if (months * rest < 0) { rest += months * 30 * DAY; months = 0; }
  const sign = months < 0 || rest < 0 ? -1 : 1;
  let left = Math.abs(rest);
  const take = (size: number) => { const n = Math.floor(left / size); left -= n * size; return n; };
  // What is not months is spread over the units a person counts in; a long run of days carries into months and years.
  let total = Math.abs(months) + take(365 * DAY) * 12 + take(30 * DAY);
  const weeks = take(7 * DAY), days = take(DAY), hours = take(3_600_000), minutes = take(60_000), seconds = take(1000);
  const millis = Math.round(left);
  const years = Math.floor(total / 12);
  total -= years * 12;
  const parts: [number, string][] = [[years, "year"], [total, "month"], [weeks, "week"], [days, "day"], [hours, "hour"], [minutes, "minute"], [seconds, "second"], [millis, "millisecond"]];
  const shown = parts.filter(([n]) => n !== 0).map(([n, unit]) => plural(n * sign, unit));
  return shown.length ? shown.join(", ") : "0 seconds";
}

/** One component of a duration, counted as the whole duration in that unit (`dur(90 minutes).hours` is 1.5). */
export function durIn(d: Dur, unit: string): number | null {
  const total = totalMs(d);
  const per: Record<string, number> = {
    year: 365 * DAY, years: 365 * DAY, month: 30 * DAY, months: 30 * DAY, week: 7 * DAY, weeks: 7 * DAY, day: DAY, days: DAY,
    hour: 3_600_000, hours: 3_600_000, minute: 60_000, minutes: 60_000, second: 1000, seconds: 1000, millisecond: 1, milliseconds: 1,
  };
  const key = unit.toLowerCase();
  return has(per, key) ? total / per[key] : null;
}

// ---- formatting dates ------------------------------------------------------------------------------------------------

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/** A date in the tokens Luxon (and so Dataview's `dateformat`) uses: `yyyy yy MMMM MMM MM M dd d EEEE EEE HH H hh h mm m ss s SSS a`.
 *  Text in single quotes is kept as written. */
export function formatDate(ms: number, format: string): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const h12 = d.getHours() % 12 || 12;
  const tokens: Record<string, string> = {
    yyyy: pad(d.getFullYear(), 4), yy: pad(d.getFullYear() % 100), y: String(d.getFullYear()),
    MMMM: MONTHS[d.getMonth()], MMM: MONTHS[d.getMonth()].slice(0, 3), MM: pad(d.getMonth() + 1), M: String(d.getMonth() + 1),
    dd: pad(d.getDate()), d: String(d.getDate()),
    EEEE: WEEKDAYS[d.getDay()], EEE: WEEKDAYS[d.getDay()].slice(0, 3), E: String(d.getDay() || 7),
    HH: pad(d.getHours()), H: String(d.getHours()), hh: pad(h12), h: String(h12),
    mm: pad(d.getMinutes()), m: String(d.getMinutes()), ss: pad(d.getSeconds()), s: String(d.getSeconds()),
    SSS: pad(d.getMilliseconds(), 3), a: d.getHours() < 12 ? "AM" : "PM",
  };
  let out = "";
  for (let i = 0; i < format.length;) {
    const c = format[i];
    if (c === "'") {
      const end = format.indexOf("'", i + 1);
      if (end < 0) { out += format.slice(i + 1); break; }
      out += end === i + 1 ? "'" : format.slice(i + 1, end);
      i = end + 1;
      continue;
    }
    if (!/[A-Za-z]/.test(c)) { out += c; i++; continue; }
    let j = i;
    while (j < format.length && format[j] === c) j++;
    const run = format.slice(i, j);
    // The longest token that fits the run, so `yyyyy` is a year then a `y`.
    let len = run.length, token: string | undefined;
    for (; len > 0; len--) { if (has(tokens, c.repeat(len))) { token = tokens[c.repeat(len)]; break; } }
    if (token === undefined) { out += run; i = j; continue; }
    out += token;
    i += len;
  }
  return out;
}

/** The first moment of the day, week (Monday first), month or year of `ms`, or the last moment when `end` is true. */
export function bound(ms: number, unit: "week" | "month" | "year", end: boolean): number {
  const d = new Date(ms);
  const day = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  if (unit === "week") {
    const from = new Date(day.getFullYear(), day.getMonth(), day.getDate() - ((day.getDay() + 6) % 7));
    return end ? new Date(from.getFullYear(), from.getMonth(), from.getDate() + 7).getTime() - 1 : from.getTime();
  }
  if (unit === "month") return end ? new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime() - 1 : new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  return end ? new Date(d.getFullYear() + 1, 0, 1).getTime() - 1 : new Date(d.getFullYear(), 0, 1).getTime();
}
