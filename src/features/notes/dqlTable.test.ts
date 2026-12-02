import { describe, expect, it } from "vitest";
import { display, evaluate, parseDql, show, type DqlData, type DqlOutput, type DqlPage, type DqlQuery, type Val } from "./dql";
import { addDur, formatDate, formatDur, parseDur } from "./dqlDates";

// OBS-2 stage B: TABLE, GROUP BY, FLATTEN, WITHOUT ID, more functions, dates and durations.

const NOW = new Date(2026, 11, 2, 10, 30); // Wednesday 2 December 2026

function page(path: string, extra: Partial<DqlPage> = {}): DqlPage {
  return { notebook: "nb-1", path, title: path.replace(/\.md$/, "").split("/").pop()!, sha256: `h-${path}`, mtimeMs: new Date(2026, 11, 1).getTime(), tags: [], props: {}, fields: [], tasks: [], ...extra };
}
const field = (key: string, value: string, line = 1) => ({ line, item: false, key, value });
const data = (...pages: DqlPage[]): DqlData => ({ pages, truncated: false });
const query = (src: string): DqlQuery => {
  const r = parseDql(src);
  if (!r.ok) throw new Error(r.error);
  return r.query;
};
const err = (src: string) => { const r = parseDql(src); return r.ok ? "ok" : r.error; };
const run = (src: string, d: DqlData): DqlOutput => evaluate(query(src), d, NOW);
const table = (src: string, d: DqlData) => {
  const out = run(src, d);
  if (out.kind !== "table") throw new Error("not a table");
  return out;
};
const cells = (src: string, d: DqlData) => table(src, d).rows.map((r) => r.cells.map(show));

const books = data(
  page("Books/Dune.md", { tags: ["scifi", "classic"], props: { status: "read", year: "1965" }, fields: [field("author", "Herbert"), field("pages", "412", 2), field("started", "2026-11-20", 3)], ctimeMs: new Date(2026, 10, 1).getTime(), size: 900 }),
  page("Books/Emma.md", { tags: ["classic/english"], props: { status: "reading", year: "1815" }, fields: [field("author", "Austen"), field("pages", "474", 2)] }),
  page("Notes/Idea.md", { tags: ["scifi"], props: { status: "read", people: ["[[Ana]]", "[[Bo]]"] } }),
  page("Daily/2026-12-01.md"),
);

describe("parsing TABLE and its clauses", () => {
  it("reads columns with their headers, AS names and WITHOUT ID", () => {
    const q = query('TABLE author, year AS "Published", file.mtime + dur(1 day) FROM "Books"');
    expect(q.kind).toBe("table");
    expect(q.columns.map((c) => c.name)).toEqual(["author", "Published", "file.mtime + dur(1 day)"]);
    expect(q.withoutId).toBe(false);
    expect(query("table without id author, year").withoutId).toBe(true);
    expect(query("TABLE FROM \"Books\"").columns).toEqual([]);
    expect(query("TABLE WITHOUT ID file.link AS Page").columns[0].name).toBe("Page");
  });

  it("reads the clauses in the order written", () => {
    const q = query('TABLE a FROM "x" WHERE a SORT a LIMIT 3 GROUP BY a AS g FLATTEN g AS h WHERE h LIMIT 1');
    expect(q.steps.map((s) => s.k)).toEqual(["where", "sort", "limit", "group", "flatten", "where", "limit"]);
    expect(q.steps[3]).toMatchObject({ k: "group", name: "g" });
    expect(q.steps[4]).toMatchObject({ k: "flatten", name: "h" });
    expect(query("LIST FLATTEN file.tags AS tag").steps[0]).toMatchObject({ k: "flatten", name: "tag" });
    expect(query("LIST FLATTEN authors").steps[0]).toMatchObject({ k: "flatten", name: "authors" });
    expect(query("LIST GROUP BY status").steps[0]).toMatchObject({ k: "group", name: "status" });
  });

  it("refuses what it does not run, with a plain message", () => {
    expect(err("LIST FLATTEN file.tags")).toContain("needs AS and a name");
    expect(err("TASK FLATTEN x AS y")).toContain("FLATTEN is not supported on TASK");
    expect(err("LIST GROUP x")).toContain("GROUP is followed by BY");
    expect(err("LIST GROUP BY a GROUP BY b")).toContain("one GROUP BY");
    expect(err("LIST WITHOUT x")).toContain("WITHOUT is followed by ID");
    expect(err("LIST WITHOUT ID")).toContain("needs an expression");
    expect(err("TABLE a AS")).toContain("AS is followed by a name");
    expect(err("TABLE dur(3 fortnights)")).toContain("not a duration");
    expect(err("TABLE nosuch(1)")).toBe("Unknown function nosuch");
    expect(err("TABLE a FLATTEN nosuch(1) AS x")).toBe("Unknown function nosuch");
    expect(err("LIST GROUP BY nosuch(a)")).toBe("Unknown function nosuch");
    expect(err("TABLE sum(1, 2)")).toContain("sum takes 1 argument");
  });

  it("does not take a name every object has for a function or a query", () => {
    expect(err("LIST WHERE constructor(1)")).toBe("Unknown function constructor");
    expect(err("LIST WHERE toString(1)")).toBe("Unknown function tostring");
    expect(err("LIST WHERE hasownproperty(1)")).toBe("Unknown function hasownproperty");
    expect(err("constructor")).toContain("starts with LIST, TABLE or TASK");
    expect(err("toString x")).toContain("starts with LIST, TABLE or TASK");
  });
});

