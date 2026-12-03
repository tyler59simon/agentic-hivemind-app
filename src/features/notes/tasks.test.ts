// NS-7B: task lines and the one line a tick changes.
import { describe, expect, it } from "vitest";
import { displayText, dueOf, fieldsOf, marksOf, parseTask, priorityOf, priorityRank, sameTask, STATUSES, statusType, TASK_CHARS, tickAnyLines, tickLine, tickLines, tickTextLine } from "./tasks";
import cases from "./fixtures/task_lines.json";
import markCases from "./fixtures/task_marks.json";

/** The cases `fixtures/task_lines.json` shares with Living Memory and the Rust index: `text` follows the box (cut at 500
 *  characters), `task` is the text people read, and the fields are read from `text`. */
type Case = { line: string; task: { done: boolean; text: string; task: string; due: string | null; owner: string | null; priority: string | null } | null };

describe("the shared task line cases", () => {
  it("has cases of both kinds", () => {
    expect((cases as Case[]).length).toBeGreaterThanOrEqual(30);
    expect((cases as Case[]).some((c) => c.task === null) && (cases as Case[]).some((c) => c.task !== null)).toBe(true);
  });

  it.each(cases as Case[])("reads $line", ({ line, task }) => {
    const parsed = parseTask(line);
    if (task === null) {
      expect(parsed).toBeNull();
      return;
    }
    expect(parsed).toMatchObject({ done: task.done, text: task.text });
    expect(fieldsOf(task.text)).toEqual({ due: task.due, owner: task.owner, priority: task.priority });
    expect(dueOf(task.text)).toBe(task.due);
    expect(priorityOf(task.text)).toBe(task.priority);
    expect(displayText(task.text, true)).toBe(task.task);
  });
});

describe("reading a task line", () => {
  it("reads a box and its text from any list marker, as the index does", () => {
    expect(parseTask("- [ ] call Ana")).toEqual({ done: false, text: "call Ana", status: " ", type: "TODO" });
    expect(parseTask("  * [x] done thing  ")).toEqual({ done: true, text: "done thing", status: "x", type: "DONE" });
    expect(parseTask("12) [X] numbered")).toEqual({ done: true, text: "numbered", status: "X", type: "DONE" });
    for (const not of ["- [ ]", "- [ ] ", "- [?] unknown status", "-[ ] no space", "- [ ]no space", "[ ] no marker", "- [] empty box", "text - [ ] later"]) expect(parseTask(not), not).toBeNull();
    expect([...parseTask(`- [ ] ${"é".repeat(600)}`)!.text]).toHaveLength(TASK_CHARS);
  });

  it("finds the due date from the emoji or the Dataview field, the first one", () => {
    expect(dueOf("call 📅 2026-12-01 soon")).toBe("2026-12-01");
    expect(dueOf("call 📅2026-12-01")).toBe("2026-12-01");
    expect(dueOf("call due:: 2026-12-02")).toBe("2026-12-02");
    // A single colon counts only inside the tail.
    expect(dueOf("call due: 2026-12-03")).toBeNull();
    expect(dueOf("call (due: 2026-12-03)")).toBe("2026-12-03");
    expect(dueOf("overdue:: 2026-12-03")).toBeNull();
    expect(dueOf("📅 soon")).toBeNull();
    expect(dueOf("due:: 2026-01-02 and 📅 2026-02-03")).toBe("2026-01-02");
  });

  it("finds the priority and drops the fields from the text the lists show", () => {
    expect(priorityOf("pay ⏫ 📅 2026-12-01")).toBe("high");
    expect(priorityOf("pay 🔺")).toBe("highest");
    expect(priorityOf("pay")).toBeNull();
    expect(priorityRank("high") < priorityRank("low") && priorityRank("low") < priorityRank(null)).toBe(true);
    expect(displayText("pay the bill ⏫ 📅 2026-12-01 ✅ 2026-12-02")).toBe("pay the bill");
    expect(displayText("📅 2026-12-01")).toBe("📅 2026-12-01");
  });

  it("recognises the line the index described, and only that line", () => {
    const row = { done: false, text: "call Ana 📅 2026-12-01" };
    expect(sameTask("- [ ] call Ana 📅 2026-12-01", row)).toBe(true);
    expect(sameTask("* [ ]   call Ana 📅 2026-12-01  ", row)).toBe(true);
    expect(sameTask("- [x] call Ana 📅 2026-12-01", row)).toBe(false);
    expect(sameTask("- [ ] call Bo 📅 2026-12-01", row)).toBe(false);
    expect(sameTask("call Ana", row)).toBe(false);
    expect(sameTask(undefined, row)).toBe(false);
  });
});

