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
let signedFile = false;
let certifiedFile: 1 | 2 | 3 | null = null;
let saveFails = false;
const invokeLog: { cmd: string; args: unknown[] }[] = [];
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
  invoke: vi.fn(async (cmd: string, ...rest: unknown[]) => {
    invokeLog.push({ cmd, args: rest });
    switch (cmd) {
      case "notebooks_list": return [{ id: "nb-1", path: "C:\\nb", title: "Notebook", added: "" }];
      case "pdf_meta": return { sha256: "sha-pdf-1", size: pdfBytes.byteLength, mtimeMs: 1, readOnly: null, tooLarge: false, signed: signedFile, certified: certifiedFile };
      case "pdf_save": if (saveFails) throw new Error("disk full"); return { status: "saved", sha256: "sha-after-rewrite", size: 100, mtimeMs: 2 };
      case "pdf_append_markup": return new Uint8Array([37, 80, 68, 70]);
      case "pdf_annotate": return { status: "saved", sha256: "sha-after-append", size: 200, mtimeMs: 3 };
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
  signedFile = false;
  certifiedFile = null;
  saveFails = false;
  invokeLog.length = 0;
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

  it("gives the pointer up while a drawing tool is active, and takes it back with the Select tool; a markup tool needs the text, so it keeps it", async () => {
    await mount("edit");
    const tool = (title: string) => el.querySelector<HTMLButtonElement>(`.pdf-toolbar button[title="${title}"]`)!;
    await act(async () => tool("Highlight").click());
    expect(layers().map((l) => l.style.pointerEvents)).toEqual(["auto"]);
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

  it("leave the links out of the way in Edit mode: no tab stop, no navigation (links work in View mode, see PdfViewer.links.test.tsx)", async () => {
    await mount("edit");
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
  it("shows an icon whose title is the note text in Edit mode (View mode opens a popover instead, see PdfViewer.links.test.tsx)", async () => {
    const bytes = await pdfWithBareNote();
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = pdfjs.getDocument({ data: bytes.slice(), useWorkerFetch: false, disableFontFace: true });
    pageAnnotations = await (await (await task.promise).getPage(1)).getAnnotations({ intent: "display" });
    await task.destroy();
    await mount("edit");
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

// PDF-1 Stage B: text markup made from the selection, shown as pending overlays, saved by `pdf_annotate` after any flattening save.
describe("text markup", () => {
  const rectOf = { left: 100, top: 100, right: 200, bottom: 120 };
  const spanOf = (text: string) => [...layers()[0].querySelectorAll("span")].find((s) => s.textContent === text)!;
  // jsdom lays nothing out: the selected text has one box at a known place, and the page card sits at the window's corner.
  Range.prototype.getClientRects = function () { return [{ ...rectOf, width: 100, height: 20, x: 100, y: 100 }] as unknown as DOMRectList; };
  const select = (text: string) => {
    const range = document.createRange();
    range.selectNodeContents(spanOf(text));
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  };
  const button = (title: string) => el.querySelector<HTMLButtonElement>(`.pdf-toolbar button[title="${title}"]`)!;
  const releaseMouse = () => act(async () => { el.querySelector(".pdf-pages-scroll")!.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })); });
  const calls = (cmd: string) => invokeLog.filter((c) => c.cmd === cmd);
  // The drawn scale is 96/72 and the fake viewport maps view pixels to user space with a flipped y.
  const QUAD = [100 / PX, PAGE_H - 100 / PX, 200 / PX, PAGE_H - 100 / PX, 100 / PX, PAGE_H - 120 / PX, 200 / PX, PAGE_H - 120 / PX].map((v) => Math.round(v * 1000) / 1000);

  it("is made when text is selected with a markup tool active, drawn as a pending overlay, listed as unsaved, and undone before saving", async () => {
    await mount("edit");
    await act(async () => button("Highlight").click());
    select("Hello");
    await releaseMouse();
    expect(el.querySelectorAll(".pdf-markup-pending")).toHaveLength(1);
    expect(el.querySelector('ul[aria-label="Unsaved markup"]')!.textContent).toBe('Highlight, page 1: "Hello"');
    expect(usePdfStore.getState().sessions[Object.keys(usePdfStore.getState().sessions)[0]].status).toBe("dirty");
    expect(window.getSelection()!.isCollapsed).toBe(true);
    await act(async () => el.querySelector<HTMLButtonElement>('.pdf-edit-bar button[title^="Undo"]')!.click());
    expect(el.querySelector(".pdf-markup-pending")).toBeNull();
    expect(el.querySelector('ul[aria-label="Unsaved markup"]')).toBeNull();
  });

  it("is made at once when a markup tool is chosen while text is already selected", async () => {
    await mount("edit");
    select("world");
    await act(async () => button("Strikethrough").click());
    expect(el.querySelector('ul[aria-label="Unsaved markup"]')!.textContent).toBe('Strikethrough, page 1: "world"');
  });

  it("is saved by pdf_annotate alone (no rewrite) with the quad in user space, and the page reloads from the file", async () => {
    await mount("edit");
    await act(async () => button("Highlight").click());
    select("Hello");
    await releaseMouse();
    await act(async () => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.title === "Save PDF (Ctrl+S)")!.click());
    await until(() => calls("pdf_annotate").length === 1);
    expect(calls("pdf_save")).toHaveLength(0);
    const [, args] = [calls("pdf_annotate")[0].cmd, calls("pdf_annotate")[0].args[0] as Record<string, unknown>];
    expect(args.pre).toMatchObject({ sha256: "sha-pdf-1" });
    expect(args.annotations).toEqual([expect.objectContaining({ page: 0, subtype: "Highlight", quadPoints: QUAD, color: "#fef08a", opacity: 1, id: expect.any(String) })]);
    // The file is opened again (a second pdf_meta) so the highlight comes from its own appearance stream, and the overlay goes.
    await until(() => calls("pdf_meta").length === 2);
    await until(() => !el.querySelector(".pdf-markup-pending"));
    expect(el.querySelector('ul[aria-label="Unsaved markup"]')).toBeNull();
  });

  const addNote = async () => {
    const key = Object.keys(usePdfStore.getState().sessions)[0];
    const { addPdfAnnotation } = await import("./store");
    act(() => addPdfAnnotation(key, { id: "n1", pageId: "base-0", kind: "note", x: 10, y: 10, text: "Note", color: "#fef08a" }));
    return key;
  };
  const save = () => act(async () => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.title === "Save PDF (Ctrl+S)")!.click());

  it("is saved with a flattening save in one pdf_save call, which carries the markup and appends it in Rust", async () => {
    await mount("edit");
    await addNote();
    await act(async () => button("Underline").click());
    select("Hello");
    await releaseMouse();
    await save();
    await until(() => calls("pdf_save").length === 1);
    expect(calls("pdf_annotate")).toHaveLength(0);
    const headers = (calls("pdf_save")[0].args[1] as { headers: Record<string, string> }).headers;
    expect(Number(headers.markuplen)).toBeGreaterThan(0);
    const body = calls("pdf_save")[0].args[0] as Uint8Array;
    const json = JSON.parse(new TextDecoder().decode(body.subarray(0, Number(headers.markuplen))));
    // Underline defaults away from the pale highlighter colour.
    expect(json).toEqual([expect.objectContaining({ page: 0, subtype: "Underline", color: "#dc2626" })]);
    expect(new TextDecoder().decode(body.subarray(Number(headers.markuplen), Number(headers.markuplen) + 5))).toBe("%PDF-");
  });

  it("leaves the session and its stamp alone when that one save fails", async () => {
    await mount("edit");
    const key = await addNote();
    await act(async () => button("Underline").click());
    select("Hello");
    await releaseMouse();
    saveFails = true;
    await save();
    await until(() => usePdfStore.getState().sessions[key].error === "disk full");
    expect(usePdfStore.getState().sessions[key]).toMatchObject({ status: "dirty", stamp: { sha256: "sha-pdf-1" } });
    expect(calls("pdf_annotate")).toHaveLength(0);
  });

  it("made and then undone saves nothing, and the session is clean", async () => {
    await mount("edit");
    const key = Object.keys(usePdfStore.getState().sessions)[0];
    await act(async () => button("Highlight").click());
    select("Hello");
    await releaseMouse();
    await act(async () => el.querySelector<HTMLButtonElement>('.pdf-edit-bar button[title^="Undo"]')!.click());
    expect(usePdfStore.getState().sessions[key].status).toBe("dirty");
    const { savePdfSession } = await import("./store");
    expect(await savePdfSession(key)).toBe(true);
    expect(invokeLog.filter((c) => c.cmd === "pdf_save" || c.cmd === "pdf_annotate")).toHaveLength(0);
    expect(usePdfStore.getState().sessions[key]).toMatchObject({ status: "clean", error: null });
  });

  it("is left out of extracted pages with a request to save first, not dropped without a word", async () => {
    await mount("edit");
    await act(async () => button("Highlight").click());
    select("Hello");
    await releaseMouse();
    await act(async () => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.startsWith("Extract"))!.click());
    await settle(50);
    expect(calls("pdf_create")).toHaveLength(0);
  });

  it("is added to a copy by appending to the original bytes, not by rewriting them", async () => {
    await mount("edit");
    const key = Object.keys(usePdfStore.getState().sessions)[0];
    await act(async () => button("Highlight").click());
    select("Hello");
    await releaseMouse();
    const { pdfBytesWithEdits } = await import("./store");
    const copy = await pdfBytesWithEdits(usePdfStore.getState().sessions[key]);
    expect(Array.from(copy)).toEqual([37, 80, 68, 70]);
    expect(calls("pdf_append_markup")).toHaveLength(1);
    const body = calls("pdf_append_markup")[0].args[0] as Uint8Array;
    const n = Number((calls("pdf_append_markup")[0].args[1] as { headers: Record<string, string> }).headers.markuplen);
    expect(Array.from(body.subarray(n))).toEqual(Array.from(pdfBytes));
  });

  it("is refused by a certified file that allows no changes, with the reason, and allowed when the permission is 3", async () => {
    certifiedFile = 2;
    await mount("edit");
    expect([...el.querySelectorAll<HTMLButtonElement>(`.pdf-edit-bar button[title="${CERTIFIED}"]`)].filter((b) => b.disabled)).toHaveLength(6); // highlight, underline, strikethrough, sticky note, text box, freehand
    const { savePdfSession, addPdfMarkup } = await import("./store");
    const key = Object.keys(usePdfStore.getState().sessions)[0];
    act(() => addPdfMarkup(key, { id: "m1", pageId: "base-0", subtype: "Highlight", quads: [0, 0, 0, 0, 0, 0, 0, 0], color: "#fef08a", opacity: 1, text: "", created: "" }));
    expect(await savePdfSession(key)).toBe(false);
    expect(usePdfStore.getState().sessions[key].error).toBe(CERTIFIED);
    expect(invokeLog.filter((c) => c.cmd === "pdf_save" || c.cmd === "pdf_annotate")).toHaveLength(0);
  });

  it("is allowed by a certified file whose permission is 3", async () => {
    certifiedFile = 3;
    await mount("edit");
    expect(button("Highlight").disabled).toBe(false);
  });
});

const CERTIFIED = "This PDF is certified: its author allows no changes, so annotations cannot be added.";

describe("a PDF with a digital signature", () => {
  const button = (title: string) => el.querySelector<HTMLButtonElement>(`.pdf-toolbar button[title="${title}"]`)!;
  const REASON = "This PDF has a digital signature. Changing pages or adding flattened content would invalidate it. Annotations can still be added.";

  it("keeps the markup tools and disables the tools that need a full rewrite, each with the reason", async () => {
    signedFile = true;
    await mount("edit");
    // Annotations are appended, so every annotation tool stays on, freehand, sticky note and text box included.
    for (const t of ["Highlight", "Underline", "Strikethrough", "Sticky note", "Text box", "Freehand draw"]) expect(button(t).disabled).toBe(false);
    const locked = [...el.querySelectorAll<HTMLButtonElement>(".pdf-edit-bar button")].filter((b) => b.disabled && b.title !== "Undo (Ctrl+Z)" && b.title !== "Redo (Ctrl+Y)");
    // cover, rectangle, line, arrow, signature, image, rotate left and right, +page, merge
    expect(locked).toHaveLength(10);
    for (const b of locked) expect(b.title).toContain(REASON);
    expect([...el.querySelectorAll<HTMLButtonElement>(".pdf-edit-bar button")].find((b) => b.textContent?.startsWith("Extract"))!.disabled).toBe(false);
    expect(el.textContent).toContain("This PDF has a digital signature.");
  });

  it("refuses to save an edit that needs a rewrite, writing nothing", async () => {
    signedFile = true;
    await mount("edit");
    const key = Object.keys(usePdfStore.getState().sessions)[0];
    const { addPdfAnnotation, savePdfSession } = await import("./store");
    act(() => addPdfAnnotation(key, { id: "n1", pageId: "base-0", kind: "note", x: 10, y: 10, text: "Note", color: "#fef08a" }));
    expect(await savePdfSession(key)).toBe(false);
    expect(invokeLog.filter((c) => c.cmd === "pdf_save" || c.cmd === "pdf_annotate")).toHaveLength(0);
    expect(usePdfStore.getState().sessions[key].error).toBe(REASON);
  });
});