describe("TABLE", () => {
  it("has a File column and a column for each field, with the header it was given", () => {
    const out = table('TABLE author, year AS "Published" FROM "Books" SORT year', books);
    expect(out.idHeader).toBe("File");
    expect(out.headers).toEqual(["author", "Published"]);
    expect(out.rows.map((r) => r.page?.path)).toEqual(["Books/Emma.md", "Books/Dune.md"]);
    expect(out.rows.map((r) => r.cells.map(show))).toEqual([["Austen", "1815"], ["Herbert", "1965"]]);
  });

  it("drops the File column with WITHOUT ID and shows a missing value as null", () => {
    const out = table('TABLE WITHOUT ID author, status FROM "Books" OR "Notes" SORT file.name', books);
    expect(out.idHeader).toBeNull();
    expect(out.rows.map((r) => r.cells)).toEqual([["Herbert", "read"], ["Austen", "reading"], [null, "read"]]);
  });

  it("reads the file fields", () => {
    const d = data(books.pages[0], books.pages[3]);
    expect(cells("TABLE WITHOUT ID file.name, file.path, file.folder, file.ext, file.size, length(file.tags), file.etags FROM \"Books\"", d)).toEqual([["Dune", "Books/Dune.md", "Books", "md", "900", "2", "#scifi, #classic"]]);
    const out = table("TABLE WITHOUT ID file.ctime, file.cday, file.mtime, file.mday, file.day SORT file.name DESC", d);
    // Dune was made on 1 November and has no day in its name; the daily page falls back to its modified time for its creation.
    expect(out.rows[0].cells.map(display)).toEqual(["November 01, 2026", "November 01, 2026", "December 01, 2026", "December 01, 2026", ""]);
    expect(out.rows[1].cells.map(display)).toEqual(["December 01, 2026", "December 01, 2026", "December 01, 2026", "December 01, 2026", "December 01, 2026"]);
  });

  it("gives a link a page to open: file.link by notebook, a field's link by the pages it read", () => {
    const out = table('TABLE WITHOUT ID file.link, people FROM "Notes"', data(books.pages[2], page("Ana.md"), page("Other/Bo.md")));
    const [link, people] = out.rows[0].cells as [Val, Val[]];
    expect(link).toMatchObject({ t: "link", path: "Notes/Idea.md", notebook: "nb-1" });
    expect(out.resolve(link as never)).toMatchObject({ notebook: "nb-1", path: "Notes/Idea.md" });
    expect(people.map((p) => out.resolve(p as never)?.path ?? null)).toEqual(["Ana.md", "Other/Bo.md"]);
    expect(out.resolve({ t: "link", path: "Nobody", display: null })).toBeNull();
    expect(out.resolve({ t: "link", path: "Books/Dune", display: null })).toBeNull();
  });

  it("limits and says when it cut", () => {
    expect(table("TABLE file.name SORT file.name LIMIT 2", books).limit).toBe(2);
    expect(table("TABLE file.name LIMIT 20", books).limit).toBeNull();
  });
});

