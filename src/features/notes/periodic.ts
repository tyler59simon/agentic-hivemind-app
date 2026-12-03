// Weekly and monthly notes (OBS-2 Stage E), as pure functions: the settings a notebook resolves to (Hivemind's own, then the
// Periodic Notes plugin's, then the defaults), a period's start, the page path of a period and the period a path names,
// and the period before and after. Dates are the local time zone. Daily notes stay in `daily.ts`.
import { addDays, formatDate, localWeek, startOfWeek, templatePath, type WeekStart } from "./daily";

export type Period = "weekly" | "monthly";
export const PERIODS: Period[] = ["weekly", "monthly"];
export const PERIOD_NAME: Record<Period, { noun: string; title: string }> = {
  weekly: { noun: "week", title: "Weekly" },
  monthly: { noun: "month", title: "Monthly" },
};

/** What one kind of periodic note is set to. */
export interface PeriodSettings {
  /** Whether the notebook uses this kind of note (the commands and the calendar's links only work when it is on). */
  enabled: boolean;
  folder: string;
  /** The date format of the page's name, without `.md`; it may hold `/` for folders. */
  format: string;
  /** The page a new note starts from, or null for an empty page. */
  template: string | null;
}

export interface PeriodicSettings { weekStart: WeekStart; weekly: PeriodSettings; monthly: PeriodSettings }

export const DEFAULT_PERIODIC: PeriodicSettings = {
  weekStart: 0,
  weekly: { enabled: false, folder: "Weekly", format: "gggg-[W]ww", template: null },
  monthly: { enabled: false, folder: "Monthly", format: "YYYY-MM", template: null },
};

/** The fields of one kind as stored in the notebook's sidecar (`periodic.weekly`, `periodic.monthly`). */
export type StoredPeriod = Partial<{ enabled: boolean; folder: string; format: string; template: string | null }>;
export interface StoredPeriodic { weekStart?: "monday" | "sunday"; weekly?: StoredPeriod; monthly?: StoredPeriod }

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const clean = (v: string | undefined) => v?.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
const flag = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
const first = <T>(...values: (T | undefined)[]): T | undefined => values.find((v) => v !== undefined);

/** The settings a notebook works with. A value the user set in Hivemind wins, then the Periodic Notes plugin's own setting
 *  (`.obsidian/plugins/periodic-notes/data.json`, read-only, passed as `plugin`), then the default. A blank folder or format
 *  counts as not set, except that the plugin's empty folder means the notebook's top level. `enabled` follows the same order,
 *  so a notebook whose plugin has weekly notes on has them on here until Hivemind says otherwise. */
export function resolvePeriodic(stored: unknown, plugin: unknown = null, obsidian: { calendar?: unknown; app?: unknown } = {}): PeriodicSettings {
  const mine = obj(stored);
  const theirs = obj(plugin);
  const one = (period: Period): PeriodSettings => {
    const m = obj(mine[period]);
    const p = obj(theirs[period]);
    const d = DEFAULT_PERIODIC[period];
    const template = first(clean(text(m.template)) || undefined, clean(text(p.template)) || undefined);
    return {
      enabled: first(flag(m.enabled), flag(p.enabled)) ?? d.enabled,
      folder: first(clean(text(m.folder)) || undefined, clean(text(p.folder))) ?? d.folder,
      format: first(text(m.format)?.trim() || undefined, text(p.format)?.trim() || undefined) ?? d.format,
      template: template ?? null,
    };
  };
  // Week start: Hivemind's, then the Calendar plugin's `weekStart`, then Obsidian's `firstDayOfWeek` (only Sunday and Monday are
  // weeks Hivemind has; "locale" and other days are not read), then Sunday, which the calendar always used.
  const named = (v: unknown): WeekStart | undefined => (v === "sunday" ? 0 : v === "monday" ? 1 : undefined);
  const ws = named(mine.weekStart) ?? named(obj(obsidian.calendar).weekStart) ?? ((v) => (v === 0 || v === 1 ? v : undefined))(obj(obsidian.app).firstDayOfWeek) ?? DEFAULT_PERIODIC.weekStart;
  return { weekStart: ws, weekly: one("weekly"), monthly: one("monthly") };
}

/** The `periodic` object to store after the user edited the fields: what is stored keeps its other fields, a blank text field
 *  is dropped (so the plugin's setting or the default applies again), and a kind left with nothing is dropped. */
export function periodicPatch(stored: unknown, edits: StoredPeriodic): Record<string, unknown> {
  const base = { ...obj(stored) };
  if ("weekStart" in edits) { if (edits.weekStart) base.weekStart = edits.weekStart; else delete base.weekStart; }
  for (const period of PERIODS) {
    const change = edits[period];
    if (!change) continue;
    const next = { ...obj(base[period]) };
    for (const [key, value] of Object.entries(change)) {
      const v = typeof value === "string" ? (key === "format" ? value.trim() : clean(value)) : value;
      if (v !== undefined && v !== null && v !== "") next[key] = v; else delete next[key];
    }
    if (Object.keys(next).length) base[period] = next; else delete base[period];
  }
  return base;
}

/** The first day of the period holding `date`: the start of its week, or the first of its month. */
export function periodStart(period: Period, date: Date, weekStart: WeekStart): Date {
  return period === "weekly" ? startOfWeek(date, weekStart) : new Date(date.getFullYear(), date.getMonth(), 1);
}

/** The period `n` steps from the one starting at `start` (whole days and calendar months, so a change of clocks or a short
 *  month does not skip or repeat one). */
export function shiftPeriod(period: Period, start: Date, n: number): Date {
  return period === "weekly" ? addDays(start, 7 * n) : new Date(start.getFullYear(), start.getMonth() + n, 1);
}

