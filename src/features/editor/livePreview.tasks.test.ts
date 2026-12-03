// @vitest-environment jsdom
// OBS-2 Stage C: the Live checkbox ticks a task as the Tasks plugin does: a plain task changes its box, a recurring task is one edit
// that puts the next occurrence above and gives the ticked line its done date.
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { isoDate } from "../notes/tasks";
import { livePreview } from "./livePreview";

Range.prototype.getClientRects = function () { return [] as unknown as DOMRectList; };
Range.prototype.getBoundingClientRect = function () { return new DOMRect(); };

let views: EditorView[] = [];
afterEach(() => { views.forEach((v) => v.destroy()); views = []; document.body.innerHTML = ""; });

function editor(doc: string) {
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({ parent, state: EditorState.create({ doc, selection: { anchor: doc.length }, extensions: [markdown({ base: markdownLanguage }), livePreview] }) });
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  view.dispatch({ effects: [] });
  views.push(view);
  return view;
}
const boxes = (view: EditorView) => [...view.contentDOM.querySelectorAll<HTMLInputElement>("input.cm-task")];
const click = (box: HTMLInputElement) => box.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));

describe("ticking a task in Live", () => {
  it("changes only the box of a plain task, both ways", () => {
    const view = editor("- [ ] one\n- [x] two\n\nend");
    click(boxes(view)[0]);
    expect(view.state.doc.toString()).toBe("- [x] one\n- [x] two\n\nend");
    click(boxes(view)[1]);
    expect(view.state.doc.toString()).toBe("- [x] one\n- [ ] two\n\nend");
  });

  it("takes a done date away when a box is cleared", () => {
    const view = editor("- [x] two 📅 2026-12-01 ✅ 2026-12-02\n\nend");
    click(boxes(view)[0]);
    expect(view.state.doc.toString()).toBe("- [ ] two 📅 2026-12-01\n\nend");
  });

  it("ticks a recurring task in one edit: the next occurrence above, the done date on the ticked line", () => {
    const view = editor("before\n\n- [ ] water 🔁 every week 📅 2026-12-07\n- [ ] after\n\nend");
    const edits: number[] = [];
    view.dispatch = new Proxy(view.dispatch, { apply: (target, self, args) => { edits.push(1); return Reflect.apply(target, self, args); } });
    click(boxes(view)[0]);
    expect(edits).toHaveLength(1);
    expect(view.state.doc.toString()).toBe(`before\n\n- [ ] water 🔁 every week 📅 2026-12-14\n- [x] water 🔁 every week 📅 2026-12-07 ✅ ${isoDate(new Date())}\n- [ ] after\n\nend`);
  });

  it("ticks a recurring task inside a quote and keeps the quote on both lines", () => {
    const view = editor("> - [ ] water 🔁 every day 📅 2026-12-07\n\nend");
    click(boxes(view)[0]);
    expect(view.state.doc.toString()).toBe(`> - [ ] water 🔁 every day 📅 2026-12-08\n> - [x] water 🔁 every day 📅 2026-12-07 ✅ ${isoDate(new Date())}\n\nend`);
  });
});