describe("clauses run in the order written", () => {
  it("limits before or after a sort", () => {
    const names = (src: string) => run(src, books).kind === "list" ? (run(src, books) as Extract<DqlOutput, { kind: "list" }>).rows.map((r) => r.page?.path) : [];
    expect(names("LIST LIMIT 2 SORT file.name")).toEqual(["Books/Dune.md", "Books/Emma.md"]);
    expect(names("LIST SORT file.name LIMIT 2")).toEqual(["Daily/2026-12-01.md", "Books/Dune.md"]);
  });
});

describe("GROUP BY", () => {
  it("makes a row for each key, in key order, with the rows under `rows`", () => {
    const out = table("TABLE WITHOUT ID key, length(rows), rows.file.name GROUP BY status", books);
    expect(out.rows.map((r) => r.cells.map(show))).toEqual([["read", "2", "Dune, Idea"], ["reading", "1", "Emma"], ["", "1", "2026-12-01"]]);
  });

  it("shows Group as the first column and the key in it", () => {
    const out = table("TABLE length(rows) AS n GROUP BY status", books);
    expect(out.idHeader).toBe("Group");
    expect(out.rows.map((r) => [r.page, show(r.key ?? null)])).toEqual([[null, "read"], [null, "reading"], [null, ""]]);
  });

  it("names the key by AS or by the field, and aggregates over the rows", () => {
    expect(cells("TABLE WITHOUT ID s, sum(rows.pages), average(rows.pages), max(rows.year) GROUP BY status AS s FROM \"Books\"", books)).toEqual([["read", "412", "412", "1965"], ["reading", "474", "474", "1815"]]);
    expect(cells("TABLE WITHOUT ID status, length(rows) GROUP BY status FROM \"Books\"", books)).toEqual([["read", "1"], ["reading", "1"]]);
  });

  it("groups by an expression and by a link", () => {
    expect(cells("TABLE WITHOUT ID key, length(rows) GROUP BY file.folder", books)).toEqual([["Books", "2"], ["Daily", "1"], ["Notes", "1"]]);
    const out = table("TABLE WITHOUT ID key GROUP BY file.link", books);
    expect(out.rows).toHaveLength(4);
    expect((out.rows[0].key as { notebook: string }).notebook).toBe("nb-1");
    expect(out.resolve(out.rows[0].key as never)).toMatchObject({ notebook: "nb-1", path: "Books/Dune.md" });
  });

  it("runs WHERE, SORT and LIMIT after it over the groups", () => {
    expect(cells("TABLE WITHOUT ID key GROUP BY file.folder WHERE length(rows) > 1", books)).toEqual([["Books"]]);
    expect(cells("TABLE WITHOUT ID key GROUP BY file.folder SORT length(rows) DESC, key DESC", books)).toEqual([["Books"], ["Notes"], ["Daily"]]);
    expect(cells("TABLE WITHOUT ID key GROUP BY file.folder LIMIT 1", books)).toEqual([["Books"]]);
  });

  it("puts rows with equal dates, lists and text together", () => {
    const d = data(page("A.md", { fields: [field("when", "2026-12-01")] }), page("B.md", { fields: [field("when", "2026-12-01")] }), page("C.md", { fields: [field("when", "2026-12-02")] }));
    expect(cells("TABLE WITHOUT ID key, length(rows) GROUP BY when", d)).toEqual([["2026-12-01", "2"], ["2026-12-02", "1"]]);
  });

  it("lists with LIST: the key, then the value", () => {
    const out = run("LIST length(rows) GROUP BY status", books);
    expect(out.kind === "list" && out.rows.map((r) => [show(r.key ?? null), r.value])).toEqual([["read", 2], ["reading", 1], ["", 1]]);
  });
});

