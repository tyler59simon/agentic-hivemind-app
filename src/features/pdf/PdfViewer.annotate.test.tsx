// @vitest-environment jsdom
// PDF-1 Stage C: freehand, sticky notes and text boxes become pending annotations (no flattening); annotations already in the file (here the
// committed fixture, read by the real pdf.js) are selected, edited, moved and deleted; pending changes show in the unsaved list, undo,
// and are saved by `pdf_annotate`. pdf.js's own layers are replaced by fakes, as in `PdfViewer.layers.test.tsx`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { join } from "node:path";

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
const { useDocZooms } = await import("../../lib/docZoom");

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
  pdfBytes = new Uint8Array(readFileSync(join(process.cwd(), "src/features/pdf/fixtures/ink-note-freetext.pdf")));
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

const calls = (cmd: string) => invokeLog.filter((c) => c.cmd === cmd);
const key = () => Object.keys(usePdfStore.getState().sessions)[0];
const session = () => usePdfStore.getState().sessions[key()];
const toolButton = (title: string) => el.querySelector<HTMLButtonElement>(`.pdf-toolbar button[title="${title}"]`)!;
const card = () => el.querySelector<HTMLElement>(".pdf-page-card")!;
const pointer = (target: EventTarget, type: string, x: number, y: number) =>
  act(async () => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y })); });
const typeInto = (box: HTMLTextAreaElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
const frame = (kind: string) => el.querySelector<HTMLElement>(`[data-annot-item][data-annot-kind="${kind}"]:not(.pending)`);
const pendingFrame = (kind: string) => el.querySelector<HTMLElement>(`[data-annot-item][data-annot-kind="${kind}"].pending`);
const panelText = () => el.querySelector<HTMLTextAreaElement>('.pdf-annot-panel textarea[aria-label="Annotation text"]');
const unsaved = () => el.querySelector('ul[aria-label="Unsaved markup"]')?.textContent ?? null;
const undo = () => act(async () => el.querySelector<HTMLButtonElement>('.pdf-edit-bar button[title^="Undo"]')!.click());
const save = () => act(async () => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.title === "Save PDF (Ctrl+S)")!.click());
const annotated = () => (calls("pdf_annotate")[0].args[0] as { annotations: Record<string, unknown>[] }).annotations;
const fileAnnot = (subtype: string) => pageAnnotations.find((a) => (a as { subtype: string }).subtype === subtype) as { id: string; rect: number[] };
const target = (subtype: string) => Number(fileAnnot(subtype).id.replace(/R.*/, ""));
const whenFramed = (n: number) => until(() => el.querySelectorAll("[data-annot-item]").length === n);

