// @vitest-environment jsdom
// PDF-2 Stage E: the "Extract" button of the toolbar and of the annotation sidebar write `Report highlights.md` next to the PDF from the
// annotations of the saved file (the committed fixture, read by the real pdf.js), open it, and leave out markup that is not saved yet.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildRegion } from "./extract";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PAGE_W = 612, PAGE_H = 792;
let pdfBytes: Uint8Array;
let pageAnnotations: unknown[] = [];
let docEpoch = 0;
let createError: string | null = null;
let noteOnDisk: string | null = null;
const invokeLog: { cmd: string; args: unknown[] }[] = [];

const TEXT = { items: [{ str: "Hello", transform: [12, 0, 0, 12, 72, 700] }], styles: {} };

vi.mock("../../lib/pdfjs", () => {
  class FakeTextLayer {
    textDivs: HTMLElement[] = [];
    textContentItemsStr: string[] = [];
    constructor(public o: { textContentSource: typeof TEXT; container: HTMLElement }) {}
    async render() {
      for (const it of this.o.textContentSource.items) {
        const span = document.createElement("span");
        span.textContent = it.str;
        this.textDivs.push(span);
        this.textContentItemsStr.push(it.str);
        this.o.container.append(span);
      }
    }
    cancel() {}
  }
  class FakeAnnotationLayer {
    constructor(public o: { div: HTMLElement }) {}
    async render() {}
  }
  const makePage = () => ({
    rotate: 0,
    getViewport: ({ scale, rotation = 0 }: { scale: number; rotation?: number }) => {
      const vp = {
        scale, rotation, userUnit: 1, width: PAGE_W * scale, height: PAGE_H * scale, transform: [scale, 0, 0, -scale, 0, PAGE_H * scale],
        convertToPdfPoint: (vx: number, vy: number) => [vx / scale, PAGE_H - vy / scale],
        convertToViewportPoint: (px: number, py: number) => [px * scale, (PAGE_H - py) * scale],
        clone: () => vp,
      };
      return vp;
    },
    render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
    getTextContent: async () => TEXT,
    getAnnotations: () => Promise.resolve(pageAnnotations),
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
      case "pdf_meta": return { sha256: "sha-pdf-1", size: pdfBytes.byteLength, mtimeMs: 1, readOnly: null, tooLarge: false, signed: false, certified: null };
      case "pdf_bytes": return pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength);
      case "notebook_tree": return { entries: [{ path: "Report.pdf", kind: "other", size: 1, mtimeMs: 1 }], truncated: false };
      case "file_create": if (createError) throw new Error(createError); return { sha256: "n", size: 1, mtimeMs: 1 };
      case "file_read":
        if (noteOnDisk === null) throw new Error("Report highlights.md does not exist");
        return { text: noteOnDisk, sha256: "note-sha", size: 1, mtimeMs: 1, format: { encoding: "UTF-8", bom: false, eol: "lf" }, readOnly: null, binary: false };
      case "file_save": return { status: "saved", sha256: "note-sha-2", size: 1, mtimeMs: 2 };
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
const { useToasts } = await import("../../ui/toast");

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
async function mount(mode: "preview" | "edit") {
  useWorkspace.getState().openTab({ kind: "file", file: { notebook: "nb-1", path: "Report.pdf" }, mode });
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => { root!.render(<QueryClientProvider client={new QueryClient()}><FileTab tab={tab()} /></QueryClientProvider>); });
  await until(() => el.querySelectorAll(".pdf-text-layer span").length > 0);
}

beforeEach(async () => {
  pdfBytes = new Uint8Array(readFileSync(join(process.cwd(), "src/features/pdf/fixtures/ink-note-freetext.pdf")));
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: pdfBytes.slice(), useWorkerFetch: false, disableFontFace: true });
  pageAnnotations = await (await (await task.promise).getPage(1)).getAnnotations({ intent: "display" });
  await task.destroy();
  docEpoch++;
  createError = null;
  noteOnDisk = null;
  invokeLog.length = 0;
  localStorage.clear();
  useDocZooms.setState({ zooms: {}, loose: {} });
  usePdfStore.setState({ sessions: {}, refs: {}, goto: {} });
  useToasts.setState({ items: [] });
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

const created = () => invokeLog.filter((c) => c.cmd === "file_create").map((c) => c.args[0] as { notebook: string; path: string; text: string });
const toasts = () => useToasts.getState().items.map((t) => t.text);
const button = (text: string) => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text)!;
const pointer = (target: EventTarget, type: string, x: number, y: number) =>
  act(async () => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y })); });

