// @vitest-environment jsdom
// OBS-1 stage D: the status line shows the words and characters of the page (front matter left out), counts the selection
// when there is one, and recounts a moment after the last edit instead of on every key.
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DocState } from "../../documents/session";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("../../documents/store", () => ({ reformat: vi.fn(), reopenAs: vi.fn() }));

const { StatusLine, COUNT_DELAY_MS } = await import("./StatusLine");
const { notifySelection, setShownEditor } = await import("./registry");

let root: Root | null = null;
let host: HTMLDivElement;
const doc = (text: string, binary = false): DocState => ({
  status: "dirty", text, version: 1,
  base: { text, stamp: { sha256: "x", size: text.length, mtimeMs: 1 }, format: { encoding: "UTF-8", bom: false, eol: "lf", confidence: "valid" }, readOnly: null, binary },
});
const render = (d: DocState) => act(async () => {
  root!.render(<StatusLine doc={d} docKey="k" tabId="t" fileName="a.md" markdown onLanguage={() => {}} />);
});
const shown = () => host.textContent ?? "";
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; setShownEditor("t", null); vi.useRealTimers(); });

describe("counts in the status line", () => {
  it("shows the page's words and characters without its front matter", async () => {
    await render(doc("---\ntitle: Hidden words here\n---\nOne two\nthree"));
    expect(shown()).toContain("3 words 12 characters");
  });

  it("uses singular nouns and counts CJK characters as words", async () => {
    await render(doc("a"));
    expect(shown()).toContain("1 word 1 character");
    await render(doc("日本語"));
    await tick(COUNT_DELAY_MS);
    expect(shown()).toContain("3 words 3 characters");
  });

  it("recounts after a pause, not on every edit", async () => {
    await render(doc("one two"));
    expect(shown()).toContain("2 words");
    await render(doc("one two three"));
    await tick(COUNT_DELAY_MS - 50);
    expect(shown()).toContain("2 words");
    await render(doc("one two three four"));
    await tick(COUNT_DELAY_MS - 50);
    expect(shown()).toContain("2 words");
    await tick(100);
    expect(shown()).toContain("4 words 18 characters");
  });

  it("shows the selection's counts while something is selected, and the page's again after", async () => {
    const text = "alpha beta gamma delta";
    await render(doc(text));
    const view = new EditorView({ parent: document.body, state: EditorState.create({ doc: text, selection: { anchor: 0, head: 10 } }) });
    setShownEditor("t", view);
    await act(async () => { notifySelection("t"); });
    await tick(COUNT_DELAY_MS);
    expect(shown()).toContain("2 words 10 characters selected");
    expect(shown()).not.toContain("4 words");
    view.dispatch({ selection: { anchor: 3 } });
    await act(async () => { notifySelection("t"); });
    await tick(COUNT_DELAY_MS);
    expect(shown()).toContain("4 words 22 characters");
    expect(shown()).not.toContain("selected");
    view.destroy();
  });

  it("shows no counts for a file that is not text", async () => {
    await render(doc("\u0000\u0001", true));
    expect(shown()).not.toContain("word");
  });
});
