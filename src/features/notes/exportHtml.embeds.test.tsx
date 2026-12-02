// @vitest-environment jsdom
// MD-1 stage C: the embeds drawn for an export reach the HTML file: a PDF page and a drawing as pictures, a note card and
// a code range as their text.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => {}) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("../../lib/lm", () => ({ read: vi.fn(async () => ({ title: "Plan note", type: "decision", status: "active", body: "The decision." })) }));
vi.mock("../embeds/pdf", () => ({ drawPage: vi.fn(async () => ({ ok: true, pages: 3 })) }));
vi.mock("../review/language", () => ({ loadLanguage: vi.fn(async () => null) }));
vi.mock("../../lib/notebooks", async (original) => ({
  ...(await original<typeof import("../../lib/notebooks")>()),
  readFile: vi.fn(async () => ({ binary: false, text: "one\ntwo\nthree\n", sha256: "s", size: 14, mtimeMs: 0, format: { lineEnding: "lf", bom: false } })),
}));

import { buildHtml } from "./exportHtml";
import { PageView } from "./PageView";

Range.prototype.getClientRects = function () { return [] as unknown as DOMRectList; };
Range.prototype.getBoundingClientRect = function () { return new DOMRect(); };

let root: Root | null = null;
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });

describe("HTML export of the embeds", () => {
  it("keeps a PDF page and a drawing as pictures, and a note card and a code range as text", async () => {
    HTMLCanvasElement.prototype.toDataURL = () => "data:image/png;base64,UERG";
    const paper = document.createElement("div");
    paper.className = "print-root";
    paper.setAttribute("data-paper", "");
    document.body.append(paper);
    root = createRoot(paper);
    const text = "![[x.pdf#page=2]]\n\n![[Drawing 1.excalidraw]]\n\n```note\nref: sandbox:1\n```\n\n```code\nfile: src/app.ts\nlines: 1-2\n```";
    const pictures = { base: "http://hmfile.localhost/g/", folder: "", notebook: "nb", files: ["x.pdf", "Drawing 1.excalidraw", "Drawing 1.png", "src/app.ts"] };
    await act(async () => { root!.render(<PageView text={text} tabId="p" onLink={() => {}} pictures={pictures} eager />); });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    // jsdom loads no pictures, so only the embeds are asked about.
    expect(paper.querySelector("[data-embed-state]")).toBeNull();
    const image = vi.fn(async () => new Uint8Array([137, 80, 78, 71]));
    const { bytes, report } = await buildHtml(paper, { title: "T", base: pictures.base }, { image, font: async () => null });
    const page = new DOMParser().parseFromString(new TextDecoder().decode(bytes), "text/html");
    const srcs = [...page.querySelectorAll("img")].map((i) => i.getAttribute("src"));
    expect(srcs).toHaveLength(2);
    expect(srcs.every((s) => s!.startsWith("data:image/png;base64,"))).toBe(true);
    expect(image).toHaveBeenCalledWith("Drawing 1.png");
    expect(page.querySelector(".hm-card-title")!.textContent).toBe("Plan note");
    expect(page.querySelector(".hm-range-code")!.textContent).toContain("two");
    expect(report).toEqual([]);
  });

  it("keeps the pictures of a gallery, which Reading draws as buttons", async () => {
    const paper = document.createElement("div");
    paper.className = "print-root";
    document.body.append(paper);
    root = createRoot(paper);
    const pictures = { base: "http://hmfile.localhost/g/", folder: "", notebook: "nb", files: ["a.png", "b.png"] };
    await act(async () => { root!.render(<PageView text={"> [!gallery]\n> ![[a.png]]\n> ![[b.png]]"} tabId="p" onLink={() => {}} pictures={pictures} eager />); });
    const { bytes } = await buildHtml(paper, { title: "T", base: pictures.base }, { image: async () => new Uint8Array([137, 80, 78, 71]), font: async () => null });
    const page = new DOMParser().parseFromString(new TextDecoder().decode(bytes), "text/html");
    expect(page.querySelectorAll(".callout-gallery img")).toHaveLength(2);
  });
});
