// @vitest-environment jsdom
// NS-3A: the rich editor in a real CodeMirror view: the table grid writes the table back, pictures pasted or dropped
// become links where they landed, and drops on the window go to the page, the terminal or a new tab.
import { ensureSyntaxTree } from "@codemirror/language";
import { Compartment, EditorState } from "@codemirror/state";
import { history, historyKeymap, redo, undo } from "@codemirror/commands";
import { EditorView, keymap } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (_cmd: string, _args?: unknown) => undefined as unknown);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (cmd: string, args?: unknown) => invoke(cmd, args) }));

import { registerDropTarget, routeDrop, setTerminalDrops } from "../../notes/drops";
import { attachAt, dropPictures, pastedPictures } from "./attach";
import { editorExtensions, type CodeEditorProps } from "../CodeEditor";
import { richContext, type RichContext } from "./context";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { richEditing, richLanguage, richPreview } from "./index";

// CodeMirror measures text through ranges, which jsdom does not lay out.
Range.prototype.getClientRects = function () { return [] as unknown as DOMRectList; };
Range.prototype.getBoundingClientRect = function () { return new DOMRect(); };

function ctx(over: Partial<RichContext> = {}): RichContext {
  return {
    pictureUrl: () => null, readEmbed: async () => null, renderEmbed: () => () => {}, openPage: vi.fn(), openHref: vi.fn(), fail: vi.fn(),
    ...over,
  };
}

let views: EditorView[] = [];
afterEach(() => { views.forEach((v) => v.destroy()); views = []; document.body.innerHTML = ""; invoke.mockClear(); });

function editor(doc: string, rich: RichContext, cursor = doc.length) {
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({ parent, state: EditorState.create({ doc, selection: { anchor: cursor }, extensions: [history(), keymap.of(historyKeymap), richLanguage(), ...richEditing(rich), richPreview] }) });
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  view.dispatch({ effects: [] });
  views.push(view);
  return view;
}

const flush = () => new Promise((r) => setTimeout(r, 0));
/** Ctrl+Z as the user presses it, through the editor's keymaps. */
const ctrlZ = (view: EditorView) => view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "z", keyCode: 90, ctrlKey: true, bubbles: true, cancelable: true }));

/** The page as Reading's parser (GFM) reads it. */
const reading = (text: string) => fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }).children;
const noPositions = (n: unknown) => JSON.stringify(n, (k, v) => (k === "position" ? undefined : v));

describe("a table inside a list item", () => {
  /** Edit the first body cell of the grid in `doc`; returns the page after. */
  function edit(doc: string) {
    const view = editor(doc, ctx());
    const cell = view.dom.querySelector<HTMLInputElement>('input[data-row="0"][data-col="0"]')!;
    cell.value = "edited";
    cell.dispatchEvent(new Event("input"));
    return view.state.doc.toString();
  }

  it("does not take an unindented line after it into the table (it is a paragraph in Reading)", () => {
    const doc = "- | a | b |\n  |---|---|\n  | 1 | 2 |\nOutside | text | keep me\n\nEnd";
    const view = editor(doc, ctx());
    // Not drawn as a grid, so no cell edit can rewrite the line.
    expect(view.dom.querySelector("input")).toBeNull();
    expect(view.state.doc.toString()).toBe(doc);
    // With a blank line between them the table is drawn and the paragraph survives an edit.
    const apart = "- | a | b |\n  |---|---|\n  | 1 | 2 |\n\nOutside | text | keep me";
    expect(edit(apart).endsWith("\n\nOutside | text | keep me")).toBe(true);
  });

  it("keeps the continuation indent after a marker and a tab, and under a bare marker", () => {
    const tabbed = edit("-\t| a | b |\n\t|---|---|\n\t| 1 | 2 |\n\nEnd");
    expect(tabbed.split("\n").slice(0, 3).every((l, i) => i === 0 || l.startsWith("\t"))).toBe(true);
    expect(noPositions(reading(tabbed)[0])).toContain('"type":"table"');
    const bare = edit("-\n  | a | b |\n  |---|---|\n  | 1 | 2 |\n\nEnd");
    expect(bare.split("\n").slice(1, 4).every((l) => l.startsWith("  |"))).toBe(true);
    expect(noPositions(reading(bare)[0])).toContain('"type":"table"');
  });
});

