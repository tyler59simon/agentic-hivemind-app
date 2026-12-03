// @vitest-environment jsdom
// PDF-2 Stage G in the PDF view: two pages across. The pairs (odd or even first, a last odd page alone), the pane width that turns it off,
// the zoom that fits the pair, and the things that go by the page card: link jumps, the remembered place, find, the row buttons, Edit mode.
import { PDFDocument } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let samplePdfBytes: Uint8Array;
let pageCount = 5;
const PAGE_W = 612, PAGE_H = 792, PX = 96 / 72;

function mockDocTask() {
  return {
    promise: Promise.resolve({
      numPages: pageCount,
      getOutline: async () => null,
      getPage: async (n: number) => ({
        rotate: 0,
        getViewport: ({ scale }: { scale: number }) => ({
          width: PAGE_W * scale, height: PAGE_H * scale, transform: [scale, 0, 0, -scale, 0, PAGE_H * scale],
          convertToPdfPoint: (vx: number, vy: number) => [vx / scale, PAGE_H - vy / scale],
          convertToViewportPoint: (px: number, py: number) => [px * scale, (PAGE_H - py) * scale],
        }),
        render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
        // Only page 3 has text, so a search has one place to go to.
        getTextContent: async () => ({ items: n === 3 ? [{ str: "needle in a haystack" }] : [] }),
      }),
    }),
    destroy: async () => {},
  };
}
vi.mock("../../lib/pdfjs", () => ({
  loadPdfjs: vi.fn(async () => ({ PDFDataRangeTransport: class {} })),
  openPdfJsDocument: vi.fn(async () => mockDocTask()),
}));
const kept = new Map<string, unknown>();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: { key?: string; value?: unknown }) => {
    switch (cmd) {
      case "pdf_state_get": return kept.get(args.key!) ?? null;
      case "pdf_state_put": kept.set(args.key!, args.value); return null;
      case "notebooks_list": return [{ id: "nb-1", path: "C:\\nb", title: "Notebook", added: "" }];
      case "pdf_meta": return { sha256: "sha-pdf-1", size: samplePdfBytes.byteLength, mtimeMs: 1, readOnly: null, tooLarge: false };
      case "pdf_bytes": return samplePdfBytes.buffer.slice(samplePdfBytes.byteOffset, samplePdfBytes.byteOffset + samplePdfBytes.byteLength);
      default: return null;
    }
  }),
}));

