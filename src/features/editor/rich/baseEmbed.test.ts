// @vitest-environment jsdom
// OBS-2 stage I: a lone `![[x.base]]` or `![[x.base#View]]` and a `base` fence in Live draw through the page's `renderQuery`, with the
// language `baseEmbed` (the source is the target) or `base` (the source is the YAML). The line shows as text under the cursor and
// where the page cannot run blocks.
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { richRefresh, type RichContext } from "./context";
import { livePreview } from "../livePreview";
import { richEditing, richLanguage, richPreview } from "./index";

Range.prototype.getClientRects = function () { return [] as unknown as DOMRectList; };
Range.prototype.getBoundingClientRect = function () { return new DOMRect(); };

let views: EditorView[] = [];
afterEach(() => { views.forEach((v) => v.destroy()); views = []; document.body.innerHTML = ""; });

function ctx(run = true): RichContext & { drawn: [string, string | undefined][] } {
  const drawn: [string, string | undefined][] = [];
  const c: RichContext & { drawn: [string, string | undefined][] } = {
    drawn, pictureUrl: () => null, readEmbed: async () => null, renderEmbed: () => () => {}, openPage: vi.fn(), openHref: vi.fn(), fail: vi.fn(), folder: "",
  };
  if (run) c.renderQuery = (el, source, lang) => { drawn.push([source, lang]); el.textContent = `answer of ${source}`; return () => {}; };
  return c;
}

function editor(doc: string, cursor = 0, c: RichContext = ctx()) {
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({ parent, state: EditorState.create({ doc, selection: { anchor: cursor }, extensions: [richLanguage(), livePreview, ...richEditing(c), richPreview] }) });
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  view.dispatch({ effects: [] });
  views.push(view);
  return view;
}

const FENCE = "```base\nviews:\n  - type: table\n    name: T\n```";
const YAML = "views:\n  - type: table\n    name: T";

describe("a base in Live", () => {
  it("draws a lone ![[x.base#View]] as a baseEmbed with its target", () => {
    const c = ctx();
    const view = editor("Intro\n\n![[Books.base#List]]\n\nEnd", 0, c);
    expect(view.dom.querySelector(".cm-rich-dataview")!.textContent).toContain("answer of Books.base#List");
    expect(c.drawn).toEqual([["Books.base#List", "baseEmbed"]]);
  });

  it("draws the embed in a list item and in a quote, and a base fence with its YAML as the source", () => {
    const c = ctx();
    editor(`Intro\n\n- ![[Books.base]]\n\n> ![[Shelf.base#Cards]]\n\n${FENCE}\n\nEnd`, 0, c);
    expect(c.drawn).toEqual([["Books.base", "baseEmbed"], ["Shelf.base#Cards", "baseEmbed"], [YAML, "base"]]);
  });

  it("draws a base fence inside a list item", () => {
    const c = ctx();
    editor(`Intro\n\n- ${FENCE.split("\n").join("\n  ")}\n\nEnd`, 0, c);
    expect(c.drawn).toEqual([[YAML, "base"]]);
  });

  it("shows the line as typed under the cursor, and as text where the page cannot run blocks", () => {
    const doc = "Intro\n\n![[Books.base]]\n\nEnd";
    expect(editor(doc, doc.indexOf("Books")).dom.querySelector(".cm-rich-dataview")).toBeNull();
    const view = editor(`${doc}\n\n${FENCE}`, 0, ctx(false));
    expect(view.dom.querySelector(".cm-rich-dataview")).toBeNull();
    expect(view.dom.textContent).toContain("Books.base");
  });

  it("stays text for an embed inside other text", () => {
    const c = ctx();
    editor("See ![[Books.base]] for more.\n\nEnd", 0, c);
    expect(c.drawn).toEqual([]);
  });

  it("draws an embed again when the page's files change (the refresh stamp), so a base created later appears", () => {
    const c = ctx();
    const view = editor("Intro\n\n![[Books.base]]\n\nEnd", 0, c);
    expect(c.drawn).toHaveLength(1);
    view.dispatch({ effects: richRefresh.of(null) });
    expect(c.drawn).toHaveLength(2);
  });
});
