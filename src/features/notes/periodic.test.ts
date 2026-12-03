// OBS-2 Stage E: week and month names (ISO weeks around the new year), the page a path names, the settings a notebook resolves
// to, and the period before and after.
import { describe, expect, it } from "vitest";
import { formatDate } from "./daily";
import { DEFAULT_PERIODIC, periodDateOf, periodOfPage, periodPath, periodicPatch, periodStart, resolvePeriodic, shiftPeriod, weekNumber, type PeriodicSettings } from "./periodic";

const at = (y: number, m: number, d: number) => new Date(y, m - 1, d);
const mine = (over: Partial<PeriodicSettings> = {}): PeriodicSettings => ({
  ...DEFAULT_PERIODIC, weekStart: 1, weekly: { ...DEFAULT_PERIODIC.weekly, enabled: true }, monthly: { ...DEFAULT_PERIODIC.monthly, enabled: true }, ...over,
});

describe("week tokens", () => {
  it("number ISO weeks from Monday, with the week-year of its Thursday", () => {
    expect(formatDate(at(2026, 1, 1), "gggg-[W]ww", 1)).toBe("2026-W01");       // Thursday: week 1 starts Dec 29 2025
    expect(formatDate(at(2025, 12, 29), "gggg-[W]ww", 1)).toBe("2026-W01");
    expect(formatDate(at(2025, 12, 28), "gggg-[W]ww", 1)).toBe("2025-W52");
    expect(formatDate(at(2027, 1, 1), "gggg-[W]ww", 1)).toBe("2026-W53");       // 2026 has 53 weeks
    expect(formatDate(at(2021, 1, 1), "gggg-[W]ww", 1)).toBe("2020-W53");
    expect(formatDate(at(2024, 12, 30), "GGGG-[W]WW", 1)).toBe("2025-W01");
    expect(formatDate(at(2024, 12, 30), "YYYY-[W]WW")).toBe("2024-W01");        // YYYY is the calendar year: the usual mismatch
  });

  it("number weeks from Sunday when the week starts then, week 1 holding January 1", () => {
    expect(formatDate(at(2026, 12, 27), "gggg-[W]ww", 0)).toBe("2027-W01");
    expect(formatDate(at(2026, 12, 26), "gggg-[W]ww", 0)).toBe("2026-W52");
    expect(formatDate(at(2026, 1, 1), "gggg-[W]ww", 0)).toBe("2026-W01");
    expect(formatDate(at(2026, 11, 22), "ww", 0)).toBe("48");
  });
});

describe("period starts and neighbours", () => {
  it("start a week on the day the setting says and a month on the first", () => {
    expect(periodStart("weekly", at(2026, 12, 30), 1)).toEqual(at(2026, 12, 28));
    expect(periodStart("weekly", at(2026, 12, 30), 0)).toEqual(at(2026, 12, 27));
    expect(periodStart("weekly", at(2026, 12, 28), 1)).toEqual(at(2026, 12, 28));
    expect(periodStart("monthly", at(2026, 2, 28), 1)).toEqual(at(2026, 2, 1));
  });

  it("step by whole weeks and calendar months, across the year's end", () => {
    expect(shiftPeriod("weekly", at(2026, 12, 28), 1)).toEqual(at(2027, 1, 4));
    expect(shiftPeriod("weekly", at(2026, 12, 28), -1)).toEqual(at(2026, 12, 21));
    expect(shiftPeriod("monthly", at(2026, 12, 1), 1)).toEqual(at(2027, 1, 1));
    expect(shiftPeriod("monthly", at(2026, 1, 1), -1)).toEqual(at(2025, 12, 1));
    expect(weekNumber(at(2026, 12, 30), 1)).toBe(53);
  });
});

