// @vitest-environment jsdom
// MD-1 stage D: a `[!multi-column]` callout of child callouts, parsed, drawn as a grid in Live while the cursor is outside
// it, shown as source while the cursor is in it, and inserted from the slash menu.
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";

const drawPage = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("../../../lib/lm", () => ({ read: vi.fn(async () => null) }));
vi.mock("../../../lib/architecture", () => ({ systemDiagram: vi.fn(async () => null) }));
vi.mock("../../../workspace/store", () => ({ useWorkspace: { getState: () => ({ openNote: vi.fn() }) } }));
vi.mock("../../embeds/pdf", () => ({ drawPage: (...a: unknown[]) => drawPage(...a) }));
vi.mock("../../review/language", () => ({ loadLanguage: vi.fn(async () => null) }));

import { richBlocks } from "./blocks";
import { richContext, richRefresh, type RichContext } from "./context";
import { richEditing, richLanguage, richPreview } from "./index";
import { columnCount, parseColumns } from "./parse";
import { SLASH_ITEMS } from "./slash";

Range.prototype.getClientRects = function () { return [] as unknown as DOMRectList; };
Range.prototype.getBoundingClientRect = function () { return new DOMRect(); };

const col = (type: string, title: string, body: string) => [`> > [!${type}] ${title}`, `> > ${body}`].join("\n");
const layout = (...cols: string[]) => `> [!multi-column]\n>\n${cols.join("\n>\n")}`;
const two = layout(col("note", "Left", "Text in the left column."), col("tip", "Right", "Text in the right column."));

/** The callout's lines the way `blocks.ts` hands them to `parseColumns`: the outer quote mark removed. */
const inner = (text: string) => text.split("\n").map((l) => l.replace(/^ {0,3}> ?/, ""));

describe("parseColumns", () => {
  it("reads 2, 3 and 4 child callouts as columns, with blank lines between them as layout", () => {
    for (const n of [2, 3, 4]) {
      const cols = Array.from({ length: n }, (_, i) => col("note", `C${i}`, `body ${i}`));
      const parsed = parseColumns(inner(layout(...cols)));
      expect(parsed?.columns.length).toBe(n);
      expect(parsed?.columns.map((c) => c.lines[0])).toEqual(Array.from({ length: n }, (_, i) => `> [!note] C${i}`));
      expect(columnCount(n)).toBe(n);
    }
  });

  it("keeps 5 child callouts as 5 columns of a grid that is 4 wide, the fifth on a new row", () => {
    const cols = Array.from({ length: 5 }, (_, i) => col("note", `C${i}`, "x"));
    expect(parseColumns(inner(layout(...cols)))?.columns.length).toBe(5);
    expect(columnCount(5)).toBe(4);
  });

  it("works without blank lines around a column and with a multi-line column body", () => {
    const text = "> [!multi-column]\n> > [!note] A\n> > one\n> >\n> > two\n>\n>\n> > [!tip] B\n> > three";
    const parsed = parseColumns(inner(text));
    expect(parsed?.columns.map((c) => c.lines)).toEqual([["> [!note] A", "> one", ">", "> two"], ["> [!tip] B", "> three"]]);
    expect(parsed?.columns.map((c) => c.at)).toEqual([1, 7]);
  });

  it("takes the title after the marker as the caption", () => {
    expect(parseColumns(inner(layout(col("note", "A", "x"), col("note", "B", "y"))))?.caption).toBe("");
    expect(parseColumns(inner(`> [!multi-column] Compare\n>\n${col("note", "A", "x")}\n>\n${col("note", "B", "y")}`))?.caption).toBe("Compare");
  });

  it("is an ordinary callout when anything but child callouts is directly inside, or when there are fewer than two", () => {
    const a = col("note", "A", "x"), b = col("tip", "B", "y");
    for (const bad of [
      `> [!multi-column]\n> some text\n>\n${a}\n>\n${b}`,
      `> [!multi-column]\n>\n${a}\n>\n> trailing text\n>\n${b}`,
      `> [!multi-column]\n>\n${a}\n>\n> - a list\n>\n${b}`,
      `> [!multi-column]\n>\n${a}\n>\n> | a | b |\n> |---|---|\n> | 1 | 2 |\n>\n${b}`,
      `> [!multi-column]\n>\n${a}\n>\n> > a plain quote\n>\n${b}`,
      `> [!multi-column]\n>\n${a}`,
      "> [!multi-column]",
    ]) expect(parseColumns(inner(bad)), bad).toBeNull();
    expect(parseColumns(["[!note] Title", "body"])).toBeNull();
  });
});