describe("ticking a task changes the box and nothing else", () => {
  it("ticks and clears a task by its box alone, whatever else the line says", () => {
    expect(tickLine("- [ ] call Ana", true)).toBe("- [x] call Ana");
    expect(tickLine("  1. [ ]   spaced   text  ", true)).toBe("  1. [x]   spaced   text  ");
    expect(tickLine("- [ ] pay 📅 2026-12-01 ⏫", true)).toBe("- [x] pay 📅 2026-12-01 ⏫");
    expect(tickLine("- [x] call Ana", false)).toBe("- [ ] call Ana");
    expect(tickLine("- [X] call Ana", false)).toBe("- [ ] call Ana");
  });

  it("takes a done date away when the box is cleared, and never adds one", () => {
    expect(tickLine("- [x] pay 📅 2026-12-01 ✅ 2026-12-05", false)).toBe("- [ ] pay 📅 2026-12-01");
    expect(tickLine("- [ ] pay 📅 2026-12-01 ✅ 2026-11-30", true)).toBe("- [x] pay 📅 2026-12-01 ✅ 2026-11-30");
  });

  it("gives null for a line that is not a task", () => {
    expect(tickLine("just text", true)).toBeNull();
    expect(tickLine("- plain bullet", true)).toBeNull();
  });
});

describe("tickTextLine", () => {
  it("ticks one line of the page and keeps its line ending", async () => {
    const { tickTextLine } = await import("./tasks");
    expect(tickTextLine("a\n- [ ] x\n- [ ] y", 1, true)).toBe("a\n- [x] x\n- [ ] y");
    expect(tickTextLine("- [x] x\r\nb", 0, false)).toBe("- [ ] x\r\nb");
    expect(tickTextLine("a\nb", 0, true)).toBeNull();
    expect(tickTextLine("a", 5, true)).toBeNull();
  });
});

describe("tickTextLine in quotes", () => {
  it("ticks a task behind any number of > marks, with or without a space", async () => {
    const { tickTextLine } = await import("./tasks");
    expect(tickTextLine("> - [ ] a", 0, true)).toBe("> - [x] a");
    expect(tickTextLine(">- [ ] a", 0, true)).toBe(">- [x] a");
    expect(tickTextLine("> > 1. [x] a\r\nb", 0, false)).toBe("> > 1. [ ] a\r\nb");
    expect(tickTextLine(">> - [ ] a", 0, true)).toBe(">> - [x] a");
    expect(tickTextLine("> plain", 0, true)).toBeNull();
  });
});

// ---- OBS-2 Stage C: the Tasks plugin dates, statuses and recurrence ----------------------------------------------------------

type MarkCase = { line: string; status: string | null; type: string | null; done?: boolean; due?: string | null; priority?: string | null; scheduled?: string | null; start?: string | null; created?: string | null; doneDate?: string | null; cancelled?: string | null; recurrence?: string | null };

describe("the shared Tasks plugin cases (the Rust index reads the same file)", () => {
  it("has cases of both kinds", () => {
    expect((markCases as MarkCase[]).length).toBeGreaterThanOrEqual(20);
    expect((markCases as MarkCase[]).some((c) => c.status === null)).toBe(true);
  });

  it.each(markCases as MarkCase[])("reads $line", (c) => {
    const parsed = parseTask(c.line);
    if (c.status === null) {
      expect(parsed).toBeNull();
      return;
    }
    expect(parsed).toMatchObject({ status: c.status, type: c.type, done: c.done });
    const text = parsed!.text;
    expect(fieldsOf(text)).toMatchObject({ due: c.due, priority: c.priority });
    expect(marksOf(text)).toEqual({ scheduled: c.scheduled, start: c.start, created: c.created, doneDate: c.doneDate, cancelled: c.cancelled, recurrence: c.recurrence });
  });
});

describe("the status table", () => {
  it("maps the default characters to their types and leaves the rest out", () => {
    expect(STATUSES.map((s) => [s.mark, s.type])).toEqual([[" ", "TODO"], ["x", "DONE"], ["X", "DONE"], ["/", "IN_PROGRESS"], ["-", "CANCELLED"]]);
    expect([" ", "x", "X", "/", "-", "?", ">", "y", ""].map(statusType)).toEqual(["TODO", "DONE", "DONE", "IN_PROGRESS", "CANCELLED", null, null, null, null]);
  });

  it("counts only the DONE type as done, so a started or cancelled task is open or dropped, not done", () => {
    expect(parseTask("- [/] working")).toMatchObject({ done: false, type: "IN_PROGRESS" });
    expect(parseTask("- [-] dropped")).toMatchObject({ done: false, type: "CANCELLED" });
    expect(sameTask("- [/] working", { done: false, text: "working" })).toBe(true);
  });
});