describe("the page of a period", () => {
  const s = mine();

  it("is named from the period's first day", () => {
    expect(periodPath("weekly", s, at(2027, 1, 1))).toBe("Weekly/2026-W53.md");
    expect(periodPath("weekly", s, at(2026, 1, 1))).toBe("Weekly/2026-W01.md");
    expect(periodPath("monthly", s, at(2026, 11, 22))).toBe("Monthly/2026-11.md");
    expect(periodPath("monthly", mine({ monthly: { ...s.monthly, folder: "", format: "YYYY/MMMM" } }), at(2026, 3, 9))).toBe("2026/March.md");
  });

  it("names the week or month back from the path, around the new year as well", () => {
    expect(periodDateOf("weekly", s, "Weekly/2026-W53.md")).toEqual(at(2026, 12, 28));
    expect(periodDateOf("weekly", s, "Weekly/2026-W01.md")).toEqual(at(2025, 12, 29));
    expect(periodDateOf("weekly", s, "Weekly/2025-W01.md")).toEqual(at(2024, 12, 30));
    expect(periodDateOf("weekly", s, "weekly/2026-w10.md")).toEqual(at(2026, 3, 2));
    expect(periodDateOf("monthly", s, "Monthly/2026-12.md")).toEqual(at(2026, 12, 1));
  });

  it("refuses a page that only looks like one", () => {
    expect(periodDateOf("weekly", s, "Weekly/2025-W53.md")).toBeNull();   // 2025 has 52 weeks
    expect(periodDateOf("weekly", s, "Weekly/2026-W00.md")).toBeNull();
    expect(periodDateOf("weekly", s, "Notes/2026-W10.md")).toBeNull();
    expect(periodDateOf("weekly", s, "Weekly/2026-W10.txt")).toBeNull();
    expect(periodDateOf("monthly", s, "Monthly/2026-13.md")).toBeNull();
    expect(periodDateOf("monthly", s, "Monthly/2026-12-01.md")).toBeNull();
    expect(periodDateOf("monthly", mine({ monthly: { ...s.monthly, format: "[Notes]" } }), "Monthly/Notes.md")).toBeNull();
  });

  it("reads weeks from Sunday and ISO tokens", () => {
    const sunday = mine({ weekStart: 0 });
    expect(periodDateOf("weekly", sunday, "Weekly/2027-W01.md")).toEqual(at(2026, 12, 27));
    const iso = mine({ weekly: { ...s.weekly, format: "GGGG/[W]WW" } });
    expect(periodDateOf("weekly", iso, "Weekly/2026/W53.md")).toEqual(at(2026, 12, 28));
  });

  it("tells which kind a page is, among the kinds that are on", () => {
    expect(periodOfPage(s, "Weekly/2026-W53.md")).toEqual({ period: "weekly", start: at(2026, 12, 28) });
    expect(periodOfPage(s, "Monthly/2026-12.md")).toEqual({ period: "monthly", start: at(2026, 12, 1) });
    expect(periodOfPage(s, "Daily/2026-12-01.md")).toBeNull();
    expect(periodOfPage(mine({ weekly: { ...s.weekly, enabled: false } }), "Weekly/2026-W53.md")).toBeNull();
  });
});

describe("a week's page name and the week it names agree", () => {
  // Every day from December 2025 to February 2027 (two year ends, a 53-week year): the page made for a day parses back to the
  // start of that day's week, for each week start and each way of numbering weeks.
  for (const weekStart of [0, 1] as const) {
    for (const format of ["gggg-[W]ww", "GGGG-[W]WW"]) {
      it(`${weekStart ? "Monday" : "Sunday"} weeks written ${format}`, () => {
        const s = mine({ weekStart, weekly: { ...DEFAULT_PERIODIC.weekly, enabled: true, format } });
        for (let d = at(2025, 12, 1); d < at(2027, 2, 1); d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
          const path = periodPath("weekly", s, d);
          expect(periodDateOf("weekly", s, path), `${path} for ${d.toDateString()}`).toEqual(periodStart("weekly", d, weekStart));
        }
      });
    }
  }

  it("number a Sunday week by the ISO week of its Sunday", () => {
    const s = mine({ weekStart: 0, weekly: { ...DEFAULT_PERIODIC.weekly, enabled: true, format: "GGGG-[W]WW" } });
    expect(periodPath("weekly", s, at(2026, 6, 10))).toBe("Weekly/2026-W23.md");
    expect(periodDateOf("weekly", s, "Weekly/2026-W23.md")).toEqual(at(2026, 6, 7));
  });
});