function ctx(): RichContext {
  const url = (p: string) => `http://hmfile.localhost/g/${p}`;
  return {
    pictureUrl: (src) => url(src), readEmbed: async () => null, renderEmbed: () => () => {}, openPage: vi.fn(), openHref: vi.fn(), fail: vi.fn(),
    folder: "",
    notebook: { id: "nb1", files: ["x.pdf"], url, create: vi.fn(), save: vi.fn(), trash: vi.fn(), read: vi.fn(async () => { throw new Error("no file"); }) as never },
  };
}

function stateOf(doc: string, cursor = doc.length) {
  const state = EditorState.create({ doc, selection: { anchor: cursor }, extensions: [richLanguage(), richContext.of(ctx()), richBlocks] });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return state.update({ effects: richRefresh.of(null) }).state;
}

/** The layout widgets drawn. */
const widgets = (state: EditorState) => {
  const out: string[] = [];
  state.field(richBlocks).deco.between(0, state.doc.length, (from, to, d) => {
    const w = d.spec.widget;
    if (w?.inner?.constructor.name === "ColumnsWidget") out.push(`${w.inner ? `${w.constructor.name}(${w.inner.constructor.name})` : w.constructor.name}@${from}-${to}`);
  });
  return out;
};
const classes = (state: EditorState) => {
  const out: string[] = [];
  state.field(richBlocks).deco.between(0, state.doc.length, (_f, _t, d) => { if (d.spec.class) out.push(d.spec.class); });
  return out;
};

let views: EditorView[] = [];
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
afterEach(() => { views.forEach((v) => v.destroy()); views = []; document.body.innerHTML = ""; });
function editor(doc: string, cursor = 0) {
  if (cursor < 0) cursor = doc.length;
  if (cursor < 0) cursor = doc.length;
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({ parent, state: EditorState.create({ doc, selection: { anchor: cursor }, extensions: [richLanguage(), ...richEditing(ctx()), richPreview] }) });
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  view.dispatch({ effects: [] });
  views.push(view);
  return view;
}

describe("multi-column in Live", () => {
  const doc = `Intro\n\n${two}\n\nEnd`;
  const from = 7, to = 7 + two.length;

  it("draws one widget over the whole callout while the cursor is outside it", () => {
    expect(widgets(stateOf(doc, 0))).toEqual([`NestedWidget(ColumnsWidget)@${from}-${to}`]);
    expect(widgets(stateOf(doc))).toEqual([`NestedWidget(ColumnsWidget)@${from}-${to}`]);
    // Right before and after it, on the neighbouring lines.
    expect(widgets(stateOf(doc, 5))).toHaveLength(1);
  });

  it("shows the source, as ordinary nested callouts, when the cursor is in any line of it", () => {
    for (const at of [from, from + 3, from + two.indexOf("Left") + 2, to]) {
      const state = stateOf(doc, at);
      expect(widgets(state), `cursor at ${at}`).toEqual([]);
      expect(classes(state).some((c) => c.startsWith("cm-callout-nest"))).toBe(true);
    }
  });

  it("draws a layout inside a list item", () => {
    const item = `- ${two.split("\n").join("\n  ")}`;
    expect(widgets(stateOf(`${item}\n\nEnd`))).toHaveLength(1);
    expect(widgets(stateOf(`${item}\n\nEnd`, 4))).toEqual([]);
  });

  it("draws an ordinary callout when it is not a layout", () => {
    const mixed = `> [!multi-column]\n> plain text\n>\n${col("note", "A", "x")}\n>\n${col("tip", "B", "y")}`;
    const state = stateOf(`${mixed}\n\nEnd`);
    expect(widgets(state)).toEqual([]);
    expect(classes(state)[0]).toBe("cm-callout cm-callout-note cm-callout-first");
  });

  it("draws the grid: a column per child callout, a caption, and the callout's own title and colour in each column", async () => {
    const view = editor(`> [!multi-column] Compare\n>\n${col("note", "Left", "a")}\n>\n${col("warning", "Right", "b")}\n>\n${col("tip", "Third", "c")}\n\nEnd`, -1);
    await settle();
    const grid = view.dom.querySelector<HTMLElement>(".cm-columns-grid")!;
    expect(grid.dataset.columns).toBe("3");
    expect(view.dom.querySelector(".cm-columns-caption")!.textContent).toBe("Compare");
    const cols = [...grid.querySelectorAll<HTMLElement>(".cm-columns-col")];
    expect(cols).toHaveLength(3);
    expect(cols.map((c) => c.querySelector(".cm-callout-text")!.textContent)).toEqual(["Left", "Right", "Third"]);
    expect(cols[1].querySelector(".cm-callout-warning")).not.toBeNull();
    expect(cols[2].querySelector(".cm-callout-tip")).not.toBeNull();
    // The marks of the outer callout and the `[!multi-column]` line are not drawn anywhere.
    expect(view.dom.textContent).not.toContain("multi-column");
  });

  it("draws a table and a PDF page embed inside a column", async () => {
    drawPage.mockReset().mockResolvedValue({ ok: true, pages: 3 });
    const left = ["> > [!note] Data", "> > | a | b |", "> > |---|---|", "> > | 1 | 2 |"].join("\n");
    const right = ["> > [!tip] Page", "> >", "> > ![[x.pdf#page=2]]"].join("\n");
    const view = editor(`${layout(left, right)}\n\nEnd`, -1);
    await settle(60);
    const [a, b] = [...view.dom.querySelectorAll(".cm-columns-col")];
    expect(a.querySelector(".cm-rich-table table")).not.toBeNull();
    expect([...a.querySelectorAll<HTMLInputElement>(".cm-rich-table input")].map((i) => i.value)).toEqual(["a", "b", "1", "2"]);
    expect(b.querySelector(".cm-rich-mdembed .hm-pdf")).not.toBeNull();
  });

  it("puts the cursor in the clicked column's source", async () => {
    const text = `${two}\n\nEnd`;
    const view = editor(text, -1);
    await settle();
    const second = view.dom.querySelectorAll<HTMLElement>(".cm-columns-col")[1];
    second.querySelector(".cm-line")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    const head = view.state.selection.main.head;
    expect(view.state.doc.lineAt(head).text).toBe("> > [!tip] Right");
    expect(view.dom.querySelector(".cm-columns")).toBeNull();
    // A click on a column's fold button is the button's own.
    const folded = editor(`${layout(col("note", "A", "x").replace("[!note]", "[!note]-"), col("tip", "B", "y"))}\n\nEnd`, -1);
    await settle();
    const button = folded.dom.querySelector<HTMLElement>(".cm-columns-col .cm-callout-fold")!;
    expect(button).not.toBeNull();
    button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    expect(folded.dom.querySelector(".cm-columns")).not.toBeNull();
  });
});

