// DOCOS-1H Stage E: reading a `.base` file, compiling a view to a query, and the edits that keep the rest of the file.
import { describe, expect, it } from "vitest";
import { addFilterRow, addView, compileView, evalFilter, filterRows, groupRows, keeps, parseBase, parseExpr, removeFilterRow, renameView, setOrder, setSort, sortBase, type Base } from "./bases";
import type { QueryRow } from "./queries";

const EXAMPLE = `# Reading list, kept by hand
filters:            # optional
  and:
    - file.hasTag("book")
    - 'status != "done"'
formulas:
  ppu: "price / age"
properties:
  status:
    displayName: Status
views:
  - type: table
    name: Reading
    limit: 50
    filters: { and: ['status == "reading"'] }
    order: [file.name, status, formula.ppu]   # columns
    sort:
      - property: file.mtime
        direction: DESC
    groupBy: { property: status, direction: ASC }
    futureKey: { keep: me }
`;
const PLAIN = "views:\n  - type: table\n    name: V\n";

const base = (text: string): Base => { const r = parseBase(text); if (!r.ok) throw new Error(r.error); return r.base; };
const row = (path: string, props: QueryRow["props"] = {}, mtimeMs?: number): QueryRow => ({ notebook: "nb", path, title: path, hash: "h", props, mtimeMs });

describe("reading a base", () => {
  it("reads the example into filters, formulas, names and a view", () => {
    const b = base(EXAMPLE);
    expect(b.formulas).toEqual({ ppu: "price / age" });
    expect(b.names).toEqual({ status: "Status" });
    expect(b.views).toHaveLength(1);
    expect(b.views[0]).toMatchObject({ type: "table", name: "Reading", limit: 50, order: ["file.name", "status", "formula.ppu"], sort: [{ property: "file.mtime", dir: "desc" }], groupBy: { property: "status", dir: "asc" } });
    expect(b.filters).toMatchObject({ kind: "and", items: [{ expr: { k: "tag", tags: ["book"] } }, { expr: { k: "cmp", prop: "status", op: "!=", lit: { t: "str", v: "done" } } }] });
  });

  it("says why a text is not a base, and reads an empty file as a base with no views", () => {
    expect(parseBase("views: [")).toMatchObject({ ok: false });
    expect(parseBase("- a\n- b")).toMatchObject({ ok: false });
    expect(base("").views).toEqual([]);
  });

  it("parses each supported expression", () => {
    expect(parseExpr("file.hasTag(\"a\", '#B')")).toEqual({ expr: { k: "tag", tags: ["a", "b"] } });
    expect(parseExpr('file.inFolder("Projects/")')).toEqual({ expr: { k: "folder", folder: "Projects" } });
    expect(parseExpr("year >= 2020")).toEqual({ expr: { k: "cmp", prop: "year", op: ">=", lit: { t: "num", v: 2020 } } });
    expect(parseExpr("note.done == true")).toEqual({ expr: { k: "cmp", prop: "note.done", op: "==", lit: { t: "bool", v: true } } });
    expect(parseExpr("file.mtime > date('2024-01-02')")).toEqual({ expr: { k: "cmp", prop: "file.mtime", op: ">", lit: { t: "date", v: "2024-01-02" } } });
    expect(parseExpr('title == "a \\"b\\" == c"')).toEqual({ expr: { k: "cmp", prop: "title", op: "==", lit: { t: "str", v: 'a "b" == c' } } });
  });

  it("reports what is outside the subset instead of guessing", () => {
    const outside = ["price * 2 > 10", "this.status == 1", 'name.contains("x")', 'file.name.startsWith("a")', 'status == "a" + "b"', 'file.hasLink("Page")',
      "formula.ppu > 3", "file.size > 10", 'file.tags == "a"', 'file.mtime > "x"', "status ==", 'status =~ "x"'];
    for (const s of outside) expect(parseExpr(s), s).toHaveProperty("reason");
  });
});

