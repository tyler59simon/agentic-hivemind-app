// OBS-2 Stage D: the `tasks` block language. The parser (every instruction and its errors), relative dates against a fixed today,
// the evaluator over fixture tasks, sorting, grouping and limits, the conditions sent to the index, and `explain`.
import { describe, expect, it } from "vitest";
import { explainQuery, indexConds, matches, parseDay, parseSpan, parseTasksQuery, runTasksQuery, sortTasks, type Filter, type QTask } from "./tasksQuery";

const TODAY = "2026-12-02"; // a Wednesday

let n = 0;
function task(over: Partial<QTask> & { text: string }): QTask {
  n += 1;
  return {
    notebook: "nb", path: "Plan.md", title: "Plan", line: n, done: false, due: null, owner: null, priority: null, sha256: "s", status: " ", statusType: "TODO",
    scheduled: null, start: null, created: null, doneDate: null, cancelled: null, recurrence: null, heading: null, ...over,
  };
}

const parse = (source: string, today = TODAY) => {
  const r = parseTasksQuery(source, today);
  if (!r.ok) throw new Error(`${r.line}: ${r.error}`);
  return r.query;
};
const one = (line: string): Filter => parse(line).filters[0];
const err = (source: string) => {
  const r = parseTasksQuery(source, TODAY);
  if (r.ok) throw new Error("parsed");
  return r;
};

describe("relative dates", () => {
  const cases: [string, string | null][] = [
    ["2026-12-25", "2026-12-25"], ["2026-02-30", null], ["today", "2026-12-02"], ["Tomorrow", "2026-12-03"], ["yesterday", "2026-12-01"],
    ["in 3 days", "2026-12-05"], ["in two weeks", "2026-12-16"], ["in 1 month", "2027-01-02"], ["in a year", "2027-12-02"], ["2 weeks ago", "2026-11-18"],
    ["next week", "2026-12-07"], ["last week", "2026-11-23"], ["this week", "2026-11-30"], ["last month", "2026-11-01"], ["next year", "2027-01-01"],
    ["monday", "2026-12-07"], ["fri", "2026-12-04"], ["wednesday", "2026-12-02"], ["next wednesday", "2026-12-09"], ["last wednesday", "2026-11-25"], ["last monday", "2026-11-30"],
    ["in 3 fortnights", null], ["soonish", null], ["", null],
  ];
  for (const [text, want] of cases) it(`reads "${text}" as ${want}`, () => expect(parseDay(text, TODAY)).toBe(want));

  it("reads next, last and this week, month and year as ranges, a week running Monday to Sunday", () => {
    const span = (text: string, today = TODAY) => parseSpan(text, today);
    expect(span("this week")).toEqual({ from: "2026-11-30", to: "2026-12-06" });
    expect(span("next week")).toEqual({ from: "2026-12-07", to: "2026-12-13" });
    expect(span("last week")).toEqual({ from: "2026-11-23", to: "2026-11-29" });
    expect(span("next week", "2026-12-06")).toEqual({ from: "2026-12-07", to: "2026-12-13" });
    expect(span("this month")).toEqual({ from: "2026-12-01", to: "2026-12-31" });
    expect(span("next month")).toEqual({ from: "2027-01-01", to: "2027-01-31" });
    expect(span("last month", "2026-03-31")).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(span("next month", "2027-01-31")).toEqual({ from: "2027-02-01", to: "2027-02-28" });
    expect(span("this year")).toEqual({ from: "2026-01-01", to: "2026-12-31" });
    expect(span("last year")).toEqual({ from: "2025-01-01", to: "2025-12-31" });
    expect(span("tomorrow")).toEqual({ from: "2026-12-03", to: "2026-12-03" });
  });

  it("cuts a month back to its end", () => {
    expect(parseDay("in 1 month", "2026-01-31")).toBe("2026-02-28");
    expect(parseDay("in 1 year", "2028-02-29")).toBe("2029-02-28");
    expect(parseDay("last month", "2026-03-31")).toBe("2026-02-01");
  });
});