describe("links in a drawn column", () => {
  const ctrl = { bubbles: true, cancelable: true, ctrlKey: true, metaKey: true };

  it("follows a Markdown link and a wiki link on Ctrl+click and leaves the layout drawn", async () => {
    const c = ctx();
    const doc = layout(col("note", "A", "See [the site](https://example.com/a) and [[Plan]]."), col("tip", "B", "y")) + "\n\nEnd";
    const parent = document.createElement("div");
    document.body.append(parent);
    const view = new EditorView({ parent, state: EditorState.create({ doc, selection: { anchor: doc.length }, extensions: [richLanguage(), ...richEditing(c), richPreview] }) });
    ensureSyntaxTree(view.state, view.state.doc.length, 5000);
    view.dispatch({ effects: [] });
    views.push(view);
    await settle();
    const web = view.dom.querySelector<HTMLElement>(".cm-columns-col [data-href]")!;
    web.dispatchEvent(new MouseEvent("mousedown", ctrl));
    expect(c.openHref).toHaveBeenCalledWith("https://example.com/a", false);
    const wiki = view.dom.querySelector<HTMLElement>(".cm-columns-col [data-wikilink]")!;
    wiki.dispatchEvent(new MouseEvent("mousedown", ctrl));
    expect(c.openPage).toHaveBeenCalledWith("Plan", false);
    // The click did not open the source: the cursor is where it was and the grid is still there.
    expect(view.state.selection.main.head).toBe(doc.length);
    expect(view.dom.querySelector(".cm-columns")).not.toBeNull();
    // A plain click on a link opens the source, as a click on other text in a column does.
    web.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    expect(view.state.selection.main.head).not.toBe(doc.length);
    expect(view.dom.querySelector(".cm-columns")).toBeNull();
  });
});

describe("the Columns slash entry", () => {
  it("inserts a two-column template with the cursor in the first column's body", () => {
    const item = SLASH_ITEMS.find((i) => i.label === "Columns")!;
    const state = EditorState.create({ doc: "" });
    const next = state.update(item.run!(state)).state;
    const text = next.doc.toString();
    expect(text).toBe("> [!multi-column]\n>\n> > [!note] Left\n> > \n>\n> > [!tip] Right\n> > ");
    expect(parseColumns(inner(text))?.columns).toHaveLength(2);
    const head = next.selection.main.head;
    expect(next.doc.lineAt(head).text).toBe("> > ");
    expect(next.doc.lineAt(head).number).toBe(4);
    expect(head).toBe(next.doc.lineAt(head).to);
  });
});