describe("the table grid", () => {
  it("writes a table inside a quote back with `> ` on every row, and keeps a list item's indent", () => {
    const quote = editor("Intro\n\n> | a | b |\n> |---|---|\n> | 1 | 2 |\n\nEnd", ctx(), 0);
    const cell = quote.dom.querySelector<HTMLInputElement>('input[data-row="0"][data-col="1"]')!;
    expect(cell.value).toBe("2");
    cell.value = "two";
    cell.dispatchEvent(new Event("input"));
    expect(quote.state.doc.toString()).toBe("Intro\n\n> | a   | b   |\n> | --- | --- |\n> | 1   | two |\n\nEnd");
    // A row added with Enter is written with the quote mark too, and the next edit still finds the table.
    cell.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(quote.state.doc.toString()).toBe("Intro\n\n> | a   | b   |\n> | --- | --- |\n> | 1   | two |\n> |     |     |\n\nEnd");
    const again = quote.dom.querySelector<HTMLInputElement>('input[data-row="1"][data-col="0"]')!;
    again.value = "x";
    again.dispatchEvent(new Event("input"));
    expect(quote.state.doc.toString()).toContain("> | x   |     |");

    const item = editor("- | a | b |\n  |---|---|\n  | 1 | 2 |\n\nEnd", ctx());
    const first = item.dom.querySelector<HTMLInputElement>('input[data-row="-1"][data-col="0"]')!;
    first.value = "head";
    first.dispatchEvent(new Event("input"));
    expect(item.state.doc.toString()).toBe("- | head | b   |\n  | ---- | --- |\n  | 1    | 2   |\n\nEnd");
    // The grid sits inside a box for the list item.
    expect(item.dom.querySelector(".cm-rich-nest-list .cm-rich-table")).not.toBeNull();
  });

  it("writes a picture's width inside a list item with its marker kept", () => {
    const view = editor("- ![cat](cat.png)\n\nEnd", ctx({ pictureUrl: () => "http://x/cat.png" }));
    const handle = view.dom.querySelector<HTMLElement>(".cm-rich-resize")!;
    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    expect(view.state.doc.toString()).toMatch(/^- !\[cat\|\d+\]\(cat\.png\)\n\nEnd$/);
  });

  it("writes a typed cell back as the padded table, keeping the focused input", () => {
    const view = editor("Intro\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nEnd", ctx(), 0);
    const cell = view.dom.querySelector<HTMLInputElement>('input[data-row="0"][data-col="1"]')!;
    expect(cell.value).toBe("2");
    cell.focus();
    cell.value = "two | three";
    cell.dispatchEvent(new Event("input"));
    expect(view.state.doc.toString()).toBe("Intro\n\n| a   | b            |\n| --- | ------------ |\n| 1   | two \\| three |\n\nEnd");
    const again = view.dom.querySelector<HTMLInputElement>('input[data-row="0"][data-col="1"]')!;
    expect(again).toBe(cell);
    expect(again.value).toBe("two | three");
    expect(document.activeElement).toBe(cell);
  });

  it("adds a row with Enter and leaves the grid with Escape, showing the source", () => {
    const view = editor("| a |\n|---|\n| 1 |\n\nEnd", ctx());
    const cell = view.dom.querySelector<HTMLInputElement>('input[data-row="0"]')!;
    cell.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(view.state.doc.toString()).toBe("| a   |\n| --- |\n| 1   |\n|     |\n\nEnd");
    const added = view.dom.querySelector<HTMLInputElement>('input[data-row="1"]')!;
    added.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(view.state.selection.main.head).toBe(0);
    expect(view.dom.querySelector(".cm-rich-table")).toBeNull();
  });

  it("does not write when the page is read-only", () => {
    const parent = document.createElement("div");
    document.body.append(parent);
    const view = new EditorView({ parent, state: EditorState.create({ doc: "| a |\n|---|\n| 1 |\n\nx", selection: { anchor: 20 }, extensions: [richLanguage(), ...richEditing(ctx()), richPreview, EditorState.readOnly.of(true)] }) });
    views.push(view);
    const cell = view.dom.querySelector<HTMLInputElement>('input[data-row="0"]')!;
    expect(cell.readOnly).toBe(true);
    cell.value = "changed";
    cell.dispatchEvent(new Event("input"));
    expect(view.state.doc.toString()).toBe("| a |\n|---|\n| 1 |\n\nx");
  });
});