describe("parsing the filters", () => {
  it("reads done and not done", () => {
    expect(one("done")).toEqual({ k: "done", yes: true });
    expect(one("Not   Done")).toEqual({ k: "done", yes: false });
  });

  it("reads a date filter for every date field, with its comparison", () => {
    expect(one("due before 2026-12-10")).toEqual({ k: "date", field: "due", cmp: "before", date: "2026-12-10", end: "2026-12-10", spoken: "2026-12-10" });
    expect(one("scheduled after tomorrow")).toMatchObject({ field: "scheduled", cmp: "after", date: "2026-12-03", spoken: "tomorrow" });
    expect(one("starts on or before in 3 days")).toMatchObject({ field: "start", cmp: "onOrBefore", date: "2026-12-05" });
    expect(one("start on or after 2026-12-01")).toMatchObject({ field: "start", cmp: "onOrAfter" });
    expect(one("created on 2026-11-30")).toMatchObject({ field: "created", cmp: "on" });
    expect(one("done after yesterday")).toMatchObject({ field: "done", cmp: "after", date: "2026-12-01" });
    expect(one("cancelled before today")).toMatchObject({ field: "cancelled", cmp: "before", date: TODAY });
    expect(one("happens before next week")).toMatchObject({ field: "happens", cmp: "before", date: "2026-12-07", end: "2026-12-13" });
  });

  it("keeps the whole range of next week, a month or a year in the filter", () => {
    expect(one("due on next week")).toMatchObject({ cmp: "on", date: "2026-12-07", end: "2026-12-13", spoken: "next week" });
    expect(one("due after this month")).toMatchObject({ cmp: "after", date: "2026-12-01", end: "2026-12-31" });
    expect(one("due before tomorrow")).toMatchObject({ date: "2026-12-03", end: "2026-12-03" });
  });

  it("takes a date with no comparison as on", () => {
    expect(one("due today")).toMatchObject({ field: "due", cmp: "on", date: TODAY });
    expect(one("due 2026-12-25")).toMatchObject({ cmp: "on", date: "2026-12-25" });
  });

  it("reads has and no for every date field", () => {
    for (const f of ["due", "scheduled", "start", "created", "done", "cancelled", "happens"]) {
      expect(one(`has ${f} date`)).toEqual({ k: "has", field: f, yes: true });
      expect(one(`no ${f} date`)).toEqual({ k: "has", field: f, yes: false });
    }
  });

  it("reads status.type, priority and recurrence", () => {
    expect(one("status.type is IN_PROGRESS")).toEqual({ k: "statusType", type: "IN_PROGRESS", not: false });
    expect(one("status.type is not done")).toEqual({ k: "statusType", type: "DONE", not: true });
    expect(one("priority is high")).toEqual({ k: "priority", cmp: "is", value: "high" });
    expect(one("priority is not none")).toEqual({ k: "priority", cmp: "isNot", value: "none" });
    expect(one("priority above medium")).toEqual({ k: "priority", cmp: "above", value: "medium" });
    expect(one("priority below none")).toEqual({ k: "priority", cmp: "below", value: "none" });
    expect(one("priority is above high")).toEqual({ k: "priority", cmp: "above", value: "high" });
    expect(one("Priority is below medium")).toEqual({ k: "priority", cmp: "below", value: "medium" });
    expect(one("is recurring")).toEqual({ k: "recurring", yes: true });
    expect(one("is not recurring")).toEqual({ k: "recurring", yes: false });
  });

  it("reads text filters, keeping the case of the text", () => {
    expect(one("path includes Notes/Work")).toEqual({ k: "text", field: "path", needle: "Notes/Work", not: false });
    expect(one("path does not include archive")).toEqual({ k: "text", field: "path", needle: "archive", not: true });
    expect(one("description includes Buy Milk")).toMatchObject({ field: "description", needle: "Buy Milk" });
    expect(one("heading includes Week")).toMatchObject({ field: "heading", needle: "Week" });
    expect(one("heading does not include later")).toMatchObject({ field: "heading", not: true });
    expect(one("folder includes Home")).toMatchObject({ field: "folder" });
    expect(one("filename includes plan")).toMatchObject({ field: "filename" });
  });

  it("reads tag filters in the singular and the plural, with or without the hash", () => {
    expect(one("tag includes #garden")).toEqual({ k: "tag", needle: "#garden", not: false });
    expect(one("tags include garden")).toEqual({ k: "tag", needle: "garden", not: false });
    expect(one("tags do not include #x")).toEqual({ k: "tag", needle: "#x", not: true });
    expect(one("tag does not include #x")).toEqual({ k: "tag", needle: "#x", not: true });
    expect(one("has tags")).toEqual({ k: "hasTags", yes: true });
    expect(one("no tags")).toEqual({ k: "hasTags", yes: false });
  });

  it("reads one instruction per line, skipping blank lines and # comments, and ANDs the filters", () => {
    const q = parse("# open work\nnot done\n\n   \ndue before tomorrow\r\npath includes Work");
    expect(q.filters).toHaveLength(3);
  });
});

