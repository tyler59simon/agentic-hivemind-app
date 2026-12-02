// @vitest-environment jsdom
// MD-1 stage E: formulas and saved views in the Live table.
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));

import type { RichContext } from "./context";
import { livePreview } from "../livePreview";
import { richEditing, richLanguage, richPreview } from "./index";

Range.prototype.getClientRects = function () { return [] as unknown as DOMRectList; };
Range.prototype.getBoundingClientRect = function () { return new DOMRect(); };

const fail = vi.fn();
const ctx = (): RichContext => ({ pictureUrl: () => null, readEmbed: async () => null, renderEmbed: () => () => {}, openPage: vi.fn(), openHref: vi.fn(), fail });

let views: EditorView[] = [];
afterEach(() => { views.forEach((v) => v.destroy()); views = []; document.body.innerHTML = ""; fail.mockClear(); });

function editor(doc: string) {
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({ parent, state: EditorState.create({ doc, selection: { anchor: doc.length }, extensions: [richLanguage(), ...richEditing(ctx()), livePreview, richPreview] }) });
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  view.dispatch({ effects: [] });
  views.push(view);
  return view;
}

const input = (view: EditorView, row: number, col: number) => view.dom.querySelector<HTMLInputElement>(`input[data-row="${row}"][data-col="${col}"]`)!;
const TABLE = "| Item | Amount | Status |\n| --- | --- | --- |\n| a | 10 | open |\n| b | 5 | done |\n| c | 7 | open |\n| Total | =SUM(B2:B4) | |";
const tail = "\n\nend";

describe("formulas in the Live table", () => {
  it("shows the result when drawn and the formula while the cell is edited", () => {
    const view = editor(TABLE + tail);
    const cell = input(view, 3, 1);
    expect(cell.value).toBe("22");
    expect(cell.title).toBe("=SUM(B2:B4)");
    cell.focus();
    expect(cell.value).toBe("=SUM(B2:B4)");
    cell.blur();
    expect(cell.value).toBe("22");
    // The stored text is the formula.
    expect(view.state.doc.toString()).toContain("=SUM(B2:B4)");
  });

  it("works the result out again when another cell changes, and writes the typed text", () => {
    const view = editor(TABLE + tail);
    const a = input(view, 0, 1);
    a.value = "20";
    a.dispatchEvent(new Event("input"));
    expect(input(view, 3, 1).value).toBe("32");
    expect(view.state.doc.toString()).toContain("| 20 ");
  });

  it("types a formula as text and shows its result after the cell is left", () => {
    const view = editor(TABLE + tail);
    const cell = input(view, 3, 2);
    cell.focus();
    cell.value = "=B2*2";
    cell.dispatchEvent(new Event("input"));
    expect(view.state.doc.toString()).toContain("=B2*2");
    cell.blur();
    expect(input(view, 3, 2).value).toBe("20");
  });

  it("shows an error as the engine's error text with the formula as its tooltip", () => {
    const view = editor("| A |\n| - |\n| =B9 |" + tail);
    const cell = input(view, 0, 0);
    expect(cell.value).toBe("#REF!");
    expect(cell.title).toBe("=B9");
  });

  it("shows a cell that starts with = but is not a formula as text, and \\= as a literal =", () => {
    const view = editor("| A | B |\n| - | - |\n| =hello | \\=SUM(A1) |" + tail);
    expect(input(view, 0, 0).value).toBe("=hello");
    expect(input(view, 0, 0).title).toBe("");
    expect(input(view, 0, 1).value).toBe("=SUM(A1)");
    input(view, 0, 1).focus();
    expect(input(view, 0, 1).value).toBe("\\=SUM(A1)");
  });
});

