import { describe, expect, it } from "vitest";
import { evaluate, inSource, parseDql, parseValue, pushedSource, show, type DqlData, type DqlOutput, type DqlPage, type DqlQuery } from "./dql";

const NOW = new Date(2026, 11, 2, 10, 30);

function page(path: string, extra: Partial<DqlPage> = {}): DqlPage {
  return { notebook: "nb-1", path, title: path.replace(/\.md$/, "").split("/").pop()!, sha256: `h-${path}`, mtimeMs: new Date(2026, 11, 1).getTime(), tags: [], props: {}, fields: [], tasks: [], ...extra };
}
const data = (...pages: DqlPage[]): DqlData => ({ pages, truncated: false });
const query = (src: string): DqlQuery => {
  const r = parseDql(src);
  if (!r.ok) throw new Error(r.error);
  return r.query;
};
const run = (src: string, d: DqlData): DqlOutput => evaluate(query(src), d, NOW);
const listValues = (out: DqlOutput) => (out.kind === "list" ? out.rows.map((r) => r.value ?? null) : []);
const paths = (out: DqlOutput) => (out.kind === "task" ? out.groups.flatMap((g) => g.tasks.map((t) => `${g.page?.path}:${t.line}`)) : out.kind === "list" || out.kind === "table" ? out.rows.map((r) => r.page?.path ?? "") : []);

const books = data(
  page("Books/Dune.md", { tags: ["scifi"], props: { status: "read", year: "1965" }, fields: [{ line: 6, item: false, key: "author", value: "Herbert" }, { line: 7, item: false, key: "Page Count", value: "412" }] }),
  page("Books/Emma.md", { tags: ["classic/english"], props: { status: "reading", year: "1815" }, fields: [{ line: 3, item: false, key: "author", value: "Austen" }] }),
  page("Notes/Idea.md", { tags: ["scifi", "idea"], props: { status: "read" }, fields: [] }),
  page("Daily/2026-12-01.md", {}),
);

describe("property types (Stage G)", () => {
  const typed = (types: Record<string, string>, ...pages: DqlPage[]): DqlData => ({ pages, truncated: false, types: { "nb-1": types as never } });
  const ids = data(page("A.md", { props: { code: "001", rating: "10", done: "TRUE" } }), page("B.md", { props: { code: "1", rating: "9", done: "false" } }));

  it("reads a text property as text, so 001 is not 1 and 10 is not a number", () => {
    expect(paths(run("LIST FROM \"\" WHERE code = 1", ids))).toEqual(["A.md", "B.md"]);
    const text = typed({ code: "text", rating: "text" }, ...ids.pages);
    expect(paths(run("LIST FROM \"\" WHERE code = 1", text))).toEqual([]);
    expect(paths(run("LIST FROM \"\" WHERE code = \"1\"", text))).toEqual(["B.md"]);
    expect(paths(run("LIST FROM \"\" WHERE code = \"001\"", text))).toEqual(["A.md"]);
    // As numbers 10 is more than 9; as text it sorts first.
    expect(paths(run("LIST FROM \"\" SORT rating", typed({ rating: "number" }, ...ids.pages)))).toEqual(["B.md", "A.md"]);
    expect(paths(run("LIST FROM \"\" SORT rating", text))).toEqual(["A.md", "B.md"]);
  });

  it("reads a checkbox property as a boolean whatever its case, and a date type as a date", () => {
    expect(paths(run("LIST FROM \"\" WHERE done = true", typed({ done: "checkbox" }, ...ids.pages)))).toEqual(["A.md"]);
    const days = typed({ when: "datetime" }, page("A.md", { props: { when: "2026-12-01T10:00" } }), page("B.md", { props: { when: "2026-11-30" } }));
    expect(paths(run("LIST FROM \"\" WHERE when > date(2026-11-30) SORT when", days))).toEqual(["A.md"]);
  });
});