describe("boolean filters", () => {
  it("reads AND, OR and NOT over parenthesised filters", () => {
    expect(one("(done) AND (has due date)")).toEqual({ k: "and", items: [{ k: "done", yes: true }, { k: "has", field: "due", yes: true }] });
    expect(one("(done) OR (no due date)")).toMatchObject({ k: "or" });
    expect(one("NOT (done)")).toEqual({ k: "not", item: { k: "done", yes: true } });
    expect(one("(not done) AND NOT (path includes x)")).toMatchObject({ k: "and", items: [{ k: "done" }, { k: "not", item: { k: "text" } }] });
  });

  it("lets AND bind tighter than OR, and groups nest", () => {
    const f = one("(done) OR (not done) AND (has due date)");
    expect(f).toMatchObject({ k: "or", items: [{ k: "done" }, { k: "and" }] });
    const g = one("((done) OR (not done)) AND (has due date)");
    expect(g).toMatchObject({ k: "and", items: [{ k: "or" }, { k: "has" }] });
  });

  it("evaluates them", () => {
    const early = task({ text: "a", due: "2026-12-01" });
    const late = task({ text: "b", due: "2026-12-30" });
    const none = task({ text: "c" });
    const f = one("(due before 2026-12-10) OR (no due date)");
    expect([early, late, none].map((t) => matches(f, t))).toEqual([true, false, true]);
    const g = one("NOT ((due before 2026-12-10) OR (no due date))");
    expect([early, late, none].map((t) => matches(g, t))).toEqual([false, true, false]);
  });

  it("refuses a group that is never closed and text left over", () => {
    expect(err("(done) AND (not done").error).toContain("never closed");
    expect(err("(done) (not done)").error).toContain("cannot read");
    expect(err("(done) XOR (not done)").error).toContain("cannot read");
    expect(err("(sparkle)").error).toContain("not an instruction");
  });
});

describe("the other instructions", () => {
  it("reads sort, group and limit, with reverse", () => {
    const q = parse("sort by due\nsort by priority reverse\ngroup by folder\ngroup by status.type reverse\nlimit 5\nlimit groups to 2");
    expect(q.sorts).toEqual([{ key: "due", reverse: false }, { key: "priority", reverse: true }]);
    expect(q.groups).toEqual([{ key: "folder", reverse: false }, { key: "status.type", reverse: true }]);
    expect([q.limit, q.limitPerGroup]).toEqual([5, 2]);
    expect(parse("limit to 3 tasks").limit).toBe(3);
    expect(parse("limit groups to 3 tasks").limitPerGroup).toBe(3);
    expect(parse("limit groups to 1 task").limitPerGroup).toBe(1);
  });

  it("reads hide and show, short mode and explain", () => {
    const q = parse("hide edit button\nhide due date\nhide edit button\nshow due date\nshort mode\nexplain\nignore global query");
    expect(q.hidden).toEqual(["edit button"]);
    expect([q.short, q.explain]).toEqual([true, true]);
    expect(parse("short mode\nfull mode").short).toBe(false);
  });
});

