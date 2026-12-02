// @vitest-environment jsdom
// PDF-1 Stage A: each drawn page (the one page of the test file) gets the pdf.js text layer (selectable text, sized by CSS from the drawn scale, never rebuilt by a zoom,
// and out of the way of a drawing tool) and the annotation layer for the annotations other apps put in the file. pdf.js's own layers are
// replaced by fakes that record how they were built; the annotation data is what the real pdf.js reads from a PDF made with pdf-lib.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { pdfWithAnnotations, pdfWithBareNote } from "./annotatedPdf.testutil";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PAGE_W = 612, PAGE_H = 792, PX = 96 / 72;
let pdfBytes: Uint8Array;
let pageAnnotations: unknown[] = [];
// Each test opens its own document, whose pages are new objects.
let docEpoch = 0;
let userUnit = 1;
let annotationCalls = 0;
let annotationsHang = false;
const renderArgs: { annotationMode?: number }[] = [];
const textLayers: { container: HTMLElement; rotation: number; text: unknown }[] = [];
const annotationRenders: { annotations: { subtype: string }[]; linkService: unknown }[] = [];

const TEXT = { items: [{ str: "Hello", transform: [12, 0, 0, 12, 72, 700] }, { str: "", transform: [12, 0, 0, 12, 72, 700] }, { str: "world", transform: [12, 0, 0, 12, 120, 700] }], styles: {} };

vi.mock("../../lib/pdfjs", () => {
  class FakeTextLayer {
    textDivs: HTMLElement[] = [];
    textContentItemsStr: string[] = [];
    constructor(public o: { textContentSource: typeof TEXT; container: HTMLElement; viewport: { rotation: number } }) {
      textLayers.push({ container: o.container, rotation: o.viewport.rotation, text: o.textContentSource });
    }
    async render() {
      for (const it of this.o.textContentSource.items) {
        const span = document.createElement("span");
        span.textContent = it.str;
        this.textDivs.push(span);
        this.textContentItemsStr.push(it.str);
        if (it.str) this.o.container.append(span);
      }
    }
    cancel() {}
  }
  class FakeAnnotationLayer {
    constructor(public o: { div: HTMLElement; linkService: unknown }) {}
    async render(p: { annotations: { subtype: string }[] }) {
      annotationRenders.push({ annotations: p.annotations, linkService: this.o.linkService });
      for (const a of p.annotations) {
        const section = document.createElement("section");
        section.className = `${a.subtype.toLowerCase()}Annotation`;
        section.append(document.createElement("a"));
        this.o.div.append(section);
      }
    }
  }
  // As in pdf.js, asking for a page again gives the same object.
  const makePage = () => ({
    rotate: 0,
    getViewport: ({ scale, rotation = 0 }: { scale: number; rotation?: number }) => {
      const vp = {
        scale, rotation, userUnit, width: PAGE_W * scale, height: PAGE_H * scale, transform: [scale, 0, 0, -scale, 0, PAGE_H * scale],
        convertToPdfPoint: (vx: number, vy: number) => [vx / scale, PAGE_H - vy / scale],
        convertToViewportPoint: (px: number, py: number) => [px * scale, (PAGE_H - py) * scale],
        clone: () => vp,
      };
      return vp;
    },
    render: (args: { annotationMode?: number }) => { renderArgs.push(args); return { promise: Promise.resolve(), cancel: () => {} }; },
    getTextContent: async () => TEXT,
    getAnnotations: () => { annotationCalls++; return annotationsHang ? new Promise(() => {}) : Promise.resolve(pageAnnotations); },
  });
  let cached: ReturnType<typeof makePage> | null = null;
  let cachedFor = -1;
  return {
    loadPdfjs: vi.fn(async () => ({ PDFDataRangeTransport: class {}, TextLayer: FakeTextLayer, AnnotationLayer: FakeAnnotationLayer })),
    openPdfJsDocument: vi.fn(async () => ({ promise: Promise.resolve({ numPages: 1, getOutline: async () => null, getPage: async () => { if (!cached || cachedFor !== docEpoch) { cached = makePage(); cachedFor = docEpoch; } return cached; } }), destroy: async () => {} })),
  };
});
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    switch (cmd) {
      case "notebooks_list": return [{ id: "nb-1", path: "C:\\nb", title: "Notebook", added: "" }];
      case "pdf_meta": return { sha256: "sha-pdf-1", size: pdfBytes.byteLength, mtimeMs: 1, readOnly: null, tooLarge: false };
      case "pdf_bytes": return pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength);
      default: return null;
    }
  }),
}));
Element.prototype.scrollIntoView = () => {};
(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { FileTab } = await import("../notes/FileTab");
const { useWorkspace } = await import("../../workspace/store");
const { usePdfStore } = await import("./store");
const { setDocZoomOf, useDocZooms } = await import("../../lib/docZoom");

let root: Root | null = null;
let el: HTMLElement;
const tab = () => useWorkspace.getState().panes[0].tabs[0];
const settle = (ms = 0) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
async function until(check: () => unknown) {
  for (let i = 0; i < 150; i++) {
    if (check()) return;
    await settle(20);
  }
  throw new Error("timed out: " + el.innerHTML.slice(0, 1500));
}
const layers = () => [...el.querySelectorAll<HTMLElement>(".pdf-text-layer")];
async function mount(mode: "preview" | "edit") {
  useWorkspace.getState().openTab({ kind: "file", file: { notebook: "nb-1", path: "Report.pdf" }, mode });
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => { root!.render(<QueryClientProvider client={new QueryClient()}><FileTab tab={tab()} /></QueryClientProvider>); });
  await until(() => layers().length === 1 && layers().every((l) => l.querySelector("span")));
}