describe("the settings a notebook resolves to", () => {
  const plugin = {
    daily: { format: "YYYY-MM-DD", folder: "Journal" },
    weekly: { format: "YYYY-[W]WW", folder: "Reviews/Weeks", template: "Templates/Week.md", enabled: true },
    monthly: { format: "MMMM YYYY", folder: "", enabled: false },
  };

  it("are the defaults, with both kinds off, when nothing is set", () => {
    expect(resolvePeriodic(undefined, null)).toEqual(DEFAULT_PERIODIC);
    expect(resolvePeriodic("junk", [])).toEqual(DEFAULT_PERIODIC);
  });

  it("take the Periodic Notes plugin's settings when Hivemind has none", () => {
    const r = resolvePeriodic(undefined, plugin);
    expect(r.weekly).toEqual({ enabled: true, folder: "Reviews/Weeks", format: "YYYY-[W]WW", template: "Templates/Week.md" });
    // The plugin's empty folder is the notebook's top level, and its off switch is kept.
    expect(r.monthly).toEqual({ enabled: false, folder: "", format: "MMMM YYYY", template: null });
    expect(r.weekStart).toBe(0);
  });

  it("let a field set in Hivemind win over the plugin's, one field at a time", () => {
    const r = resolvePeriodic({ weekStart: "sunday", weekly: { folder: "Mine/", format: " gggg-[W]ww ", enabled: false }, monthly: { enabled: true } }, plugin);
    expect(r.weekly).toEqual({ enabled: false, folder: "Mine", format: "gggg-[W]ww", template: "Templates/Week.md" });
    expect(r.monthly).toEqual({ enabled: true, folder: "", format: "MMMM YYYY", template: null });
    expect(r.weekStart).toBe(0);
  });

  it("start the week on Sunday unless Hivemind, the Calendar plugin or app.json says otherwise, in that order", () => {
    expect(resolvePeriodic(undefined, null).weekStart).toBe(0);
    expect(resolvePeriodic(undefined, null, { calendar: { weekStart: "monday" } }).weekStart).toBe(1);
    expect(resolvePeriodic(undefined, null, { calendar: { weekStart: "locale" }, app: { firstDayOfWeek: 1 } }).weekStart).toBe(1);
    expect(resolvePeriodic(undefined, null, { app: { firstDayOfWeek: 3 } }).weekStart).toBe(0);
    expect(resolvePeriodic({ weekStart: "sunday" }, null, { calendar: { weekStart: "monday" } }).weekStart).toBe(0);
    expect(resolvePeriodic({ weekStart: "monday" }, null, { calendar: { weekStart: "sunday" } }).weekStart).toBe(1);
  });

  it("ignore fields of the wrong kind and blank ones", () => {
    const r = resolvePeriodic({ weekly: { folder: 4, format: "  ", enabled: "yes" } }, { weekly: { folder: 1, format: "" } });
    expect(r.weekly).toEqual(DEFAULT_PERIODIC.weekly);
  });

  it("write a patch that keeps other fields and drops blank ones", () => {
    const stored = { weekStart: "sunday", weekly: { folder: "W", format: "gggg-[W]ww", extra: 1 }, monthly: { enabled: true } };
    expect(periodicPatch(stored, { weekly: { folder: " ", enabled: true } })).toEqual({ weekStart: "sunday", weekly: { format: "gggg-[W]ww", extra: 1, enabled: true }, monthly: { enabled: true } });
    expect(periodicPatch({ weekly: { folder: "W" } }, { weekly: { folder: "" } })).toEqual({});
    expect(periodicPatch(stored, { weekStart: undefined }).weekStart).toBeUndefined();
    expect(periodicPatch(undefined, { monthly: { enabled: false } })).toEqual({ monthly: { enabled: false } });
  });
});