describe("GROUP BY over tasks", () => {
  const tasks = data(
    page("A.md", { tasks: [{ line: 2, done: false, text: "one", due: null, owner: null, priority: null }, { line: 3, done: true, text: "two", due: null, owner: null, priority: null }] }),
    page("B.md", { tasks: [{ line: 1, done: false, text: "three", due: null, owner: null, priority: null }] }),
  );
  it("groups tasks by a key and shows each group under it", () => {
    const out = run("TASK GROUP BY completed", tasks);
    if (out.kind !== "task") throw new Error("task");
    expect(out.groups.map((g) => [g.page, show(g.key ?? null), g.tasks.map((t) => t.text)])).toEqual([[null, "false", ["one", "three"]], [null, "true", ["two"]]]);
    expect(out.count).toBe(3);
  });

  it("groups by file.link as one group for each page", () => {
    const out = run("TASK WHERE !completed GROUP BY file.link", tasks);
    if (out.kind !== "task") throw new Error("task");
    expect(out.groups.map((g) => (g.key as { path: string }).path)).toEqual(["A.md", "B.md"]);
  });
});

describe("FLATTEN", () => {
  it("makes a row for each item of a list", () => {
    const out = run("LIST WITHOUT ID tag FLATTEN file.tags AS tag SORT tag", books);
    expect(out.kind === "list" && out.rows.map((r) => r.value)).toEqual(["#classic", "#classic", "#classic/english", "#scifi", "#scifi"]);
  });

  it("flattens a plain field in place, and keeps a row whose value is one thing", () => {
    expect(cells("TABLE WITHOUT ID people FLATTEN people", data(books.pages[2], page("N.md", { props: { people: "Cy" } })))).toEqual([["Ana"], ["Bo"], ["Cy"]]);
  });

  it("drops a row with an empty list, keeps one with nothing in it as null", () => {
    const d = data(page("A.md", { props: { xs: [] as string[] } }), page("B.md"));
    expect(table("TABLE WITHOUT ID x FLATTEN xs AS x", d).rows.map((r) => r.cells)).toEqual([[null]]);
  });

  it("groups what was flattened", () => {
    expect(cells("TABLE WITHOUT ID tag, length(rows) FLATTEN file.tags AS tag GROUP BY tag", books)).toEqual([["#classic", "2"], ["#classic/english", "1"], ["#scifi", "2"]]);
  });
});

