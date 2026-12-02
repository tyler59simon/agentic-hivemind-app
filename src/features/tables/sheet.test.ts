// MD-1 stage E: Markdown tables as grids, the formulas over them, and the saved views in the front matter.
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { describe, expect, it } from "vitest";
import { parseTable } from "../editor/rich/tables";
import { cellsOfMdast, cellsOfModel, plainText, showCells, type MdTableLike } from "./sheet";
import { idAfter, idsOf, newId, parseViews, readViews, viewRows, viewsOf, writeViews, type View } from "./views";

const grid = (md: string) => cellsOfModel(parseTable(md)!);
const shownText = (md: string) => showCells(grid(md)).map((r) => r.map((c) => c.text));

describe("a Markdown table as a grid", () => {
  it("has the header row first and skips the alignment row", () => {
    expect(grid("| A | B |\n| :-- | --: |\n| 1 | 2 |\n| 3 | 4 |")).toEqual([["A", "B"], ["1", "2"], ["3", "4"]]);
  });
  it("reads an escaped pipe as a pipe", () => {
    expect(grid("| A | B |\n| - | - |\n| a\\|b | c |")).toEqual([["A", "B"], ["a|b", "c"]]);
  });
  it("reads the same grid from the Markdown parser's tree by cell position", () => {
    const md = "| A | B |\n| - | - |\n| a\\|b | =A1*B1*2 |\n";
    const table = fromMarkdown(md, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }).children[0] as unknown as MdTableLike;
    expect(cellsOfMdast(table, md)).toEqual([["A", "B"], ["a|b", "=A1*B1*2"]]);
  });
});

describe("formulas in a table", () => {
  const table = "| Item | Amount |\n| - | - |\n| a | 10 |\n| b | 5 |\n| Total | =SUM(B2:B3) |";
  it("count the header row as row 1: B2 is the first body row", () => {
    expect(shownText(table)[3]).toEqual(["Total", "15"]);
    expect(shownText("| H | B |\n| - | - |\n| 7 | =A2 |")[1]).toEqual(["7", "7"]);
  });
  it("show the formula as the title and keep it in the cell", () => {
    const cell = showCells(grid(table))[3][1];
    expect(cell).toEqual({ text: "15", formula: "=SUM(B2:B3)" });
  });
  it("show the engine's error text, with the formula", () => {
    const cell = showCells(grid("| A |\n| - |\n| =B9 |"))[1][0];
    expect(cell).toEqual({ text: "#REF!", formula: "=B9", error: true });
    expect(showCells(grid("| A |\n| - |\n| =1/0 |"))[1][0].text).toBe("#DIV/0!");
  });
  it("show a cell that starts with = but does not parse as text", () => {
    expect(shownText("| A |\n| - |\n| =hello |")[1]).toEqual(["=hello"]);
    expect(showCells(grid("| A |\n| - |\n| = 5 5 |"))[1][0].formula).toBeUndefined();
  });
  it("show \\= as a literal =", () => {
    expect(shownText("| A |\n| - |\n| \\=SUM(A1) |")[1]).toEqual(["=SUM(A1)"]);
  });
  it("read other formulas by their results", () => {
    expect(shownText("| A | B |\n| - | - |\n| 2 | =A2*3 |\n| =B2+1 | =A3*2 |")[2]).toEqual(["7", "14"]);
  });
});

describe("saved views in the front matter", () => {
  const page = "---\ntitle: Costs\ntable-views:\n  costs:\n    - name: By amount\n      sort: [{ column: Amount, dir: desc }]\n      filter: [{ column: Status, op: equals, value: open }]\n---\n\nbody\n";
  it("are read per table id", () => {
    expect(readViews(page)).toEqual({ costs: [{ name: "By amount", sort: [{ column: "Amount", dir: "desc" }], filter: [{ column: "Status", op: "equals", value: "open" }] }] });
  });
  it("are empty when the page has no front matter, no views, or bad YAML", () => {
    expect(readViews("no front matter")).toEqual({});
    expect(readViews("---\ntitle: x\n---\n")).toEqual({});
    expect(readViews("---\ntable-views: [\n---\n")).toEqual({});
    expect(parseViews("text")).toEqual({});
    expect(parseViews({ costs: "no" })).toEqual({});
  });
  it("leave out what is malformed and keep the rest", () => {
    const views = parseViews({
      costs: [
        { name: "Bad op", filter: [{ column: "A", op: "like", value: "x" }, { column: "B", op: "contains", value: 5 }] },
        { sort: [{ column: "A" }] },
        { name: "Bad dir", sort: [{ column: "A", dir: "up" }, { column: "B" }] },
      ],
    });
    expect(views).toEqual({ costs: [
      { name: "Bad op", sort: [], filter: [{ column: "B", op: "contains", value: "5" }] },
      { name: "Bad dir", sort: [{ column: "B", dir: "asc" }], filter: [] },
    ] });
  });
  it("write over the front matter and leave the other lines as they are", () => {
    const view: View = { name: "Open", sort: [{ column: "Amount", dir: "desc" }], filter: [{ column: "Status", op: "equals", value: "open" }] };
    const out = writeViews("---\ntitle: Costs\ntags: [a, b]\n---\nbody\n", "costs", [view]);
    expect(out).toBe("---\ntitle: Costs\ntags: [a, b]\ntable-views:\n  costs:\n    - name: Open\n      sort:\n        - { column: Amount, dir: desc }\n      filter:\n        - { column: Status, op: equals, value: open }\n---\nbody\n");
    expect(readViews(out).costs).toEqual([view]);
  });
  it("write a block for a page with none, replace one table's views and keep another's, and remove the key when none are left", () => {
    const a: View = { name: "A", sort: [], filter: [] };
    const made = writeViews("text\n", "one", [a]);
    expect(made.startsWith("---\ntable-views:\n  one:\n    - name: A\n---\ntext")).toBe(true);
    const two = writeViews(made, "two", [{ name: "B", sort: [], filter: [] }]);
    expect(Object.keys(readViews(two))).toEqual(["one", "two"]);
    const replaced = writeViews(two, "one", [{ name: "C", sort: [], filter: [] }]);
    expect(readViews(replaced).one[0].name).toBe("C");
    expect(readViews(replaced).two[0].name).toBe("B");
    const gone = writeViews(writeViews(replaced, "one", []), "two", []);
    expect(gone).not.toContain("table-views");
  });
});

