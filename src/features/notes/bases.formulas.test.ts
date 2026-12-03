// OBS-2 Stage H: formulas as columns, filters and sorts, typed filter comparisons, summaries, the list view, and editing a
// base so that everything the controls do not own stays as written.
import { describe, expect, it } from "vitest";
import { cellText, compileView, evalFilter, groupRows, keeps, parseBase, removeFormula, setFormula, setSummaries, sortBase, summaryRow, columnKey, type Base } from "./bases";
import { makeFormulas } from "./basesExpr";
import type { QueryRow } from "./queries";
import type { TypeMap } from "./propertyTypes";

const base = (text: string): Base => { const r = parseBase(text); if (!r.ok) throw new Error(r.error); return r.base; };
const row = (path: string, props: QueryRow["props"] = {}, extra: Partial<QueryRow> = {}): QueryRow => ({ notebook: "nb", path, title: path, hash: "h", props, ...extra });

const BASE = `# Books, kept by hand
formulas:
  ppp: "price / pages"
  label: 'if(status == "done", "Read", "To read")'
  bad: "price +"
  late: "date(due) < today()"
summaries:
  doubled: "values.sum() * 2"
properties:
  formula.ppp:
    displayName: Price per page
views:
  - type: table
    name: Books
    order: [file.name, price, formula.ppp, formula.label, formula.bad, pages]
    summaries:
      price: Sum
      formula.ppp: Average
      status: Count
      formula.label: Unique
      pages: doubled
    filters:
      and:
        - formula.ppp > 0.1
        - 'status != "skip"'
    sort:
      - property: formula.ppp
        direction: DESC
    futureKey: { keep: me }
  - type: list
    name: Titles
    order: [file.name, status]
`;

const ROWS = [
  row("A.md", { price: "10", pages: "50", status: "done", due: "2020-01-01" }),
  row("B.md", { price: "30", pages: "100", status: "reading", due: "2999-01-01" }),
  row("C.md", { price: "5", pages: "100", status: "skip" }),
  row("D.md", { price: "9", pages: "0", status: "todo" }),
  row("E.md", { pages: "10", status: "later" }),
];

describe("formulas as columns", () => {
  const b = base(BASE);
  const c = compileView(b, 0, "nb");
  const fx = makeFormulas(b.formulas);

  it("computes a formula per row, shows the display name, and a bad formula as a short error in its cell", () => {
    expect(c.columns.map((x) => x.label)).toEqual(["file.name", "price", "Price per page", "label", "bad", "pages"]);
    expect(cellText(ROWS[0], "formula.ppp", fx)).toBe("0.2");
    expect(cellText(ROWS[1], "formula.label", fx)).toBe("To read");
    expect(cellText(ROWS[0], "formula.label", fx)).toBe("Read");
    // Division by zero and a formula that cannot be read are errors in their cells, not crashes.
    expect(cellText(ROWS[3], "formula.ppp", fx)).toMatch(/^Error: Division by zero/);
    expect(cellText(ROWS[0], "formula.bad", fx)).toMatch(/^Error: /);
    // A missing property gives an empty cell.
    expect(cellText(ROWS[4], "formula.ppp", fx)).toBe("");
    expect(cellText(ROWS[0], "formula.nope", fx)).toMatch(/not defined/);
    expect(columnKey(c.columns[2])).toBe("formula.ppp");
  });

  it("names a formula that cannot be read and a column that names none, but still draws the view", () => {
    expect(c.unsupported).toEqual([expect.stringContaining("Formula bad has an error")]);
    expect(c.display).toBe("table");
    const lost = compileView(base("views:\n  - type: table\n    name: T\n    order: [formula.zz]\n"), 0, "nb");
    expect(lost.unsupported).toEqual(["Column formula.zz names a formula that the base does not define"]);
  });
});