describe("parsing a query", () => {
  it("reads the kind and every clause, in any case", () => {
    const q = query('list author\nFROM "Books" and #scifi\nwhere year > 1900\nSORT year DESC, file.name\nLIMIT 5');
    expect(q.kind).toBe("list");
    expect(q.show).toEqual({ t: "id", name: "author" });
    expect(q.from).toMatchObject({ t: "and" });
    expect(q.steps.map((s) => s.k)).toEqual(["where", "sort", "limit"]);
    const sort = q.steps[1];
    expect(sort.k === "sort" && sort.keys.map((s) => s.desc)).toEqual([true, false]);
    expect(q.steps[2]).toEqual({ k: "limit", n: 5 });
  });

  it("reads clauses written on one line", () => {
    const q = query('TASK FROM "a" WHERE !completed LIMIT 3');
    expect([q.kind, q.steps.map((s) => s.k)]).toEqual(["task", ["where", "limit"]]);
  });

  it("refuses what it does not run, with a plain message", () => {
    const err = (src: string) => { const r = parseDql(src); return r.ok ? "ok" : r.error; };
    expect(err("CALENDAR file.day")).toContain("CALENDAR is not supported");
    expect(err("LIST FROM [[Page]]")).toContain("FROM [[page]] is not supported yet");
    expect(err("LIST WHERE nosuch(1)")).toBe("Unknown function nosuch");
    expect(err("LIST WHERE contains(1)")).toContain("contains takes 2 arguments");
    expect(err("")).toBe("The query is empty");
    expect(err("SHOW x")).toContain("starts with LIST, TABLE or TASK");
    expect(err('LIST FROM "unclosed')).toContain("not closed");
    expect(err("LIST WHERE (1 = 1")).toContain('Expected ")"');
    expect(err("LIST LIMIT x")).toContain("whole number");
    expect(err('LIST FROM "a" FROM "b"')).toContain("one FROM");
    expect(err("LIST WHERE a = ")).toContain("An expression is expected");
  });
});

describe("values", () => {
  it("types a field's text", () => {
    expect(parseValue("12")).toBe(12);
    expect(parseValue("true")).toBe(true);
    expect(parseValue("abc")).toBe("abc");
    expect(show(parseValue("2026-12-01"))).toBe("2026-12-01");
    expect(show(parseValue("2026-12-01T09:05"))).toBe("2026-12-01 09:05");
    expect(parseValue("2026-02-30")).toBe("2026-02-30");
    expect(parseValue("[[Folder/Ana Lee|Ana]]")).toEqual({ t: "link", path: "Folder/Ana Lee", display: "Ana" });
    expect(show(parseValue("[[Ana Lee]]"))).toBe("Ana Lee");
  });
});

describe("sources", () => {
  const dune = books.pages[0], idea = books.pages[2], emma = books.pages[1];
  it("matches a folder, a page path and a tag with the tags under it", () => {
    const src = (s: string) => query(`LIST FROM ${s}`).from!;
    expect(inSource(src('"Books"'), dune)).toBe(true);
    expect(inSource(src('"Books/"'), dune)).toBe(true);
    expect(inSource(src('"books"'), dune)).toBe(true);
    expect(inSource(src('"Books/Dune"'), dune)).toBe(true);
    expect(inSource(src('"Book"'), dune)).toBe(false);
    expect(inSource(src("#classic"), emma)).toBe(true);
    expect(inSource(src("#classic/english"), emma)).toBe(true);
    expect(inSource(src("#classic/en"), emma)).toBe(false);
    expect(inSource(src('#scifi and "Notes"'), idea)).toBe(true);
    expect(inSource(src('#scifi and -"Notes"'), idea)).toBe(false);
    expect(inSource(src('("Notes" or "Books") and !#idea'), dune)).toBe(true);
  });

  it("names the folder and the tag the index may narrow to", () => {
    const of = (src: string) => pushedSource(query(`LIST FROM ${src}`).from);
    expect(of('"Books"')).toEqual({ folder: "Books", tag: null });
    expect(of("#book")).toEqual({ folder: null, tag: "book" });
    expect(of('#a and "Books"')).toEqual({ folder: "Books", tag: "a" });
    expect(of('(#a or #b) and "Books"')).toEqual({ folder: "Books", tag: null });
    expect(of('"Books" or "Notes"')).toEqual({ folder: null, tag: null });
    expect(of('-"Books"')).toEqual({ folder: null, tag: null });
    expect(of('-#a')).toEqual({ folder: null, tag: null });
    expect(of('"Books/Dune.md"')).toEqual({ folder: null, tag: null });
    expect(pushedSource(null)).toEqual({ folder: null, tag: null });
  });
});