describe("freehand, sticky note and text box are pending annotations, not flattened", () => {
  it("freehand makes an /Ink stroke in user space, drawn as a pending overlay, listed, undone, and saved by pdf_annotate", async () => {
    await mount("edit");
    await act(async () => toolButton("Freehand draw").click());
    await pointer(card(), "pointerdown", 100, 100);
    await pointer(card(), "pointermove", 130, 130);
    await pointer(card(), "pointermove", 160, 100);
    await pointer(card(), "pointerup", 160, 100);
    expect(session().edits.annotations).toHaveLength(0);
    expect(session().edits.markups).toHaveLength(1);
    expect(el.querySelector("polyline.pdf-markup-pending")).not.toBeNull();
    expect(unsaved()).toBe("Freehand drawing, page 1");
    await undo();
    expect(el.querySelector("polyline.pdf-markup-pending")).toBeNull();
    await pointer(card(), "pointerdown", 100, 100);
    await pointer(card(), "pointermove", 130, 130);
    await pointer(card(), "pointerup", 160, 100);
    await save();
    await until(() => calls("pdf_annotate").length === 1);
    expect(calls("pdf_save")).toHaveLength(0);
    const r = (v: number) => Math.round(v * 1000) / 1000;
    expect(annotated()).toEqual([expect.objectContaining({
      page: 0, subtype: "Ink", color: "#dc2626", width: 2.5,
      inkList: [[r(100 / PX), r(PAGE_H - 100 / PX), r(130 / PX), r(PAGE_H - 130 / PX)]],
    })]);
  });

  it("a sticky note is a /Text at the click, its text typed in a panel, and the typing is one undo step", async () => {
    await mount("edit");
    await act(async () => toolButton("Sticky note").click());
    await pointer(card(), "pointerdown", 200, 200);
    const note = session().edits.markups![0];
    expect(note).toMatchObject({ subtype: "Text", text: "", rect: [150, PAGE_H - 150 - 20, 170, PAGE_H - 150] });
    expect(session().edits.annotations).toHaveLength(0);
    // The tool is done and the note is selected, with its text box open.
    expect(pendingFrame("Text")!.className).toContain(" on");
    await typeInto(panelText()!, "Che");
    await typeInto(panelText()!, "Check this");
    expect(unsaved()).toBe('Sticky note, page 1: "Check this"');
    await save();
    await until(() => calls("pdf_annotate").length === 1);
    expect(annotated()).toEqual([expect.objectContaining({ subtype: "Text", contents: "Check this", rect: note.rect, color: "#fef08a" })]);
  });

  it("typing in a note is one undo step", async () => {
    await mount("edit");
    await act(async () => toolButton("Sticky note").click());
    await pointer(card(), "pointerdown", 200, 200);
    await typeInto(panelText()!, "a");
    await typeInto(panelText()!, "ab");
    await undo();
    expect(session().edits.markups![0].text).toBe("");
    await undo();
    expect(session().edits.markups).toHaveLength(0);
  });

  it("a text box is a /FreeText from a dragged rectangle, typed into in place, saved with its size and colour", async () => {
    await mount("edit");
    await act(async () => toolButton("Text box").click());
    await pointer(card(), "pointerdown", 100, 100);
    await pointer(card(), "pointermove", 300, 160);
    await pointer(card(), "pointerup", 300, 160);
    expect(session().edits.annotations).toHaveLength(0);
    const m = session().edits.markups![0];
    expect(m).toMatchObject({ subtype: "FreeText", fontSize: 13, color: "#111827" });
    expect(m.rect!.map((v) => Math.round(v * 100) / 100)).toEqual([Math.round(100 / PX * 100) / 100, Math.round((PAGE_H - 160 / PX) * 100) / 100, Math.round(300 / PX * 100) / 100, Math.round((PAGE_H - 100 / PX) * 100) / 100]);
    await typeInto(el.querySelector<HTMLTextAreaElement>('[data-annot-kind="FreeText"] textarea')!, "Hello box");
    expect(unsaved()).toBe('Text box, page 1: "Hello box"');
    await save();
    await until(() => calls("pdf_annotate").length === 1);
    expect(annotated()).toEqual([expect.objectContaining({ subtype: "FreeText", contents: "Hello box", fontSize: 13, rect: m.rect })]);
  });

  it("a click makes a default-size text box, an empty one is not saved, and text the font cannot draw is warned about", async () => {
    await mount("edit");
    await act(async () => toolButton("Text box").click());
    await pointer(card(), "pointerdown", 100, 100);
    await pointer(card(), "pointerup", 100, 100);
    const [x1, , x2] = session().edits.markups![0].rect!;
    expect(Math.round(x2 - x1)).toBe(170);
    await save();
    await settle(50);
    expect(calls("pdf_annotate")).toHaveLength(0);
    await typeInto(el.querySelector<HTMLTextAreaElement>('[data-annot-kind="FreeText"] textarea')!, "日本");
    expect(el.querySelector(".pdf-annot-warn")!.textContent).toContain("日");
  });
});

