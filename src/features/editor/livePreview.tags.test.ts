// @vitest-environment jsdom
// OBS-1 stage D: Live draws `#tags` as pills outside the cursor, shows the source inside it, leaves code, links, addresses and the
// front matter alone, and a click on a pill opens notebook search for `tag:#name`.
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useNotesSearch } from "../search/store";
import { livePreview } from "./livePreview";

Range.prototype.getClientRects = function () { return [] as unknown as DOMRectList; };
Range.prototype.getBoundingClientRect = function () { return new DOMRect(); };

let views: EditorView[] = [];
beforeEach(() => useNotesSearch.setState({ query: "", open: false }));
afterEach(() => { views.forEach((v) => v.destroy()); views = []; document.body.innerHTML = ""; });

function editor(doc: string, anchor = doc.length) {
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({ parent, state: EditorState.create({ doc, selection: { anchor }, extensions: [markdown({ base: markdownLanguage }), livePreview] }) });
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  view.dispatch({ effects: [] });
  views.push(view);
  return view;
}
const pills = (view: EditorView) => [...view.contentDOM.querySelectorAll<HTMLElement>(".cm-tag")].map((e) => [e.dataset.tag, e.textContent]);

describe("tags in Live", () => {
  it("draws a tag and a nested tag as pills while the cursor is elsewhere", () => {
    const view = editor("A line with #plan and #work/q1 in it.\n\nCursor line", 40);
    expect(pills(view)).toEqual([["plan", "#plan"], ["work/q1", "#work/q1"]]);
  });

  it("shows the source of the tag the cursor is in, and the pills of the other tags", () => {
    const doc = "#one and #two";
    const view = editor(doc, 11);
    expect(pills(view)).toEqual([["one", "#one"]]);
    view.dispatch({ selection: { anchor: 3 } });
    expect(pills(view)).toEqual([["two", "#two"]]);
  });

  it("does not draw a number, a code span, a fence, a link, an address, a heading mark or the front matter", () => {
    const doc = "---\ntags: [x]\nnote: #fm\n---\n#123 `#code` [[Page#Head]] https://a.org/#frag\n# Heading #real\n```\n#fenced\n```\n\n    #indented\n\nend";
    const view = editor(doc);
    expect(pills(view)).toEqual([["real", "#real"]]);
  });

  it("opens search for the tag on a click", () => {
    const view = editor("#plan/q1 text\n\nend");
    view.contentDOM.querySelector<HTMLElement>(".cm-tag")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    expect(useNotesSearch.getState().query).toBe("tag:#plan/q1");
    expect(useNotesSearch.getState().open).toBe(true);
  });

  it("leaves a click with Shift to the editor", () => {
    const view = editor("#plan/q1 text\n\nend");
    view.contentDOM.querySelector<HTMLElement>(".cm-tag")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, shiftKey: true }));
    expect(useNotesSearch.getState().open).toBe(false);
  });

  it("does not let the mousedown that opens search reach the document, where the open panel would close itself", () => {
    const view = editor("#plan/q1 text\n\nend");
    const seen = vi.fn();
    document.addEventListener("mousedown", seen);
    view.contentDOM.querySelector<HTMLElement>(".cm-tag")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    document.removeEventListener("mousedown", seen);
    expect(seen).not.toHaveBeenCalled();
  });
});