describe("saved views in the Live table", () => {
  const page = `---\ntable-views:\n  costs:\n    - name: Open by amount\n      sort: [{ column: Amount, dir: desc }]\n      filter: [{ column: Status, op: equals, value: open }]\n---\n\n${TABLE}\n\n^costs\n\nend`;
  const pick = (view: EditorView, name: string) => {
    const select = view.dom.querySelector<HTMLSelectElement>("select.cm-rich-table-views")!;
    select.value = name;
    select.dispatchEvent(new Event("change"));
  };
  const rows = (view: EditorView) => [...view.dom.querySelectorAll(".cm-rich-table-view tbody tr")].map((tr) => [...tr.children].map((c) => c.textContent));

  it("has a picker with All rows and each view, and draws the stored rows until one is chosen", () => {
    const view = editor(page);
    const select = view.dom.querySelector<HTMLSelectElement>("select.cm-rich-table-views")!;
    expect([...select.options].map((o) => o.textContent)).toEqual(["All rows", "Open by amount"]);
    expect(view.dom.querySelectorAll("input[data-row]").length).toBeGreaterThan(0);
  });

  it("draws a sorted and filtered read-only copy when a view is chosen, and never changes the stored text", () => {
    const view = editor(page);
    const before = view.state.doc.toString();
    pick(view, "Open by amount");
    expect(rows(view)).toEqual([["a", "10", "open"], ["c", "7", "open"]]);
    expect(view.dom.querySelector("input[data-row]")).toBeNull();
    expect(view.state.doc.toString()).toBe(before);
    pick(view, "All rows");
    expect(input(view, 0, 0).value).toBe("a");
  });

  it("computes formulas over the stored rows, not the view's rows", () => {
    const view = editor(page.replace("| Total | =SUM(B2:B4) | |", "| Total | =SUM(B2:B4) | open |"));
    pick(view, "Open by amount");
    // The total is still the sum of all three stored rows, and the filtered copy shows it as it is.
    expect(rows(view)[0]).toEqual(["Total", "22", "open"]);
  });

  it("ignores a view that names a missing column or has a bad operator, without throwing", () => {
    const bad = page.replace("column: Amount", "column: Nope").replace("op: equals", "op: like");
    const view = editor(bad);
    expect(view.dom.querySelector("select.cm-rich-table-views")).not.toBeNull();
    pick(view, "Open by amount");
    expect(rows(view)).toHaveLength(4);
  });

  it("has no picker when the table has no block id or the id has no views", () => {
    expect(editor(TABLE + tail).dom.querySelector("select.cm-rich-table-views")).toBeNull();
    expect(editor(page.replace("\n^costs", "\n^other")).dom.querySelector("select.cm-rich-table-views")).toBeNull();
  });

  /** Fill the save form of the table and press Save. */
  function save(view: EditorView, name: string, sort: string, dir: string, filter: string, op: string, value: string) {
    view.dom.querySelector<HTMLButtonElement>(".cm-rich-table-viewbtn")!.click();
    const form = view.dom.querySelector<HTMLElement>(".cm-rich-table-form")!;
    const [nameBox, valueBox] = form.querySelectorAll<HTMLInputElement>("input");
    const [sortCol, direction, filterCol, operator] = form.querySelectorAll<HTMLSelectElement>("select");
    nameBox.value = name;
    sortCol.value = sort; direction.value = dir; filterCol.value = filter; operator.value = op;
    valueBox.value = value;
    [...form.querySelectorAll("button")].find((b) => b.textContent === "Save view")!.click();
  }

  it("saves a view into the front matter, adds a ^id after a table that has none, and shows the new view", () => {
    const view = editor(TABLE + "\n\nend");
    save(view, "Open", "Amount", "desc", "Status", "equals", "open");
    const text = view.state.doc.toString();
    expect(text).toBe(`---\ntable-views:\n  item:\n    - name: Open\n      sort:\n        - { column: Amount, dir: desc }\n      filter:\n        - { column: Status, op: equals, value: open }\n---\n${TABLE}\n\n^item\n\nend`);
    // The table now has its views: the new one is chosen and drawn.
    expect([...view.dom.querySelector<HTMLSelectElement>("select.cm-rich-table-views")!.options].map((o) => o.textContent)).toEqual(["All rows", "Open"]);
    expect(rows(view)).toEqual([["a", "10", "open"], ["c", "7", "open"]]);
  });

  it("keeps an existing id and the page's other front matter, and adds a second view", () => {
    const view = editor(page.replace("---\ntable-views", "---\ntitle: Costs\ntable-views"));
    save(view, "Done", "", "asc", "Status", "equals", "done");
    const text = view.state.doc.toString();
    expect(text).toContain("title: Costs\n");
    expect(text.match(/\^costs/g)).toHaveLength(1);
    expect(text).toContain("- name: Open by amount");
    expect(text).toContain("- name: Done");
    expect(text.indexOf(TABLE)).toBeGreaterThan(0);
  });

  it("makes a new id unique on the page", () => {
    const view = editor(`^item\n\n${TABLE}\n\nend`);
    save(view, "All", "Item", "asc", "", "contains", "");
    expect(view.state.doc.toString()).toContain("\n^item-2\n");
  });

  it("deletes the chosen view, and the table-views key when it was the last", () => {
    const view = editor(page);
    pick(view, "Open by amount");
    view.dom.querySelector<HTMLButtonElement>(".cm-rich-table-viewbtn")!.click();
    [...view.dom.querySelectorAll("button")].find((b) => b.textContent === "Delete view")!.click();
    const text = view.state.doc.toString();
    expect(text).not.toContain("table-views");
    expect(text).toContain("^costs");
    expect(view.dom.querySelector("select.cm-rich-table-views")).toBeNull();
  });

  it("does not save when the front matter is not valid YAML, and says so", () => {
    const view = editor(`---\ntable-views: [\n---\n\n${TABLE}\n\nend`);
    const before = view.state.doc.toString();
    save(view, "Open", "Amount", "desc", "", "contains", "");
    expect(view.state.doc.toString()).toBe(before);
    expect(fail).toHaveBeenCalled();
  });
});