describe("attaching pictures", () => {
  it("marks where the link goes without changing the text, and links there wherever typing moved it", async () => {
    let finish!: (link: string) => void;
    const view = editor("Hello world", ctx());
    const pending = attachAt(view, ctx(), 5, ["shot.png"], () => new Promise((r) => { finish = r; }));
    // The marker is a widget: the page, its draft and its undo history never hold a placeholder (Codex review of 398b956).
    expect(view.state.doc.toString()).toBe("Hello world");
    expect(view.dom.querySelector(".cm-attaching")?.textContent).toBe("Attaching shot.png…");
    view.dispatch({ changes: { from: 0, insert: "Oh. " } });
    finish("![shot.png](attachments/shot.png)");
    await pending;
    expect(view.state.doc.toString()).toBe("Oh. Hello![shot.png](attachments/shot.png) world");
    expect(view.dom.querySelector(".cm-attaching")).toBeNull();
    undo(view);
    expect(view.state.doc.toString()).toBe("Oh. Hello world");
  });

  it("says why when saving fails, adds no link where the text was deleted, and keeps the link when the page closed", async () => {
    const fail = vi.fn();
    const view = editor("Text more", ctx({ fail }));
    await attachAt(view, ctx({ fail }), 4, ["a.png"], async () => { throw new Error("disk full"); });
    expect(view.state.doc.toString()).toBe("Text more");
    expect(fail).toHaveBeenCalledWith("a.png was not attached: disk full");
    let finish!: (link: string) => void;
    let pending = attachAt(view, ctx({ fail }), 4, ["b.png"], () => new Promise((r) => { finish = r; }));
    view.dispatch({ changes: { from: 2, to: 6 } });
    finish("![b.png](b.png)");
    await pending;
    expect(view.state.doc.toString()).toBe("Teore");
    expect(fail).toHaveBeenLastCalledWith("b.png was attached, but the place for its link was removed or undone, so the page has no link to it.");

    pending = attachAt(view, ctx({ fail }), 2, ["c.png"], () => new Promise((r) => { finish = r; }));
    view.destroy();
    finish("![c.png](c.png)");
    await pending;
    await flush();
    expect(fail.mock.lastCall?.[0]).toMatch(/^c\.png was attached, but the page was closed before it could be linked\./);
  });

  it("links several pictures in order, each on its own line", async () => {
    const view = editor("Line one", ctx());
    await attachAt(view, ctx(), 4, ["a.png", "b.png", "c.png"], async (i) => `![${i}](${i}.png)`);
    expect(view.state.doc.toString()).toBe("Line\n![0](0.png)\n![1](1.png)\n![2](2.png) one");
  });

  it("lets Undo cancel a picture still being saved, not the typing before it (Codex re-review of 87a0a1f)", async () => {
    const fail = vi.fn();
    const view = editor("Hello", ctx({ fail }));
    view.dispatch({ changes: { from: 5, insert: " there" }, userEvent: "input.type" });
    let finish!: (link: string) => void;
    const pending = attachAt(view, ctx({ fail }), 11, ["p.png"], () => new Promise((r) => { finish = r; }));
    ctrlZ(view);
    expect(view.state.doc.toString()).toBe("Hello there");
    expect(view.dom.querySelector(".cm-attaching")).toBeNull();
    finish("![p](p.png)");
    await pending;
    expect(view.state.doc.toString()).toBe("Hello there");
    expect(fail).toHaveBeenLastCalledWith("p.png was attached, but the place for its link was removed or undone, so the page has no link to it.");
  });

  it("keeps the marker out of the undo history (Codex re-review of fd7109e)", async () => {
    const view = editor("A", ctx());
    view.dispatch({ changes: { from: 1, insert: "B" }, userEvent: "input.type" });
    await attachAt(view, ctx(), 2, ["p.png"], async () => "![p](p.png)");
    expect(view.state.doc.toString()).toBe("AB![p](p.png)");
    undo(view);
    expect(view.state.doc.toString()).toBe("AB");
    undo(view);
    expect(view.state.doc.toString()).toBe("A");
    // Undo while saving cancels the link; Redo after the save brings back no marker.
    let finish!: (link: string) => void;
    const pending = attachAt(view, ctx(), 1, ["q.png"], () => new Promise((r) => { finish = r; }));
    ctrlZ(view);
    finish("![q](q.png)");
    await pending;
    redo(view);
    expect(view.dom.querySelector(".cm-attaching")).toBeNull();
    expect(view.state.doc.toString()).not.toContain("q.png");
  });

  it("puts every link a closed page missed in one message", async () => {
    const fail = vi.fn();
    const view = editor("Text", ctx({ fail }));
    const finish: ((link: string) => void)[] = [];
    const pending = attachAt(view, ctx({ fail }), 4, ["a.png", "b.png"], () => new Promise((r) => { finish.push(r); }));
    view.destroy();
    finish[0]("![a](a.png)");
    await flush();
    finish[1]("![b](b.png)");
    await pending;
    await flush();
    expect(fail).toHaveBeenCalledTimes(1);
    expect(fail.mock.calls[0][0]).toMatch(/^a\.png, b\.png were attached, but the page was closed before they could be linked\./);
    expect(fail.mock.calls[0][0]).toMatch(/!\[a\]\(a\.png\)\n!\[b\]\(b\.png\)|on the clipboard/);
  });

  it("names clipboard pictures by the time and skips other files", () => {
    const files = [new File(["x"], "image.png", { type: "image/png" }), new File(["y"], "a.txt", { type: "text/plain" }), new File(["z"], "p.jpg", { type: "image/jpeg" })];
    const got = pastedPictures({ files } as unknown as DataTransfer, new Date(2026, 0, 2, 3, 4, 5));
    expect(got.map((p) => p.name)).toEqual(["Pasted image 20260102030405.png", "Pasted image 20260102030406.jpg"]);
  });

  it("attaches only the pictures of a drop, at the drop point, and leaves the rest to open", async () => {
    const attachDropped = vi.fn(async (_t: string, i: number, name: string) => `![${name}](${i})`);
    const rich = ctx({ attachDropped });
    const view = editor("Line one", rich);
    view.posAtCoords = () => 4;
    const taken = dropPictures(view, rich, { token: "t", names: ["a.png", "notes.txt", "b.JPG"], x: 1, y: 1 });
    expect(taken).toEqual([0, 2]);
    await flush();
    await flush();
    expect(attachDropped.mock.calls.map((c) => c[1])).toEqual([0, 2]);
    expect(view.state.doc.toString()).toBe("Line\n![a.png](0)\n![b.JPG](2) one");
    expect(dropPictures(view, ctx(), { token: "t", names: ["a.png"], x: 1, y: 1 })).toEqual([]);
  });
});