// The scrolling area is `layout.w` wide, less the sidebar beside it. A row (or a card on its own) is one step down, 20 px apart.
const layout = { w: 1400, h: 600, sidebar: 216 };
const scrolled = new WeakMap<Element, { top: number; left: number }>();
Object.defineProperty(HTMLElement.prototype, "clientWidth", {
  configurable: true,
  get() { return this.classList?.contains("pdf-pages-scroll") ? layout.w - (this.parentElement?.querySelector(".pdf-sidebar") ? layout.sidebar : 0) : 0; },
});
Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get() { return this.classList?.contains("pdf-pages-scroll") ? layout.h : 0; } });
Object.defineProperty(HTMLElement.prototype, "scrollTop", {
  configurable: true,
  get() { return scrolled.get(this)?.top ?? 0; },
  set(v: number) { scrolled.set(this, { top: v, left: scrolled.get(this)?.left ?? 0 }); },
});
Object.defineProperty(HTMLElement.prototype, "scrollLeft", {
  configurable: true,
  get() { return scrolled.get(this)?.left ?? 0; },
  set(v: number) { scrolled.set(this, { top: scrolled.get(this)?.top ?? 0, left: v }); },
});
Object.defineProperty(HTMLElement.prototype, "scrollWidth", { configurable: true, get() { return this.classList?.contains("pdf-pages-scroll") ? 2000 : 0; } });
const jumped: string[] = [];
HTMLElement.prototype.scrollIntoView = function () { jumped.push((this as HTMLElement).dataset.pdfPage ?? ""); };
const GAP = 20;
HTMLElement.prototype.getBoundingClientRect = function () {
  const area = this.closest?.(".pdf-pages-scroll") as HTMLElement | null;
  if (this.classList.contains("pdf-pages-scroll")) return new DOMRect(0, 0, layout.w, layout.h);
  if (this.classList.contains("pdf-page-card") && area) {
    const h = parseFloat(this.style.height) || 0, w = parseFloat(this.style.width) || 0;
    const holder = this.parentElement!.classList.contains("pdf-spread-row") ? this.parentElement! : this;
    const step = [...area.children].indexOf(holder);
    return new DOMRect(0, step * (h + GAP) - area.scrollTop, w, h);
  }
  return new DOMRect();
};
class FakeResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeResizeObserver;

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { FileTab } = await import("../notes/FileTab");
const { useWorkspace } = await import("../../workspace/store");
const { useLayout } = await import("../../shell/layout");
const { usePdfStore, requestPdfPage } = await import("./store");
const { draftKeyOf } = await import("../../documents/keys");
const { applyDocZoomDefault, setDocZoomOf, useDocZooms, useShownZoom } = await import("../../lib/docZoom");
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
const area = () => el.querySelector<HTMLElement>(".pdf-pages-scroll")!;
const status = () => el.querySelector(".zoom-control [role=status]")!.textContent;
const layoutPicker = () => el.querySelector<HTMLSelectElement>("select[aria-label='Page layout']")!;
const pick = async (value: string) => {
  await act(async () => { layoutPicker().value = value; layoutPicker().dispatchEvent(new Event("change", { bubbles: true })); });
  await settle(30);
};
/** The page numbers of each row, a card on its own counting as a row. */
const rows = () => [...area().children].map((c) => (c.classList.contains("pdf-spread-row") ? [...c.querySelectorAll<HTMLElement>(".pdf-page-card")] : [c as HTMLElement]).map((p) => Number(p.dataset.pdfPage)));
const button = (name: string) => el.querySelector<HTMLButtonElement>(`button[aria-label='${name}']`)!;
const stateKey = () => draftKeyOf(`file:${REF.notebook}:${REF.path}`);