beforeEach(async () => {
  pdfBytes = await pdfWithAnnotations();
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: pdfBytes.slice(), useWorkerFetch: false, disableFontFace: true });
  pageAnnotations = await (await (await task.promise).getPage(1)).getAnnotations({ intent: "display" });
  await task.destroy();
  docEpoch++;
  userUnit = 1;
  annotationCalls = 0;
  annotationsHang = false;
  renderArgs.length = 0;
  textLayers.length = 0;
  annotationRenders.length = 0;
  localStorage.clear();
  useDocZooms.setState({ zooms: {}, loose: {} });
  usePdfStore.setState({ sessions: {}, refs: {}, goto: {} });
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

describe("the text layer", () => {
  it("is built for the page from its text", async () => {
    await mount("preview");
    expect(textLayers).toHaveLength(1);
    expect(textLayers.every((t) => t.text === TEXT)).toBe(true);
    expect(layers().map((l) => l.textContent)).toEqual(["Helloworld"]);
  });

  it("is sized from the drawn scale, and a zoom changes that scale without building the layer again", async () => {
    await mount("preview");
    expect(layers()[0].style.getPropertyValue("--total-scale-factor")).toBe(String(PX));
    const built = textLayers.length;
    await act(async () => setDocZoomOf(tab(), 2));
    await until(() => layers()[0].style.getPropertyValue("--total-scale-factor") === String(2 * PX));
    expect(textLayers).toHaveLength(built);
    expect(layers()[0].textContent).toBe("Helloworld");
  });

  it("takes the pointer, so text can be selected, with no tool active", async () => {
    await mount("edit");
    expect(layers()[0].style.pointerEvents).toBe("auto");
  });

  it("gives the pointer up while a drawing tool is active, and takes it back with the Select tool", async () => {
    await mount("edit");
    const tool = (title: string) => el.querySelector<HTMLButtonElement>(`.pdf-toolbar button[title="${title}"]`)!;
    await act(async () => tool("Highlight").click());
    expect(layers().map((l) => l.style.pointerEvents)).toEqual(["none"]);
    await act(async () => tool("Freehand draw").click());
    expect(layers()[0].style.pointerEvents).toBe("none");
    await act(async () => [...el.querySelectorAll<HTMLButtonElement>(".pdf-toolbar button")].find((b) => b.textContent === "Select")!.click());
    expect(layers()[0].style.pointerEvents).toBe("auto");
  });

  it("marks search hits on the elements of the items with text", async () => {
    await mount("preview");
    await act(async () => el.querySelector(".pdf-shell")!.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true })));
    const input = el.querySelector<HTMLInputElement>('input[aria-label="Search PDF text"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "world");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await until(() => el.querySelector(".pdf-text-layer span.hit"));
    expect(el.querySelector(".pdf-text-layer span.hit")!.textContent).toBe("world");
  });
});