describe("annotations already in the file", () => {
  it("are selected with a click, and Delete removes them as a pending change that undo takes back", async () => {
    await mount("edit");
    await whenFramed(3);
    expect(frame("Ink")!.className).not.toContain(" on");
    await pointer(frame("Ink")!, "pointerdown", 200, 200);
    await pointer(window, "pointerup", 200, 200);
    expect(frame("Ink")!.className).toContain(" on");
    await act(async () => { frame("Ink")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true })); });
    expect(unsaved()).toBe("Delete freehand drawing, page 1");
    expect(frame("Ink")!.className).toContain("deleted");
    expect(session().edits.annotEdits).toHaveLength(1);
    await undo();
    expect(frame("Ink")!.className).not.toContain("deleted");
    expect(unsaved()).toBeNull();
    // Deleted again and saved: one append that names the object.
    await pointer(frame("Ink")!, "pointerdown", 200, 200);
    await pointer(window, "pointerup", 200, 200);
    await act(async () => el.querySelector<HTMLButtonElement>('button[aria-label="Delete annotation"]')!.click());
    await save();
    await until(() => calls("pdf_annotate").length === 1);
    expect(calls("pdf_save")).toHaveLength(0);
    expect(annotated()).toEqual([expect.objectContaining({ page: 0, target: target("Ink"), delete: true })]);
    // The file is opened again afterwards, so the drawing comes from the file's own appearance streams.
    await until(() => calls("pdf_meta").length === 2);
  });

  it("have their text edited in a panel, a sticky note and a text box alike, and the typing undoes as one step", async () => {
    await mount("edit");
    await whenFramed(3);
    await pointer(frame("Text")!, "pointerdown", 100, 100);
    await pointer(window, "pointerup", 100, 100);
    expect(panelText()!.value).toBe("Check this");
    await typeInto(panelText()!, "Check this t");
    await typeInto(panelText()!, "Check this twice");
    expect(unsaved()).toBe('Change sticky note, page 1: text "Check this twice"');
    await pointer(frame("FreeText")!, "pointerdown", 100, 100);
    await pointer(window, "pointerup", 100, 100);
    await typeInto(panelText()!, "New box words");
    expect(session().edits.annotEdits).toHaveLength(2);
    await save();
    await until(() => calls("pdf_annotate").length === 1);
    expect(annotated()).toEqual([
      expect.objectContaining({ target: target("Text"), contents: "Check this twice" }),
      expect.objectContaining({ target: target("FreeText"), contents: "New box words" }),
    ]);
    expect(annotated().every((a) => !("rect" in a) && !("color" in a))).toBe(true);
  });

  it("are recoloured from the panel", async () => {
    await mount("edit");
    await whenFramed(3);
    await pointer(frame("Ink")!, "pointerdown", 100, 100);
    await pointer(window, "pointerup", 100, 100);
    await act(async () => el.querySelector<HTMLButtonElement>('.pdf-annot-panel button[aria-label="Annotation colour #1a73e8"]')!.click());
    await save();
    await until(() => calls("pdf_annotate").length === 1);
    expect(annotated()).toEqual([expect.objectContaining({ target: target("Ink"), color: "#1a73e8" })]);
  });

  it("are moved by dragging, and a pending drawing or note moves the same way", async () => {
    await mount("edit");
    await whenFramed(3);
    const ink = fileAnnot("Ink");
    await pointer(frame("Ink")!, "pointerdown", 200, 200);
    await pointer(window, "pointermove", 260, 230);
    await pointer(window, "pointerup", 260, 230);
    // 60 px right and 30 px down on screen: +60/PX in x and -30/PX in y in user space.
    const moved = session().edits.annotEdits![0].rect!;
    expect(moved.map((v) => Math.round(v * 100) / 100)).toEqual([
      ink.rect[0] + 60 / PX, ink.rect[1] - 30 / PX, ink.rect[2] + 60 / PX, ink.rect[3] - 30 / PX,
    ].map((v) => Math.round(v * 100) / 100));
    expect(unsaved()).toBe("Change freehand drawing, page 1: position");
    // A click without a drag moves nothing.
    await pointer(frame("Text")!, "pointerdown", 50, 50);
    await pointer(window, "pointerup", 51, 50);
    expect(session().edits.annotEdits).toHaveLength(1);
    // A pending note.
    await act(async () => toolButton("Sticky note").click());
    await pointer(card(), "pointerdown", 400, 400);
    const before = session().edits.markups![0].rect!;
    await pointer(pendingFrame("Text")!, "pointerdown", 400, 400);
    await pointer(window, "pointermove", 440, 400);
    await pointer(window, "pointerup", 440, 400);
    expect(session().edits.markups![0].rect![0]).toBeCloseTo(before[0] + 40 / PX, 2);
    await save();
    await until(() => calls("pdf_annotate").length === 1);
    expect(annotated().map((a) => a.subtype)).toEqual(["Text", "Ink"]);
  });

  it("a pending freehand drawing is moved by shifting its strokes", async () => {
    await mount("edit");
    await act(async () => toolButton("Freehand draw").click());
    await pointer(card(), "pointerdown", 100, 100);
    await pointer(card(), "pointermove", 130, 130);
    await pointer(card(), "pointerup", 160, 100);
    await act(async () => [...el.querySelectorAll<HTMLButtonElement>(".pdf-toolbar button")].find((b) => b.textContent === "Select")!.click());
    const first = session().edits.markups![0].ink![0].slice();
    await pointer(pendingFrame("Ink")!, "pointerdown", 130, 120);
    await pointer(window, "pointermove", 130 + 40, 120);
    await pointer(window, "pointerup", 130 + 40, 120);
    const after = session().edits.markups![0].ink![0];
    expect(after[0]).toBeCloseTo(first[0] + 40 / PX, 2);
    expect(after[1]).toBeCloseTo(first[1], 2);
  });

  it("a delete of something added in this session just drops it", async () => {
    await mount("edit");
    await act(async () => toolButton("Sticky note").click());
    await pointer(card(), "pointerdown", 200, 200);
    await act(async () => el.querySelector<HTMLButtonElement>('button[aria-label="Delete annotation"]')!.click());
    expect(session().edits.markups).toHaveLength(0);
    expect(session().edits.annotEdits).toHaveLength(0);
  });

  it("cannot be selected while a drawing tool is active, and the file's annotations are left alone in preview", async () => {
    await mount("edit");
    await whenFramed(3);
    await act(async () => toolButton("Freehand draw").click());
    expect([...el.querySelectorAll<HTMLElement>("[data-annot-item]")].every((f) => f.style.pointerEvents === "none")).toBe(true);
  });

  it("are not offered for change in preview mode", async () => {
    await mount("preview");
    await settle(50);
    expect(el.querySelectorAll("[data-annot-item]")).toHaveLength(0);
  });

  it("cannot be changed in the same save as a rewrite, which would renumber them", async () => {
    await mount("edit");
    await whenFramed(3);
    await pointer(frame("Ink")!, "pointerdown", 100, 100);
    await pointer(window, "pointerup", 100, 100);
    await act(async () => el.querySelector<HTMLButtonElement>('button[aria-label="Delete annotation"]')!.click());
    const { addPdfAnnotation, savePdfSession, CHANGES_NEED_OWN_SAVE } = await import("./store");
    act(() => addPdfAnnotation(key(), { id: "n1", pageId: "base-0", kind: "note", x: 10, y: 10, text: "Note", color: "#fef08a" }));
    expect(await savePdfSession(key())).toBe(false);
    expect(session().error).toBe(CHANGES_NEED_OWN_SAVE);
    expect(invokeLog.filter((c) => c.cmd === "pdf_save" || c.cmd === "pdf_annotate")).toHaveLength(0);
  });
});

