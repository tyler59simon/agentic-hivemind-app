// @vitest-environment jsdom
// DOC-ZOOM in the PDF view: the zoom belongs to the document, 100% is real size (pdf.js scale = zoom x 96/72), Fit width and Fit page follow
// the size of the scrolling area and page 1, the cards change size at once while the canvases are drawn again a moment later, and the
// reader keeps their place. jsdom lays nothing out, so the sizes below are what the tests say they are.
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
const { usePdfStore } = await import("./store");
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
const cards = () => [...el.querySelectorAll<HTMLElement>(".pdf-page-card")];
const cardWidth = () => parseFloat(cards()[0].style.width);
const shown = () => useShownZoom.getState().byTab[tab().id];
const status = () => el.querySelector(".zoom-control [role=status]")!.textContent;
const area = () => el.querySelector<HTMLElement>(".pdf-pages-scroll")!;
const lastScale = () => scales[scales.length - 1];
const refresh = () => act(async () => { observers.forEach((cb) => cb()); });

beforeEach(async () => {
  const doc = await PDFDocument.create();
  for (let i = 0; i < 3; i++) doc.addPage([PAGE_W, PAGE_H]);
  samplePdfBytes = await doc.save();
  scales.length = 0;
  layout.w = 1000; layout.h = 600; layout.sidebar = 216;
  localStorage.clear();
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

describe("the PDF view's zoom", () => {
  it("draws 100% at real size: pdf.js scale is the zoom times 96/72, and the page is 816 pixels wide", async () => {
    await mount();
    expect(lastScale()).toBeCloseTo(PX, 5);
    expect(cardWidth()).toBe(Math.floor(PAGE_W * PX));
    expect(parseFloat(cards()[0].style.height)).toBe(Math.floor(PAGE_H * PX));
    expect(status()).toBe("100%");
    expect(shown()).toBe(1);
  });

  it("starts at the default zoom of Settings, and a document keeps its own over a remount", async () => {
    applyDocZoomDefault(1.5, false);
    await mount();
    expect(lastScale()).toBeCloseTo(1.5 * PX, 5);
    await act(async () => setDocZoomOf(tab(), 2));
    await settle(200);
    expect(lastScale()).toBeCloseTo(2 * PX, 5);
    expect(status()).toBe("200%");
    await act(async () => root!.unmount());
    root = null;
    document.body.innerHTML = "";
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }] });
    scales.length = 0;
    await mount();
    expect(docZoomOf(tab())).toBe(2);
    expect(lastScale()).toBeCloseTo(2 * PX, 5);
    expect(cardWidth()).toBe(Math.floor(PAGE_W * 2 * PX));
  });

  it("zooms with the control's buttons and presets, the same zoom the keys use", async () => {
    await mount();
    await act(async () => el.querySelector<HTMLButtonElement>('.zoom-control button[aria-label="Zoom in"]')!.click());
    expect(docZoomOf(tab())).toBe(1.1);
    await act(async () => el.querySelector<HTMLButtonElement>('.zoom-control button[aria-label="Zoom presets"]')!.click());
    const items = [...document.querySelectorAll<HTMLElement>("[role=menu] [role^=menuitem]")].map((i) => i.textContent);
    expect(items).toContain("Fit page");
    expect(items).toContain("Fit width");
  });

  it("has no buttons of its own for zoom: the control is the one", async () => {
    await mount();
    expect(el.querySelectorAll('.pdf-toolbar button[aria-label="Zoom in"]')).toHaveLength(1);
    expect(el.querySelectorAll('.pdf-toolbar button[aria-label="Zoom out"]')).toHaveLength(1);
  });

  it("fits the width of the area (less the sidebar) to page 1", async () => {
    await mount();
    await act(async () => setDocZoomOf(tab(), "fit-width"));
    await settle(200);
    const room = layout.w - layout.sidebar;
    const zoom = Math.round((room / (PAGE_W * PX)) * 1000) / 1000;
    expect(shown()).toBe(zoom);
    expect(status()).toBe(`${Math.round(zoom * 100)}%`);
    expect(lastScale()).toBeCloseTo(zoom * PX, 5);
    expect(cardWidth()).toBe(Math.floor(PAGE_W * zoom * PX));
    // It fills the room, to the pixel.
    expect(Math.abs(cardWidth() - room)).toBeLessThanOrEqual(1);
  });

  it("fits a whole page with Fit page: the smaller of the width and height fits", async () => {
    await mount();
    await act(async () => setDocZoomOf(tab(), "fit-page"));
    await settle(200);
    const room = layout.w - layout.sidebar;
    const byHeight = layout.h / (PAGE_H * PX), byWidth = room / (PAGE_W * PX);
    expect(byHeight).toBeLessThan(byWidth);
    expect(shown()).toBe(Math.round(byHeight * 1000) / 1000);
    expect(parseFloat(cards()[0].style.height)).toBeLessThanOrEqual(layout.h);
    layout.h = 5000;
    await refresh();
    expect(shown()).toBe(Math.round(byWidth * 1000) / 1000);
  });

  it("follows a resize of the area", async () => {
    await mount();
    await act(async () => setDocZoomOf(tab(), "fit-width"));
    await settle(200);
    const before = shown();
    layout.w = 1400;
    await refresh();
    expect(shown()).toBeGreaterThan(before!);
    expect(shown()).toBe(Math.round(((1400 - layout.sidebar) / (PAGE_W * PX)) * 1000) / 1000);
  });

  it("fits again when the sidebar opens or closes", async () => {
    await mount();
    await act(async () => setDocZoomOf(tab(), "fit-width"));
    await settle(200);
    const withSidebar = shown();
    await act(async () => el.querySelector<HTMLButtonElement>('.pdf-toolbar button[title="Pages"]')!.click());
    expect(el.querySelector(".pdf-sidebar")).toBeNull();
    expect(shown()).toBe(Math.round((layout.w / (PAGE_W * PX)) * 1000) / 1000);
    expect(shown()).toBeGreaterThan(withSidebar!);
    await act(async () => el.querySelector<HTMLButtonElement>('.pdf-toolbar button[title="Pages"]')!.click());
    expect(shown()).toBe(withSidebar);
  });

  it("steps from the percent a fit mode shows", async () => {
    await mount();
    await act(async () => setDocZoomOf(tab(), "fit-width"));
    await settle(200);
    const fit = shown()!;
    await act(async () => el.querySelector<HTMLButtonElement>('.zoom-control button[aria-label="Zoom in"]')!.click());
    const next = docZoomOf(tab()) as number;
    expect(next).toBeGreaterThan(fit);
    expect(next).toBeLessThanOrEqual(1.25);
  });

  it("gives the cards their new size at once and draws the canvases again only after the zoom has stood still", async () => {
    await mount();
    scales.length = 0;
    await act(async () => setDocZoomOf(tab(), 1.5));
    expect(cardWidth()).toBe(Math.floor(PAGE_W * 1.5 * PX));
    expect(scales).toEqual([]);
    // Another step before the wait is over restarts it.
    await settle(80);
    await act(async () => setDocZoomOf(tab(), 2));
    await settle(80);
    expect(scales).toEqual([]);
    expect(cardWidth()).toBe(Math.floor(PAGE_W * 2 * PX));
    await settle(150);
    expect(scales.length).toBeGreaterThan(0);
    expect(scales.every((s) => Math.abs(s - 2 * PX) < 1e-6 || Math.abs(s - 2 * PX * 1) < 1e-6)).toBe(true);
  });

  it("stretches what is drawn to the new card size until it is drawn again", async () => {
    await mount();
    const inner = () => cards()[0].querySelector<HTMLElement>(".pdf-page-inner")!;
    expect(inner().style.transform).toBe("");
    await act(async () => setDocZoomOf(tab(), 1.5));
    expect(inner().style.transform).toBe("scale(1.5)");
    await settle(200);
    expect(inner().style.transform).toBe("");
  });

  it("keeps the reading position over a zoom: the same page and the same share of it", async () => {
    await mount();
    const h = parseFloat(cards()[0].style.height);
    // The area's top edge is half way down page 2 (index 1).
    area().scrollTop = (h + GAP) + h * 0.5;
    await act(async () => setDocZoomOf(tab(), 1.5));
    const h2 = parseFloat(cards()[0].style.height);
    expect(h2).toBeGreaterThan(h);
    expect(area().scrollTop).toBeCloseTo((h2 + GAP) + h2 * 0.5, 3);
    await act(async () => setDocZoomOf(tab(), 0.75));
    const h3 = parseFloat(cards()[0].style.height);
    expect(area().scrollTop).toBeCloseTo((h3 + GAP) + h3 * 0.5, 3);
  });

  it("keeps the middle of the width, so a wide page stays in view", async () => {
    await mount();
    const room = layout.w - layout.sidebar;
    const before = cardWidth() + 40;
    area().scrollLeft = 20;
    const across = (20 + room / 2) / before;
    await act(async () => setDocZoomOf(tab(), 2));
    const after = cardWidth() + 40;
    expect(after).toBeGreaterThan(before);
    expect(area().scrollLeft).toBeCloseTo(across * after - room / 2, 3);
    expect(area().scrollLeft).toBeGreaterThan(20);
  });

  it("leaves its report alone when the view goes away", async () => {
    await mount();
    const id = tab().id;
    expect(useShownZoom.getState().byTab[id]).toBe(1);
    await act(async () => root!.unmount());
    root = null;
    expect(useShownZoom.getState().byTab[id]).toBeUndefined();
  });

  it("still takes the viewer's own keys: Ctrl+F opens the search", async () => {
    await mount();
    await act(async () => { el.querySelector(".pdf-shell")!.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true })); });
    expect(el.querySelector('input[aria-label="Search PDF text"]')).not.toBeNull();
  });
});

