// @vitest-environment jsdom
// OBS-1: `[[` completion offers aliases after the titles, and picking one writes `[[Page|Alias]]`; a link preview is asked for only
// while the link modifier is held over a rendered link.
import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Range.prototype.getClientRects = function () { return [] as unknown as DOMRectList; };
Range.prototype.getBoundingClientRect = function () { return new DOMRect(); };
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

const { CodeEditor, wikilinkSource } = await import("./CodeEditor");

describe("[[ completion with aliases", () => {
  it("offers the titles, then the aliases, and an alias writes [[Page|Alias]]", async () => {
    const source = wikilinkSource(() => ["Roadmap", "Inbox"], () => undefined, () => [{ alias: "Master plan", page: "Roadmap" }]);
    const view = new EditorView({ state: EditorState.create({ doc: "See [[Mas" }), parent: document.body });
    const result = await source(new CompletionContext(view.state, 9, true));
    expect(result?.options.map((o) => [o.label, o.detail])).toEqual([["Roadmap", undefined], ["Inbox", undefined], ["Master plan", "alias of Roadmap"]]);
    const alias = result!.options[2];
    (alias.apply as (v: EditorView, c: unknown, from: number, to: number) => void)(view, alias, result!.from, 9);
    expect(view.state.doc.toString()).toBe("See [[Roadmap|Master plan]]");
    view.destroy();
  });

  it("closes an already closed link instead of doubling the brackets", async () => {
    const source = wikilinkSource(() => [], () => undefined, () => [{ alias: "Master plan", page: "Roadmap" }]);
    const view = new EditorView({ state: EditorState.create({ doc: "[[Mas]] end" }), parent: document.body });
    const result = await source(new CompletionContext(view.state, 5, true));
    const alias = result!.options[0];
    (alias.apply as (v: EditorView, c: unknown, from: number, to: number) => void)(view, alias, result!.from, 5);
    expect(view.state.doc.toString()).toBe("[[Roadmap|Master plan]] end");
    view.destroy();
  });
});

describe("alias completion in special places", () => {
  const pick = async (doc: string, pos: number, styled: boolean) => {
    const source = wikilinkSource(() => [], () => (styled ? [{ label: "Roadmap", text: "[Roadmap](Roadmap.md)" }] : undefined), () => [{ alias: "Master plan", page: "Roadmap" }]);
    const view = new EditorView({ state: EditorState.create({ doc }), parent: document.body });
    const result = await source(new CompletionContext(view.state, pos, true));
    return { view, result };
  };
  it("escapes the separator inside a table row", async () => {
    const { view, result } = await pick("| a | [[Mas |\n", 10, false);
    const alias = result!.options[0];
    (alias.apply as (v: EditorView, c: unknown, from: number, to: number) => void)(view, alias, result!.from, 11);
    expect(view.state.doc.toString()).toBe("| a | [[Roadmap\\|Master plan]] |\n");
    view.destroy();
  });
  it("offers no alias where a vault link style writes the links", async () => {
    const { view, result } = await pick("[[Mas", 5, true);
    expect(result!.options.map((o) => o.label)).toEqual(["Roadmap"]);
    view.destroy();
  });
});

describe("a rendered link in Live asks for a preview", () => {
  let pane: HTMLElement;
  let root: ReturnType<typeof createRoot>;
  beforeEach(() => { pane = document.createElement("div"); document.body.append(pane); root = createRoot(pane); });
  afterEach(async () => { await act(async () => root.unmount()); pane.remove(); });

  it("only with the link modifier, with the heading kept, and withdraws when the pointer leaves", async () => {
    const asked: [string, boolean][] = [];
    await act(async () => {
      root.render(<CodeEditor doc={"Start\n\nSee [[Plan#Part|the plan]] and [[Other#^b1]].\n"} docVersion={0} language="markdown" live readOnly={false} lineNumbers={false}
        onChange={() => {}} onSave={() => {}} titles={() => []} onOpenLink={() => {}} onPreviewLink={(t, rect) => asked.push([t, !!rect])} />);
    });
    const [plan, other] = [...pane.querySelectorAll<HTMLElement>("[data-wikilink]")].filter((l) => !l.textContent!.startsWith("#"));
    const fire = (el: HTMLElement, type: string, ctrl: boolean) => act(async () => { el.dispatchEvent(new MouseEvent(type, { bubbles: true, ctrlKey: ctrl, metaKey: ctrl })); });
    await fire(plan, "mouseover", false);
    await fire(plan, "mousemove", false);
    expect(asked).toEqual([]);
    // The modifier pressed after the pointer is already over the link counts at the next move.
    await fire(plan, "mousemove", true);
    await fire(plan, "mousemove", true);
    expect(asked).toEqual([["Plan#Part", true]]);
    await fire(plan, "mouseout", true);
    expect(asked[asked.length - 1]).toEqual(["Plan#Part", false]);
    await fire(other, "mouseover", true);
    expect(asked[asked.length - 1]).toEqual(["Other#^b1", true]);
  });

  it("asks when the modifier is pressed over a still pointer, and withdraws when it is let go", async () => {
    const asked: [string, boolean][] = [];
    await act(async () => {
      root.render(<CodeEditor doc={"Start\n\nSee [[Plan#Part|the plan]] here.\n"} docVersion={0} language="markdown" live readOnly={false} lineNumbers={false}
        onChange={() => {}} onSave={() => {}} titles={() => []} onOpenLink={() => {}} onPreviewLink={(t, rect) => asked.push([t, !!rect])} />);
    });
    const plan = [...pane.querySelectorAll<HTMLElement>("[data-wikilink]")].find((l) => !l.textContent!.startsWith("#"))!;
    await act(async () => { plan.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    expect(asked).toEqual([]);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Control", ctrlKey: true, metaKey: true })); });
    expect(asked).toEqual([["Plan#Part", true]]);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keyup", { key: "Control" })); });
    expect(asked).toEqual([["Plan#Part", true], ["Plan#Part", false]]);
    // With the pointer elsewhere, the modifier asks for nothing.
    await act(async () => { plan.dispatchEvent(new MouseEvent("mouseout", { bubbles: true })); });
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Control", ctrlKey: true, metaKey: true })); });
    expect(asked.length).toBe(2);
  });
});