describe("routing a drop", () => {
  it("leaves a drop on a terminal to the terminal, gives a page its pictures and opens the rest", async () => {
    const term = document.createElement("div");
    term.className = "xterm";
    const page = document.createElement("div");
    document.body.append(term, page);
    const handler = vi.fn(async () => [0]);
    const stop = registerDropTarget(page, handler);
    const at = (el: Element) => { document.elementFromPoint = () => el; };

    // A running terminal pastes the paths itself.
    setTerminalDrops((x, y) => x === 10 && y === 10);
    at(term);
    await routeDrop({ token: "a", names: ["x.png"], x: 10, y: 10 }, 1);
    expect(invoke).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    // One whose program exited pastes nothing, so the files open (Codex review of 398b956, P3).
    await routeDrop({ token: "e", names: ["x.png"], x: 11, y: 10 }, 1);
    expect(invoke).toHaveBeenCalledWith("open_dropped", { token: "e", indexes: [0] });
    invoke.mockClear();
    setTerminalDrops(() => false);

    at(page);
    await routeDrop({ token: "b", names: ["x.png", "y.txt"], x: 20, y: 40 }, 2);
    expect(handler).toHaveBeenCalledWith({ token: "b", names: ["x.png", "y.txt"], x: 10, y: 20 });
    expect(invoke).toHaveBeenCalledWith("open_dropped", { token: "b", indexes: [1] });

    stop();
    invoke.mockClear();
    await routeDrop({ token: "c", names: ["x.png"], x: 1, y: 1 }, 1);
    expect(invoke).toHaveBeenCalledWith("open_dropped", { token: "c", indexes: [0] });
  });

  it("opens every file when the page's handler fails", async () => {
    const page = document.createElement("div");
    document.body.append(page);
    const stop = registerDropTarget(page, async () => { throw new Error("no"); });
    document.elementFromPoint = () => page;
    await routeDrop({ token: "d", names: ["x.png"], x: 1, y: 1 }, 1);
    expect(invoke).toHaveBeenCalledWith("open_dropped", { token: "d", indexes: [0] });
    stop();
  });
});