describe("formulas in filters and sorts", () => {
  const b = base(BASE);
  const c = compileView(b, 0, "nb");
  const fx = makeFormulas(b.formulas);

  it("keeps a formula filter for the rows, and applies it with the formulas", () => {
    expect(c.spec.where).toEqual([{ prop: "status", op: "ne", value: "skip" }]);
    expect(c.clientFilter).not.toBeNull();
    expect(c.wider).toBe(false);
    const kept = ROWS.filter((r) => keeps(c.clientFilter, r, undefined, fx)).map((r) => r.path);
    // A: 0.2, B: 0.3, C: 0.05 (not above 0.1), D: error (false), E: no price (null, not above 0.1).
    expect(kept).toEqual(["A.md", "B.md"]);
  });

  it("sorts by a formula as numbers, with a row that has no value or an error last, in both directions", () => {
    const sort = [{ property: "formula.ppp", dir: "desc" as const }];
    expect(sortBase(ROWS, sort, undefined, fx).map((r) => r.path)).toEqual(["B.md", "A.md", "C.md", "D.md", "E.md"]);
    expect(sortBase(ROWS, [{ property: "formula.ppp", dir: "asc" }], undefined, fx).map((r) => r.path)).toEqual(["C.md", "A.md", "B.md", "D.md", "E.md"]);
    // A formula sort is done over the rows, so the index does not sort.
    expect(c.sort).toEqual(sort);
    expect(c.spec.sort).toEqual([]);
  });

  it("sorts by a text formula without regard to case, and by a date formula as dates", () => {
    const f = makeFormulas({ t: "status", d: "date(due)" });
    expect(sortBase(ROWS.slice(0, 4), [{ property: "formula.t", dir: "asc" }], undefined, f).map((r) => r.path)).toEqual(["A.md", "B.md", "C.md", "D.md"]);
    expect(sortBase(ROWS.slice(0, 2), [{ property: "formula.d", dir: "desc" }], undefined, f).map((r) => r.path)).toEqual(["B.md", "A.md"]);
  });

  it("groups by a formula's value, the groups in order and the rows without one last", () => {
    const f = makeFormulas({ g: 'if(pages > 50, "big", "small")' });
    const groups = groupRows(ROWS, { property: "formula.g", dir: "asc" }, f);
    expect(groups.map((g) => [g.name, g.rows.map((r) => r.path)])).toEqual([["big", ["B.md", "C.md"]], ["small", ["A.md", "D.md", "E.md"]]]);
  });

  it("refuses a sort or group by a formula the base does not define, and names it", () => {
    const x = compileView(base("formulas:\n  a: '1'\nviews:\n  - type: table\n    name: T\n    sort:\n      - property: formula.b\n    groupBy: formula.a\n"), 0, "nb");
    expect(x.unsupported).toEqual(["Sort by formula.b is not applied"]);
    expect(x.groupBy).toEqual({ property: "formula.a", dir: "asc" });
  });
});

describe("filters over typed values and expressions", () => {
  const f = (src: string, r: QueryRow, types?: TypeMap) => {
    const filters = base(`filters: ${JSON.stringify(src)}
views: []
`).filters!;
    return evalFilter(filters, r, types, makeFormulas({}, types));
  };

  it("compares numbers by value and text as text under the property's type", () => {
    const types: TypeMap = { code: "text", year: "number" };
    expect(f("year > 9", row("a.md", { year: "10" }), types)).toBe(true);
    expect(f("code == 1", row("a.md", { code: "001" }), types)).toBe(false);
    expect(f("code == 1", row("a.md", { code: "001" }), { code: "number" })).toBe(true);
    // A value stored as the text "10" in a Text property is text, so it sorts before "9".
    expect(f("n > '9'", row("a.md", { n: "10" }), { n: "text" })).toBe(false);
    expect(f("n > 9", row("a.md", { n: "10" }), { n: "number" })).toBe(true);
  });

  it("compares dates as dates, booleans as booleans and lists with contains", () => {
    const types: TypeMap = { due: "date", done: "checkbox", tags2: "multitext" };
    expect(f("due < date('2026-01-01') + '1M'", row("a.md", { due: "2026-01-20" }), types)).toBe(true);
    expect(f("due > today()", row("a.md", { due: "2026-01-20" }), types)).toBe(false);
    expect(f("due.year == 2026 && due.month == 1", row("a.md", { due: "2026-01-20" }), types)).toBe(true);
    expect(f("done == false", row("a.md", { done: "false" }), types)).toBe(true);
    expect(f("!done", row("a.md", { done: "true" }), types)).toBe(false);
    expect(f("tags2.contains('b')", row("a.md", { tags2: ["a", "b"] }), types)).toBe(true);
    expect(f("tags2.contains('c')", row("a.md", { tags2: ["a", "b"] }), types)).toBe(false);
    expect(f("tags2.containsAny('c', 'a')", row("a.md", { tags2: ["a", "b"] }), types)).toBe(true);
  });

  it("reads file properties of the row: creation time and size, with a function of its own", () => {
    const r = row("Books/a.md", {}, { ctimeMs: new Date(2026, 0, 5).getTime(), size: 5000 });
    expect(f("file.size > 1000", r)).toBe(true);
    expect(f("file.ctime < date('2026-02-01')", r)).toBe(true);
    expect(f("file.basename == 'a'", r)).toBe(true);
    expect(f("file.folder.startsWith('Book')", r)).toBe(true);
    expect(f("file.name.lower().endsWith('.md')", r)).toBe(true);
  });

  it("decides nothing for what a Base cannot read, and says so in the view", () => {
    const view = compileView(base("filters: 'file.tags.contains(\"x\")'\nviews:\n  - type: table\n    name: T\n"), 0, "nb");
    expect(view.wider).toBe(true);
    expect(view.unsupported).toEqual(['Filter not applied: file.tags.contains("x") (file.tags is not read from the index)']);
    expect(view.clientFilter).toBeNull();
  });

  it("treats an error in an expression as false for that page", () => {
    expect(f("1 / n > 0", row("a.md", { n: "0" }))).toBe(false);
    expect(f("1 / n > 0", row("a.md", { n: "2" }))).toBe(true);
  });
});