describe("dates and durations", () => {
  const one = (src: string, d = data(page("A.md"))): Val => (table(`TABLE WITHOUT ID ${src}`, d).rows[0].cells[0]);
  const text = (src: string) => display(one(src));

  it("reads date literals and the words for now", () => {
    expect(text("date(2026-12-01)")).toBe("December 01, 2026");
    expect(text('date("2026-12-01T09:05")')).toBe("9:05 AM - December 01, 2026");
    expect(text("date(today)")).toBe("December 02, 2026");
    expect(text("date(tomorrow)")).toBe("December 03, 2026");
    expect(text("date(yesterday)")).toBe("December 01, 2026");
    expect(text("date(sow)")).toBe("November 30, 2026");
    expect(text("striptime(date(eow))")).toBe("December 06, 2026");
    expect(text("date(som)")).toBe("December 01, 2026");
    expect(text("striptime(date(eom))")).toBe("December 31, 2026");
    expect(text("date(soy)")).toBe("January 01, 2026");
    expect(text("striptime(date(eoy))")).toBe("December 31, 2026");
    expect(one("date(nonsense)")).toBeNull();
  });

  it("reads duration literals and shows them as Dataview does", () => {
    expect(text("dur(3 days)")).toBe("3 days");
    expect(text('dur("1 day")')).toBe("1 day");
    expect(text("dur(1 week, 2 hours)")).toBe("1 week, 2 hours");
    expect(text("dur(10 days)")).toBe("1 week, 3 days");
    expect(text("dur(14 months)")).toBe("1 year, 2 months");
    expect(text("dur(90 minutes)")).toBe("1 hour, 30 minutes");
    expect(text("dur(1d3h)")).toBe("1 day, 3 hours");
    expect(one('dur("nonsense")')).toBeNull();
  });

  it("adds and takes away durations by the calendar", () => {
    expect(text("date(2026-12-01) + dur(3 days)")).toBe("December 04, 2026");
    expect(text("dur(1 day) + date(2026-12-01)")).toBe("December 02, 2026");
    expect(text("date(2026-12-01) - dur(1 day)")).toBe("November 30, 2026");
    expect(text("date(2026-01-31) + dur(1 month)")).toBe("February 28, 2026");
    expect(text("date(2026-12-31) + dur(1 year)")).toBe("December 31, 2027");
    expect(text("date(2026-12-01) + dur(2 weeks)")).toBe("December 15, 2026");
    expect(text("date(2026-12-01T10:00) + dur(90 minutes)")).toBe("11:30 AM - December 01, 2026");
    expect(text("date(today) - dur(1 day)")).toBe("December 01, 2026");
    expect(one("date(2026-12-01) + 5")).toBeNull();
  });

  it("subtracts dates to a duration", () => {
    expect(text("date(2026-12-05) - date(2026-12-01)")).toBe("4 days");
    expect(text("date(2026-12-01) - date(2026-12-05)")).toBe("-4 days");
    expect(text("date(2026-12-24) - date(2026-12-01)")).toBe("3 weeks, 2 days");
    expect(text("date(2027-12-01) - date(2026-12-01)")).toBe("1 year");
    expect(text("date(2026-12-01T10:00) - date(2026-12-01T08:30)")).toBe("1 hour, 30 minutes");
    expect(text("date(2026-03-30) - date(2026-03-01)")).toBe("4 weeks, 1 day");
  });

  it("does arithmetic on durations", () => {
    expect(text("dur(1 day) + dur(2 days)")).toBe("3 days");
    expect(text("dur(3 days) - dur(1 day)")).toBe("2 days");
    expect(text("dur(1 day) * 3")).toBe("3 days");
    expect(text("2 * dur(1 hour)")).toBe("2 hours");
    expect(text("dur(4 hours) / 2")).toBe("2 hours");
    expect(text("-dur(1 day)")).toBe("-1 day");
    expect(one("dur(1 day) / 0")).toBeNull();
    expect(one("dur(1 day) * dur(1 day)")).toBeNull();
  });

  it("compares dates and durations as what they are", () => {
    expect(one("date(2026-12-01) < date(2026-12-02)")).toBe(true);
    expect(one("date(2026-12-01) = date(2026-12-01)")).toBe(true);
    expect(one("date(today) - date(2026-11-01) > dur(30 days)")).toBe(true);
    expect(one("dur(1 week) = dur(7 days)")).toBe(true);
    expect(one("dur(1 hour) < dur(1 day)")).toBe(true);
    expect(one("dur(1 day) < date(2026-12-01)")).toBe(false);
    expect(one("dur(24 hours) = dur(1 day)")).toBe(true);
  });

  it("reads the parts of dates and durations", () => {
    expect(one("date(2026-12-02).weekday")).toBe(3);
    expect(one("date(2026-12-02T09:05).minute")).toBe(5);
    expect(one("(date(2026-12-05) - date(2026-12-01)).days")).toBe(4);
    expect(one("dur(90 minutes).hours")).toBe(1.5);
    expect(one("dur(2 weeks).days")).toBe(14);
    expect(one("dur(1 day).nonsense")).toBeNull();
  });

  it("filters and sorts pages by dates in their fields", () => {
    const d = data(page("A.md", { fields: [field("due", "2026-12-01")] }), page("B.md", { fields: [field("due", "2026-12-09")] }), page("C.md", { fields: [field("due", "2026-12-20")] }));
    expect(cells("TABLE WITHOUT ID file.name WHERE due - date(today) < dur(10 days) AND due >= date(today) SORT due", d)).toEqual([["B"]]);
    expect(cells("TABLE WITHOUT ID file.name, due - date(today) SORT due DESC", d)).toEqual([["C", "2 weeks, 4 days"], ["B", "1 week"], ["A", "-1 day"]]);
  });

  it("formats with dateformat", () => {
    expect(one('dateformat(date(2026-12-02T14:07), "yyyy-MM-dd HH:mm")')).toBe("2026-12-02 14:07");
    expect(one('dateformat(date(2026-12-02), "EEEE, d MMMM yyyy")')).toBe("Wednesday, 2 December 2026");
    expect(one('dateformat(date(2026-12-02T14:07), "h:mm a")')).toBe("2:07 PM");
    expect(one("dateformat(date(2026-12-02), 5)")).toBeNull();
    expect(formatDate(new Date(2026, 0, 5, 0, 5).getTime(), "EEE MMM d yy 'at' hh:mm a SSS")).toBe("Mon Jan 5 26 at 12:05 AM 000");
    expect(formatDate(new Date(2026, 0, 5).getTime(), "yyyy-'W'ww Q")).toBe("2026-Www Q");
  });
});