describe("links", () => {
  it("Ctrl+click on a link opens it through the page", () => {
    const openHref = vi.fn();
    const view = editor("See [docs](https://example.com/x) now\n\nend", ctx({ openHref }));
    const link = view.dom.querySelector<HTMLElement>("[data-href]")!;
    expect(link.dataset.href).toBe("https://example.com/x");
    link.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, ctrlKey: true }));
    expect(openHref).toHaveBeenCalledWith("https://example.com/x", false);
  });

  it("keeps the rich context out of an editor that has none", () => {
    const state = EditorState.create({ doc: "x", extensions: [richLanguage()] });
    expect(state.facet(richContext)).toBeNull();
  });
});

describe("Codex review of 398b956", () => {
  it("shows inline math over two lines as source instead of throwing", () => {
    const view = editor("Text $a +\nb$ end and ![two\nlines](x.png)\n\nmore", ctx());
    expect(view.dom.querySelector(".cm-math-source")?.textContent).toContain("$a +");
    expect(view.dom.querySelector(".cm-rich-picture")).toBeNull();
  });

  it("renders inline marks and links on a page that also has a drawn table", () => {
    const view = editor("| a |\n|---|\n| 1 |\n\nSome ==hi== and [l](https://x.y)\n\nend", ctx());
    expect(view.dom.querySelector(".cm-rich-table")).not.toBeNull();
    expect(view.dom.querySelector(".cm-highlight")?.textContent).toBe("hi");
    expect(view.dom.querySelector<HTMLElement>("[data-href]")?.dataset.href).toBe("https://x.y");
  });

  it("rebuilds the grid when a table changes shape with as many cells", () => {
    const view = editor("| a | b |\n|---|---|\n| 1 | 2 |\n\nEnd", ctx());
    expect(view.dom.querySelectorAll("input[data-row]").length).toBe(4);
    view.dispatch({ changes: { from: 0, to: 25, insert: "| a |\n|---|\n| 1 |\n| 2 |\n| 3 |" } });
    const inputs = [...view.dom.querySelectorAll<HTMLInputElement>("input[data-row]")];
    expect(inputs.map((i) => i.value)).toEqual(["a", "1", "2", "3"]);
  });

  it("folds the callout where it is now after text is added above it", () => {
    const view = editor("Intro\n\n> [!note]- Title\n> Body\n\nEnd", ctx());
    expect(view.dom.textContent).not.toContain("Body");
    view.dispatch({ changes: { from: 0, insert: "More text. " } });
    view.dom.querySelector(".cm-callout-fold")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(view.dom.textContent).toContain("Body");
  });

  it("reads footnote definitions outside code only", () => {
    const view = editor("Ref[^1] here\n\n[^1]: real text\n\n```\n[^1]: example\n```\n\nend", ctx());
    expect(view.dom.querySelector<HTMLElement>(".cm-footnote")?.title).toBe("real text");
  });
});

describe("the picture width handle without a drag (WCAG 2.5.7)", () => {
  const pictures = ctx({ pictureUrl: () => "http://hmfile.localhost/g/pic.png" });
  const press = (target: Element, key: string, extra: KeyboardEventInit = {}) =>
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra }));

  it("is a slider with a name, and the arrow keys write the width back to the source and keep the keyboard on the handle", () => {
    const view = editor("Intro\n\n![alt|100](pic.png)\n\nEnd", pictures, 0);
    const handle = view.dom.querySelector<HTMLElement>(".cm-rich-resize")!;
    expect(handle.getAttribute("role")).toBe("slider");
    expect(handle.getAttribute("aria-label")).toBe("Picture width");
    expect(handle.getAttribute("aria-valuenow")).toBe("100");
    expect(handle.tabIndex).toBe(0);
    handle.focus();
    expect(press(handle, "ArrowRight")).toBe(false);
    expect(view.state.doc.toString()).toBe("Intro\n\n![alt|116](pic.png)\n\nEnd");
    const again = view.dom.querySelector<HTMLElement>(".cm-rich-resize")!;
    expect(document.activeElement).toBe(again);
    press(again, "ArrowLeft");
    press(document.activeElement!, "ArrowLeft");
    expect(view.state.doc.toString()).toBe("Intro\n\n![alt|84](pic.png)\n\nEnd");
  });

  it("changes nothing for other keys or with Ctrl held", () => {
    const view = editor("x\n\n![alt|100](pic.png)", pictures, 0);
    const handle = view.dom.querySelector<HTMLElement>(".cm-rich-resize")!;
    press(handle, "a");
    press(handle, "ArrowRight", { ctrlKey: true });
    expect(view.state.doc.toString()).toBe("x\n\n![alt|100](pic.png)");
  });
});

