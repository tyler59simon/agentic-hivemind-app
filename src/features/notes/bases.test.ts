// DOCOS-1H Stage E: reading a `.base` file, compiling a view to a query, and the edits that keep the rest of the file.
import { describe, expect, it } from "vitest";
import { addFilterRow, addView, columnKey, compileView, evalFilter, filterRows, filterText, groupRows, idOf, keeps, parseBase, parseExpr, removeFilterRow, renameView, setOrder, setSort, sortBase, type Base } from "./bases";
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
    // What cannot be read at all is a reason; what can be read but not run here (tags, links, this, unknown functions) is an
    // expression that names its problems, and a filter on it decides nothing.
    for (const s of ["status ==", 'status =~ "x"', "price *", "(a", "a b"]) expect(parseExpr(s), s).toHaveProperty("reason");
    for (const s of ['file.hasLink("Page")', 'file.tags == "a"', "this.status == 1", "file.name.nope()", 'file.hasTag(x)']) {
      const r = parseExpr(s);
      expect(r, s).toMatchObject({ expr: { k: "x" } });
      expect((r as { expr: { problems: string[] } }).expr.problems.length, s).toBeGreaterThan(0);
    }
    // Everything else of the language is run over the rows.
    for (const s of ["price * 2 > 10", 'name.contains("x")', 'file.name.startsWith("a")', 'status == "a" + "b"', "formula.ppu > 3", "file.size > 10", 'file.mtime > "x"']) {
      expect(parseExpr(s), s).toMatchObject({ expr: { k: "x", problems: [] } });
    }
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
    expect(c.unsupported).toEqual([]);
    expect(c.wider).toBe(false);
  });

  it("sorts in the index when every key is a property of the page", () => {
    const b = base("views:\n  - type: table\n    name: A\n    sort:\n      - property: note.year\n        direction: DESC\n");
    expect(compileView(b, 0, "nb").spec.sort).toEqual([{ prop: "year", dir: "desc" }]);
  });

  it("does not apply an unsupported filter, names it, and says the result can be wider", () => {
    const b = base(`filters:\n  and:\n    - file.hasLink("Home")\n    - 'status == "a"'\nviews:\n  - type: table\n    name: V\n    filters:\n      or:\n        - file.tags.contains("x")\n        - 'status == "b"'\n`);
    const c = compileView(b, 0, "nb");
    expect(c.spec.where).toEqual([{ prop: "status", op: "eq", value: "a" }]);
    expect(c.unsupported).toEqual([
      'Filter not applied: file.hasLink("Home") (file.hasLink() is not read from the index)',
      'Filter not applied: file.tags.contains("x") (file.tags is not read from the index)',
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
    // file.size is a column now; a sort or grouping by a formula the base does not define is still not applied.
    expect(c.unsupported).toEqual(["Sort by formula.x is not applied", "Grouping by formula.y is not applied", "The limit of 5000 rows is capped at 1000"]);
    expect(compileView(base("views:\n  - type: table\n    name: T\n    order: [file.tags, formula.zz]\n"), 0, "nb").unsupported).toEqual([
      "Column file.tags is empty: the index does not have it", "Column formula.zz names a formula that the base does not define"]);
  });

  it("sorts and groups rows", () => {
    const rows = [row("b.md", { s: "x" }, 2), row("a.md", { s: "y" }, 3), row("c.md", {}, 1)];
    expect(sortBase(rows, [{ property: "file.mtime", dir: "desc" }]).map((r) => r.path)).toEqual(["a.md", "b.md", "c.md"]);
    expect(sortBase(rows, [{ property: "file.name", dir: "asc" }]).map((r) => r.path)).toEqual(["a.md", "b.md", "c.md"]);
    expect(groupRows(rows, { property: "s", dir: "desc" }).map((g) => [g.name, g.rows.map((r) => r.path)])).toEqual([["y", ["a.md"]], ["x", ["b.md"]], ["", ["c.md"]]]);
  });
});