describe("the date and duration helpers", () => {
  it("parses the forms a person writes", () => {
    expect(parseDur("3 days")).toEqual({ years: 0, months: 0, days: 3, ms: 0 });
    expect(parseDur("1 year and 2 months")).toEqual({ years: 1, months: 2, days: 0, ms: 0 });
    expect(parseDur("1.5 hours")).toEqual({ years: 0, months: 0, days: 0, ms: 5_400_000 });
    expect(parseDur("2w")).toEqual({ years: 0, months: 0, days: 14, ms: 0 });
    expect(parseDur("-2 days")).toEqual({ years: 0, months: 0, days: -2, ms: 0 });
    expect(parseDur("")).toBeNull();
    expect(parseDur("soon")).toBeNull();
    expect(parseDur("3 days later")).toBeNull();
    expect(parseDur("3 constructor")).toBeNull();
  });

  it("shows durations, and adds across month ends", () => {
    expect(formatDur({ years: 0, months: 0, days: 0, ms: 0 })).toBe("0 seconds");
    expect(formatDur({ years: 0, months: 1, days: -40, ms: 0 })).toBe("-1 week, -3 days");
    expect(formatDur({ years: 0, months: 0, days: 400, ms: 0 })).toBe("1 year, 1 month, 5 days");
    expect(formatDur({ years: 0, months: 0, days: 0, ms: 1500 })).toBe("1 second, 500 milliseconds");
    const jan31 = new Date(2026, 0, 31).getTime();
    expect(new Date(addDur(jan31, { years: 0, months: 1, days: 0, ms: 0 })).getDate()).toBe(28);
    expect(new Date(addDur(jan31, { years: 0, months: 13, days: 0, ms: 0 })).getMonth()).toBe(1);
    expect(new Date(addDur(jan31, { years: 0, months: 1, days: 0, ms: 0 }, -1)).getMonth()).toBe(11);
  });
});

