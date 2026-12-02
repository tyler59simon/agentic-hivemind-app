// @vitest-environment jsdom
// Following a rendered [[link]] in Live: the click hands on the target, with a PDF's `#page=N` and without a heading.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Range.prototype.getClientRects = function () { return [] as unknown as DOMRectList; };
Range.prototype.getBoundingClientRect = function () { return new DOMRect(); };
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

const { CodeEditor } = await import("./CodeEditor");

let pane: HTMLElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => { pane = document.createElement("div"); document.body.append(pane); root = createRoot(pane); });
afterEach(async () => { await act(async () => root.unmount()); pane.remove(); });

describe("a rendered link in Live", () => {
  it("opens a PDF at its page, and a page without its heading", async () => {
    const opened: string[] = [];
    const doc = "Start\n\nSee [[Scan.pdf#page=3|the scan]] and [[Plan#Part]] and [[Plan#^id]] and [[Scan.pdf#Chapter]].\n";
    await act(async () => {
      root.render(<CodeEditor doc={doc} docVersion={0} language="markdown" live readOnly={false} lineNumbers={false}
        onChange={() => {}} onSave={() => {}} titles={() => []} onOpenLink={(t) => { opened.push(t); }} />);
    });
    // The text after # is its own span, so only the first span of each link is clicked.
    const links = [...pane.querySelectorAll<HTMLElement>("[data-wikilink]")].filter((l) => !l.textContent!.startsWith("#"));
    expect(links.map((l) => l.textContent)).toEqual(["the scan", "Plan", "Plan", "Scan.pdf"]);
    for (const link of links) await act(async () => { link.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, ctrlKey: true, metaKey: true })); });
    expect(opened).toEqual(["Scan.pdf#page=3", "Plan", "Plan", "Scan.pdf"]);
  });
});