describe("compiling a view", () => {
  it("sends what the index can answer to it and keeps the rest for the rows", () => {
    const c = compileView(base(EXAMPLE), 0, "nb-1");
    expect(c.spec.from).toEqual({ notebooks: ["nb-1"], folder: null, tag: "book" });
    expect(c.spec.where).toEqual([{ prop: "status", op: "ne", value: "done" }, { prop: "status", op: "eq", value: "reading" }]);
    expect(c.spec.limit).toBe(50);
    expect(c.clientFilter).toBeNull();
    // file.mtime is not a property the index sorts by, so the sort is done over the rows.
    expect(c.spec.sort).toEqual([]);
    expect(c.sort).toEqual([{ property: "file.mtime", dir: "desc" }]);
    expect(c.groupBy).toEqual({ property: "status", dir: "asc" });
    expect(c.display).toBe("table");
    expect(c.columns.map((x) => x.label)).toEqual(["file.name", "Status", "formula.ppu"]);
    expect(c.unsupported).toEqual(["Column formula.ppu is a formula (price / age), which is not computed"]);
    expect(c.wider).toBe(false);
  });

  it("sorts in the index when every key is a property of the page", () => {
    const b = base("views:\n  - type: table\n    name: A\n    sort:\n      - property: note.year\n        direction: DESC\n");
    expect(compileView(b, 0, "nb").spec.sort).toEqual([{ prop: "year", dir: "desc" }]);
  });

  it("does not apply an unsupported filter, names it, and says the result can be wider", () => {
    const b = base(`filters:\n  and:\n    - file.hasLink("Home")\n    - 'status == "a"'\nviews:\n  - type: table\n    name: V\n    filters:\n      or:\n        - price * 2 > 4\n        - 'status == "b"'\n`);
    const c = compileView(b, 0, "nb");
    expect(c.spec.where).toEqual([{ prop: "status", op: "eq", value: "a" }]);
    expect(c.unsupported).toEqual([
      'Filter not applied: file.hasLink("Home") (links are not read from the index)',
      "Filter not applied: price * 2 > 4 (outside the supported subset)",
    ]);
    expect(c.wider).toBe(true);
    // One side of the or is unknown, so no page is ruled out by guesswork.
    expect(keeps(c.clientFilter, row("a.md", { status: "zzz" }))).toBe(true);
  });

  it("evaluates and, or and not over rows", () => {
    const b = base(`views:\n  - type: table\n    name: V\n    filters:\n      or:\n        - 'status == "a"'\n        - and:\n            - file.inFolder("Docs")\n            - not:\n                - 'owner == "x"'\n`);
    const c = compileView(b, 0, "nb");
    expect(c.spec.where).toEqual([]);
    const f = c.clientFilter!;
    expect(keeps(f, row("n.md", { status: "A" }))).toBe(true);
    expect(keeps(f, row("Docs/n.md", { owner: "y" }))).toBe(true);
    expect(keeps(f, row("Docs/n.md", { owner: "x" }))).toBe(false);
    expect(keeps(f, row("Other/n.md", { status: "b" }))).toBe(false);
  });

  it("applies file properties and dates to rows", () => {
    const b = base(`views:\n  - type: table\n    name: V\n    filters:\n      and:\n        - file.ext == "md"\n        - file.name != "skip.md"\n        - file.mtime >= date("2024-01-02")\n`);
    const f = compileView(b, 0, "nb").clientFilter!;
    const day = (d: number) => new Date(2024, 0, d, 12).getTime();
    expect(keeps(f, row("a.md", {}, day(3)))).toBe(true);
    expect(keeps(f, row("a.md", {}, day(1)))).toBe(false);
    expect(keeps(f, row("skip.md", {}, day(3)))).toBe(false);
    expect(evalFilter(f, row("a.txt", {}, day(3)))).toBe(false);
  });

  it("sends only the first top-level tag to the index and names the others", () => {
    const b = base(`filters:\n  and:\n    - file.hasTag("a")\n    - file.hasTag("b")\nviews:\n  - type: table\n    name: V\n`);
    const c = compileView(b, 0, "nb");
    expect(c.spec.from.tag).toBe("a");
    expect(c.unsupported[0]).toContain('file.hasTag("b")');
    expect(c.wider).toBe(true);
  });

  it("names a view type, a formula sort, a file property and a limit it cannot honour", () => {
    expect(compileView(base("views:\n  - type: map\n    name: M\n"), 0, "nb")).toMatchObject({ display: false, unsupported: ['View "M" is of type map, which is not supported'] });
    const c = compileView(base("views:\n  - type: cards\n    name: C\n    limit: 5000\n    order: [file.size]\n    sort:\n      - property: formula.x\n    groupBy: formula.y\n"), 0, "nb");
    expect(c.display).toBe("cards");
    expect(c.limit).toBe(1000);
    expect(c.unsupported).toEqual(["Column file.size is empty: the index does not have it", "Sort by formula.x is not applied", "Grouping by formula.y is not applied", "The limit of 5000 rows is capped at 1000"]);
  });

  it("sorts and groups rows", () => {
    const rows = [row("b.md", { s: "x" }, 2), row("a.md", { s: "y" }, 3), row("c.md", {}, 1)];
    expect(sortBase(rows, [{ property: "file.mtime", dir: "desc" }]).map((r) => r.path)).toEqual(["a.md", "b.md", "c.md"]);
    expect(sortBase(rows, [{ property: "file.name", dir: "asc" }]).map((r) => r.path)).toEqual(["a.md", "b.md", "c.md"]);
    expect(groupRows(rows, { property: "s", dir: "desc" }).map((g) => [g.name, g.rows.map((r) => r.path)])).toEqual([["y", ["a.md"]], ["x", ["b.md"]], ["", ["c.md"]]]);
  });
});