describe("Extract highlights to a note, in the PDF tab", () => {
  it("the toolbar button writes the note next to the PDF from the saved annotations and opens it", async () => {
    await mount("preview");
    await act(async () => button("Extract").click());
    await until(() => created().length === 1);
    const [made] = created();
    expect(made).toMatchObject({ notebook: "nb-1", path: "Report highlights.md" });
    expect(made.text).toContain('<!-- hivemind:pdf-extract file="Report.pdf" -->');
    // The note and the text box are in; the freehand drawing has no text and is not.
    expect(made.text.match(/<!-- hivemind:item /g)).toHaveLength(2);
    expect(made.text).toContain("(comment: Check this)");
    expect(made.text).toMatch(/\[\[Report\.pdf#page=1&annotation=\d+R\|p\. 1\]\]/);
    await until(() => toasts().length > 0);
    expect(toasts()).toEqual(["Extracted 2 annotations to Report highlights.md."]);
    const open = useWorkspace.getState().panes[0].tabs.find((t) => t.file?.path === "Report highlights.md");
    expect(open).toBeTruthy();
  });

  it("the sidebar button does the same, and an existing note is opened, not rewritten", async () => {
    await mount("preview");
    await act(async () => button("Annotations").click());
    await until(() => button("Extract to a note"));
    createError = "Report highlights.md already exists";
    await act(async () => button("Extract to a note").click());
    await until(() => toasts().length > 0);
    expect(toasts()).toEqual(["Report highlights.md already exists, so it was opened."]);
    expect(useWorkspace.getState().panes[0].tabs.find((t) => t.file?.path === "Report highlights.md")).toBeTruthy();
  });

  it("does not include markup that waits to be saved, and says so", async () => {
    await mount("edit");
    await act(async () => el.querySelector<HTMLButtonElement>('.pdf-toolbar button[title="Sticky note"]')!.click());
    await pointer(el.querySelector(".pdf-page-card")!, "pointerdown", 200, 200);
    await act(async () => button("Extract").click());
    await until(() => created().length === 1);
    expect(created()[0].text.match(/<!-- hivemind:item /g)).toHaveLength(2);
    await until(() => toasts().length > 0);
    expect(toasts()[0]).toBe("Extracted 2 annotations to Report highlights.md. 1 unsaved annotation change is not included. Save the PDF and extract again.");
  });
});

describe("Refresh the note, in the PDF tab (Stage F)", () => {
  const savedNotes = () => invokeLog.filter((c) => c.cmd === "file_save").map((c) => c.args[0] as { path: string; text: string });
  const noteAnnot = () => pageAnnotations.find((a) => (a as { subtype: string }).subtype === "Text") as { id: string; rect: number[] };

  it("rewrites the quote of the note beside the PDF from the saved annotations and keeps the user's lines", async () => {
    const a = noteAnnot();
    const old = { key: a.id, page: 1, rect: a.rect, subtype: "Text", marked: "", text: "an older comment" };
    noteOnDisk = `# Mine\n\n${buildRegion("Report.pdf", "Report.pdf", [old]).replace("\n<!-- hivemind:end -->", "My own words.\n<!-- hivemind:end -->")}\n`;
    await mount("preview");
    await act(async () => button("Annotations").click());
    await until(() => button("Refresh the note"));
    await act(async () => button("Refresh the note").click());
    await until(() => savedNotes().length === 1);
    const [saved] = savedNotes();
    expect(saved.path).toBe("Report highlights.md");
    expect(saved.text).toContain("(comment: Check this)");
    expect(saved.text).not.toContain("an older comment");
    expect(saved.text).toContain("My own words.\n");
    // The FreeText annotation is new and goes at the end of the region.
    expect(saved.text.match(/<!-- hivemind:item /g)).toHaveLength(2);
    await until(() => toasts().length > 0);
    expect(toasts()[0]).toBe("Refreshed Report highlights.md: 1 added, 1 updated.");
  });

  it("says so when there is no note to refresh, and makes none", async () => {
    await mount("preview");
    await act(async () => button("Annotations").click());
    await until(() => button("Refresh the note"));
    await act(async () => button("Refresh the note").click());
    await until(() => toasts().length > 0);
    expect(toasts()).toEqual(["Report highlights.md does not exist yet. Use Extract to make it."]);
    expect(created()).toEqual([]);
    expect(savedNotes()).toEqual([]);
  });
});