describe("errors", () => {
  it("names the line and the text of an unknown instruction", () => {
    const r = err("not done\n\nfrobnicate the tasks\nlimit 3");
    expect([r.line, r.text]).toEqual([3, "frobnicate the tasks"]);
    expect(r.error).toContain("not an instruction");
  });

  it("names a date it cannot read", () => {
    const r = err("due before someday");
    expect(r.line).toBe(1);
    expect(r.error).toContain('cannot read the date "someday"');
    expect(err("due before 2026-02-30").error).toContain("cannot read the date");
  });

  it("names a status type, priority, sort key, group key and field to hide it does not know", () => {
    expect(err("status.type is later").error).toContain("not a status type");
    expect(err("priority is urgent").error).toContain("not a priority");
    expect(err("sort by mood").error).toContain('cannot sort by "mood"');
    expect(err("group by tags").error).toContain('cannot group by "tags"');
    expect(err("hide sparkle").error).toContain("is not something to hide");
  });

  it("stops at the first bad line", () => {
    expect(err("nope\nalso nope").line).toBe(1);
  });
});

describe("running a query", () => {
  const rows: QTask[] = [
    task({ text: "pay rent 📅 2026-12-01 🔼 #money", due: "2026-12-01", priority: "medium", path: "Home/Bills.md", heading: "Monthly" }),
    task({ text: "call mum ⏳ 2026-12-04", scheduled: "2026-12-04", path: "Home/People.md", heading: "Weekly" }),
    task({ text: "file taxes 🛫 2026-12-10 📅 2027-01-15 ⏫ #money #admin", due: "2027-01-15", start: "2026-12-10", priority: "high", path: "Work/Admin.md", heading: "Yearly" }),
    task({ text: "water plants 🔁 every week 📅 2026-12-02", due: "2026-12-02", recurrence: "every week", path: "Home/Garden.md", heading: "Weekly" }),
    task({ text: "ship it ✅ 2026-11-30", done: true, status: "x", statusType: "DONE", doneDate: "2026-11-30", path: "Work/Admin.md", heading: "Yearly", priority: "highest" }),
    task({ text: "old idea ❌ 2026-11-01", status: "-", statusType: "CANCELLED", cancelled: "2026-11-01", path: "Work/Ideas.md", created: "2026-10-01", priority: "low" }),
    task({ text: "draft reply", status: "/", statusType: "IN_PROGRESS", path: "Work/Mail.md", priority: "lowest" }),
  ];
  const run = (source: string, input = rows) => runTasksQuery(parse(source), input);
  const names = (source: string) => run(source).tasks.map((t) => t.text.replace(/ [^\w].*$/, ""));

  it("filters by done state and status type", () => {
    // The plugin counts a cancelled task as done; `status.type is DONE` is for completed ones only.
    expect(names("done")).toEqual(["ship it", "old idea"]);
    expect(names("status.type is DONE")).toEqual(["ship it"]);
    expect(names("not done")).toEqual(["draft reply", "pay rent", "water plants", "file taxes", "call mum"]);
    expect(names("status.type is CANCELLED")).toEqual(["old idea"]);
    expect(names("status.type is not TODO\nsort by path")).toEqual(["ship it", "old idea", "draft reply"]);
  });

  it("filters by due date against a fixed today", () => {
    expect(names("due before today")).toEqual(["pay rent"]);
    expect(names("due today")).toEqual(["water plants"]);
    expect(names("due on or before today")).toEqual(["pay rent", "water plants"]);
    expect(names("due after today")).toEqual(["file taxes"]);
    expect(names("due before in 2 weeks")).toEqual(["pay rent", "water plants"]);
    expect(names("no due date\nnot done")).toEqual(["draft reply", "call mum"]);
    expect(names("has due date\nnot done")).toEqual(["pay rent", "water plants", "file taxes"]);
  });

  it("reads next week, a month and a year as ranges: before is the start, after the end, on is inside", () => {
    const at = (due: string) => task({ text: due, due });
    const days = [at("2026-12-06"), at("2026-12-07"), at("2026-12-10"), at("2026-12-13"), at("2026-12-14")];
    const got = (source: string) => run(source, days).tasks.map((t) => t.text).sort();
    expect(got("due on next week")).toEqual(["2026-12-07", "2026-12-10", "2026-12-13"]);
    expect(got("due before next week")).toEqual(["2026-12-06"]);
    expect(got("due after next week")).toEqual(["2026-12-14"]);
    expect(got("due on or before next week")).toEqual(["2026-12-06", "2026-12-07", "2026-12-10", "2026-12-13"]);
    expect(got("due on or after next week")).toEqual(["2026-12-07", "2026-12-10", "2026-12-13", "2026-12-14"]);
    expect(got("due on this month")).toHaveLength(5);
    expect(got("due after this month")).toEqual([]);
    expect(got("due before next month")).toHaveLength(5);
  });

  it("filters by the other dates, and by happens", () => {
    expect(names("has scheduled date")).toEqual(["call mum"]);
    // A task with no start date can start at any time, so every comparison on `start` keeps it.
    expect(names("start after today")).toHaveLength(7);
    expect(names("starts before 2026-12-05")).toEqual(["draft reply", "pay rent", "water plants", "call mum", "ship it", "old idea"]);
    expect(names("starts on 2026-12-10")).toHaveLength(7);
    expect(names("has start date\nstarts before 2026-12-05")).toEqual([]);
    expect(names("scheduled before 2026-12-10")).toEqual(["call mum"]);
    expect(names("done on 2026-11-30")).toEqual(["ship it"]);
    expect(names("cancelled before today")).toEqual(["old idea"]);
    expect(names("created before 2026-11-01")).toEqual(["old idea"]);
    // `happens` holds when any of start, scheduled and due does.
    expect(names("happens before 2026-12-03")).toEqual(["pay rent", "water plants"]);
    expect(names("happens on 2026-12-04")).toEqual(["call mum"]);
    expect(names("happens after 2026-12-31")).toEqual(["file taxes"]);
    expect(names("happens on 2026-12-10")).toEqual(["file taxes"]);
    expect(names("happens before 2026-12-31")).toEqual(["pay rent", "water plants", "file taxes", "call mum"]);
    expect(names("no happens date\nnot done")).toEqual(["draft reply"]);
  });

  it("filters by priority, with none between medium and low", () => {
    expect(names("priority is high")).toEqual(["file taxes"]);
    expect(names("priority is none")).toEqual(["water plants", "call mum"]);
    expect(names("priority above none\nsort by priority")).toEqual(["ship it", "file taxes", "pay rent"]);
    expect(names("priority below none\nsort by priority")).toEqual(["old idea", "draft reply"]);
    expect(names("priority is not none\nnot done\nsort by priority")).toEqual(["file taxes", "pay rent", "draft reply"]);
    expect(names("priority is above medium\nsort by priority")).toEqual(["ship it", "file taxes"]);
    expect(names("priority is below none\nsort by priority")).toEqual(["old idea", "draft reply"]);
  });

  it("filters by recurrence, path, folder, filename, description, heading and tags", () => {
    expect(names("is recurring")).toEqual(["water plants"]);
    expect(names("is not recurring\nnot done")).toHaveLength(4);
    expect(names("path includes work/admin")).toEqual(["file taxes", "ship it"]);
    expect(names("path does not include Work\nnot done")).toEqual(["pay rent", "water plants", "call mum"]);
    expect(names("folder includes Home/")).toHaveLength(3);
    expect(names("filename includes bills")).toEqual(["pay rent"]);
    // The file name is compared with its extension.
    expect(names("filename includes Bills.md")).toEqual(["pay rent"]);
    expect(names("filename includes .md")).toHaveLength(7);
    expect(names("description includes TAXES")).toEqual(["file taxes"]);
    // The description leaves the dates and the priority out.
    expect(names("description includes 2026")).toEqual([]);
    expect(names("heading includes weekly")).toEqual(["water plants", "call mum"]);
    expect(names("heading does not include y\nnot done")).toEqual(["draft reply"]);
    expect(names("tag includes #money")).toEqual(["pay rent", "file taxes"]);
    expect(names("tags include admin")).toEqual(["file taxes"]);
    expect(names("tags do not include money\nnot done")).toEqual(["draft reply", "water plants", "call mum"]);
    expect(names("has tags")).toEqual(["pay rent", "file taxes"]);
    expect(names("no tags\nstatus.type is DONE")).toEqual(["ship it"]);
  });

  it("keeps the # of a tag filter: #work is #work and #work/sub, not #homework or #area/work", () => {
    const tagged = ["#work", "#work/sub", "#homework", "#area/work", "#Work"].map((tag) => task({ text: `item ${tag}` }));
    const got = (source: string) => run(source, tagged).tasks.map((t) => t.text.slice(5)).sort();
    expect(got("tags include #work")).toEqual(["#Work", "#work", "#work/sub"]);
    expect(got("tag includes #area/work")).toEqual(["#area/work"]);
    expect(got("tags do not include #work")).toEqual(["#area/work", "#homework"]);
    // Without the hash the text is searched for anywhere in the tag.
    expect(got("tag includes work")).toEqual(["#Work", "#area/work", "#homework", "#work", "#work/sub"]);
  });

  it("joins every line with AND", () => {
    expect(names("not done\nhas due date\npath includes Home\ndue after 2026-12-01")).toEqual(["water plants"]);
  });

  it("sorts by the plugin's keys, with reverse, and the default order", () => {
    // By default: status type (in progress before to do), then due date (none last), then page.
    expect(names("not done")).toEqual(["draft reply", "pay rent", "water plants", "file taxes", "call mum"]);
    expect(names("not done\nsort by due")).toEqual(["pay rent", "water plants", "file taxes", "draft reply", "call mum"]);
    expect(names("not done\nsort by due reverse")).toEqual(["draft reply", "call mum", "file taxes", "water plants", "pay rent"]);
    expect(names("not done\nsort by scheduled")).toEqual(["call mum", "draft reply", "pay rent", "water plants", "file taxes"]);
    expect(names("sort by description")).toEqual(["call mum", "draft reply", "file taxes", "old idea", "pay rent", "ship it", "water plants"]);
    expect(names("sort by path\nsort by description reverse")).toEqual(["pay rent", "water plants", "call mum", "ship it", "file taxes", "old idea", "draft reply"]);
    expect(names("sort by status.type")).toEqual(["draft reply", "pay rent", "water plants", "file taxes", "call mum", "ship it", "old idea"]);
    expect(names("sort by status").slice(5)).toEqual(["ship it", "old idea"]);
    expect(names("not done\nsort by happens")).toEqual(["pay rent", "water plants", "call mum", "file taxes", "draft reply"]);
  });

  it("keeps the order of equal keys by page, then line", () => {
    const a = task({ text: "a", path: "B.md" }), b = task({ text: "b", path: "A.md" }), c = task({ text: "c", path: "A.md" });
    expect(sortTasks([a, b, c], []).map((t) => t.text)).toEqual(["b", "c", "a"]);
  });

  it("groups by filename, folder, path, due, status.type, priority, status and heading", () => {
    const labels = (source: string) => run(source).groups.map((g) => g.label);
    expect(labels("not done\ngroup by filename")).toEqual(["Admin", "Bills", "Garden", "Mail", "People"]);
    expect(labels("not done\ngroup by folder")).toEqual(["Home/", "Work/"]);
    expect(labels("not done\ngroup by path reverse")).toEqual(["Work/Mail.md", "Work/Admin.md", "Home/People.md", "Home/Garden.md", "Home/Bills.md"]);
    expect(labels("not done\ngroup by due")).toEqual(["2026-12-01 Tuesday", "2026-12-02 Wednesday", "2027-01-15 Friday", "No due date"]);
    expect(labels("group by status.type")).toEqual(["IN_PROGRESS", "TODO", "DONE", "CANCELLED"]);
    expect(labels("group by priority")).toEqual(["Highest priority", "High priority", "Medium priority", "No priority", "Low priority", "Lowest priority"]);
    expect(labels("group by status")).toEqual(["Todo", "Done"]);
    expect(labels("not done\ngroup by heading")).toEqual(["Monthly", "Weekly", "Yearly", "(No heading)"]);
    expect(labels("group by done")).toEqual(["2026-11-30 Monday", "No done date"]);
  });

  it("keeps the sorted order inside a group, and nests several group lines", () => {
    const g = run("not done\ngroup by folder\nsort by due");
    expect(g.groups.map((x) => x.tasks.map((t) => t.text.split(" ")[0]))).toEqual([["pay", "water", "call"], ["file", "draft"]]);
    const nested = run("not done\ngroup by folder\ngroup by filename");
    expect(nested.groups.map((x) => [x.label, x.tasks.length, x.groups.map((y) => y.label)])).toEqual([["Home/", 0, ["Bills", "Garden", "People"]], ["Work/", 0, ["Admin", "Mail"]]]);
    expect(nested.tasks).toHaveLength(5);
  });

  it("limits the tasks in the order shown, and the groups", () => {
    expect(run("not done\nlimit 2")).toMatchObject({ matched: 5, tasks: [{ text: expect.stringContaining("draft reply") }, { text: expect.stringContaining("pay rent") }] });
    expect(run("not done\nsort by due reverse\nlimit 1").tasks.map((t) => t.text)).toEqual(["draft reply"]);
  });

  it("applies limit to the sorted rows before grouping, so the groups hold only what survived", () => {
    // The first four sorted tasks are draft reply (Work), pay rent, water plants (Home) and file taxes (Work).
    const g = run("not done\ngroup by folder\nlimit 4");
    expect(g.groups.map((x) => [x.label, x.tasks.map((t) => t.text.split(" ")[0])])).toEqual([["Home/", ["pay", "water"]], ["Work/", ["draft", "file"]]]);
    expect(g.matched).toBe(5);
    const one = run("not done\ngroup by folder\ngroup by filename\nlimit 1");
    expect(one.groups.map((x) => x.label)).toEqual(["Work/"]);
    expect(one.groups[0].groups.map((x) => x.label)).toEqual(["Mail"]);
    expect(one.tasks).toHaveLength(1);
  });

  it("limit groups to N tasks keeps at most N tasks in each group, and does nothing without a group", () => {
    const g = run("not done\ngroup by folder\nlimit groups to 1 tasks");
    expect(g.groups.map((x) => [x.label, x.tasks.length])).toEqual([["Home/", 1], ["Work/", 1]]);
    expect(g.tasks).toHaveLength(2);
    expect(run("not done\ngroup by folder\nlimit groups to 2").groups.map((x) => x.tasks.length)).toEqual([2, 2]);
    expect(run("not done\nlimit groups to 1").tasks).toHaveLength(5);
    // With nested groups the cap is on the innermost ones.
    const nested = run("not done\ngroup by folder\ngroup by filename\nlimit groups to 1");
    expect(nested.tasks).toHaveLength(5);
    // `limit` first, then the groups.
    expect(run("not done\ngroup by folder\nlimit 3\nlimit groups to 1").tasks.map((t) => t.text.split(" ")[0])).toEqual(["pay", "draft"]);
  });

  it("has no result and no error for a query that matches nothing", () => {
    expect(run("done\nnot done")).toMatchObject({ tasks: [], groups: [], matched: 0 });
  });
});