describe("editing a base", () => {
  it("returns an unedited file as it was", () => {
    expect(renameView(EXAMPLE, 0, "Reading")).toBe(EXAMPLE);
  });

  it("renames a view and changes nothing else", () => {
    expect(renameView(EXAMPLE, 0, "Now reading")).toBe(EXAMPLE.replace("name: Reading", "name: Now reading"));
  });

  it("sets the column order, keeping comments, formulas and unknown keys", () => {
    const out = setOrder(EXAMPLE, 0, ["status", "file.name"]);
    expect(out).toBe(EXAMPLE.replace("order: [file.name, status, formula.ppu]   # columns", "order: [status, file.name]   # columns"));
  });

  it("sets and clears the sort", () => {
    const out = setSort(EXAMPLE, 0, [{ property: "status", dir: "asc" }, { property: "file.name", dir: "desc" }]);
    expect(base(out).views[0].sort).toEqual([{ property: "status", dir: "asc" }, { property: "file.name", dir: "desc" }]);
    expect(out).toBe(EXAMPLE.replace("      - property: file.mtime\n        direction: DESC\n", "      - property: status\n        direction: ASC\n      - property: file.name\n        direction: DESC\n"));
    expect(setSort(EXAMPLE, 0, [])).toBe(EXAMPLE.replace("    sort:\n      - property: file.mtime\n        direction: DESC\n", ""));
  });

  it("adds a view, to a base with views and to an empty file", () => {
    const out = addView(EXAMPLE, "Second");
    expect(out).toBe(`${EXAMPLE}  - type: table\n    name: Second\n`);
    expect(base(out).views.map((v) => v.name)).toEqual(["Reading", "Second"]);
    expect(base(addView("", "First")).views).toMatchObject([{ type: "table", name: "First" }]);
  });

  it("adds and removes a filter row in the view's and list", () => {
    const added = addFilterRow(EXAMPLE, 0, { prop: "year", op: ">=", value: "2020" });
    expect(added).toContain("'year >= 2020'");
    expect(filterRows(base(added).views[0]).map((r) => r.source)).toEqual(['status == "reading"', "year >= 2020"]);
    const removed = removeFilterRow(added, 0, 0);
    expect(filterRows(base(removed).views[0]).map((r) => r.source)).toEqual(["year >= 2020"]);
    expect(added).toBe(EXAMPLE.replace(`'status == "reading"']`, `'status == "reading"', 'year >= 2020']`));
    expect(removed).toBe(EXAMPLE.replace(`'status == "reading"']`, "'year >= 2020']"));
  });

  it("makes the filter when a view has none, turns a lone string into a list, and drops an emptied filter", () => {
    const one = addFilterRow(PLAIN, 0, { prop: "status", op: "==", value: "open" });
    expect(base(one).views[0].filters).toMatchObject({ kind: "and", items: [{ source: 'status == "open"' }] });
    expect(removeFilterRow(one, 0, 0)).toBe(PLAIN);
    const lone = "views:\n  - type: table\n    name: V\n    filters: 'a == 1'\n";
    expect(filterRows(base(addFilterRow(lone, 0, { prop: "b", op: "<", value: "x y" })).views[0]).map((r) => r.source)).toEqual(["a == 1", 'b < "x y"']);
    expect(() => addFilterRow("views:\n  - type: table\n    name: V\n    filters:\n      or: ['a == 1']\n", 0, { prop: "b", op: "==", value: "1" })).toThrow(/Source/);
  });

  it("writes a date for the modified time and keeps a CRLF file in CRLF", () => {
    const out = addFilterRow(PLAIN.replace(/\n/g, "\r\n"), 0, { prop: "file.mtime", op: ">", value: "2024-05-06" });
    expect(out).toContain('date("2024-05-06")');
    expect(out.replace(/\r\n/g, "")).not.toContain("\n");
  });

  it("refuses to edit text that is not YAML", () => {
    expect(() => renameView("views: [", 0, "x")).toThrow(/not valid YAML/);
  });
});