describe("LIST", () => {
  it("lists every page in path order with no clause", () => {
    expect(paths(run("LIST", books))).toEqual(["Books/Dune.md", "Books/Emma.md", "Notes/Idea.md", "Daily/2026-12-01.md"]);
  });

  it("filters with FROM and WHERE and reads front matter and inline fields", () => {
    expect(paths(run('LIST FROM "Books" WHERE status = "read"', books))).toEqual(["Books/Dune.md"]);
    expect(paths(run("LIST WHERE author = \"Austen\"", books))).toEqual(["Books/Emma.md"]);
    expect(paths(run("LIST WHERE page-count > 400", books))).toEqual(["Books/Dune.md"]);
    expect(paths(run('LIST WHERE row["Page Count"] = 412', books))).toEqual(["Books/Dune.md"]);
    expect(paths(run("LIST WHERE year >= 1900 and year < 2000", books))).toEqual(["Books/Dune.md"]);
  });

  it("treats a missing field as null: false in a comparison, true for a negation", () => {
    expect(paths(run("LIST WHERE year > 0", books))).toEqual(["Books/Dune.md", "Books/Emma.md"]);
    expect(paths(run("LIST WHERE !year", books))).toEqual(["Notes/Idea.md", "Daily/2026-12-01.md"]);
    expect(paths(run("LIST WHERE year = null", books))).toEqual(["Notes/Idea.md", "Daily/2026-12-01.md"]);
    expect(paths(run("LIST WHERE year != 1965", books))).toEqual(["Books/Emma.md", "Notes/Idea.md", "Daily/2026-12-01.md"]);
  });

  it("shows the value of a LIST expression after the link", () => {
    const out = run('LIST author FROM "Books" SORT file.name', books);
    expect(out.kind === "list" && out.rows.map((r) => show(r.value ?? null))).toEqual(["Herbert", "Austen"]);
    const plain = run("LIST", books);
    expect(plain.kind === "list" && plain.rows[0].value).toBeUndefined();
  });

  it("sorts by value, descending too, with a missing value last either way", () => {
    expect(paths(run("LIST SORT year", books))).toEqual(["Books/Emma.md", "Books/Dune.md", "Notes/Idea.md", "Daily/2026-12-01.md"]);
    expect(paths(run("LIST SORT year DESC", books))).toEqual(["Books/Dune.md", "Books/Emma.md", "Notes/Idea.md", "Daily/2026-12-01.md"]);
    expect(paths(run("LIST SORT status ASC, file.name DESC", books))).toEqual(["Notes/Idea.md", "Books/Dune.md", "Books/Emma.md", "Daily/2026-12-01.md"]);
  });

  it("limits and says when it cut", () => {
    const out = run("LIST SORT file.name LIMIT 2", books);
    expect(paths(out)).toEqual(["Daily/2026-12-01.md", "Books/Dune.md"]);
    expect(out.kind === "list" && out.limit).toBe(2);
    const roomy = run("LIST LIMIT 10", books);
    expect(roomy.kind === "list" && roomy.limit).toBeNull();
  });

  it("reads the file fields", () => {
    expect(paths(run('LIST WHERE file.folder = "Books" and contains(file.tags, "#scifi")', books))).toEqual(["Books/Dune.md"]);
    expect(paths(run('LIST WHERE contains(file.tags, "#classic")', books))).toEqual(["Books/Emma.md"]);
    expect(paths(run("LIST WHERE file.day = date(2026-12-01)", books))).toEqual(["Daily/2026-12-01.md"]);
    expect(paths(run('LIST WHERE file.day = date("2026-12-01")', books))).toEqual(["Daily/2026-12-01.md"]);
    expect(paths(run('LIST WHERE file.mtime < date(today)', books))).toHaveLength(4);
    expect(paths(run('LIST WHERE file.name = "Idea" and file.ext = "md"', books))).toEqual(["Notes/Idea.md"]);
    expect(paths(run('LIST WHERE file.link = link("Books/Dune.md")', books))).toEqual(["Books/Dune.md"]);
  });

  it("evaluates the functions", () => {
    expect(paths(run('LIST WHERE startswith(file.name, "Du") and endswith(file.path, ".md")', books))).toEqual(["Books/Dune.md"]);
    expect(paths(run('LIST WHERE regextest("^E.m", file.name)', books))).toEqual(["Books/Emma.md"]);
    expect(paths(run('LIST WHERE regexmatch("E", file.name)', books))).toEqual([]);
    expect(paths(run('LIST WHERE icontains(author, "HERB")', books))).toEqual(["Books/Dune.md"]);
    expect(paths(run('LIST WHERE choice(status = "read", 1, 0) = 1', books))).toEqual(["Books/Dune.md", "Notes/Idea.md"]);
    expect(paths(run('LIST WHERE default(year, 0) = 0', books))).toEqual(["Notes/Idea.md", "Daily/2026-12-01.md"]);
    expect(paths(run('LIST WHERE length(author) > 6', books))).toEqual(["Books/Dune.md"]);
    expect(paths(run('LIST WHERE lower(upper(file.name)) = "dune"', books))).toEqual(["Books/Dune.md"]);
    const sum = run("LIST (year + 1) * 2 - 1 FROM \"Books\" WHERE year = 1965", books);
    expect(sum.kind === "list" && sum.rows[0].value).toBe(3931);
    const text = run('LIST "by " + author WHERE author = "Austen"', books);
    expect(text.kind === "list" && text.rows[0].value).toBe("by Austen");
    expect(listValues(run("LIST max(year, 2000, 1999) LIMIT 1", books))).toEqual([2000]);
  });

  it("repeats an inline key as a list and lets front matter win", () => {
    const d = data(page("A.md", { props: { status: "fm" }, fields: [{ line: 1, item: false, key: "status", value: "inline" }, { line: 2, item: false, key: "tag", value: "a" }, { line: 3, item: false, key: "tag", value: "b" }] }));
    expect(paths(run('LIST WHERE status = "fm"', d))).toEqual(["A.md"]);
    expect(paths(run('LIST WHERE contains(tag, "b") and length(tag) = 2', d))).toEqual(["A.md"]);
    expect(paths(run("LIST WHERE tag = [\"a\", \"b\"]", d))).toEqual(["A.md"]);
  });

  it("reads a front matter list", () => {
    const d = data(page("A.md", { props: { people: ["[[Ana]]", "[[Bo]]"] } }));
    expect(paths(run('LIST WHERE contains(people, [[Ana]])', d))).toEqual(["A.md"]);
    expect(paths(run('LIST WHERE contains(people, [[Cy]])', d))).toEqual([]);
  });

  it("compares dates as dates and a date in a field with today", () => {
    const d = data(page("A.md", { fields: [{ line: 1, item: false, key: "due", value: "2026-12-01" }] }), page("B.md", { fields: [{ line: 1, item: false, key: "due", value: "2026-12-09" }] }));
    expect(paths(run("LIST WHERE due < date(today)", d))).toEqual(["A.md"]);
    expect(paths(run("LIST WHERE due >= date(today)", d))).toEqual(["B.md"]);
    expect(paths(run("LIST WHERE due.year = 2026 and due.month = 12 and due.day = 9", d))).toEqual(["B.md"]);
  });

  it("an incomparable pair compares false, never throws", () => {
    expect(paths(run('LIST WHERE author < 5', books))).toEqual([]);
    expect(paths(run('LIST WHERE author - 1 = null', books))).toEqual(books.pages.map((p) => p.path));
  });
});