describe("front matter in Live (review of d94ec97)", () => {
  const front = "---\ntable-views:\n  costs:\n    - name: Open\n      sort: [{ column: Amount, dir: desc }]\n---\n";
  it("is not drawn as Markdown: no heading, no link, and the heading after it still draws", () => {
    const view = editor(`${front}\n# Title\n\n${TABLE}\n\nend`);
    const lines = [...view.dom.querySelectorAll(".cm-line")].slice(0, 6);
    expect(lines.every((l) => !l.className.includes("cm-h") && l.classList.contains("cm-rich-front"))).toBe(true);
    expect(lines.some((l) => l.querySelector("a, .cm-link, .cm-rich-link"))).toBe(false);
    expect(lines.map((l) => l.textContent).join("\n")).toContain("[{ column: Amount, dir: desc }]");
    expect(view.dom.querySelector(".cm-h1")?.textContent).toBe("Title");
  });
  it("needs a closing line", () => {
    const view = editor("---\nnot front matter\n\n# Title\n\nend");
    expect(view.dom.querySelector(".cm-rich-front")).toBeNull();
  });
});

describe("saved views, review of d94ec97", () => {
  const page = (id: string) => `---\ntable-views:\n  costs:\n    - name: Open\n      filter: [{ column: Status, op: equals, value: open }]\n---\n\n${TABLE}\n\n^${id}\n\nend`;
  it("treats an id such as constructor as having no views", () => {
    expect(() => editor(page("constructor"))).not.toThrow();
    expect(() => editor(`${TABLE}\n\n^constructor\n\nend`)).not.toThrow();
    expect(editor(page("constructor")).dom.querySelector("select.cm-rich-table-views")).toBeNull();
  });
  it("accepts an id that is followed directly by a heading", () => {
    const view = editor(page("costs").replace("^costs\n\nend", "^costs\n# Next\n\nend"));
    expect(view.dom.querySelector("select.cm-rich-table-views")).not.toBeNull();
  });
  it("redraws the table when a line typed after the id joins it to a longer paragraph", () => {
    const view = editor(page("costs"));
    expect(view.dom.querySelector("select.cm-rich-table-views")).not.toBeNull();
    const at = view.state.doc.toString().indexOf("\n\nend") + 1;
    view.dispatch({ changes: { from: at, insert: "x" } });
    expect(view.state.doc.toString()).toContain("^costs\nx\nend");
    expect(view.dom.querySelector("select.cm-rich-table-views")).toBeNull();
  });
  it("gives All rows a value no view name matches, so a view named All rows is its own option", () => {
    const view = editor(page("costs").replace("name: Open", "name: All rows"));
    const options = [...view.dom.querySelectorAll<HTMLOptionElement>("select.cm-rich-table-views option")];
    expect(options.map((o) => o.value)).toEqual(["", "All rows"]);
  });
  it("offers the header names the grid has now, not the ones it was drawn with", () => {
    const view = editor(TABLE + tail);
    const header = input(view, -1, 1);
    header.value = "Cost";
    header.dispatchEvent(new Event("input"));
    view.dom.querySelector<HTMLButtonElement>(".cm-rich-table-viewbtn")!.click();
    const sort = view.dom.querySelector<HTMLSelectElement>(".cm-rich-table-form select")!;
    expect([...sort.options].map((o) => o.value)).toContain("Cost");
    expect([...sort.options].map((o) => o.value)).not.toContain("Amount");
  });
});