describe("marks of a task", () => {
  it("reads every mark in the emoji form and the Dataview form, in any order and combination", () => {
    expect(marksOf("a 🔁 every week ⏳ 2026-01-02 🛫 2026-01-03 ➕ 2026-01-04 ✅ 2026-01-05 ❌ 2026-01-06")).toEqual({
      scheduled: "2026-01-02", start: "2026-01-03", created: "2026-01-04", doneDate: "2026-01-05", cancelled: "2026-01-06", recurrence: "every week",
    });
    expect(marksOf("a [scheduled:: 2026-02-01] (start:: 2026-02-02) [created:: 2026-02-03] [completion:: 2026-02-04] [cancelled:: 2026-02-05] [repeat:: every 2 weeks]")).toEqual({
      scheduled: "2026-02-01", start: "2026-02-02", created: "2026-02-03", doneDate: "2026-02-04", cancelled: "2026-02-05", recurrence: "every 2 weeks",
    });
    expect(marksOf("a ⏳ 2026-03-01 [start:: 2026-03-02] 📅 2026-03-03").scheduled).toBe("2026-03-01");
    expect(marksOf("plain")).toEqual({ scheduled: null, start: null, created: null, doneDate: null, cancelled: null, recurrence: null });
  });

  it("ignores a bad date, a field that is inside a word, and a recurrence that is not one", () => {
    expect(marksOf("a ⏳ 2026-02-30 ➕ 2026-1-1 🛫 soon").scheduled).toBeNull();
    expect(marksOf("a unscheduled:: 2026-02-03 prestart:: 2026-02-04")).toMatchObject({ scheduled: null, start: null });
    expect(marksOf("a 🔁 sometimes").recurrence).toBeNull();
    expect(marksOf("a 🔁").recurrence).toBeNull();
  });

  it("takes the words of a recurrence up to the next mark, spaces collapsed", () => {
    expect(marksOf("a 🔁 every   month  on the 1st when done 📅 2026-12-01").recurrence).toBe("every month on the 1st when done");
    expect(marksOf("a 📅 2026-12-01 🔁 every day").recurrence).toBe("every day");
  });

  it("leaves the dates and the recurrence out of the text the lists show", () => {
    expect(displayText("pay 🔁 every week ⏳ 2026-01-02 🛫 2026-01-03 ➕ 2026-01-04 📅 2026-01-05 ✅ 2026-01-06 ❌ 2026-01-07 ⏫")).toBe("pay");
    expect(displayText("pay 🔁 every 2 weeks when done")).toBe("pay");
    expect(displayText("pay 🔁 every day call Ana")).toBe("pay 🔁 every day call Ana");
  });

  it("leaves the Dataview form of the same marks out too, bracketed, in parentheses and bare", () => {
    expect(displayText("Pay rent [repeat:: every month on the 1st] [due:: 2026-12-01]")).toBe("Pay rent");
    expect(displayText("pay (due:: 2026-12-01) (scheduled:: 2026-12-02) [start:: 2026-12-03] [created:: 2026-12-04]")).toBe("pay");
    expect(displayText("pay [completion:: 2026-12-05] [cancelled:: 2026-12-06]")).toBe("pay");
    expect(displayText("pay due:: 2026-12-01 repeat:: every week")).toBe("pay");
    expect(displayText("pay (repeat:: every 2 weeks when done) then call")).toBe("pay then call");
    // What is not a mark stays: another field, a recurrence that is no rule, a bad date, a key inside a word.
    expect(displayText("pay [owner:: Ana] [due:: 2026-12-01]")).toBe("pay [owner:: Ana]");
    expect(displayText("pay [repeat:: sometimes]")).toBe("pay [repeat:: sometimes]");
    expect(displayText("pay [due:: soon]")).toBe("pay [due:: soon]");
    expect(displayText("pay overdue:: 2026-12-01")).toBe("pay overdue:: 2026-12-01");
  });

  it("keeps Dataview fields in the text when asked, for a block that draws them apart", () => {
    expect(displayText("Pay rent [due:: 2026-12-01] ⏫", true)).toBe("Pay rent [due:: 2026-12-01]");
  });
});

