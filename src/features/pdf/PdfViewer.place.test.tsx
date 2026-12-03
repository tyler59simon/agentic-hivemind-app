// @vitest-environment jsdom
// PDF-2 Stage B in the PDF view: the last-read page, how far down it and the zoom are kept as the reader scrolls and zooms, and come back when
// the PDF opens again, unless a link asked for a place. jsdom lays nothing out, so the sizes are the ones the zoom test's stub gives.
import { PDFDocument } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let samplePdfBytes: Uint8Array;
const scales: number[] = [];
const PAGE_W = 612, PAGE_H = 792, PX = 96 / 72;

function mockDocTask() {
  return {
    promise: Promise.resolve({
      numPages: 3,
      getOutline: async () => null,
      getPage: async () => ({
        rotate: 0,
        getViewport: ({ scale }: { scale: number }) => {
          scales.push(scale);
          return {
            width: PAGE_W * scale, height: PAGE_H * scale, transform: [scale, 0, 0, -scale, 0, PAGE_H * scale],
            convertToPdfPoint: (vx: number, vy: number) => [vx / scale, PAGE_H - vy / scale],
            convertToViewportPoint: (px: number, py: number) => [px * scale, (PAGE_H - py) * scale],
          };
        },
        render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
        getTextContent: async () => ({ items: [] }),
      }),
    }),
    destroy: async () => {},
  };
}
vi.mock("../../lib/pdfjs", () => ({
  loadPdfjs: vi.fn(async () => ({ PDFDataRangeTransport: class { constructor(public length: number, public initialData: Uint8Array) {} } })),
  openPdfJsDocument: vi.fn(async () => mockDocTask()),
}));
const kept = new Map<string, unknown>();
const puts: { key: string; value: unknown }[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: { key?: string; value?: unknown }) => {
    switch (cmd) {
      case "pdf_state_get": return kept.get(args.key!) ?? null;
      case "pdf_state_put": kept.set(args.key!, args.value); puts.push({ key: args.key!, value: args.value }); return null;
      case "notebooks_list": return [{ id: "nb-1", path: "C:\\nb", title: "Notebook", added: "" }];
      case "pdf_meta": return { sha256: "sha-pdf-1", size: samplePdfBytes.byteLength, mtimeMs: 1, readOnly: null, tooLarge: false };
      case "pdf_bytes": return samplePdfBytes.buffer.slice(samplePdfBytes.byteOffset, samplePdfBytes.byteOffset + samplePdfBytes.byteLength);
      default: return null;
    }
  }),
}));

// The scrolling area is `layout.w` wide (less the sidebar beside it) and `layout.h` high; a scroll position and the rectangles of the cards
// follow from the heights the cards are given.
const layout = { w: 1000, h: 600, sidebar: 216 };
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
// As wide as the widest card, with the padding either side.
Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
  configurable: true,
  get() { return this.classList?.contains("pdf-pages-scroll") ? Math.max(...[...(this as HTMLElement).querySelectorAll<HTMLElement>(".pdf-page-card")].map((c) => parseFloat(c.style.width) || 0)) + 40 : 0; },
});
const jumped: string[] = [];
HTMLElement.prototype.scrollIntoView = function () { jumped.push((this as HTMLElement).dataset.pdfPage ?? ""); };
const GAP = 20;
HTMLElement.prototype.getBoundingClientRect = function () {
  const area = this.closest?.(".pdf-pages-scroll") as HTMLElement | null;
  if (this.classList.contains("pdf-pages-scroll")) return new DOMRect(0, 0, layout.w, layout.h);
  if (this.classList.contains("pdf-page-card") && area) {
    const h = parseFloat(this.style.height) || 0, w = parseFloat(this.style.width) || 0;
    const index = Number(this.dataset.pdfIndex);
    // Every card has the height of the one asked about: the pages here are all the same size.
    return new DOMRect(0, index * (h + GAP) - area.scrollTop, w, h);
  }
  return new DOMRect();
};
const observers = new Set<() => void>();
class FakeResizeObserver {
  constructor(private cb: () => void) {}
  observe() { observers.add(this.cb); }
  unobserve() {}
  disconnect() { observers.delete(this.cb); }
}
(globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeResizeObserver;

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { FileTab } = await import("../notes/FileTab");
const { useWorkspace } = await import("../../workspace/store");
const { useLayout } = await import("../../shell/layout");
const { usePdfStore, requestPdfPage } = await import("./store");
const { draftKeyOf } = await import("../../documents/keys");
const { applyDocZoomDefault, docZoomOf, setDocZoomOf, useDocZooms, useShownZoom } = await import("../../lib/docZoom");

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
  await until(() => el.querySelectorAll(".pdf-page-card").length === 3);
  await settle(30);
}
const status = () => el.querySelector(".zoom-control [role=status]")!.textContent;
const area = () => el.querySelector<HTMLElement>(".pdf-pages-scroll")!;

