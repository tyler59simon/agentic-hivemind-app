// @vitest-environment jsdom
// PDF-2: the marker comments of a PDF extract are small and muted in Live, a chip while the cursor is elsewhere, and raw on the line
// that holds the cursor.
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));

import { markerLabel } from "../../pdf/extract";
import type { RichContext } from "./context";
import { richEditing, richLanguage, richPreview } from "./index";

Range.prototype.getClientRects = function () { return [] as unknown as DOMRectList; };
Range.prototype.getBoundingClientRect = function () { return new DOMRect(); };

const ctx = (): RichContext => ({ pictureUrl: () => null, readEmbed: async () => null, renderEmbed: () => () => {}, openPage: vi.fn(), openHref: vi.fn(), fail: vi.fn() });
let views: EditorView[] = [];
afterEach(() => { views.forEach((v) => v.destroy()); views = []; document.body.innerHTML = ""; });

function editor(doc: string, cursor: number) {
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({ parent, state: EditorState.create({ doc, selection: { anchor: cursor }, extensions: [richLanguage(), ...richEditing(ctx()), richPreview] }) });
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  view.dispatch({ effects: [] });
  views.push(view);
  return view;
}

const START = '<!-- hivemind:pdf-extract file="papers/annotated.pdf" -->';
const ITEM = '<!-- hivemind:item key="16R" page="1" rect="1,2,3,4" -->';
const END = "<!-- hivemind:end -->";
const NOTE = `# Notes\n\n${START}\n${ITEM}\n> A quote.  [[annotated.pdf#page=1&annotation=16R|p. 1]]\n\n${END}\n\nAfter.\n`;
const chips = (v: EditorView) => [...v.dom.querySelectorAll(".cm-hivemind-chip")].map((c) => c.textContent);
const marked = (v: EditorView) => v.dom.querySelectorAll(".cm-hivemind-marker").length;

describe("marker comments in Live", () => {
  it("are chips while the cursor is on another line, and nothing else of the note changes", () => {
    const v = editor(NOTE, NOTE.length);
    expect(chips(v)).toEqual(["PDF extract: annotated.pdf", "p. 1", "end of PDF extract"]);
    expect(marked(v)).toBe(3);
    expect(v.dom.textContent).not.toContain("hivemind:");
    expect(v.dom.textContent).toContain("A quote.");
    expect(v.state.doc.toString()).toBe(NOTE);
  });

  it("show their raw text, still small and muted, on the line with the cursor", () => {
    const v = editor(NOTE, NOTE.indexOf(ITEM) + 5);
    expect(chips(v)).toEqual(["PDF extract: annotated.pdf", "end of PDF extract"]);
    expect(marked(v)).toBe(3);
    expect(v.dom.textContent).toContain('hivemind:item key="16R"');
  });

  it("are left as written inside a code block", () => {
    const text = `\`\`\`\n${START}\n${END}\n\`\`\`\n\nEnd.\n`;
    const v = editor(text, text.length);
    expect(chips(v)).toEqual([]);
    expect(marked(v)).toBe(0);
  });

  it("are not made of other HTML comments", () => {
    const text = "<!-- a note to myself -->\n\nEnd.\n";
    const v = editor(text, text.length);
    expect(chips(v)).toEqual([]);
    expect(marked(v)).toBe(0);
  });
});

describe("markerLabel", () => {
  it("names each marker and nothing else", () => {
    expect(markerLabel(START)).toBe("PDF extract: annotated.pdf");
    expect(markerLabel(ITEM)).toBe("p. 1");
    expect(markerLabel(END)).toBe("end of PDF extract");
    expect(markerLabel('<!-- hivemind:item key="1R" -->')).toBe("PDF item");
    expect(markerLabel("<!-- other -->")).toBeNull();
    expect(markerLabel("text <!-- hivemind:end -->")).toBeNull();
    expect(markerLabel("<!-- hivemind:end -->\r")).toBe("end of PDF extract");
  });
});