describe("the other functions", () => {
  const one = (src: string): Val => table(`TABLE WITHOUT ID ${src}`, data(page("A.md"))).rows[0].cells[0];

  it("changes and cuts text", () => {
    expect(one('replace("a-b-c", "-", "+")')).toBe("a+b+c");
    expect(one('regexreplace("a1b22", "[0-9]+", "#")')).toBe("a#b#");
    expect(one('split("a, b,c", ",\\\\s*")')).toEqual(["a", "b", "c"]);
    expect(one('split("a,b,c", ",", 2)')).toEqual(["a", "b"]);
    expect(one('substring("hello", 1, 3)')).toBe("el");
    expect(one('substring("hello", 2)')).toBe("llo");
    expect(one('truncate("hello world", 8)')).toBe("hello...");
    expect(one('truncate("hello", 8)')).toBe("hello");
    expect(one('truncate("hello world", 8, "~")')).toBe("hello w~");
    expect(one('padleft("7", 3, "0")')).toBe("007");
    expect(one('padright("7", 3, ".")')).toBe("7..");
    expect(one('containsword("The quick fox", "quick")')).toBe(true);
    expect(one('containsword("The quicker fox", "quick")')).toBe(false);
    expect(one('containsword("The (quick) fox", "(quick)")')).toBe(true);
    expect(one('econtains("abc", "abc")')).toBe(true);
    expect(one('econtains("Hello", "lo")')).toBe(true);
    expect(one('econtains("Hello", "LO")')).toBe(false);
    expect(one('econtains(["a", "bc"], "b")')).toBe(false);
    expect(one('replace("abc", "", "x")')).toBeNull();
    expect(one('regexreplace("abc", "(", "x")')).toBeNull();
    expect(one(`regexreplace("abc", "${"a".repeat(201)}", "x")`)).toBeNull();
  });

  it("works on lists", () => {
    expect(one("sum([1, 2, 3.5])")).toBe(6.5);
    expect(one("sum([1, null, 2])")).toBe(3);
    expect(one('sum([1, "a"])')).toBeNull();
    expect(one("product([2, 3, 4])")).toBe(24);
    expect(one("average([1, 2, 3, 6])")).toBe(3);
    expect(one("average([])")).toBeNull();
    expect(one("reverse([1, 2, 3])")).toEqual([3, 2, 1]);
    expect(one('join(sort(["b", "C", "a"]), "")')).toBe("abC");
    expect(one("unique([1, 2, 1, 3, 2])")).toEqual([1, 2, 3]);
    expect(one("flat([1, [2, [3]]])")).toEqual([1, 2, [3]]);
    expect(one("flat([1, [2, [3]]], 2)")).toEqual([1, 2, 3]);
    expect(one("slice([1, 2, 3, 4], 1, 3)")).toEqual([2, 3]);
    expect(one("slice([1, 2, 3, 4], -2)")).toEqual([3, 4]);
    expect(one('join(["a", "b"], "-")')).toBe("a-b");
    expect(one('join(["a", "b"])')).toBe("a, b");
    expect(one("nonnull([1, null, 2])")).toEqual([1, 2]);
    expect(one("all([1, true])")).toBe(true);
    expect(one("all([1, 0])")).toBe(false);
    expect(one("any([0, 1])")).toBe(true);
    expect(one("none([0, null])")).toBe(true);
    expect(one("firstvalue(null, 5, 6)")).toBe(5);
    expect(one("list(1, 2)")).toEqual([1, 2]);
    expect(one("length(list())")).toBe(0);
    expect(one("max([3, 9, 4])")).toBe(9);
    expect(one("min(3, 9, 4)")).toBe(3);
  });

  it("does numbers and types", () => {
    expect(one("abs(-3)")).toBe(3);
    expect(one("trunc(-3.7)")).toBe(-3);
    expect(one("round(2.567, 2)")).toBe(2.57);
    expect(one("typeof(1)")).toBe("number");
    expect(one('typeof("a")')).toBe("string");
    expect(one("typeof(null)")).toBe("null");
    expect(one("typeof(date(today))")).toBe("date");
    expect(one("typeof(dur(1 day))")).toBe("duration");
    expect(one("typeof([1])")).toBe("array");
    expect(one("typeof(file)")).toBe("object");
    expect(one("typeof(file.link)")).toBe("link");
    expect(one("typeof(true)")).toBe("boolean");
    expect(one('string(dur(2 days)) + "!"')).toBe("2 days!");
    expect(one("length(file)")).toBeGreaterThan(5);
  });

  it("does not read a name every object has from a file or a date", () => {
    expect(one("file.constructor")).toBeNull();
    expect(one("file.toString")).toBeNull();
    expect(one("file.__proto__")).toBeNull();
    expect(one("date(today).constructor")).toBeNull();
    expect(one("constructor")).toBeNull();
    expect(one('file["hasOwnProperty"]')).toBeNull();
  });

  it("swizzles a member over a list", () => {
    const out = table("TABLE WITHOUT ID rows.file.name, rows.file.link GROUP BY file.folder", books);
    expect(out.rows[0].cells[0]).toEqual(["Dune", "Emma"]);
    expect((out.rows[0].cells[1] as { t: string }[]).map((l) => l.t)).toEqual(["link", "link"]);
  });
});

describe("what is shown", () => {
  it("shows dates, lists and objects as Dataview does", () => {
    expect(display({ t: "date", ms: new Date(2026, 11, 2).getTime() })).toBe("December 02, 2026");
    expect(display([1, "a", { t: "date", ms: new Date(2026, 0, 5, 14, 30).getTime() }])).toBe("1, a, 2:30 PM - January 05, 2026");
    expect(display(null)).toBe("");
    expect(show({ t: "dur", years: 0, months: 0, days: 2, ms: 0 })).toBe("2 days");
  });
});

