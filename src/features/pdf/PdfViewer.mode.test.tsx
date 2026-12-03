// @vitest-environment jsdom
// PDF-2 Stage D in the PDF view: the page colour control, how the choice is kept (for the user, and for the file it was made in), and that the
// colour is only a rule on the page canvas: the drawing request, the session and the thumbnails never see it.
import { PDFDocument } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let samplePdfBytes: Uint8Array;
const renders: Record<string, unknown>[] = [];
const PAGE_W = 612, PAGE_H = 792;

function mockDocTask() {
  return {
    promise: Promise.resolve({
      numPages: 2,
      getOutline: async () => null,
      getPage: async () => ({
        rotate: 0,
        getViewport: ({ scale }: { scale: number }) => ({
          width: PAGE_W * scale, height: PAGE_H * scale, transform: [scale, 0, 0, -scale, 0, PAGE_H * scale],
          convertToPdfPoint: (vx: number, vy: number) => [vx / scale, PAGE_H - vy / scale],
          convertToViewportPoint: (px: number, py: number) => [px * scale, (PAGE_H - py) * scale],
        }),
        render: (args: Record<string, unknown>) => { renders.push(args); return { promise: Promise.resolve(), cancel: () => {} }; },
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
HTMLElement.prototype.scrollIntoView = function () {};
// Where the cards are: one under the other, 20 px apart, the area at the top.
const scrolled = new WeakMap<Element, number>();
Object.defineProperty(HTMLElement.prototype, "scrollTop", { configurable: true, get() { return scrolled.get(this) ?? 0; }, set(v: number) { scrolled.set(this, v); } });
HTMLElement.prototype.getBoundingClientRect = function () {
  const area = this.closest?.(".pdf-pages-scroll") as HTMLElement | null;
  if (this.classList.contains("pdf-pages-scroll")) return new DOMRect(0, 0, 1000, 600);
  if (this.classList.contains("pdf-page-card") && area) {
    const h = parseFloat(this.style.height) || 0, w = parseFloat(this.style.width) || 0;
    return new DOMRect(0, Number(this.dataset.pdfIndex) * (h + 20) - area.scrollTop, w, h);
  }
  return new DOMRect();
};

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { FileTab } = await import("../notes/FileTab");
const { useWorkspace } = await import("../../workspace/store");
const { useLayout } = await import("../../shell/layout");
const { usePdfStore } = await import("./store");
const { draftKeyOf } = await import("../../documents/keys");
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
  await until(() => el.querySelectorAll(".pdf-page-card").length === 2);
  await settle(30);
}
const area = () => el.querySelector<HTMLElement>(".pdf-pages-scroll")!;
const picker = () => el.querySelector<HTMLSelectElement>("select[aria-label='Page colour']")!;
const choose = async (value: string) => {
  await act(async () => {
    picker().value = value;
    picker().dispatchEvent(new Event("change", { bubbles: true }));
  });
};
const stateKey = () => draftKeyOf(`file:${REF.notebook}:${REF.path}`);

beforeEach(async () => {
  const doc = await PDFDocument.create();
  for (let i = 0; i < 2; i++) doc.addPage([PAGE_W, PAGE_H]);
  samplePdfBytes = await doc.save();
  localStorage.clear();
  kept.clear();
  puts.length = 0;
  renders.length = 0;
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

describe("the page colour control", () => {
  it("is a named select in the toolbar with light, night and sepia, light first", async () => {
    await mount();
    const select = picker();
    expect(select).not.toBeNull();
    expect(select.closest("[role=toolbar]")?.getAttribute("aria-label")).toBe("PDF controls");
    expect([...select.options].map((o) => o.textContent)).toEqual(["Light", "Night", "Sepia"]);
    expect(select.value).toBe("light");
    expect(area().dataset.pdfMode).toBe("light");
    // A tab stop of its own: a select is reached and changed with the keyboard.
    expect(select.tabIndex).toBe(0);
    expect(select.disabled).toBe(false);
  });

  it("switches the area to night and sepia at once", async () => {
    await mount();
    await choose("night");
    expect(area().dataset.pdfMode).toBe("night");
    await choose("sepia");
    expect(area().dataset.pdfMode).toBe("sepia");
    expect(picker().value).toBe("sepia");
  });

  it("keeps the choice for the user: another PDF, and a new run, open in it", async () => {
    await mount();
    await choose("night");
    expect(JSON.parse(localStorage.getItem("hivemind.pdfView")!).state.mode).toBe("night");
    await act(async () => root!.unmount());
    root = null;
    document.body.innerHTML = "";
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
    kept.clear();
    await mount();
    expect(area().dataset.pdfMode).toBe("night");
  });

  it("keeps the colour chosen in a file with its place, 1 second after the choice", async () => {
    await mount();
    expect(puts).toHaveLength(0);
    await choose("sepia");
    expect(puts).toHaveLength(0);
    await settle(1100);
    expect(puts).toHaveLength(1);
    expect(puts[0].key).toBe(await stateKey());
    expect(puts[0].value).toMatchObject({ page: 1, mode: "sepia" });
  });

  it("opens a file in the colour it was last read in, over the user's choice, without writing it again", async () => {
    usePdfView.setState({ mode: "night" });
    kept.set(await stateKey(), { page: 1, frac: 0, zoom: 1, mode: "sepia", at: 1 });
    await mount();
    await until(() => area().dataset.pdfMode === "sepia");
    expect(picker().value).toBe("sepia");
    await settle(1100);
    expect(puts).toHaveLength(0);
    // The user's own choice is left as it was.
    expect(usePdfView.getState().mode).toBe("night");
  });

  it("does not pin a colour to a file the reader never changed it in", async () => {
    usePdfView.setState({ mode: "night" });
    await mount();
    expect(area().dataset.pdfMode).toBe("night");
    await act(async () => { area().scrollTop = 100; area().dispatchEvent(new Event("scroll")); });
    await settle(1100);
    expect(puts.length).toBeGreaterThan(0);
    expect(puts[puts.length - 1].value).not.toHaveProperty("mode");
  });

  it("writing the choice again after a change back to the restored colour is still kept", async () => {
    kept.set(await stateKey(), { page: 1, frac: 0, zoom: 1, mode: "sepia", at: 1 });
    await mount();
    await until(() => area().dataset.pdfMode === "sepia");
    await choose("night");
    await settle(1100);
    await choose("sepia");
    await settle(1100);
    expect(puts.map((p) => (p.value as { mode?: string }).mode)).toEqual(["night", "sepia"]);
  });
});

describe("the colour is a view, not a document change", () => {
  it("draws the page with no colour option and leaves the session untouched", async () => {
    await mount();
    await settle(50);
    const before = renders.length;
    const versionBefore = Object.values(usePdfStore.getState().sessions)[0].version;
    expect(before).toBeGreaterThan(0);
    await choose("night");
    await settle(300);
    for (const args of renders) {
      expect(Object.keys(args).sort()).toEqual(["annotationMode", "canvas", "viewport"]);
    }
    const session = Object.values(usePdfStore.getState().sessions)[0];
    expect(session.past).toHaveLength(0);
    expect(session.version).toBe(versionBefore);
    expect(session.edits.markups ?? []).toHaveLength(0);
    expect(tab().kind).toBe("file");
    expect(useWorkspace.getState().dirty).toEqual({});
  });
});