describe("typed properties (Stage G)", () => {
  it("compares a property by its type: text stays text, a number is a number, a checkbox and a date by value", () => {
    // The filter the webview evaluates: parse the expression directly.
    const e = (src: string) => { const r = parseExpr(src); if (!("expr" in r)) throw new Error(r.reason); return { kind: "leaf" as const, source: src, expr: r.expr }; };
    const rows = [row("a.md", { rating: "10" }), row("b.md", { rating: "9" })];
    expect(rows.map((r) => keeps(e("rating > 9"), r))).toEqual([true, false]);
    expect(rows.map((r) => keeps(e("rating < 9"), r))).toEqual([false, false]);
    expect(rows.map((r) => keeps(e("rating < 9"), r, { rating: "text" }))).toEqual([true, false]);
    expect(keeps(e('code == "1"'), row("c.md", { code: "001" }))).toBe(true);
    expect(keeps(e('code == "1"'), row("c.md", { code: "001" }), { code: "text" })).toBe(false);
    expect(keeps(e('done == "true"'), row("c.md", { done: "TRUE" }), { done: "checkbox" })).toBe(true);
    expect(keeps(e('when < date("2026-12-02")'), row("c.md", { when: "2026-12-01T23:00" }), { when: "datetime" })).toBe(true);
  });

  it("sorts rows by the type of the property: 10 after 9 as a number, before it as text", () => {
    const rows = [row("a.md", { rating: "10" }), row("b.md", { rating: "9" }), row("c.md", { rating: "2" })];
    const sort = [{ property: "rating", dir: "asc" as const }];
    expect(sortBase(rows, sort, { rating: "number" }).map((r) => r.path)).toEqual(["c.md", "b.md", "a.md"]);
    expect(sortBase(rows, sort, { rating: "text" }).map((r) => r.path)).toEqual(["a.md", "c.md", "b.md"]);
    const days = [row("x.md", { d: "2026-12-01T10:00" }), row("y.md", { d: "2026-12-01" }), row("z.md", { d: "2026-11-30" })];
    expect(sortBase(days, [{ property: "d", dir: "desc" }], { d: "datetime" }).map((r) => r.path)).toEqual(["x.md", "y.md", "z.md"]);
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

const view = (extra: string) => `views:\n  - type: table\n    name: V\n${extra}`;

describe("edits that must stay valid (E01, E02, E14)", () => {
  it("quotes a column for the flow list it goes into", () => {
    const out = setOrder(PLAIN, 0, ["note.a[b]", "x, y", "status"]);
    expect(base(out).views[0].order).toEqual(["note.a[b]", "x, y", "status"]);
    expect(out).toContain('order: ["note.a[b]", "x, y", status]');
  });

  it("re-indents a folded filter into the list instead of leaving it under a deeper item", () => {
    const folded = view("    filters: >\n      a == 1\n");
    const out = addFilterRow(folded, 0, { prop: "b", op: "<", value: "2" });
    expect(filterRows(base(out).views[0]).map((r) => r.source)).toEqual(["a == 1", "b < 2"]);
  });

  it("refuses to touch an anchored or aliased node, and leaves the text alone", () => {
    const anchored = view("    order: &cols [a, b]\n    sort: *cols\n");
    expect(() => setOrder(anchored, 0, ["c"])).toThrow(/anchor/);
    const view2 = "views:\n  - &v\n    type: table\n    name: V\n  - *v\n";
    expect(() => renameView(view2, 0, "X")).toThrow(/anchor/);
    expect(() => renameView(view2, 1, "X")).toThrow(/not a map/);
    const list = view("    filters:\n      and: &f ['a == 1']\n");
    expect(() => addFilterRow(list, 0, { prop: "b", op: "==", value: "1" })).toThrow(/anchor/);
  });

  it("refuses a sort with fields it does not keep, comments it would lose, and explicit keys", () => {
    expect(() => setSort(view("    sort:\n      - property: a\n        direction: ASC\n        extra: 1\n"), 0, [{ property: "b", dir: "asc" }])).toThrow(/fields the controls do not keep/);
    expect(() => setOrder(view("    order: # which columns\n      - a\n      - b\n"), 0, ["c"])).toThrow(/comments/);
    expect(() => setOrder(view("    order:\n      - a # first\n      - b\n"), 0, ["c"])).toThrow(/comments/);
    expect(() => addFilterRow(view("    filters: 'a == 1' # keep\n"), 0, { prop: "b", op: "==", value: "1" })).toThrow(/comments/);
    expect(() => renameView("views:\n  - type: table\n    ? name\n    : V\n", 0, "X")).toThrow(/explicit keys/);
  });

  it("still edits a column list that has a trailing comment after it", () => {
    expect(() => setOrder(EXAMPLE, 0, ["a"])).not.toThrow();
  });

  it("renames and adds views written in braces, and refuses what braces cannot hold", () => {
    const flow = "views: [{type: table, name: Table}]\n";
    expect(renameView(flow, 0, "Main")).toBe("views: [{type: table, name: Main}]\n");
    expect(base(addView(flow, "Two")).views.map((v) => v.name)).toEqual(["Table", "Two"]);
    expect(setOrder(flow, 0, ["a"])).toBe("views: [{type: table, name: Table, order: [a]}]\n");
    expect(() => setSort(flow, 0, [{ property: "a", dir: "asc" }])).toThrow(/Source/);
  });

  it("refuses a list whose dash is alone on its line, naming the reason", () => {
    expect(() => addView("views:\n  -\n    type: table\n    name: A\n", "B")).toThrow(/dash on a line of its own/);
  });
});

describe("reading what cannot be converted (E03)", () => {
  it("returns a parse error for an alias with no anchor and for a filter that refers to itself", () => {
    expect(parseBase("views:\n  - type: table\n    name: V\n    order: *missing\n")).toMatchObject({ ok: false });
    expect(parseBase("filters: &loop\n  and: [*loop]\nviews: []\n")).toMatchObject({ ok: false });
    expect(parseBase("filters: &x {a: *x}\nviews: []\n")).toMatchObject({ ok: true });
  });
});

describe("property names (E06, E09)", () => {
  it("reads a property named title, path or notebook as frontmatter, not as the query's own key", () => {
    const b = base(view("    order: [note.title, path]\n    filters: 'note.title == \"x\"'\n    sort:\n      - property: title\n"));
    const c = compileView(b, 0, "nb");
    expect(c.spec.where).toEqual([]);
    expect(c.spec.sort).toEqual([]);
    expect(c.spec.columns).toEqual(['note["title"]', 'note["path"]']);
    expect(columnKey(c.columns[0])).toBe('note["title"]');
    const r = (title: string, fm?: string) => ({ ...row("a.md", fm ? { title: fm } : {}), title });
    expect(keeps(c.clientFilter, r("Page title", "x"))).toBe(true);
    expect(keeps(c.clientFilter, r("x", "y"))).toBe(false);
    expect(keeps(c.clientFilter, r("x"))).toBe(false);
  });

  it("parses bracket names and writes them for names that are not plain words", () => {
    expect(parseExpr('note["project name"] == "a"')).toEqual({ expr: { k: "cmp", prop: 'note["project name"]', op: "==", lit: { t: "str", v: "a" } } });
    expect(parseExpr("note['x.y'] > 3")).toMatchObject({ expr: { prop: "note['x.y']", op: ">" } });
    const c = compileView(base(view("    filters: 'note[\"project name\"] != \"done\"'\n")), 0, "nb");
    expect(c.spec.where).toEqual([{ prop: "project name", op: "ne", value: "done" }]);
    expect(idOf("project name")).toBe('note["project name"]');
    expect(idOf("file.name")).toBe("file.name");
    expect(idOf("status")).toBe("status");
    expect(filterText("project name", "==", "x")).toBe('note["project name"] == "x"');
    const out = addFilterRow(PLAIN, 0, { prop: "project name", op: "==", value: "x" });
    expect(base(out).views[0].filters).toMatchObject({ items: [{ source: 'note["project name"] == "x"' }] });
    expect(base(setOrder(PLAIN, 0, [idOf("a b")])).views[0].order).toEqual(['note["a b"]']);
  });
});

describe("compiling details (E08, E11, E16, E18)", () => {
  it("does not make a client filter of a test that can never be false, so the native sort and limit stay", () => {
    const b = base(view("    filters:\n      or:\n        - file.tags.contains(\"x\")\n        - 'status == \"b\"'\n    sort:\n      - property: status\n"));
    const c = compileView(b, 0, "nb");
    expect(c.clientFilter).toBeNull();
    expect(c.spec.sort).toEqual([{ prop: "status", dir: "asc" }]);
    expect(c.wider).toBe(true);
  });

  it("takes fallback columns from the filters and sort, with display names", () => {
    const b = base("filters: 'status == \"a\"'\nproperties:\n  status:\n    displayName: Status\nviews:\n  - type: table\n    name: V\n    filters: 'file.ext == \"md\"'\n    sort:\n      - property: owner\n");
    const c = compileView(b, 0, "nb");
    expect(c.columns.map((x) => [x.id, x.label])).toEqual([["status", "Status"], ["file.ext", "file.ext"], ["owner", "owner"]]);
    expect(c.spec.columns).toEqual(["status", "file.ext", "owner"]);
  });

  it("matches a folder as the index does: ASCII letters in any case, other letters exactly", () => {
    const f = compileView(base(view("    filters:\n      or:\n        - file.inFolder(\"Projects\")\n        - file.inFolder(\"Ärger\")\n")), 0, "nb").clientFilter!;
    expect(keeps(f, row("projects/a.md"))).toBe(true);
    expect(keeps(f, row("PROJECTS/x/a.md"))).toBe(true);
    expect(keeps(f, row("ärger/a.md"))).toBe(false);
    expect(keeps(f, row("Ärger/a.md"))).toBe(true);
  });

  it("rejects a day that is not on the calendar and reads years below 100 as written", () => {
    // A day that is not on the calendar is an error in the expression, so no page passes it (the fast form is only for real days).
    const bad = (parseExpr('file.mtime > date("2024-02-30")') as { expr: { k: string } }).expr;
    expect(bad.k).toBe("x");
    expect(evalFilter({ kind: "leaf", source: "", expr: bad as never }, row("a.md", {}, 1))).toBe(false);
    expect(parseExpr('file.mtime > date("2024-02-29")')).toMatchObject({ expr: { k: "cmp" } });
    expect(parseExpr('file.mtime > date("2023-02-29")')).toMatchObject({ expr: { k: "x" } });
    const f = compileView(base(view("    filters: 'file.mtime >= date(\"0050-06-01\")'\n")), 0, "nb").clientFilter!;
    const old = new Date(2000, 0, 1); old.setFullYear(50, 5, 2);
    const older = new Date(2000, 0, 1); older.setFullYear(50, 4, 30);
    expect(keeps(f, row("a.md", {}, old.getTime()))).toBe(true);
    expect(keeps(f, row("a.md", {}, older.getTime()))).toBe(false);
    expect(() => filterText("file.mtime", ">", "2024-02-30")).toThrow(/calendar/);
  });
});

describe("grouping (E15)", () => {
  it("keeps a list apart from a text with commas, a missing value apart from an empty list, and heads each group by its display", () => {
    const rows = [row("a.md", { t: ["x", "y"] }), row("b.md", { t: "x, y" }), row("c.md", {}), row("d.md", { t: [] }), row("e.md", { t: ["x", "y"] })];
    const groups = groupRows(rows, { property: "t", dir: "asc" });
    expect(groups.map((g) => [g.name, g.rows.map((r) => r.path)])).toEqual([["x, y", ["a.md", "e.md"]], ["x, y", ["b.md"]], ["", ["c.md", "d.md"]]]);
    expect(new Set(groups.map((g) => g.key)).size).toBe(3);
  });

  it("groups modified times by their exact value", () => {
    const groups = groupRows([row("a.md", {}, 60_000), row("b.md", {}, 90_000)], { property: "file.mtime", dir: "asc" });
    expect(groups.map((g) => g.rows.length)).toEqual([1, 1]);
  });
});