describe("fixes from the review of 7e1bca4", () => {
  const one = (src: string, d = data(page("A.md"))): Val => table(`TABLE WITHOUT ID ${src}`, d).rows[0].cells[0];
  const listOf = (src: string): Val => one(src);

  it("stops chained FLATTENs that would make too many rows", () => {
    const tags = Array.from({ length: 100 }, (_, i) => `t${i}`);
    const d = data(page("A.md", { props: { xs: tags, ys: tags, zs: tags } }));
    expect(() => run("TABLE WITHOUT ID x FLATTEN xs AS x FLATTEN ys AS y FLATTEN zs AS z", d)).toThrow(/FLATTEN would make more than 20,000 rows/);
    expect(table("TABLE WITHOUT ID x FLATTEN xs AS x FLATTEN ys AS y", d).rows).toHaveLength(10_000);
  });

  it("returns null, not a broken date, past the range of dates", () => {
    expect(one("date(2026-12-01) + dur(300000000 years)")).toBeNull();
    expect(one("date(2026-12-01) - dur(300000000 years)")).toBeNull();
    expect(one("date(2026-12-01) + dur(999999999999999999999999 days)")).toBeNull();
    expect(formatDate(NaN, "yyyy-MM-dd")).toBe("");
    expect(display({ t: "date", ms: NaN })).toBe("");
    expect(show({ t: "date", ms: NaN })).toBe("");
  });

  it("matches a whole regexmatch pattern and a missing pattern", () => {
    expect(one("regexmatch(null, \"a\")")).toBeNull();
    expect(one("regexmatch(\"a\", null)")).toBeNull();
    expect(one(`regexmatch("${"a".repeat(200)}", "${"a".repeat(200)}")`)).toBe(true);
    expect(one(`regexmatch("${"a".repeat(201)}", "x")`)).toBeNull();
    expect(one("regextest(null, \"a\")")).toBeNull();
  });

  it("reads dur of a field or an expression, and keeps the literal form", () => {
    const d = data(page("A.md", { fields: [field("estimate", "3 days")] }));
    expect(display(one("dur(estimate)", d))).toBe("3 days");
    expect(display(one('dur(string(dur(2 hours)))', d))).toBe("2 hours");
    expect(display(one("dur(-3 days)", d))).toBe("-3 days");
    expect(one("dur(estimate + 1)", d)).toBeNull();
    expect(err("TABLE dur(3 fortnights)")).toContain("not a duration");
  });

  it("keeps a year as 365 days when measured and as 12 months on a date", () => {
    expect(one("dur(1 year).years")).toBe(1);
    expect(one("dur(1 year) = dur(365 days)")).toBe(true);
    expect(display(one("date(2024-02-29) + dur(1 year)"))).toBe("February 28, 2025");
    expect(display(one("date(2026-12-01) + dur(1 year)"))).toBe("December 01, 2027");
    expect(display(one("dur(1 year, 2 months)"))).toBe("1 year, 2 months");
    expect(display(one("dur(2 years) - dur(1 year)"))).toBe("1 year");
  });

  it("does case-sensitive substring matching in econtains, and an exact item in a list", () => {
    expect(one('econtains("Hello", "lo")')).toBe(true);
    expect(one('econtains(["Hello"], "lo")')).toBe(false);
    expect(one('econtains(["Hello"], "Hello")')).toBe(true);
  });

  it("answers containsword for each item of a list, and takes scalars in all, any and none", () => {
    expect(listOf('containsword(["a quick fox", "slow"], "quick")')).toEqual([true, false]);
    expect(one("all(1, 2)")).toBe(true);
    expect(one("all(1, 0)")).toBe(false);
    expect(one("any(0, null, 3)")).toBe(true);
    expect(one("none(0, null)")).toBe(true);
    expect(one("all(0)")).toBe(false);
  });

  it("slices from the start by default", () => {
    expect(one("slice([1, 2, 3])")).toEqual([1, 2, 3]);
  });
});
