// OBS-2 Stage H: the summaries of a table column.
import { describe, expect, it } from "vitest";
import { makeFormulas, type Val, date } from "./basesExpr";
import { BUILTIN_SUMMARIES, builtinName, parseCustom, summaryText } from "./basesSummary";

const fx = makeFormulas({});
const sum = (name: string, values: Val[], custom: Record<string, string> = {}) => summaryText(name, values, parseCustom(custom), fx);
const d = (iso: string) => date(new Date(`${iso}T00:00:00`).getTime());
const MIXED: Val[] = [3, 1, null, "text", 2, 2, "", [1], true];

describe("built-in summaries", () => {
  it("counts rows, empty and filled values and distinct ones, over mixed values", () => {
    expect(sum("Count", MIXED)).toBe("9");
    expect(sum("Empty", MIXED)).toBe("2");
    expect(sum("Filled", MIXED)).toBe("7");
    expect(sum("Unique", MIXED)).toBe("5");
    expect(sum("Count", [])).toBe("0");
    expect(sum("Empty", [])).toBe("0");
    expect(sum("Unique", [null, "", []])).toBe("0");
    expect(sum("Unique", ["A", "a", "b"])).toBe("2");
  });

  it("works out number summaries over the numbers only, and says nothing for none", () => {
    expect(sum("Sum", MIXED)).toBe("8");
    expect(sum("Average", MIXED)).toBe("2");
    expect(sum("Min", MIXED)).toBe("1");
    expect(sum("Max", MIXED)).toBe("3");
    expect(sum("Range", MIXED)).toBe("2");
    expect(sum("Median", MIXED)).toBe("2");
    expect(sum("Median", [1, 2, 3, 10])).toBe("2.5");
    expect(sum("Average", [1, 2])).toBe("1.5");
    expect(sum("Stddev", [2, 4, 4, 4, 5, 5, 7, 9])).toBe("2");
    expect(sum("Sum", [])).toBe("0");
    for (const n of ["Average", "Min", "Max", "Median", "Range", "Stddev"]) expect(sum(n, [null, "x", ""]), n).toBe("");
  });

  it("finds the earliest and latest dates (text that reads as a date counts), and the range of dates as a duration", () => {
    const days: Val[] = [d("2026-03-05"), "2026-01-02", null, "not a date", d("2026-02-01")];
    expect(sum("Earliest", days)).toBe("2026-01-02");
    expect(sum("Latest", days)).toBe("2026-03-05");
    expect(sum("Range", days)).toBe("2 months, 2 days");
    expect(sum("Range", [d("2026-01-01"), d("2026-01-11")])).toBe("1 week, 3 days");
    expect(sum("Earliest", [1, 2])).toBe("");
    expect(sum("Latest", [])).toBe("");
  });

  it("counts checked and unchecked boxes", () => {
    expect(sum("Checked", [true, false, true, null, "true"])).toBe("2");
    expect(sum("Unchecked", [true, false, true, null, "true"])).toBe("1");
  });

  it("takes the name in any case, and says null for a name that is not a summary", () => {
    expect(builtinName("sum")).toBe("Sum");
    expect(builtinName(" AVERAGE ")).toBe("Average");
    expect(sum("average", [2, 4])).toBe("3");
    expect(sum("Nope", [1])).toBeNull();
    expect(BUILTIN_SUMMARIES).toContain("Median");
  });
});

describe("custom summaries", () => {
  const custom = { total: "values.sum() * 2", tops: "values.filter(value > 1).length", bad: "values.nope()", broken: "1 +" };
  it("run a formula over the column's values as `values`", () => {
    expect(sum("total", [1, 2, 3], custom)).toBe("12");
    expect(sum("tops", [1, 2, 3], custom)).toBe("2");
  });
  it("show a short error for a formula that fails, and for one that cannot be read", () => {
    expect(sum("bad", [1], custom)).toMatch(/^Error: .*no method/);
    expect(sum("broken", [1], custom)).toMatch(/^Error: /);
    expect(sum("missing", [1], custom)).toBeNull();
  });
});