describe("annotations from other apps", () => {
  it("are drawn into the canvas from their appearance streams", async () => {
    await mount("preview");
    expect(renderArgs.length).toBeGreaterThan(0);
    expect(renderArgs.every((a) => a.annotationMode === 1)).toBe(true);
  });

  it("give the annotation layer the page's links, not the highlight that is already in the canvas", async () => {
    await mount("preview");
    await until(() => el.querySelector(".pdf-annot-layer section"));
    expect(pageAnnotations.map((a) => (a as { subtype: string }).subtype).sort()).toEqual(["Highlight", "Link"]);
    expect(annotationRenders.length).toBeGreaterThan(0);
    expect(annotationRenders.every((r) => r.annotations.map((a) => a.subtype).join() === "Link")).toBe(true);
    expect(el.querySelectorAll(".pdf-annot-layer .highlightAnnotation")).toHaveLength(0);
  });

  it("leave the links inert: no pointer, no tab stop, no navigation", async () => {
    await mount("preview");
    await until(() => el.querySelector(".pdf-annot-layer a"));
    await settle(30);
    expect(el.querySelector(".pdf-annot-layer a")!.getAttribute("tabindex")).toBe("-1");
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    el.querySelector(".pdf-annot-layer a")!.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
  });
});

describe("the layers on a page with a /UserUnit", () => {
  it("use the scale pdf.js draws the canvas at, the drawn scale times the user unit", async () => {
    userUnit = 2;
    await mount("preview");
    await until(() => el.querySelector(".pdf-annot-layer section"));
    expect(layers()[0].style.getPropertyValue("--total-scale-factor")).toBe(String(PX * 2));
    expect(el.querySelector<HTMLElement>(".pdf-annot-layer")!.style.getPropertyValue("--total-scale-factor")).toBe(String(PX * 2));
  });
});

describe("a sticky note with no appearance stream", () => {
  it("shows an icon whose title is the note text", async () => {
    const bytes = await pdfWithBareNote();
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = pdfjs.getDocument({ data: bytes.slice(), useWorkerFetch: false, disableFontFace: true });
    pageAnnotations = await (await (await task.promise).getPage(1)).getAnnotations({ intent: "display" });
    await task.destroy();
    await mount("preview");
    await until(() => el.querySelector(".pdf-note-icon"));
    expect(el.querySelector(".pdf-note-icon")!.getAttribute("title")).toBe("Reviewer: remember this");
    expect(el.querySelector(".pdf-annot-layer section")).toBeNull();
  });
});

describe("the annotation request", () => {
  it("is made once for the page however often it is drawn again", async () => {
    await mount("preview");
    await until(() => annotationCalls > 0);
    await act(async () => setDocZoomOf(tab(), 2));
    await until(() => layers()[0].style.getPropertyValue("--total-scale-factor") === String(2 * PX));
    await settle(50);
    expect(annotationCalls).toBe(1);
  });

  it("does not hold up the text layer", async () => {
    annotationsHang = true;
    await mount("preview");
    expect(layers()[0].textContent).toBe("Helloworld");
  });
});
