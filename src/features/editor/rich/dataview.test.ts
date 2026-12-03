// @vitest-environment jsdom
// OBS-2 stage A: a `dataview` fence in Live draws the block through the page's `renderQuery` (top level, in a list item and in a
// quote), shows its source under the cursor, and leaves the fence as code where blocks are not run. Inline fields draw as pills
// outside the cursor, and not in code or the front matter.
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RichContext } from "./context";
import { livePreview } from "../livePreview";
import { richEditing, richLanguage, richPreview } from "./index";

Range.prototype.getClientRects = function () { return [] as unknown as DOMRectList; };
Range.prototype.getBoundingClientRect = function () { return new DOMRect(); };

let views: EditorView[] = [];
afterEach(() => { views.forEach((v) => v.destroy()); views = []; document.body.innerHTML = ""; });

const stopped = vi.fn();
function ctx(run = true): RichContext & { drawn: string[] } {
  const drawn: string[] = [];
  const c: RichContext & { drawn: string[] } = {
    drawn, pictureUrl: () => null, readEmbed: async () => null, renderEmbed: () => () => {}, openPage: vi.fn(), openHref: vi.fn(), fail: vi.fn(), folder: "",
  };
  if (run) c.renderQuery = (el, source) => { drawn.push(source); el.textContent = `answer of ${source}`; return stopped; };
  return c;
}

function editor(doc: string, cursor = 0, c: RichContext = ctx()) {
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({ parent, state: EditorState.create({ doc, selection: { anchor: cursor }, extensions: [richLanguage(), livePreview, ...richEditing(c), richPreview] }) });
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  view.dispatch({ effects: [] });
  views.push(view);
  return { view, ctx: c };
}

const BLOCK = "```dataview\nLIST FROM \"Books\"\n```";
const itemed = (t: string) => t.split("\n").map((l, i) => (i === 0 ? `- ${l}` : `  ${l}`)).join("\n");
const quoted = (t: string) => t.split("\n").map((l) => `> ${l}`).join("\n");

describe("a dataview fence in Live", () => {
  for (const [label, wrap] of [["top level", (t: string) => t], ["a list item", itemed], ["a quote", quoted]] as const) {
    it(`draws the answer in ${label}`, () => {
      const c = ctx();
      const { view } = editor(`Intro\n\n${wrap(BLOCK)}\n\nEnd`, 0, c);
      const box = view.dom.querySelector(".cm-rich-dataview");
      expect(box).not.toBeNull();
      expect(box!.textContent).toContain("answer of LIST FROM \"Books\"");
      expect(c.drawn).toEqual(['LIST FROM "Books"']);
    });
  }

  it("shows the source while the cursor is in the fence", () => {
    const doc = `Intro\n\n${BLOCK}\n\nEnd`;
    const { view } = editor(doc, 10);
    expect(view.dom.querySelector(".cm-rich-dataview")).toBeNull();
    expect(view.dom.textContent).toContain("dataview");
  });

  it("the Source button moves the cursor into the fence", () => {
    const doc = `Intro\n\n${BLOCK}\n\nEnd`;
    const { view } = editor(doc);
    view.dom.querySelector<HTMLButtonElement>(".cm-rich-dataview .md-embed-bar button")!.click();
    expect(view.state.selection.main.head).toBe(doc.indexOf("```dataview"));
    expect(view.dom.querySelector(".cm-rich-dataview")).toBeNull();
  });

  it("stops the block when the fence goes", () => {
    stopped.mockClear();
    const doc = `${BLOCK}\n\nEnd`;
    const { view } = editor(doc, doc.length);
    view.dispatch({ changes: { from: 0, to: BLOCK.length, insert: "plain" } });
    expect(stopped).toHaveBeenCalled();
  });

  it("is plain code where the page cannot run blocks", () => {
    const { view } = editor(`${BLOCK}\n\nEnd`, 0, ctx(false));
    expect(view.dom.querySelector(".cm-rich-dataview")).toBeNull();
    expect(view.dom.textContent).toContain("LIST FROM");
  });
});

