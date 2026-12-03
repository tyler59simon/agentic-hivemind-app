// OBS-2 Stage C: reading recurrence rules and finding the next date, as the Tasks plugin (rrule) does.
import { describe, expect, it } from "vitest";
import { nextDate, parseRecurrence } from "./recurrence";

/** The date after `ref` that `text` gives. */
const next = (text: string, ref: string) => {
  const rule = parseRecurrence(text);
  if (!rule) throw new Error(`not a rule: ${text}`);
  return nextDate(rule, ref);
};

describe("parseRecurrence", () => {
  it("reads the rules of the Tasks plugin", () => {
    expect(parseRecurrence("every day")).toMatchObject({ freq: "day", interval: 1, whenDone: false });
    expect(parseRecurrence("every 3 days")).toMatchObject({ freq: "day", interval: 3 });
    expect(parseRecurrence("every week")).toMatchObject({ freq: "week", interval: 1, weekdays: [] });
    expect(parseRecurrence("every 2 weeks")).toMatchObject({ freq: "week", interval: 2 });
    expect(parseRecurrence("every week on Monday")).toMatchObject({ freq: "week", weekdays: [0] });
    expect(parseRecurrence("every week on Friday, Monday and Wed")).toMatchObject({ weekdays: [0, 2, 4] });
    expect(parseRecurrence("every week on Monday, Wednesday, and Friday")).toMatchObject({ weekdays: [0, 2, 4] });
    expect(parseRecurrence("every week on Monday and Friday")).toMatchObject({ weekdays: [0, 4] });
    expect(parseRecurrence("every week on and")).toBeNull();
    expect(parseRecurrence("every Sunday")).toMatchObject({ freq: "week", weekdays: [6] });
    expect(parseRecurrence("every weekday")).toMatchObject({ freq: "week", weekdays: [0, 1, 2, 3, 4] });
    expect(parseRecurrence("every weekend")).toMatchObject({ weekdays: [5, 6] });
    expect(parseRecurrence("every month")).toMatchObject({ freq: "month", monthDay: null, nth: null });
    expect(parseRecurrence("every month on the 1st")).toMatchObject({ freq: "month", monthDay: 1 });
    expect(parseRecurrence("every 2 months on the 22nd")).toMatchObject({ interval: 2, monthDay: 22 });
    expect(parseRecurrence("every month on the last")).toMatchObject({ monthDay: -1 });
    expect(parseRecurrence("every month on the 2nd Friday")).toMatchObject({ nth: { n: 2, weekday: 4 } });
    expect(parseRecurrence("every month on the last Friday")).toMatchObject({ nth: { n: -1, weekday: 4 } });
    expect(parseRecurrence("every year")).toMatchObject({ freq: "year" });
    expect(parseRecurrence("Every   Week  WHEN DONE")).toMatchObject({ freq: "week", whenDone: true });
    expect(parseRecurrence("every 2 weeks on Tuesday when done")).toMatchObject({ interval: 2, weekdays: [1], whenDone: true });
  });

  it("refuses text that is not a rule", () => {
    for (const bad of ["", "week", "every", "every thing", "every 0 days", "every 2 week", "every days", "every week on Funday", "every day on Monday", "every month on the 32nd", "every month on the 0th", "every month on the 6th Friday", "every month on the constructor", "every 99999999999999999999 days"]) {
      expect(parseRecurrence(bad), bad).toBeNull();
    }
  });
});

