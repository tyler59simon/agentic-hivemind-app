// @vitest-environment jsdom
// DOC-ZOOM in the Word preview: the control replaces the old buttons, the zoom belongs to the document, Fit width and Fit page use the
// rendered page, and the scaled box takes its scaled size in the layout so the area scrolls over all of it. jsdom lays nothing out, so
// the sizes below are what the tests say they are.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Range.prototype.getClientRects = function () { return [] as unknown as DOMRectList; };
Range.prototype.getBoundingClientRect = function () { return new DOMRect(); };

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("docx-preview", () => ({
  renderAsync: vi.fn(async (_data: ArrayBuffer, el: HTMLElement) => { el.innerHTML = '<div class="docx-wrapper"><section>Rendered Word Layout</section></div>'; }),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    switch (cmd) {
      case "notebooks_list": return [{ id: "nb-1", path: "C:\\nb", title: "Notebook", added: "" }];
      case "docx_read": return { doc: { type: "doc", content: [{ type: "paragraph" }] }, media: {}, sha256: "sha", size: 4096, mtimeMs: 1, readOnly: null, warnings: [], hasHeadersFooters: false };
      case "docx_raw": return new ArrayBuffer(16);
      default: return null;
    }
  }),
}));

const layout = { w: 1000, h: 700, pageW: 816, pageH: 1056, docW: 816, docH: 2200 };
const size = (el: HTMLElement) => {
  if (el.classList.contains("docx-preview-scroll")) return { w: layout.w, h: layout.h };
  if (el.classList.contains("docx-preview-zoomed")) return { w: layout.docW, h: layout.docH };
  if (el.tagName === "SECTION") return { w: layout.pageW, h: layout.pageH };
  return { w: 0, h: 0 };
};
Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get() { return size(this).w; } });
Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get() { return size(this).h; } });
Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get() { return size(this).w; } });
Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get() { return size(this).h; } });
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
const { useDocxStore } = await import("./store");
const { applyDocZoomDefault, docZoomOf, setDocZoomOf, useDocZooms, useShownZoom } = await import("../../lib/docZoom");

let root: Root | null = null;
let el: HTMLElement;
const REF = { notebook: "nb-1", path: "Spec.docx" };
const tab = () => useWorkspace.getState().panes[0].tabs[0];
const settle = (ms = 0) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
async function until(check: () => unknown) {
  for (let i = 0; i < 150; i++) {
    if (check()) return;
    await settle(20);
  }
  throw new Error("timed out");
}
async function mount() {
  useWorkspace.getState().openTab({ kind: "file", file: REF, mode: "preview" });
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => { root!.render(<QueryClientProvider client={new QueryClient()}><FileTab tab={tab()} /></QueryClientProvider>); });
  await until(() => el.textContent?.includes("Rendered Word Layout"));
  await settle(30);
}
const scale = () => el.querySelector<HTMLElement>(".docx-preview-scale")!;
const zoomed = () => el.querySelector<HTMLElement>(".docx-preview-zoomed")!;
const status = () => el.querySelector(".docx-preview-bar .zoom-control [role=status]")!.textContent;
const shown = () => useShownZoom.getState().byTab[tab().id];
const refresh = () => act(async () => { observers.forEach((cb) => cb()); });

beforeEach(() => {
  Object.assign(layout, { w: 1000, h: 700, pageW: 816, pageH: 1056, docW: 816, docH: 2200 });
  localStorage.clear();
  applyDocZoomDefault(1, false);
  useDocZooms.setState({ zooms: {}, loose: {} });
  useShownZoom.setState({ byTab: {} });
  useDocxStore.setState({ sessions: {}, refs: {} });
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

describe("the Word preview's zoom", () => {
  it("has the document zoom control in place of the four fixed buttons", async () => {
    await mount();
    const bar = el.querySelector(".docx-preview-bar")!;
    expect(bar.querySelectorAll(".zoom-control")).toHaveLength(1);
    expect([...bar.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("75%");
    expect(status()).toBe("100%");
  });

  it("opens at the default zoom, and keeps a zoom with the document over a remount", async () => {
    applyDocZoomDefault(1.25, false);
    await mount();
    expect(status()).toBe("125%");
    expect(zoomed().style.transform).toBe("scale(1.25)");
    await act(async () => setDocZoomOf(tab(), 0.75));
    expect(zoomed().style.transform).toBe("scale(0.75)");
    await act(async () => root!.unmount());
    root = null;
    document.body.innerHTML = "";
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }] });
    await mount();
    expect(docZoomOf(tab())).toBe(0.75);
    expect(zoomed().style.transform).toBe("scale(0.75)");
  });

  it("zooms with the control", async () => {
    await mount();
    await act(async () => el.querySelector<HTMLButtonElement>('.docx-preview-bar button[aria-label="Zoom in"]')!.click());
    expect(docZoomOf(tab())).toBe(1.1);
    expect(status()).toBe("110%");
    await act(async () => el.querySelector<HTMLButtonElement>('.docx-preview-bar button[aria-label="Zoom presets"]')!.click());
    expect([...document.querySelectorAll("[role=menu] [role^=menuitem]")].map((i) => i.textContent)).toContain("Fit page");
  });

  it("takes its scaled size in the layout, so the area scrolls over all of it", async () => {
    await mount();
    expect([scale().style.width, scale().style.height]).toEqual(["816px", "2200px"]);
    await act(async () => setDocZoomOf(tab(), 2));
    expect([scale().style.width, scale().style.height]).toEqual(["1632px", "4400px"]);
    expect(zoomed().style.transform).toBe("scale(2)");
    await act(async () => setDocZoomOf(tab(), 0.5));
    expect([scale().style.width, scale().style.height]).toEqual(["408px", "1100px"]);
  });

  it("fits the width of the area to the first rendered page", async () => {
    await mount();
    await act(async () => setDocZoomOf(tab(), "fit-width"));
    const zoom = Math.round((1000 / 816) * 1000) / 1000;
    expect(shown()).toBe(zoom);
    expect(status()).toBe(`${Math.round(zoom * 100)}%`);
    expect(zoomed().style.transform).toBe(`scale(${zoom})`);
    layout.w = 600;
    await refresh();
    expect(shown()).toBe(Math.round((600 / 816) * 1000) / 1000);
  });

  it("fits the whole first page with Fit page: the smaller of the width and height fits", async () => {
    await mount();
    await act(async () => setDocZoomOf(tab(), "fit-page"));
    expect(shown()).toBe(Math.round((700 / 1056) * 1000) / 1000);
    layout.h = 3000;
    await refresh();
    expect(shown()).toBe(Math.round((1000 / 816) * 1000) / 1000);
  });

  it("steps from the percent a fit mode shows", async () => {
    await mount();
    await act(async () => setDocZoomOf(tab(), "fit-width"));
    await act(async () => el.querySelector<HTMLButtonElement>('.docx-preview-bar button[aria-label="Zoom out"]')!.click());
    expect(docZoomOf(tab())).toBe(1.1);
  });

  it("tells the pane what it draws at, and stops when it goes away", async () => {
    await mount();
    expect(shown()).toBe(1);
    await act(async () => root!.unmount());
    root = null;
    expect(useShownZoom.getState().byTab[tab().id]).toBeUndefined();
  });
});