describe("ticking a recurring task", () => {
  const TODAY = "2026-12-02";

  it("puts the next occurrence above the ticked line, which gets the done date", () => {
    expect(tickLines("- [ ] water 🔁 every week 📅 2026-12-07", true, TODAY)).toEqual([
      "- [ ] water 🔁 every week 📅 2026-12-14",
      "- [x] water 🔁 every week 📅 2026-12-07 ✅ 2026-12-02",
    ]);
  });

  it("counts from the due date, or from today with `when done`", () => {
    expect(tickLines("- [ ] a 🔁 every day 📅 2026-11-01", true, TODAY)![0]).toBe("- [ ] a 🔁 every day 📅 2026-11-02");
    expect(tickLines("- [ ] a 🔁 every day when done 📅 2026-11-01", true, TODAY)![0]).toBe("- [ ] a 🔁 every day when done 📅 2026-12-03");
    expect(tickLines("- [ ] a 🔁 every month on the 1st when done 📅 2026-11-01", true, TODAY)![0]).toBe("- [ ] a 🔁 every month on the 1st when done 📅 2027-01-01");
  });

  it("moves scheduled and start by the same distance as the due date, and keeps the order, spacing and other text", () => {
    expect(tickLines("  - [ ] pay #bills ⏫ 🔁 every 2 weeks 🛫 2026-12-01 ⏳ 2026-12-05 📅 2026-12-08 ➕ 2026-11-20", true, TODAY)).toEqual([
      "  - [ ] pay #bills ⏫ 🔁 every 2 weeks 🛫 2026-12-15 ⏳ 2026-12-19 📅 2026-12-22 ➕ 2026-11-20",
      "  - [x] pay #bills ⏫ 🔁 every 2 weeks 🛫 2026-12-01 ⏳ 2026-12-05 📅 2026-12-08 ➕ 2026-11-20 ✅ 2026-12-02",
    ]);
  });

  it("counts from the scheduled or the start date when there is no due date", () => {
    expect(tickLines("- [ ] a 🔁 every week ⏳ 2026-12-01", true, TODAY)![0]).toBe("- [ ] a 🔁 every week ⏳ 2026-12-08");
    expect(tickLines("- [ ] a 🔁 every week 🛫 2026-12-01", true, TODAY)![0]).toBe("- [ ] a 🔁 every week 🛫 2026-12-08");
  });

  it("works on month ends and leap years", () => {
    expect(tickLines("- [ ] a 🔁 every month on the last 📅 2026-01-31", true, TODAY)![0]).toBe("- [ ] a 🔁 every month on the last 📅 2026-02-28");
    expect(tickLines("- [ ] a 🔁 every year 📅 2024-02-29", true, TODAY)![0]).toBe("- [ ] a 🔁 every year 📅 2028-02-29");
    expect(tickLines("- [ ] a 🔁 every day 📅 2028-02-28", true, TODAY)![0]).toBe("- [ ] a 🔁 every day 📅 2028-02-29");
  });

  it("replaces a done date or a cancelled date the line already had, in the new line and the old one", () => {
    expect(tickLines("- [ ] a 🔁 every day 📅 2026-12-01 ✅ 2026-11-01", true, TODAY)).toEqual([
      "- [ ] a 🔁 every day 📅 2026-12-02",
      "- [x] a 🔁 every day 📅 2026-12-01 ✅ 2026-12-02",
    ]);
  });

  it("writes the done date in the Dataview form when the line only uses fields, and before a block id", () => {
    expect(tickLines("- [ ] a [repeat:: every week] [due:: 2026-12-07]", true, TODAY)).toEqual([
      "- [ ] a [repeat:: every week] [due:: 2026-12-14]",
      "- [x] a [repeat:: every week] [due:: 2026-12-07] [completion:: 2026-12-02]",
    ]);
    expect(tickLines("- [ ] a 🔁 every week 📅 2026-12-07 ^abc-1", true, TODAY)![1]).toBe("- [x] a 🔁 every week 📅 2026-12-07 ✅ 2026-12-02 ^abc-1");
  });

  it("ticks a started task, and the next occurrence is open", () => {
    expect(tickLines("- [/] a 🔁 every day 📅 2026-12-01", true, TODAY)).toEqual(["- [ ] a 🔁 every day 📅 2026-12-02", "- [x] a 🔁 every day 📅 2026-12-01 ✅ 2026-12-02"]);
  });

  it("ticks like any task when there is nothing to count from or the rule is not one, and when clearing or already done", () => {
    expect(tickLines("- [ ] a 🔁 every week", true, TODAY)).toEqual(["- [x] a 🔁 every week"]);
    expect(tickLines("- [ ] a 🔁 sometimes 📅 2026-12-01", true, TODAY)).toEqual(["- [x] a 🔁 sometimes 📅 2026-12-01"]);
    expect(tickLines("- [ ] a 🔁 every week (due: 2026-12-01)", true, TODAY)).toEqual(["- [x] a 🔁 every week (due: 2026-12-01)"]);
    expect(tickLines("- [x] a 🔁 every day 📅 2026-12-01 ✅ 2026-12-01", false, TODAY)).toEqual(["- [ ] a 🔁 every day 📅 2026-12-01"]);
    expect(tickLines("- [x] a 🔁 every day 📅 2026-12-01", true, TODAY)).toEqual(["- [x] a 🔁 every day 📅 2026-12-01"]);
    expect(tickLines("- [ ] plain 📅 2026-12-01", true, TODAY)).toEqual(["- [x] plain 📅 2026-12-01"]);
    expect(tickLines("text", true, TODAY)).toBeNull();
  });

  it("keeps the quote and the line ending on both lines", () => {
    expect(tickAnyLines("> - [ ] a 🔁 every day 📅 2026-12-01\r", true, TODAY)).toEqual(["> - [ ] a 🔁 every day 📅 2026-12-02\r", "> - [x] a 🔁 every day 📅 2026-12-01 ✅ 2026-12-02\r"]);
  });

  it("makes one edit of the page: the next line above, nothing else moved", () => {
    const page = "# P\n- [ ] before\n- [ ] a 🔁 every day 📅 2026-12-01\n- [ ] after";
    expect(tickTextLine(page, 2, true, TODAY)).toBe("# P\n- [ ] before\n- [ ] a 🔁 every day 📅 2026-12-02\n- [x] a 🔁 every day 📅 2026-12-01 ✅ 2026-12-02\n- [ ] after");
    expect(tickTextLine(page, 1, true, TODAY)).toBe("# P\n- [x] before\n- [ ] a 🔁 every day 📅 2026-12-01\n- [ ] after");
  });
});