describe("the PDF view in focus mode", () => {
  const pagesButton = () => el.querySelector<HTMLButtonElement>('.pdf-toolbar button[title="Pages"]');

  it("does not draw the pages list while focus mode is on, and brings it back as it was on exit", async () => {
    await mount();
    expect(el.querySelector(".pdf-sidebar")).not.toBeNull();
    await act(async () => useLayout.getState().setFocusMode(true));
    expect(el.querySelector(".pdf-sidebar")).toBeNull();
    expect(pagesButton()).toBeNull();
    // The rest of the toolbar stays, the zoom control with it.
    expect(el.querySelector(".pdf-toolbar .zoom-control")).not.toBeNull();
    expect(el.querySelector('.pdf-toolbar button[aria-label="Next page"]')).not.toBeNull();
    await act(async () => useLayout.getState().setFocusMode(false));
    expect(el.querySelector(".pdf-sidebar")).not.toBeNull();
    expect(pagesButton()!.className).toBe("on");
  });

  it("keeps a sidebar the reader had closed closed after focus mode", async () => {
    await mount();
    await act(async () => pagesButton()!.click());
    expect(el.querySelector(".pdf-sidebar")).toBeNull();
    await act(async () => useLayout.getState().setFocusMode(true));
    await act(async () => useLayout.getState().setFocusMode(false));
    expect(el.querySelector(".pdf-sidebar")).toBeNull();
    expect(pagesButton()!.className).toBe("");
  });

  it("fits the page again when the list goes and when it comes back", async () => {
    await mount();
    await act(async () => setDocZoomOf(tab(), "fit-width"));
    await settle(200);
    const withList = shown()!;
    await act(async () => useLayout.getState().setFocusMode(true));
    expect(shown()).toBe(Math.round((layout.w / (PAGE_W * PX)) * 1000) / 1000);
    expect(shown()).toBeGreaterThan(withList);
    await settle(200);
    expect(lastScale()).toBeCloseTo(shown()! * PX, 5);
    await act(async () => useLayout.getState().setFocusMode(false));
    expect(shown()).toBe(withList);
  });
});