describe("a table's block id", () => {
  it("is the next paragraph, after a blank line", () => {
    expect(idAfter(["", "^costs", "", "more"])).toBe("costs");
    expect(idAfter(["", "^costs"])).toBe("costs");
  });
  it("is not an id on the line touching the table, or one with text after it", () => {
    expect(idAfter(["^costs"])).toBeNull();
    expect(idAfter(["", "^costs", "text"])).toBeNull();
    expect(idAfter(["", "text"])).toBeNull();
    expect(idAfter([])).toBeNull();
  });
  it("is a slug of the first header cell, made unique on the page", () => {
    expect(newId("Cost Items!", [])).toBe("cost-items");
    expect(newId("Cost items", ["cost-items", "cost-items-2"])).toBe("cost-items-3");
    expect(newId("", [])).toBe("table");
    expect(idsOf("---\ntable-views:\n  a:\n    - name: x\n---\n\n^b\n")).toEqual(["b", "a"]);
  });
});

describe("a view over a table", () => {
  const table = "| Item | Amount | Status |\n| - | - | - |\n| a | 10 | open |\n| b | 5 | done |\n| c | =B2+B3 | open |\n| d |  | open |";
  const shown = showCells(grid(table));
  const names = (rows: number[]) => rows.map((r) => shown[r][0].text);
  it("sorts by a column, numbers by value, blanks last, and leaves the stored rows alone", () => {
    expect(names(viewRows(shown, { name: "v", sort: [{ column: "Amount", dir: "desc" }], filter: [] }))).toEqual(["c", "a", "b", "d"]);
    expect(names(viewRows(shown, { name: "v", sort: [{ column: "amount", dir: "asc" }], filter: [] }))).toEqual(["b", "a", "c", "d"]);
    expect(grid(table).map((r) => r[0])).toEqual(["Item", "a", "b", "c", "d"]);
  });
  it("filters by the operators of the grid filter", () => {
    expect(names(viewRows(shown, { name: "v", sort: [], filter: [{ column: "Status", op: "equals", value: "open" }] }))).toEqual(["a", "c", "d"]);
    expect(names(viewRows(shown, { name: "v", sort: [], filter: [{ column: "Amount", op: "greater", value: "6" }] }))).toEqual(["a", "c"]);
    expect(names(viewRows(shown, { name: "v", sort: [], filter: [{ column: "Amount", op: "empty", value: "" }] }))).toEqual(["d"]);
  });
  it("skips a sort or filter that names a column the table does not have", () => {
    expect(names(viewRows(shown, { name: "v", sort: [{ column: "Nope", dir: "asc" }], filter: [{ column: "Nope", op: "empty", value: "" }] }))).toEqual(["a", "b", "c", "d"]);
  });
});

describe("review of d94ec97", () => {
  it("R2: an id that is an inherited property name has no views", () => {
    for (const text of ["no front matter", "---\ntable-views:\n  a:\n    - name: x\n---\n"]) {
      expect(viewsOf(readViews(text), "constructor")).toEqual([]);
      expect(viewsOf(readViews(text), "toString")).toEqual([]);
    }
    expect(viewsOf(readViews("---\ntable-views:\n  a:\n    - name: x\n---\n"), "a")).toHaveLength(1);
  });
  it("R4: the Reading grid is as wide as the header row", () => {
    const md = "| A |\n| - |\n| =B2 | 42 |\n";
    const table = fromMarkdown(md, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }).children[0] as unknown as MdTableLike;
    const cells = cellsOfMdast(table, md)!;
    expect(cells).toEqual([["A"], ["=B2"]]);
    expect(showCells(cells)[1][0].text).toBe("#REF!");
  });
  it("R5: a sum over a range skips a cell that is not a formula but starts with =", () => {
    expect(showCells([["A"], ["=hello"], ["4"], ["=SUM(A2:A3)"]])[3][0].text).toBe("4");
  });
  it("R8: a view compares the plain text, without inline Markdown", () => {
    const shown = showCells([["Item", "Status"], ["a", "**open**"], ["b", "[open](x.md)"], ["c", "done"]]);
    expect(viewRows(shown, { name: "v", sort: [], filter: [{ column: "Status", op: "equals", value: "open" }] })).toEqual([1, 2]);
    expect(plainText("*a* `b` ~~c~~ ==d== [[p|e]] a*b")).toBe("a b c d e a*b");
  });
  it("R9: a new id differs from an inline block id elsewhere on the page, without case", () => {
    const ids = idsOf("Budget summary ^Costs\n\n| Costs |\n");
    expect(newId("Costs", ids)).toBe("costs-2");
    expect(newId("costs", ["COSTS"])).toBe("costs-2");
  });
  it("R10: an id may be followed directly by a heading, a fence, a list or a quote", () => {
    for (const next of ["# H", "```", "- a", "1. a", "> q", "---", "| a |"]) expect(idAfter(["", "^costs", next])).toBe("costs");
    expect(idAfter(["", "^costs", "text"])).toBeNull();
  });
});