beforeEach(async () => {
  pageCount = 5;
  const doc = await PDFDocument.create();
  for (let i = 0; i < 5; i++) doc.addPage([PAGE_W, PAGE_H]);
  samplePdfBytes = await doc.save();
  layout.w = 1400;
  localStorage.clear();
  kept.clear();
  jumped.length = 0;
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

describe("the page layout control", () => {
  it("is a named select with one page, two pages and two pages with the cover alone, one page first", async () => {
    await mount();
    const select = layoutPicker();
    expect(select.closest("[role=toolbar]")?.getAttribute("aria-label")).toBe("PDF controls");
    expect([...select.options].map((o) => o.value)).toEqual(["none", "odd", "even"]);
    expect([...select.options].map((o) => o.textContent)).toEqual(["One page", "Two pages (1-2, 3-4)", "Two pages, cover alone (1, 2-3)"]);
    expect(select.value).toBe("none");
    expect(select.tabIndex).toBe(0);
  });

  it("shows one page across by default, as before, with no row around a card", async () => {
    await mount();
    expect(area().querySelectorAll(".pdf-spread-row")).toHaveLength(0);
    expect(rows()).toEqual([[1], [2], [3], [4], [5]]);
  });
});

describe("the pairs", () => {
  it("pair 1-2 and 3-4 with odd pages first, the last odd page alone", async () => {
    await mount();
    await pick("odd");
    expect(rows()).toEqual([[1, 2], [3, 4], [5]]);
  });

  it("leave the cover alone with even pages first, then pair 2-3 and 4-5", async () => {
    await mount();
    await pick("even");
    expect(rows()).toEqual([[1], [2, 3], [4, 5]]);
  });

  it("are remembered for the user: the next PDF opens in them", async () => {
    await mount();
    await pick("odd");
    expect(JSON.parse(localStorage.getItem("hivemind.pdfView")!).state.spread).toBe("odd");
    await act(async () => root!.unmount());
    root = null;
    document.body.innerHTML = "";
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
    usePdfStore.setState({ sessions: {}, refs: {} });
    await mount();
    expect(rows()).toEqual([[1, 2], [3, 4], [5]]);
  });

  it("are shown as one page across in a pane under 900 px, the setting kept and the control saying why", async () => {
    layout.w = 1000;
    await mount();
    await pick("odd");
    // 1000 less the 216 px sidebar is 784.
    expect(rows()).toEqual([[1], [2], [3], [4], [5]]);
    expect(layoutPicker().value).toBe("odd");
    expect(layoutPicker().title).toContain("900 px");
  });

  it("are not made for a one page document", async () => {
    pageCount = 1;
    const one = await PDFDocument.create();
    one.addPage([PAGE_W, PAGE_H]);
    samplePdfBytes = await one.save();
    await mount();
    await pick("odd");
    expect(area().querySelectorAll(".pdf-spread-row")).toHaveLength(0);
  });
});

describe("zoom and the pair", () => {
  it("fits the width of the pair, the space between the pages counted", async () => {
    await mount();
    await act(async () => setDocZoomOf(tab(), "fit-width"));
    await settle(50);
    // One page across: (1400 - 216) / (612 * 96 / 72) = 1.4510.
    expect(status()).toBe("145%");
    await pick("odd");
    // Two across: (1184 - 16) / (2 * 612 * 96 / 72) = 0.7157.
    expect(status()).toBe("72%");
    expect(Number.isFinite(PX)).toBe(true);
  });
});

describe("what goes by the page", () => {
  it("jumps to the page a link named, in a pair", async () => {
    requestPdfPage(REF, 4);
    await mount();
    await pick("odd");
    await settle(100);
    expect(jumped).toContain("4");
    expect(rows()[1]).toContain(4);
  });

  it("keeps the remembered place: the page that was at the top comes back to the top of its row", async () => {
    usePdfView.setState({ spread: "odd" });
    kept.set(await stateKey(), { page: 3, frac: 0, zoom: 1, at: 1 });
    await mount();
    await until(() => area().scrollTop > 0);
    // Row 2 of 3 is one step down: a card and the 20 px between.
    expect(area().scrollTop).toBe(Math.floor(PAGE_H * PX) + GAP);
  });

  it("finds text and goes to its page", async () => {
    await mount();
    await pick("odd");
    await act(async () => { area().closest(".pdf-shell")!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "f", ctrlKey: true })); });
    const input = el.querySelector<HTMLInputElement>("input[aria-label='Search PDF text']")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "needle");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await until(() => el.querySelector("[role=status]:not(.canvas-zoom)")?.textContent === "1 / 1");
    expect(jumped).toContain("3");
  });

  it("steps a row at a time with the page buttons", async () => {
    await mount();
    await pick("odd");
    expect(button("Previous page").disabled).toBe(true);
    jumped.length = 0;
    await act(async () => button("Next page").click());
    expect(jumped).toEqual(["3"]);
    await settle(500);
    await act(async () => button("Next page").click());
    expect(jumped).toEqual(["3", "5"]);
  });

  it("has Edit mode and its page edits work with pairs: a blank page makes the last page a pair", async () => {
    await mount("edit");
    await pick("odd");
    expect(rows()).toEqual([[1, 2], [3, 4], [5]]);
    const add = [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("+Page"))!;
    await act(async () => add.click());
    await settle(50);
    expect(rows()).toEqual([[1, 2], [3, 4], [5, 6]]);
    // The page list in the panel follows.
    expect(el.querySelectorAll(".pdf-thumb-row")).toHaveLength(6);
  });
});