describe("inline fields in Live", () => {
  const pills = (view: EditorView) => [...view.contentDOM.querySelectorAll<HTMLElement>(".cm-dv-field")].map((e) => e.textContent);

  it("draws bare and bracketed fields while the cursor is elsewhere", () => {
    const doc = "author:: Ana\n\nSome (rating:: 5) and [mood:: fine].\n\nCursor";
    const { view } = editor(doc, doc.length);
    expect(pills(view)).toEqual(["author:: Ana", "(rating:: 5)", "[mood:: fine]"]);
    // A bracketed field is not drawn as a link.
    expect(view.contentDOM.querySelector(".cm-link")).toBeNull();
  });

  it("shows the field the cursor is in as typed", () => {
    const doc = "author:: Ana\n\nSome (rating:: 5).";
    const { view } = editor(doc, 5);
    expect(pills(view)).toEqual(["(rating:: 5)"]);
  });

  it("leaves code and the front matter alone", () => {
    const doc = "---\nkey:: v\n---\n\n```\na:: b\n```\n\nuse `[c:: d]` here\n\nend";
    const { view } = editor(doc, doc.length);
    expect(pills(view)).toEqual([]);
  });
});

describe("a tasks fence in Live (OBS-2 stage D)", () => {
  const TASKS = "```tasks\nnot done\ndue before today\n```";
  const lang = (c: RichContext) => {
    const seen: [string, string | undefined][] = [];
    const base = c.renderQuery!;
    c.renderQuery = (el, source, kind) => { seen.push([source, kind]); return base(el, source, kind); };
    return seen;
  };

  for (const [label, wrap] of [["top level", (t: string) => t], ["a list item", itemed], ["a quote", quoted]] as const) {
    it(`draws the answer in ${label}, telling the page it is a tasks block`, () => {
      const c = ctx();
      const seen = lang(c);
      const { view } = editor(`Intro\n\n${wrap(TASKS)}\n\nEnd`, 0, c);
      const box = view.dom.querySelector(".cm-rich-dataview");
      expect(box).not.toBeNull();
      expect(box!.textContent).toContain("answer of not done\ndue before today");
      expect(seen).toEqual([["not done\ndue before today", "tasks"]]);
    });
  }

  it("tells the page a dataview fence is a dataview block", () => {
    const c = ctx();
    const seen = lang(c);
    editor(`Intro\n\n${BLOCK}\n\nEnd`, 0, c);
    expect(seen).toEqual([['LIST FROM "Books"', "dataview"]]);
  });

  it("shows the source while the cursor is in the fence, and draws it again when the cursor leaves", () => {
    const doc = `Intro\n\n${TASKS}\n\nEnd`;
    const { view } = editor(doc, 10);
    expect(view.dom.querySelector(".cm-rich-dataview")).toBeNull();
    expect(view.dom.textContent).toContain("not done");
    view.dispatch({ selection: { anchor: doc.length } });
    expect(view.dom.querySelector(".cm-rich-dataview")).not.toBeNull();
  });

  it("is plain code where the page cannot run blocks", () => {
    const { view } = editor(`${TASKS}\n\nEnd`, 0, ctx(false));
    expect(view.dom.querySelector(".cm-rich-dataview")).toBeNull();
    expect(view.dom.textContent).toContain("due before today");
  });

  it("redraws when the query changes", () => {
    const c = ctx();
    const doc = `${TASKS}\n\nEnd`;
    const { view } = editor(doc, doc.length, c);
    view.dispatch({ changes: { from: doc.indexOf("not done"), to: doc.indexOf("not done") + 8, insert: "done" } });
    expect(c.drawn).toEqual(["not done\ndue before today", "done\ndue before today"]);
  });
});