describe("summaries", () => {
  const b = base(BASE);
  const c = compileView(b, 0, "nb");
  const fx = makeFormulas(b.formulas);

  it("computes each column's summary over the rows, by the column's key, with built-in and custom names", () => {
    const rows = ROWS.slice(0, 2);
    expect(summaryRow(c, rows, fx)).toEqual({ price: "Sum 40", "formula.ppp": "Average 0.25", "formula.label": "Unique 2", pages: "doubled 300" });
  });

  it("does not draw a summary of a property that is not a column, and recomputes over fewer rows", () => {
    expect(Object.keys(summaryRow(c, ROWS.slice(0, 1), fx)).sort()).toEqual(["formula.label", "formula.ppp", "pages", "price"]);
    expect(summaryRow(c, ROWS.slice(0, 1), fx).price).toBe("Sum 10");
    expect(summaryRow(c, [], fx)).toEqual({ price: "Sum 0", "formula.ppp": "Average", "formula.label": "Unique 0", pages: "doubled 0" });
  });

  it("uses the property types: a number summary over a Text property has nothing to sum", () => {
    const typed = makeFormulas({}, { price: "text" });
    expect(summaryRow(c, ROWS.slice(0, 2), typed).price).toBe("Sum 0");
  });

  it("names a summary it does not know, and reads the summaries of a view and of the base", () => {
    const v = compileView(base("summaries:\n  m: 'values.max()'\nviews:\n  - type: table\n    name: T\n    order: [a]\n    summaries:\n      a: Wat\n      b: m\n"), 0, "nb");
    expect(v.unsupported).toEqual(["Summary Wat of a is not known"]);
    expect(base(BASE).views[0].summaries).toMatchObject({ price: "Sum", "formula.ppp": "Average" });
    expect(base(BASE).summaries).toEqual({ doubled: "values.sum() * 2" });
  });
});

describe("the list view", () => {
  it("is drawn as a list, with its filters, sort and limit, and without the file name among the properties", () => {
    const b = base(BASE);
    const c = compileView(b, 1, "nb");
    expect(c.display).toBe("list");
    expect(c.unsupported).toEqual([expect.stringContaining("Formula bad has an error")]);
    expect(c.columns.map((x) => x.id)).toEqual(["file.name", "status"]);
    const lim = compileView(base("views:\n  - type: list\n    name: L\n    limit: 3\n    filters: 'status != \"x\"'\n    sort:\n      - property: status\n        direction: DESC\n"), 0, "nb");
    expect(lim.limit).toBe(3);
    expect(lim.spec.where).toEqual([{ prop: "status", op: "ne", value: "x" }]);
    expect(lim.spec.sort).toEqual([{ prop: "status", dir: "desc" }]);
  });
});