describe("TASK", () => {
  const tasks = data(
    page("A.md", {
      tags: ["work"],
      fields: [{ line: 3, item: true, key: "priority", value: "2" }, { line: 3, item: true, key: "owner", value: "Ana" }, { line: 9, item: false, key: "area", value: "ops" }],
      tasks: [
        { line: 2, done: false, text: "write the plan", due: null, owner: null, priority: null },
        { line: 3, done: false, text: "ship it [priority:: 2] [owner:: Ana]", due: "2026-12-01", owner: null, priority: null },
        { line: 4, done: true, text: "old thing 📅 2026-11-01", due: "2026-11-01", owner: null, priority: null },
      ],
    }),
    page("B.md", { tasks: [{ line: 1, done: false, text: "call Bo", due: "2026-12-05", owner: null, priority: null }] }),
  );
  const keys = (out: DqlOutput) => paths(out);

  it("lists every task grouped by page, with the page's fields inherited", () => {
    expect(keys(run("TASK", tasks))).toEqual(["A.md:2", "A.md:3", "A.md:4", "B.md:1"]);
    expect(keys(run('TASK WHERE area = "ops"', tasks))).toEqual(["A.md:2", "A.md:3", "A.md:4"]);
    expect(keys(run("TASK WHERE contains(file.tags, \"#work\")", tasks))).toEqual(["A.md:2", "A.md:3", "A.md:4"]);
  });

  it("filters by the task's own state and fields", () => {
    expect(keys(run("TASK WHERE !completed", tasks))).toEqual(["A.md:2", "A.md:3", "B.md:1"]);
    expect(keys(run("TASK WHERE completed", tasks))).toEqual(["A.md:4"]);
    expect(keys(run("TASK WHERE priority = 2 and owner = \"Ana\"", tasks))).toEqual(["A.md:3"]);
    expect(keys(run("TASK WHERE due < date(today)", tasks))).toEqual(["A.md:3", "A.md:4"]);
    expect(keys(run("TASK WHERE due >= date(today)", tasks))).toEqual(["B.md:1"]);
    expect(keys(run('TASK WHERE contains(text, "call")', tasks))).toEqual(["B.md:1"]);
    expect(keys(run('TASK FROM "B.md"', tasks))).toEqual(["B.md:1"]);
  });

  it("sorts tasks and keeps pages in order of first appearance", () => {
    const out = run("TASK WHERE !completed SORT due DESC", tasks);
    expect(keys(out)).toEqual(["B.md:1", "A.md:3", "A.md:2"]);
    expect(out.kind === "task" && out.groups.map((g) => g.page?.path)).toEqual(["B.md", "A.md"]);
    expect(out.kind === "task" && out.groups[1].tasks.map((t) => t.line)).toEqual([3, 2]);
  });

  it("limits the tasks", () => {
    const out = run("TASK LIMIT 2", tasks);
    expect(out.kind === "task" && out.count).toBe(2);
  });

  it("gives each task its shown text, its own fields and the hash to write against", () => {
    const out = run("TASK WHERE line = 3", tasks);
    if (out.kind !== "task") throw new Error("task");
    const t = out.groups[0].tasks[0];
    expect(t.text).toBe("ship it");
    expect(t.raw).toBe("ship it [priority:: 2] [owner:: Ana]");
    expect(t.fields).toEqual([["priority", "2"], ["owner", "Ana"]]);
    expect(t.sha256).toBe("h-A.md");
    expect(t.done).toBe(false);
  });
});