beforeEach(async () => {
  const doc = await PDFDocument.create();
  for (let i = 0; i < 3; i++) doc.addPage([PAGE_W, PAGE_H]);
  samplePdfBytes = await doc.save();
  scales.length = 0;
  layout.w = 1000; layout.h = 600; layout.sidebar = 216;
  localStorage.clear();
  kept.clear();
  jumped.length = 0;
  puts.length = 0;
  applyDocZoomDefault(1, false);
  useDocZooms.setState({ zooms: {}, loose: {} });
  useShownZoom.setState({ byTab: {} });
  usePdfStore.setState({ sessions: {}, refs: {} });
  useLayout.setState({ focusMode: false });
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

const CARD = Math.floor(PAGE_H * PX), STEP = CARD + GAP;
const stateKey = () => draftKeyOf(`file:${REF.notebook}:${REF.path}`);
const scrollTo = async (top: number) => {
  await act(async () => { area().scrollTop = top; area().dispatchEvent(new Event("scroll")); });
  await settle(30);
};

describe("the last-read place", () => {
  it("keeps the page, how far down it and the zoom 1 second after the reader stops scrolling", async () => {
    await mount();
    await scrollTo(STEP + CARD / 2);
    expect(puts).toHaveLength(0);
    await settle(1100);
    expect(puts).toHaveLength(1);
    expect(puts[0].key).toBe(await stateKey());
    expect(puts[0].value).toMatchObject({ page: 2, frac: 0.5, zoom: 1 });
  });

  it("keeps the place when the tab closes, without waiting for the second", async () => {
    await mount();
    await scrollTo(2 * STEP);
    await act(async () => root!.unmount());
    root = null;
    await settle(10);
    expect(puts[puts.length - 1]?.value).toMatchObject({ page: 3, frac: 0 });
  });

  it("brings the reader back to it when the PDF opens again", async () => {
    kept.set(await stateKey(), { page: 3, frac: 0.5, zoom: 1, at: 1 });
    await mount();
    await until(() => area().scrollTop > 0);
    expect(area().scrollTop).toBe(2 * STEP + CARD / 2);
    // Arriving is not reading: the restored place is not written again until the reader moves.
    await settle(1100);
    expect(puts).toHaveLength(0);
  });

  it("restores the zoom with it", async () => {
    kept.set(await stateKey(), { page: 1, frac: 0, zoom: 2, at: 1 });
    await mount();
    await until(() => docZoomOf(tab()) === 2);
    expect(status()).toBe("200%");
  });

  it("goes where a link asked, not where the reader left off", async () => {
    kept.set(await stateKey(), { page: 3, frac: 0.5, zoom: 1, at: 1 });
    requestPdfPage(REF, 2);
    await mount();
    await settle(300);
    expect(jumped).toContain("2");
    expect(area().scrollTop).toBe(0);
  });

  it("goes to the last page when the file has fewer pages than it did", async () => {
    kept.set(await stateKey(), { page: 40, frac: 0.7, zoom: 1, at: 1 });
    await mount();
    await until(() => area().scrollTop > 0);
    expect(area().scrollTop).toBe(2 * STEP);
  });

  it("ignores a damaged place", async () => {
    kept.set(await stateKey(), { page: "three", frac: "x" });
    await mount();
    await settle(100);
    expect(area().scrollTop).toBe(0);
  });

  it("keeps a zoom change that moved nothing", async () => {
    await mount();
    await settle(50);
    await act(async () => setDocZoomOf(tab(), 1.5));
    await settle(1100);
    expect(puts).toHaveLength(1);
    expect(puts[0].value).toMatchObject({ page: 1, zoom: 1.5 });
  });
});
