// @vitest-environment jsdom
// The PDF view draws its pages when an earlier document is thrown away while pages are still being asked of it (PDFDRAW-1). React's
// StrictMode, a reload and a password retry all open the file twice; the first document's worker is stopped, and a pdf.js call sent to a
// stopped worker never answers. The page cards must neither draw from that document nor wait behind its unanswered calls.
import { PDFDocument } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode, act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let samplePdfBytes: Uint8Array;
const PAGE_W = 612, PAGE_H = 792;
// Which document each drawn page came from.
const drawnFrom: number[] = [];
let opened = 0;
// How long the nth document opened takes to load, and the documents whose worker is too busy to answer for page requests.
let loadDelay: (n: number) => number = () => 0;
let busy = new Set<number>();

// A document whose calls answer a moment later, as the worker does, and never once it is destroyed.
function mockDocTask() {
  const n = ++opened;
  let destroyed = false;
  const never = new Promise<never>(() => {});
  const later = <T,>(value: T) => new Promise<T>((resolve) => setTimeout(() => { if (!destroyed && !busy.has(n)) resolve(value); }, 10));
  const page = {
    rotate: 0,
    getViewport: ({ scale }: { scale: number }) => ({
      width: PAGE_W * scale, height: PAGE_H * scale, transform: [scale, 0, 0, -scale, 0, PAGE_H * scale],
      convertToPdfPoint: (vx: number, vy: number) => [vx / scale, PAGE_H - vy / scale],
      convertToViewportPoint: (px: number, py: number) => [px * scale, (PAGE_H - py) * scale],
    }),
    render: () => { drawnFrom.push(n); return { promise: destroyed ? never : Promise.resolve(), cancel: () => {} }; },
    getTextContent: () => (destroyed ? never : later({ items: [] })),
  };
  const doc = {
    numPages: 3,
    getOutline: async () => null,
    getPage: () => (destroyed ? never : later(page)),
  };
  return {
    promise: new Promise<typeof doc>((resolve) => setTimeout(() => resolve(doc), loadDelay(n))),
    destroy: async () => { destroyed = true; },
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
(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { FileTab } = await import("../notes/FileTab");
const { useWorkspace } = await import("../../workspace/store");
const { usePdfStore } = await import("./store");

let root: Root | null = null;
let el: HTMLElement;
const tab = () => useWorkspace.getState().panes[0].tabs[0];
const settle = (ms = 0) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const canvases = () => [...el.querySelectorAll<HTMLCanvasElement>(".pdf-page-card canvas")];

beforeEach(async () => {
  const doc = await PDFDocument.create();
  for (let i = 0; i < 3; i++) doc.addPage([PAGE_W, PAGE_H]);
  samplePdfBytes = await doc.save();
  drawnFrom.length = 0;
  opened = 0;
  loadDelay = () => 0;
  busy = new Set();
  localStorage.clear();
  usePdfStore.setState({ sessions: {}, refs: {} });
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

async function mount(strict: boolean) {
  useWorkspace.getState().openTab({ kind: "file", file: { notebook: "nb-1", path: "Report.pdf" }, mode: "preview" });
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const view = <QueryClientProvider client={new QueryClient()}><FileTab tab={tab()} /></QueryClientProvider>;
  await act(async () => { root!.render(strict ? <StrictMode>{view}</StrictMode> : view); });
}
// A canvas never drawn keeps the default 300x150.
const allDrawn = () => canvases().length === 3 && canvases().every((c) => c.width !== 300);
async function untilDrawn() {
  for (let i = 0; i < 50 && !allDrawn(); i++) await settle(20);
}

describe("drawing the pages of a PDF", () => {
  it("draws every page from the open document when the load StrictMode threw away finishes last", async () => {
    // The first load belongs to the effect StrictMode cleans up at once; it finishes after the second but before its pages answer, as it did in the dev app.
    loadDelay = (n) => (n === 1 ? 3 : 0);
    await mount(true);
    await untilDrawn();

    expect(opened).toBe(2);
    expect(allDrawn()).toBe(true);
    expect(new Set(drawnFrom)).toEqual(new Set([2]));
  });

  it("draws the pages again from the new document when the file is reloaded while page requests are still out", async () => {
    busy = new Set([1]);
    await mount(false);
    for (let i = 0; i < 50 && canvases().length < 3; i++) await settle(20);
    await settle(50);
    expect(drawnFrom).toEqual([]);

    // The file changed on disk: the session gets its new bytes, and the view closes the first document and opens the second.
    await act(async () => {
      usePdfStore.setState((s) => ({
        sessions: Object.fromEntries(Object.entries(s.sessions).map(([k, v]) => [k, { ...v, baseBytes: v.baseBytes!.slice() }])),
      }));
    });
    await untilDrawn();

    expect(opened).toBe(2);
    expect(allDrawn()).toBe(true);
    expect(new Set(drawnFrom)).toEqual(new Set([2]));
  });
});