const join = (folder: string, name: string) => (folder ? `${folder}/${name}` : name);

/** The path of the page for the period holding `date`. */
export function periodPath(period: Period, settings: PeriodicSettings, date: Date): string {
  const s = settings[period];
  return join(s.folder, `${formatDate(periodStart(period, date, settings.weekStart), s.format, settings.weekStart)}.md`);
}

/** The path of the template of a period, or null. */
export const periodTemplatePath = (period: Period, settings: PeriodicSettings): string | null => {
  const t = settings[period].template;
  return t ? templatePath(t) : null;
};

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const FORMAT_TOKEN = /\[([^\]]*)\]|YYYY|YY|GGGG|gggg|MMMM|MMM|MM|M|DD|D|dddd|ddd|dd|d|WW|W|ww|w|HH|H|hh|h|mm|m|ss|s|A|a|Q/g;
const MONTH_NAMES = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** The first day of week 1 of `year`: the Monday of the week holding January 4 (ISO), or the first day of the week holding
 *  January 1 for a week that starts on Sunday. */
function weekOne(year: number, weekStart: WeekStart, iso: boolean): Date {
  return iso || weekStart === 1 ? startOfWeek(new Date(year, 0, 4), 1) : startOfWeek(new Date(year, 0, 1), 0);
}

/** The start of the period a page path names, or null when the path is not a page of that kind under these settings. The format
 *  becomes a pattern for its year, week or month; the period found must write the same path back, so a page that only looks
 *  similar (week 53 in a 52-week year, a month 13) is not taken for one. A format with no year and week or month has no
 *  period to find. A date format whose pattern also fits (a weekly format of `YYYY-MM-DD`) names the week holding that day. */
export function periodDateOf(period: Period, settings: PeriodicSettings, path: string): Date | null {
  const s = settings[period];
  const prefix = s.folder ? `${s.folder}/` : "";
  if (!path.toLowerCase().startsWith(prefix.toLowerCase()) || !/\.md$/i.test(path)) return null;
  const name = path.slice(prefix.length, -3);
  const parts: string[] = [];
  let pattern = "";
  let last = 0;
  for (const m of s.format.matchAll(FORMAT_TOKEN)) {
    pattern += escape(s.format.slice(last, m.index));
    last = m.index + m[0].length;
    const token = m[0];
    if (m[1] !== undefined) pattern += escape(m[1]);
    else if (token === "YYYY" || token === "GGGG" || token === "gggg") { parts.push(token); pattern += "(\\d{4})"; }
    else if (token === "YY") { parts.push("YY"); pattern += "(\\d{2})"; }
    else if (token === "MM" || token === "M") { parts.push("M"); pattern += token === "MM" ? "(\\d{2})" : "(\\d{1,2})"; }
    else if (token === "MMMM" || token === "MMM") { parts.push("MMM"); pattern += "([A-Za-z]+)"; }
    else if (token === "DD" || token === "D") { parts.push("D"); pattern += token === "DD" ? "(\\d{2})" : "(\\d{1,2})"; }
    else if (token === "ww" || token === "WW") { parts.push(token === "ww" ? "w" : "W"); pattern += "(\\d{2})"; }
    else if (token === "w" || token === "W") { parts.push(token); pattern += "(\\d{1,2})"; }
    else pattern += "[^/]+?";
  }
  pattern += escape(s.format.slice(last));
  const found = new RegExp(`^${pattern}$`, "i").exec(name);
  if (!found) return null;
  const at = (p: string) => { const i = parts.indexOf(p); return i < 0 ? null : found[i + 1]; };
  const year = at("gggg") ?? at("GGGG") ?? at("YYYY") ?? (at("YY") ? String(2000 + Number(at("YY"))) : null);
  const mon = at("M") ?? at("MMM");
  const month = mon === null ? null : /^\d+$/.test(mon) ? Number(mon) : MONTH_NAMES.findIndex((n) => n.startsWith(mon.toLowerCase().slice(0, 3))) + 1;
  const day = at("D");
  const week = at("w") ?? at("W");
  if (year === null) return null;
  let date: Date | null = null;
  if (period === "monthly") {
    if (month === null || month < 1 || month > 12) return null;
    date = new Date(Number(year), month - 1, 1);
  } else if (month !== null && day !== null) {
    if (month < 1 || month > 12) return null;
    date = new Date(Number(year), month - 1, Number(day));
  } else if (week !== null) {
    const iso = parts.includes("GGGG") || (parts.includes("W") && !parts.includes("w"));
    const one = weekOne(Number(year), settings.weekStart, iso);
    // An ISO week number written for a week that starts on Sunday is the ISO week of that Sunday, the last day of the ISO week.
    date = addDays(one, (Number(week) - 1) * 7 + (iso && settings.weekStart === 0 ? 6 : 0));
  }
  if (!date || Number.isNaN(date.getTime())) return null;
  const start = periodStart(period, date, settings.weekStart);
  return periodPath(period, settings, start).toLowerCase() === path.toLowerCase() ? start : null;
}

/** The number the calendar's week column shows for the week holding `date`, counted as `gggg-[W]ww` counts it. */
export const weekNumber = (date: Date, weekStart: WeekStart): number => localWeek(date, weekStart).week;

/** The kind and first day of the period a page is the note of, among the kinds that are on; null for any other page. */
export function periodOfPage(settings: PeriodicSettings, path: string): { period: Period; start: Date } | null {
  for (const period of PERIODS) {
    if (!settings[period].enabled) continue;
    const start = periodDateOf(period, settings, path);
    if (start) return { period, start };
  }
  return null;
}
