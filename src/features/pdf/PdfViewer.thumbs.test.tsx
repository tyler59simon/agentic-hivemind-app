// @vitest-environment jsdom
// PDF-2 Stage G in the Pages panel: a thumbnail image for each row, drawn only for rows in view, at a small size, two at a time, kept for a
// short file and given back for a long one, redrawn after a page edit that changes it, and never tinted by the page colour.
import { PDFDocument } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let samplePdfBytes: Uint8Array;
let pageCount = 4;
const PAGE_W = 612, PAGE_H = 792;
/** Every thumbnail drawn: the page, the viewport's width and the rotation it was asked for. */
const thumbs: { page: number; width: number; rotation: number; canvas: HTMLCanvasElement }[] = [];
/** Every other drawing request (the page view). */
const pageDraws: { page: number; canvas: HTMLCanvasElement }[] = [];
let hold = false;
/** getPage never answers, as a document whose worker was stopped. */
let hung = false;
let held: (() => void)[] = [];

function mockDocTask() {
  return {
    promise: Promise.resolve({
      numPages: pageCount,
      getOutline: async () => null,
      getPage: async (n: number) => hung ? new Promise<never>(() => {}) : ({
        rotate: 0,
        getViewport: ({ scale, rotation = 0 }: { scale: number; rotation?: number }) => {
          const turned = rotation % 180 !== 0;
          const w = (turned ? PAGE_H : PAGE_W) * scale, h = (turned ? PAGE_W : PAGE_H) * scale;
          return {
            width: w, height: h, rotation, transform: [scale, 0, 0, -scale, 0, h],
            convertToPdfPoint: (vx: number, vy: number) => [vx / scale, PAGE_H - vy / scale],
            convertToViewportPoint: (px: number, py: number) => [px * scale, (PAGE_H - py) * scale],
          };
        },
        render: (args: { canvas: HTMLCanvasElement; viewport: { width: number; rotation: number } }) => {
          if (args.canvas.classList.contains("pdf-thumb-canvas")) {
            thumbs.push({ page: n, width: args.viewport.width, rotation: args.viewport.rotation, canvas: args.canvas });
            if (hold) return { promise: new Promise<void>((res) => held.push(res)), cancel: () => {} };
          } else {
            pageDraws.push({ page: n, canvas: args.canvas });
          }
          return { promise: Promise.resolve(), cancel: () => {} };
        },
        getTextContent: async () => ({ items: [] }),
      }),
    }),
    destroy: async () => {},
  };
}
vi.mock("../../lib/pdfjs", () => ({
  loadPdfjs: vi.fn(async () => ({ PDFDataRangeTransport: class {} })),
  openPdfJsDocument: vi.fn(async () => mockDocTask()),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    switch (cmd) {
      case "notebooks_list": return [{ id: "nb-1", path: "C:\\nb", title: "Notebook", added: "" }];
      case "pdf_meta": return { sha256: "sha-pdf-1", size: samplePdfBytes.byteLength, mtimeMs: 1, readOnly: null, tooLarge: false };
      case "pdf_bytes": return samplePdfBytes.buffer.slice(samplePdfBytes.byteOffset, samplePdfBytes.byteOffset + samplePdfBytes.byteLength);
      default: return null;
    }
  }),
}));
HTMLElement.prototype.scrollIntoView = function () {};

// What is in view is decided by the test: every observer is told about the element it watches when `see` says so.
const watchers: { el: Element; cb: (entries: { isIntersecting: boolean; target: Element; intersectionRatio: number }[]) => void }[] = [];
class FakeObserver {
  constructor(private cb: (entries: { isIntersecting: boolean; target: Element; intersectionRatio: number }[]) => void) {}
  observe(el: Element) { watchers.push({ el, cb: this.cb }); }
  unobserve() {}
  disconnect() { for (let i = watchers.length - 1; i >= 0; i--) if (watchers[i].cb === this.cb) watchers.splice(i, 1); }
}
(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = FakeObserver;
class FakeResizeObserver { observe() {} unobserve() {} disconnect() {} }
(globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeResizeObserver;

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { FileTab } = await import("../notes/FileTab");
const { useWorkspace } = await import("../../workspace/store");
const { useLayout } = await import("../../shell/layout");
const { usePdfStore } = await import("./store");
const { applyDocZoomDefault, useDocZooms, useShownZoom } = await import("../../lib/docZoom");
const { usePdfView } = await import("./readingView");

let root: Root | null = null;
let el: HTMLElement;
const REF = { notebook: "nb-1", path: "Report.pdf" };
const tab = () => useWorkspace.getState().panes[0].tabs[0];
const settle = (ms = 0) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
async function until(check: () => unknown) {
  for (let i = 0; i < 150; i++) {
    if (check()) return;
    await settle(20);
  }
  throw new Error("timed out");
}
async function mount(mode: "preview" | "edit" = "preview") {
  useWorkspace.getState().openTab({ kind: "file", file: REF, mode });
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => { root!.render(<QueryClientProvider client={new QueryClient()}><FileTab tab={tab()} /></QueryClientProvider>); });
  await until(() => el.querySelectorAll(".pdf-page-card").length === pageCount);
  await settle(30);
}
async function bytesOf(pages: number) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([PAGE_W, PAGE_H]);
  return doc.save();
}
/** The thumbnail boxes of the panel, one for each row, in order. */
const boxes = () => [...el.querySelectorAll<HTMLElement>(".pdf-thumb-img")];
const see = async (rows: number[], on = true) => {
  await act(async () => {
    const all = boxes();
    for (const r of rows) for (const w of watchers.filter((x) => x.el === all[r])) w.cb([{ isIntersecting: on, target: all[r], intersectionRatio: on ? 1 : 0 }]);
  });
  await settle(30);
};
const pagesOf = () => thumbs.map((t) => t.page);
const click = (title: string, row = 0) => act(async () => { el.querySelectorAll<HTMLElement>(".pdf-thumb-row")[row].querySelector<HTMLButtonElement>(`button[title='${title}']`)!.click(); });