describe("nextDate", () => {
  it("adds days, weeks and years from the reference", () => {
    expect(next("every day", "2026-12-31")).toBe("2027-01-01");
    expect(next("every 3 days", "2026-12-30")).toBe("2027-01-02");
    expect(next("every week", "2026-12-02")).toBe("2026-12-09");
    expect(next("every 2 weeks", "2026-12-02")).toBe("2026-12-16");
    expect(next("every year", "2026-12-02")).toBe("2027-12-02");
    expect(next("every 2 years", "2026-12-02")).toBe("2028-12-02");
  });

  it("goes to the named weekday, in the same week when it is still ahead", () => {
    // 2026-12-02 is a Wednesday.
    expect(next("every week on Monday", "2026-12-02")).toBe("2026-12-07");
    expect(next("every week on Friday", "2026-12-02")).toBe("2026-12-04");
    expect(next("every week on Monday, Wednesday, Friday", "2026-12-02")).toBe("2026-12-04");
    expect(next("every week on Monday, Wednesday, Friday", "2026-12-04")).toBe("2026-12-07");
    expect(next("every 2 weeks on Monday", "2026-12-02")).toBe("2026-12-14");
    expect(next("every 2 weeks on Friday", "2026-12-02")).toBe("2026-12-04");
    expect(next("every Wednesday", "2026-12-02")).toBe("2026-12-09");
  });

  it("skips the weekend for every weekday", () => {
    expect(next("every weekday", "2026-12-04")).toBe("2026-12-07");
    expect(next("every weekday", "2026-12-05")).toBe("2026-12-07");
    expect(next("every weekday", "2026-12-07")).toBe("2026-12-08");
  });

  it("moves a month on, and a month without that day has no occurrence (as rrule does)", () => {
    expect(next("every month", "2026-12-15")).toBe("2027-01-15");
    expect(next("every month", "2026-01-31")).toBe("2026-03-31");
    expect(next("every month", "2026-03-31")).toBe("2026-05-31");
    expect(next("every 2 months", "2026-11-30")).toBe("2027-01-30");
    expect(next("every month on the 1st", "2026-12-01")).toBe("2027-01-01");
    expect(next("every month on the 1st", "2026-11-20")).toBe("2026-12-01");
    expect(next("every month on the 31st", "2026-01-31")).toBe("2026-03-31");
    expect(next("every month on the 30th", "2026-01-30")).toBe("2026-03-30");
  });

  it("finds the last day of a month, leap years included", () => {
    expect(next("every month on the last", "2026-01-31")).toBe("2026-02-28");
    expect(next("every month on the last", "2026-02-28")).toBe("2026-03-31");
    expect(next("every month on the last", "2028-01-31")).toBe("2028-02-29");
    expect(next("every month on the last", "2026-04-15")).toBe("2026-04-30");
    expect(next("every month on the last", "2026-12-31")).toBe("2027-01-31");
  });

  it("keeps 29 February to leap years", () => {
    expect(next("every year", "2024-02-29")).toBe("2028-02-29");
    expect(next("every year", "2096-02-29")).toBe("2104-02-29");
    expect(next("every month", "2024-01-29")).toBe("2024-02-29");
    expect(next("every month", "2026-01-29")).toBe("2026-03-29");
    expect(next("every day", "2028-02-28")).toBe("2028-02-29");
    expect(next("every day", "2027-02-28")).toBe("2027-03-01");
  });

  it("finds the nth weekday of a month", () => {
    // December 2026 starts on a Tuesday: its Fridays are the 4th, 11th, 18th and 25th.
    expect(next("every month on the 2nd Friday", "2026-11-30")).toBe("2026-12-11");
    expect(next("every month on the 2nd Friday", "2026-12-11")).toBe("2027-01-08");
    expect(next("every month on the last Friday", "2026-11-30")).toBe("2026-12-25");
    expect(next("every month on the last Friday", "2026-12-25")).toBe("2027-01-29");
    expect(next("every month on the first Monday", "2026-12-07")).toBe("2027-01-04");
    // No fifth Friday in December 2026, so the month is skipped.
    expect(next("every month on the 5th Friday", "2026-11-30")).toBe("2027-01-29");
  });

  it("counts a week from its Monday, so a Sunday reference leaves its own week", () => {
    expect(next("every week", "2026-12-06")).toBe("2026-12-13");
    expect(next("every 2 weeks on Monday", "2026-12-06")).toBe("2026-12-14");
    expect(next("every week on Sunday, Monday", "2026-12-06")).toBe("2026-12-07");
  });
});