describe("block embeds in Live", () => {
  it("draws the block an embed names, redraws when its page changes, and stops watching when the view goes", async () => {
    let text = "# Q1\n\nKey point ^key\n";
    const drawn: string[] = [];
    let changed = () => {};
    const stop = vi.fn();
    const rich = ctx({
      readEmbed: vi.fn(async () => ({ title: "Q1", path: "Q1.md", text })),
      renderEmbed: (_el, page) => { drawn.push(page.text); return () => {}; },
      watchEmbed: (_target, onChange) => { changed = onChange; return stop; },
    });
    const view = editor("Intro\n\n![[Q1#^key]]\n\nSaid so ^claim", rich, 0);
    await flush();
    expect(drawn).toEqual(["Key point"]);
    expect(view.dom.querySelector(".cm-block-id")?.textContent).toBe("^claim");
    text = "# Q1\n\nKey point, edited ^key\n";
    changed();
    await flush();
    expect(drawn).toEqual(["Key point", "Key point, edited"]);
    expect(stop).not.toHaveBeenCalled(); // the widget draws itself again and keeps its subscription
    view.destroy();
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

describe("embeds in the editor's own wiring (Codex review of bea5911)", () => {
  const props = (rich: RichContext, doc: string): CodeEditorProps => ({
    doc, docVersion: 0, language: "markdown", live: true, readOnly: false, lineNumbers: false,
    onChange: () => {}, onSave: () => {}, titles: () => [], onOpenLink: () => {}, rich,
  });
  const mount = (p: CodeEditorProps) => {
    const sw = { preview: new Compartment(), readOnly: new Compartment(), gutter: new Compartment(), rich: new Compartment() };
    const parent = document.createElement("div");
    document.body.append(parent);
    const view = new EditorView({ parent, state: EditorState.create({ doc: p.doc, selection: { anchor: 0 }, extensions: editorExtensions(p, { current: p }, sw, () => false) }) });
    ensureSyntaxTree(view.state, view.state.doc.length, 5000);
    view.dispatch({ effects: [] });
    views.push(view);
    return view;
  };

  it("subscribes a Live embed through the page's watchEmbed", async () => {
    const watchEmbed = vi.fn(() => () => {});
    const view = mount(props(ctx({ readEmbed: async () => ({ title: "Q1", path: "Q1.md", text: "x" }), watchEmbed }), "Intro\n\n![[Q1]]\n\nEnd"));
    await flush();
    expect(view.dom.querySelector(".cm-rich-embed")).not.toBeNull();
    expect(watchEmbed).toHaveBeenCalledWith("Q1", expect.any(Function));
  });

  it("redraws only the embed that changed, keeping its box and the other widgets", async () => {
    let text = "Key point ^key\n";
    let changed = () => {};
    const rich = ctx({
      readEmbed: async (t) => ({ title: t, path: `${t}.md`, text: t === "Q1" ? text : "Other ^o\n" }),
      renderEmbed: (el, page) => { el.textContent = page.text; return () => {}; },
      watchEmbed: (t, onChange) => { if (t === "Q1") changed = onChange; return () => {}; },
    });
    const view = mount(props(rich, "Intro\n\n![[Q1#^key]]\n\n![[Q2#^o]]"));
    await flush();
    const [first, second] = [...view.dom.querySelectorAll(".cm-rich-embed")];
    expect(first.textContent).toContain("Key point");
    text = "Key point, edited ^key\n";
    changed();
    await flush();
    const [first2, second2] = [...view.dom.querySelectorAll(".cm-rich-embed")];
    expect(first2).toBe(first);
    expect(second2).toBe(second);
    expect(first2.textContent).toContain("Key point, edited");
  });
});