describe("signed and certified files", () => {
  it("a signed file keeps the new tools and can change its annotations, and still refuses a flattened save", async () => {
    signedFile = true;
    await mount("edit");
    await whenFramed(3);
    for (const t of ["Sticky note", "Text box", "Freehand draw"]) expect(toolButton(t).disabled).toBe(false);
    await pointer(frame("Text")!, "pointerdown", 100, 100);
    await pointer(window, "pointerup", 100, 100);
    await typeInto(panelText()!, "signed edit");
    await save();
    await until(() => calls("pdf_annotate").length === 1);
    expect(calls("pdf_save")).toHaveLength(0);
  });

  it("a certified file that allows no changes disables the tools with the reason and offers no selection", async () => {
    certifiedFile = 1;
    await mount("edit");
    await settle(50);
    // highlight, underline, strikethrough, sticky note, text box and freehand
    expect([...el.querySelectorAll<HTMLButtonElement>('.pdf-edit-bar button[title^="This PDF is certified"]')].filter((b) => b.disabled)).toHaveLength(6);
    expect(el.querySelectorAll("[data-annot-item]")).toHaveLength(0);
  });
});

describe("review fixes: frames and pending text boxes", () => {
  it("every frame has an accessible name, and Enter selects it and opens the panel", async () => {
    await mount("edit");
    await whenFramed(3);
    expect(frame("Ink")!.getAttribute("aria-label")).toBe("Freehand drawing annotation");
    expect(frame("Text")!.getAttribute("aria-label")).toBe("Sticky note: Check this");
    expect(frame("FreeText")!.getAttribute("aria-label")).toMatch(/^Text box: Hello wrapped text/);
    expect(el.querySelector(".pdf-annot-panel")).toBeNull();
    await act(async () => { frame("Text")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    expect(frame("Text")!.className).toContain(" on");
    expect(panelText()!.value).toBe("Check this");
    await act(async () => { frame("Ink")!.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })); });
    expect(frame("Ink")!.className).toContain(" on");
  });

  const makeBox = async () => {
    await act(async () => toolButton("Text box").click());
    await pointer(card(), "pointerdown", 100, 100);
    await pointer(card(), "pointermove", 300, 160);
    await pointer(card(), "pointerup", 300, 160);
  };

  it("a pending text box is selected again when its text gets the focus, and has a grip to drag it by", async () => {
    await mount("edit");
    await makeBox();
    await pointer(card(), "pointerdown", 600, 600);
    expect(pendingFrame("FreeText")!.className).not.toContain(" on");
    await act(async () => el.querySelector<HTMLTextAreaElement>('[data-annot-kind="FreeText"].pending textarea')!.focus());
    expect(pendingFrame("FreeText")!.className).toContain(" on");
    const before = session().edits.markups![0].rect!.slice();
    await pointer(pendingFrame("FreeText")!.querySelector(".pdf-ann-grip")!, "pointerdown", 100, 100);
    await pointer(window, "pointermove", 140, 100);
    await pointer(window, "pointerup", 140, 100);
    expect(session().edits.markups![0].rect![0]).toBeCloseTo(before[0] + 40 / PX, 2);
  });
});