describe("editing formulas and summaries keeps the rest of the file", () => {
  const FILE = `# kept by hand
future: { keep: me }   # unknown key
filters: 'status != "x"'
views:
  - type: table   # first
    name: A
    order: [file.name, status]
    extra: 1
  - type: cards
    name: B
other:
  - 1
  - 2
`;

  it("adds a formulas section after the last key, in the file's own style, and reads it back", () => {
    const next = setFormula(FILE, "double", "price * 2");
    expect(next).toBe(`${FILE}formulas:\n  double: 'price * 2'\n`);
    expect(base(next).formulas).toEqual({ double: "price * 2" });
    expect(base(next).views).toEqual(base(FILE).views);
  });

  it("adds to and replaces inside an existing formulas map, keeping its comments, other keys and their order", () => {
    const withF = "formulas:\n  # first\n  a: 'x + 1'\n  b: \"y\"   # note\nviews:\n  - type: table\n    name: T\n";
    const added = setFormula(withF, "c", 'if(x > 1, "big", "small")');
    expect(added).toBe(withF.replace("views:", "  c: 'if(x > 1, \"big\", \"small\")'\nviews:"));
    // A comment after the replaced value stays.
    expect(setFormula(withF, "b", "y + 1")).toBe(withF.replace("\"y\"", "'y + 1'"));
    const replaced = setFormula(withF, "a", "x + 2");
    expect(replaced).toBe(withF.replace("'x + 1'", "'x + 2'"));
  });

  it("refuses a formula that does not parse and a name that cannot be a key, changing nothing", () => {
    expect(() => setFormula(FILE, "ok", "price *")).toThrow(/not valid/);
    expect(() => setFormula(FILE, "a b", "1")).toThrow(/cannot be a formula name/);
    expect(() => setFormula(FILE, "true", "1")).toThrow(/cannot be a formula name/);
    expect(() => setFormula("formulas: [1]\nviews: []\n", "a", "1")).toThrow(/not a map/);
  });

  it("quotes an expression with quotes and colons so it reads back as written", () => {
    const expr = 'if(status == "a: b", \'x\', "y")';
    expect(base(setFormula(FILE, "q", expr)).formulas.q).toBe(expr);
  });

  it("removes a formula, and the formulas key with the last one, and leaves a file without it as it was", () => {
    const two = "formulas:\n  a: '1'\n  b: '2'\nviews: []\n";
    expect(removeFormula(two, "a")).toBe("formulas:\n  b: '2'\nviews: []\n");
    expect(removeFormula("formulas:\n  a: '1'\nviews: []\n", "a")).toBe("views: []\n");
    expect(removeFormula(FILE, "none")).toBe(FILE);
  });

  it("sets and clears the view's summaries, touching only that view", () => {
    const next = setSummaries(FILE, 0, { status: "Count", "formula.ppp": "Average" });
    expect(next).toBe(FILE.replace("    extra: 1\n", "    extra: 1\n    summaries:\n      status: Count\n      formula.ppp: Average\n"));
    expect(base(next).views[0].summaries).toEqual({ status: "Count", "formula.ppp": "Average" });
    const changed = setSummaries(next, 0, { status: "Unique" });
    expect(base(changed).views[0].summaries).toEqual({ status: "Unique" });
    expect(setSummaries(changed, 0, {})).toBe(FILE);
  });

  it("round-trips a base with unknown keys through several edits with every other byte unchanged", () => {
    let t = FILE;
    t = setFormula(t, "double", "price * 2");
    t = setSummaries(t, 1, { "formula.double": "Sum" });
    t = setFormula(t, "triple", "price * 3");
    t = removeFormula(t, "double");
    t = setSummaries(t, 1, {});
    // The unknown top-level key and its comment, the view's own comment and extra key, the order and the `other` list stay.
    expect(t).toBe(`${FILE}formulas:\n  triple: 'price * 3'\n`);
    const b = base(t);
    expect(b.formulas).toEqual({ triple: "price * 3" });
    expect(b.views.map((v) => v.name)).toEqual(["A", "B"]);
  });

  it("keeps CRLF line endings", () => {
    const crlf = "views:\r\n  - type: table\r\n    name: A\r\n";
    const next = setFormula(crlf, "a", "1 + 1");
    expect(next).toBe(`${crlf}formulas:\r\n  a: '1 + 1'\r\n`);
    expect(next.replace(/\r\n/g, "")).not.toContain("\n");
  });
});

describe("review fixes of e5a5949", () => {
  it("names a filter that reads file.tags through a formula or a bracket, and says the results can be wider (R6)", () => {
    const text = "formulas:\n  t: 'file.tags'\n  u: 'formula.t.length > 0'\nviews:\n  - type: table\n    name: V\n    filters:\n      and:\n        - formula.u\n        - 'file[\"tags\"].contains(\"x\")'\n";
    const c = compileView(base(text), 0, "nb");
    expect(c.wider).toBe(true);
    expect(c.unsupported).toEqual([
      "Filter not applied: formula.u (file.tags is not read from the index)",
      'Filter not applied: file["tags"].contains("x") (file.tags is not read from the index)',
    ]);
  });

  it("labels a column by its display name, else by the formula's name or the property's key (H1)", () => {
    const c = compileView(base("formulas:\n  score: 'rating * 2'\n  shout: 'a'\nproperties:\n  formula.score:\n    displayName: Score\n  rating:\n    displayName: Rating\nviews:\n  - type: table\n    name: V\n    order: [rating, author, formula.score, formula.shout]\n"), 0, "nb");
    expect(c.columns.map((x) => x.label)).toEqual(["Rating", "author", "Score", "shout"]);
  });

  it("names each summary with its value, and uses the canonical name (H2)", () => {
    const c = compileView(base("views:\n  - type: table\n    name: V\n    order: [rating]\n    summaries:\n      rating: average\n"), 0, "nb");
    expect(summaryRow(c, [row("a.md", { rating: "3" }), row("b.md", { rating: "5" })], makeFormulas({}))).toEqual({ rating: "Average 4" });
  });
});
