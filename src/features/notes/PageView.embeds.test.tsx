// @vitest-environment jsdom
// MD-1 stage C: the embeds of a Markdown page in Reading, and in the copy drawn for an export.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const readNote = vi.hoisted(() => vi.fn());
const systemDiagram = vi.hoisted(() => vi.fn());
const drawPage = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => {}) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("../../lib/lm", () => ({ read: (...a: unknown[]) => readNote(...a) }));
vi.mock("../../lib/architecture", () => ({ systemDiagram: (...a: unknown[]) => systemDiagram(...a) }));
vi.mock("../embeds/pdf", () => ({ drawPage: (...a: unknown[]) => drawPage(...a) }));
vi.mock("../review/language", () => ({ loadLanguage: vi.fn(async () => null) }));
vi.mock("../../lib/notebooks", async (original) => ({
  ...(await original<typeof import("../../lib/notebooks")>()),
  readFile: vi.fn(async (_nb: string, path: string) => {
    if (path !== "src/app.ts") throw new Error("no file");
    return { binary: false, text: "one\ntwo\nthree\nfour\n", sha256: "s", size: 18, mtimeMs: 0, format: { lineEnding: "lf", bom: false } };
  }),
}));

import { PageView } from "./PageView";

Range.prototype.getClientRects = function () { return [] as unknown as DOMRectList; };
Range.prototype.getBoundingClientRect = function () { return new DOMRect(); };

const pictures = {
  base: "http://hmfile.localhost/g/", folder: "", notebook: "nb",
  files: ["x.pdf", "Drawing 1.excalidraw", "Drawing 1.png", "a.png", "b.png", "src/app.ts"],
};

let root: Root | null = null;
beforeEach(() => {
  // jsdom has no canvas: an export copy turns the drawn page into a picture, which needs this.
  HTMLCanvasElement.prototype.toDataURL = () => "data:image/png;base64,AAAA";
  readNote.mockReset().mockResolvedValue({ title: "Plan note", type: "decision", status: "active", body: "The decision." });
  systemDiagram.mockReset().mockResolvedValue("data:image/png;base64,AAAA");
  drawPage.mockReset().mockResolvedValue({ ok: true, pages: 9 });
});
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });

async function show(text: string, eager = false) {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => { root!.render(<PageView text={text} tabId="t" onLink={() => {}} pictures={pictures} eager={eager} />); });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  return el;
}

describe("embeds in Reading", () => {
  it("draws a PDF page with its region, and page 1 for a plain file", async () => {
    const el = await show("![[x.pdf#page=3&rect=10,20,300,120]]\n\n![[x.pdf]]", true);
    expect(el.querySelectorAll(".md-embed.hm-pdf")).toHaveLength(2);
    expect(drawPage.mock.calls[0].slice(0, 2)).toEqual(["http://hmfile.localhost/g/x.pdf", 3]);
    expect(drawPage.mock.calls[0][5]).toEqual({ x: 10, y: 20, w: 300, h: 120 });
    expect(drawPage.mock.calls[1][1]).toBe(1);
    // An export copy keeps each drawn page as a picture, which the HTML file can hold.
    expect(el.querySelectorAll("img.hm-pdf-canvas")).toHaveLength(2);
    expect(el.querySelector("canvas")).toBeNull();
  });

  it("draws a drawing from its preview picture, with no edit control", async () => {
    const el = await show("![[Drawing 1.excalidraw]]");
    expect(el.querySelector<HTMLImageElement>(".hm-drawing-block img")!.src).toBe("http://hmfile.localhost/g/Drawing%201.png");
    expect(el.querySelector(".hm-drawing-edit")).toBeNull();
  });

  it("draws a gallery callout as a grid and opens the lightbox on a click", async () => {
    const el = await show("> [!gallery] Trip\n> ![[a.png]]\n> ![[b.png]]");
    const callout = el.querySelector(".callout-gallery")!;
    expect(callout.querySelectorAll("img")).toHaveLength(2);
    await act(async () => { callout.querySelectorAll("img")[1].dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    const box = document.querySelector(".hm-lightbox")!;
    expect(box.querySelector("img")!.getAttribute("src")).toBe("http://hmfile.localhost/g/b.png");
    expect(box.textContent).toContain("2 of 2");
  });

  it("draws a note card, a code range and a diagram, and a short error for a missing key", async () => {
    const el = await show("```note\nref: sandbox:ab12cd34\n```\n\n```code\nfile: src/app.ts\nlines: 2-3\n```\n\n```diagram\nsystem: my-app\nview: d/context.png\n```\n\n```diagram\nsystem: my-app\n```", true);
    expect(el.querySelector(".hm-card-title")!.textContent).toBe("Plan note");
    expect(el.querySelector(".hm-range-label")!.textContent).toBe("src/app.ts:2-3");
    expect(el.querySelector(".hm-range-code")!.textContent).toContain("two");
    expect(el.querySelector(".hm-range-badge")!.hasAttribute("hidden")).toBe(true);
    expect(systemDiagram).toHaveBeenCalledWith("my-app", "d/context.png");
    expect(el.querySelector(".hm-diagram img")).not.toBeNull();
    expect(el.querySelector(".hm-embed-missing .rich-missing")!.textContent).toContain("view");
    // Nothing is left that an export would wait for.
    expect(el.querySelector("[data-embed-state='drawing']")).toBeNull();
  });

  it("marks a copy for export as drawing until the page has drawn", async () => {
    let finish: (v: unknown) => void = () => {};
    drawPage.mockReturnValue(new Promise((r) => { finish = r; }));
    const el = await show("![[x.pdf#page=2]]", true);
    expect(el.querySelector("[data-embed-state='drawing']")).not.toBeNull();
    await act(async () => { finish({ ok: true, pages: 3 }); await new Promise((r) => setTimeout(r, 0)); });
    expect(el.querySelector("[data-embed-state='drawing']")).toBeNull();
  });

  it("names a file that is not in the notebook, and keeps a fence in the page when it is not a known kind", async () => {
    const el = await show("![[missing.pdf]]\n\n```python\nprint(1)\n```");
    expect(el.querySelector(".hm-embed-missing")!.textContent).toContain("No file is named missing.pdf.");
    expect(el.querySelector("pre code")!.textContent).toContain("print(1)");
  });
});