describe("ticking a task with a custom status", () => {
  it("ticks and clears the box of a started or cancelled task", () => {
    expect(tickLine("- [/] a", true)).toBe("- [x] a");
    expect(tickLine("- [-] a", true)).toBe("- [x] a");
    expect(tickLine("- [x] a", false)).toBe("- [ ] a");
  });
});

describe("Stage C review fixes", () => {
  const TODAY = "2026-12-02";

  it("leaves the block id on the ticked line and off the next occurrence", () => {
    expect(tickLines("- [ ] a 🔁 every week 📅 2026-12-07 ^abc-1", true, TODAY)).toEqual([
      "- [ ] a 🔁 every week 📅 2026-12-14",
      "- [x] a 🔁 every week 📅 2026-12-07 ✅ 2026-12-02 ^abc-1",
    ]);
  });

  it("stops the recurrence at the next Dataview field", () => {
    expect(marksOf("a 🔁 every week due:: 2026-12-07").recurrence).toBe("every week");
    expect(marksOf("a 🔁 every week due:: 2026-12-07").recurrence).not.toContain("due");
    expect(displayText("a 🔁 every week due:: 2026-12-07")).toBe("a");
    expect(tickLines("- [ ] a 🔁 every week due:: 2026-12-07", true, TODAY)![0]).toBe("- [ ] a 🔁 every week due:: 2026-12-14");
  });

  it("removes a Dataview completion field when the box is cleared and when it is replaced", () => {
    expect(tickLine("- [x] a [due:: 2026-12-01] [completion:: 2026-12-02]", false)).toBe("- [ ] a [due:: 2026-12-01]");
    expect(tickLine("- [x] a (completion:: 2026-12-02)", false)).toBe("- [ ] a");
    expect(tickLine("- [x] a completion:: 2026-12-02", false)).toBe("- [ ] a");
    expect(tickLines("- [ ] a [repeat:: every day] [due:: 2026-12-01] [completion:: 2026-11-01]", true, TODAY)).toEqual([
      "- [ ] a [repeat:: every day] [due:: 2026-12-02]",
      "- [x] a [repeat:: every day] [due:: 2026-12-01] [completion:: 2026-12-02]",
    ]);
  });
});