describe("the conditions sent to the index", () => {
  const conds = (source: string) => indexConds(parse(source).filters);

  it("covers the filters the index can check", () => {
    expect(conds("not done")).toEqual([{ field: "statusType", op: "isNot", value: "DONE" }, { field: "statusType", op: "isNot", value: "CANCELLED" }]);
    expect(conds("done")).toEqual([{ field: "statusType", op: "isNot", value: "TODO" }, { field: "statusType", op: "isNot", value: "IN_PROGRESS" }]);
    expect(conds("status.type is DONE")).toEqual([{ field: "statusType", op: "is", value: "DONE" }]);
    expect(conds("due before tomorrow")).toEqual([{ field: "due", op: "before", value: "2026-12-03" }]);
    expect(conds("scheduled on or after 2026-12-01")).toEqual([{ field: "scheduled", op: "onOrAfter", value: "2026-12-01" }]);
    expect(conds("no due date\nhas start date")).toEqual([{ field: "due", op: "none" }, { field: "start", op: "has" }]);
    expect(conds("status.type is not IN_PROGRESS")).toEqual([{ field: "statusType", op: "isNot", value: "IN_PROGRESS" }]);
    expect(conds("priority is none")).toEqual([{ field: "priority", op: "is", value: "none" }]);
    expect(conds("is recurring")).toEqual([{ field: "recurrence", op: "has" }]);
    expect(conds("path includes Home\nheading includes Week\ntag includes #money")).toEqual([
      { field: "path", op: "includes", value: "Home" }, { field: "heading", op: "includes", value: "Week" }, { field: "tag", op: "includes", value: "#money" },
    ]);
    expect(conds("(not done) AND (due today)")).toHaveLength(3);
  });

  it("sends the bounds of a range: two for on, the start for before, the end for after", () => {
    expect(conds("due on next week")).toEqual([{ field: "due", op: "onOrAfter", value: "2026-12-07" }, { field: "due", op: "onOrBefore", value: "2026-12-13" }]);
    expect(conds("due before next week")).toEqual([{ field: "due", op: "before", value: "2026-12-07" }]);
    expect(conds("due after next week")).toEqual([{ field: "due", op: "after", value: "2026-12-13" }]);
    expect(conds("due on or before this week")).toEqual([{ field: "due", op: "onOrBefore", value: "2026-12-06" }]);
    expect(conds("due on or after this week")).toEqual([{ field: "due", op: "onOrAfter", value: "2026-11-30" }]);
    // The index keeps a task with no start date for a comparison on `start`; it is the same condition.
    expect(conds("starts before today")).toEqual([{ field: "start", op: "before", value: TODAY }]);
  });

  it("leaves to the webview what the index cannot keep exactly", () => {
    expect(conds("(done) OR (no due date)")).toEqual([]);
    expect(conds("NOT (done)")).toEqual([]);
    expect(conds("happens before today\nhas happens date")).toEqual([]);
    expect(conds("priority above medium\nis not recurring")).toEqual([]);
    expect(conds("path does not include Work\ndescription includes x\nfolder includes Home")).toEqual([]);
    expect(conds("path includes Zürich")).toEqual([]);
  });

  it("never sends more conditions than the index takes", () => {
    expect(indexConds(Array.from({ length: 60 }, () => ({ k: "has", field: "due", yes: true }) as Filter))).toHaveLength(40);
  });
});

describe("explain", () => {
  const explain = (source: string) => explainQuery(parse(source));

  it("prints every instruction as it was read, with relative dates as days", () => {
    expect(explain("not done\ndue before tomorrow\nstarts on or after 2026-12-01\n(done) OR (NOT (has due date))\nstatus.type is not done\npriority above medium\ntags include #x\nsort by due reverse\ngroup by folder\nlimit groups to 2\nlimit 10\nshort mode\nhide edit button\ndue on next week\ndue after this week")).toBe([
      "not done", "due before 2026-12-03 (tomorrow)", "start on or after 2026-12-01", "(done) OR (NOT (has due date))", "status.type is not DONE", "priority above medium", "tag includes #x",
      "due on 2026-12-07 to 2026-12-13 (next week)", "due after 2026-12-06 (this week)",
      "sort by due reverse", "group by folder", "limit groups to 2 tasks", "limit 10", "short mode", "hide edit button",
    ].join("\n"));
  });

  it("says when there are no filters", () => {
    expect(explain("explain")).toBe("No filters: every task matches.");
  });
});