beforeEach(async () => {
  pageCount = 4;
  samplePdfBytes = await bytesOf(4);
  thumbs.length = 0;
  pageDraws.length = 0;
  watchers.length = 0;
  hold = false;
  hung = false;
  held = [];
  localStorage.clear();
  applyDocZoomDefault(1, false);
  useDocZooms.setState({ zooms: {}, loose: {} });
  useShownZoom.setState({ byTab: {} });
  usePdfStore.setState({ sessions: {}, refs: {} });
  usePdfView.setState({ mode: "light", spread: "none" });
  useLayout.setState({ focusMode: false });
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

describe("thumbnail images", () => {
  it("draw nothing until a row is in view", async () => {
    await mount();
    expect(boxes()).toHaveLength(4);
    await settle(100);
    expect(thumbs).toHaveLength(0);
  });

  it("draw the rows in view only, small (96 px wide), and leave the rest", async () => {
    await mount();
    await see([0, 1]);
    expect(pagesOf().sort()).toEqual([1, 2]);
    for (const t of thumbs) {
      expect(t.width).toBeCloseTo(96, 5);
      expect(t.canvas.style.width).toBe("96px");
      expect(t.canvas.style.height).toBe("124px");
    }
    await see([3]);
    expect(pagesOf().sort()).toEqual([1, 2, 4]);
  });

  it("draw two at a time, the next when one ends", async () => {
    await mount();
    hold = true;
    await see([0, 1, 2, 3]);
    expect(pagesOf()).toEqual([1, 2]);
    await act(async () => held.shift()!());
    await settle(30);
    expect(pagesOf()).toEqual([1, 2, 3]);
    await act(async () => { held.splice(0).forEach((r) => r()); });
    await settle(30);
    await act(async () => { held.splice(0).forEach((r) => r()); });
    expect(pagesOf()).toEqual([1, 2, 3, 4]);
  });

  it("are kept for a short document: a row that leaves the view and returns is not drawn again", async () => {
    await mount();
    await see([0]);
    await see([0], false);
    await see([0]);
    expect(pagesOf()).toEqual([1]);
    expect(thumbs[0].canvas.width).toBeGreaterThan(0);
  });

  it("are given back for a long document, and drawn again when the row returns", async () => {
    pageCount = 70;
    samplePdfBytes = await bytesOf(70);
    await mount();
    await see([0]);
    expect(thumbs[0].canvas.width).toBeGreaterThan(0);
    await see([0], false);
    expect(thumbs[0].canvas.width).toBe(0);
    await see([0]);
    expect(pagesOf()).toEqual([1, 1]);
    expect(thumbs[1].canvas.width).toBeGreaterThan(0);
  });

  it("are not the page view's canvas: no page colour reaches them, and a change of colour draws nothing again", async () => {
    await mount();
    await see([0, 1]);
    const [thumb] = thumbs;
    expect(thumb.canvas.classList.contains("pdf-page-canvas")).toBe(false);
    expect(thumb.canvas.closest(".pdf-pages-scroll")).toBeNull();
    expect(thumb.canvas.closest("[data-pdf-mode]")).toBeNull();
    // The page view draws its own canvases; the thumbnails are not among them.
    expect(pageDraws.some((d) => d.canvas === thumb.canvas)).toBe(false);
    const picker = el.querySelector<HTMLSelectElement>("select[aria-label='Page colour']")!;
    await act(async () => { picker.value = "night"; picker.dispatchEvent(new Event("change", { bubbles: true })); });
    await settle(100);
    expect(pagesOf().sort()).toEqual([1, 2]);
    expect(thumb.canvas.closest("[data-pdf-mode]")).toBeNull();
  });
});

describe("thumbnails after a page edit", () => {
  it("draw a rotated page again, turned, and not the others", async () => {
    await mount("edit");
    await see([0, 1]);
    expect(thumbs.map((t) => t.rotation)).toEqual([0, 0]);
    await act(async () => el.querySelector<HTMLButtonElement>("button[title='Rotate page right']")!.click());
    await settle(50);
    await see([0, 1]);
    expect(thumbs).toHaveLength(3);
    expect(thumbs[2]).toMatchObject({ page: 1, rotation: 90 });
    // The page turned: the thumbnail is as wide as the page is long, scaled to 96 px.
    expect(thumbs[2].canvas.style.width).toBe("96px");
    expect(thumbs[2].canvas.style.height).toBe("74px");
  });

  it("keep their images when the pages are reordered, and the label follows the position", async () => {
    await mount("edit");
    await see([0, 1]);
    await click("Move down", 0);
    await settle(50);
    expect(thumbs).toHaveLength(2);
    const labels = [...el.querySelectorAll(".pdf-thumb-btn")].map((b) => b.textContent?.trim());
    expect(labels.slice(0, 2)).toEqual(["Page 1", "Page 2"]);
    // The first row now holds the old page 2: its canvas is the one drawn for page 2.
    expect(el.querySelectorAll<HTMLElement>(".pdf-thumb-row")[0].querySelector("canvas")).toBe(thumbs[1].canvas);
  });

  it("drop a deleted page's row and draw nothing again", async () => {
    await mount("edit");
    await see([0, 1, 2]);
    expect(thumbs).toHaveLength(3);
    await click("Delete page", 0);
    await settle(50);
    expect(el.querySelectorAll(".pdf-thumb-row")).toHaveLength(3);
    expect(thumbs).toHaveLength(3);
  });

  it("show an inserted blank page as a white box, with no canvas, and draw nothing again", async () => {
    await mount("edit");
    await see([0, 1]);
    const add = [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("+Page"))!;
    await act(async () => add.click());
    await settle(50);
    const rows = [...el.querySelectorAll<HTMLElement>(".pdf-thumb-row")];
    expect(rows).toHaveLength(5);
    expect(rows[1].querySelector(".pdf-thumb-blank")).not.toBeNull();
    expect(rows[1].querySelector("canvas")).toBeNull();
    expect(rows[1].textContent).toContain("Page 2 (blank)");
    expect(thumbs).toHaveLength(2);
  });
});

describe("the Pages panel's keyboard behaviour and names", () => {
  it("keeps a button named Page N for each row, with the image hidden from assistive technology, and a click goes to the page", async () => {
    await mount();
    const buttons = [...el.querySelectorAll<HTMLButtonElement>("aside[aria-label='Pages'] .pdf-thumb-btn")];
    expect(buttons.map((b) => b.textContent?.trim())).toEqual(["Page 1", "Page 2", "Page 3", "Page 4"]);
    expect(buttons.every((b) => b.tabIndex === 0)).toBe(true);
    expect(boxes().every((b) => b.getAttribute("aria-hidden") === "true")).toBe(true);
    await act(async () => buttons[2].click());
    expect(el.querySelector(".pdf-thumb-row.on")?.textContent).toContain("Page 3");
  });

  it("keeps the edit controls and their names in Edit mode", async () => {
    await mount("edit");
    const row = el.querySelectorAll<HTMLElement>(".pdf-thumb-row")[1];
    expect(row.querySelector("input[aria-label='Select page 2']")).not.toBeNull();
    for (const t of ["Move up", "Move down", "Delete page"]) expect(row.querySelector(`button[title='${t}']`)).not.toBeNull();
  });
});

describe("the thumbnail box", () => {
  it("has its size before anything is drawn, and an empty canvas (not the 300 x 150 of a new one)", async () => {
    await mount();
    const box = boxes()[0];
    expect(box.style.width).toBe("96px");
    expect(box.style.height).toBe("124px");
    const canvas = box.querySelector("canvas")!;
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
  });

  it("frees its place in the queue when the document goes away while a page is being asked for", async () => {
    await mount();
    hung = true;
    await see([0, 1]);
    expect(thumbs).toHaveLength(0);
    // Both rows leave (as when the file is saved and read again); the pages of the new document answer.
    hung = false;
    await see([0, 1], false);
    await see([2, 3]);
    expect(pagesOf().sort()).toEqual([3, 4]);
  });
});
