// @vitest-environment jsdom
// PDF-3 Stage D: the redaction tool. Marks are red outlines that are pending (no edit, no dirty file) until "Apply redactions" sends them to
// `pdf_redact`, which Rust runs and checks. The tool is a separate button from the white cover box. pdf.js's own layers are replaced by
// fakes, as in `PdfViewer.annotate.test.tsx`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { join } from "node:path";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PAGE_W = 612, PAGE_H = 792, PX = 96 / 72;
let pdfBytes: Uint8Array;
let docEpoch = 0;
let signedFile = false;
let certifiedFile: 1 | 2 | 3 | null = null;
let metaSize: number | null = null;
let redactResult: "ok" | "cancelled" | "fails" = "ok";
const invokeLog: { cmd: string; args: unknown[] }[] = [];

const TEXT = { items: [{ str: "Hello", transform: [12, 0, 0, 12, 72, 700] }, { str: "", transform: [12, 0, 0, 12, 72, 700] }, { str: "world", transform: [12, 0, 0, 12, 120, 700] }], styles: {} };
const REPORT = {
  pages: 1, marks: 1, charsRemoved: 5, textObjectsCut: 1, imagesEdited: 0, objectsRemoved: 0, annotationsRemoved: 1, fieldsCleared: 0, signaturesRemoved: 0, metadataStripped: true,
  warnings: ["Page 1: a drawing or embedded object crossing a mark was removed whole (PDFium cannot cut it)."],
  checks: ["one revision, no signature", "no character under a mark in the text layer"],
};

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
        if (it.str) this.o.container.append(span);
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
    getAnnotations: () => Promise.resolve([]),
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
      case "pdf_meta": return { sha256: "sha-pdf-1", size: metaSize ?? pdfBytes.byteLength, mtimeMs: 1, readOnly: null, tooLarge: false, signed: signedFile, certified: certifiedFile };
      case "pdf_bytes": return pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength);
      case "pdf_redact": {
        if (redactResult === "fails") throw new Error("Redaction was stopped and nothing was saved, because the result did not pass the checks: page 1: a marked area is not filled");
        const replaced = (rest[1] as { headers: Record<string, string> }).headers.mode === "replace";
        return { saved: redactResult === "cancelled" ? null : { notebook: "nb-1", path: replaced ? "Report.pdf" : "Report (redacted).pdf" }, replaced, report: REPORT };
      }
      default: return null;
    }
  }),
}));
Element.prototype.scrollIntoView = () => {};
(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
const rectOf = { left: 100, top: 100, right: 200, bottom: 120 };
Range.prototype.getClientRects = function () { return [{ ...rectOf, width: 100, height: 20, x: 100, y: 100 }] as unknown as DOMRectList; };

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { FileTab } = await import("../notes/FileTab");
const { useWorkspace } = await import("../../workspace/store");
const { usePdfStore, addPdfMarkup } = await import("./store");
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
  throw new Error("timed out: " + document.body.innerHTML.slice(0, 1500));
}
const layers = () => [...el.querySelectorAll<HTMLElement>(".pdf-text-layer")];
async function mount() {
  useWorkspace.getState().openTab({ kind: "file", file: { notebook: "nb-1", path: "Report.pdf" }, mode: "edit" });
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => { root!.render(<QueryClientProvider client={new QueryClient()}><FileTab tab={tab()} /></QueryClientProvider>); });
  await until(() => layers().length === 1 && layers().every((l) => l.querySelector("span")));
}

beforeEach(() => {
  pdfBytes = new Uint8Array(readFileSync(join(process.cwd(), "src/features/pdf/fixtures/ink-note-freetext.pdf")));
  docEpoch++;
  signedFile = false;
  certifiedFile = null;
  metaSize = null;
  redactResult = "ok";
  invokeLog.length = 0;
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
const redactButton = () => el.querySelector<HTMLButtonElement>(".pdf-redact-tool")!;
const whiteButton = () => [...el.querySelectorAll<HTMLButtonElement>(".pdf-toolbar button")].find((b) => b.textContent?.includes("Cover with white box"))!;
const card = () => el.querySelector<HTMLElement>(".pdf-page-card")!;
const pointer = (target: EventTarget, type: string, x: number, y: number) =>
  act(async () => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y })); });
const dragMark = async (x1 = 100, y1 = 100, x2 = 300, y2 = 160) => {
  await pointer(card(), "pointerdown", x1, y1);
  await pointer(card(), "pointermove", x2, y2);
  await pointer(card(), "pointerup", x2, y2);
};
const bar = () => el.querySelector<HTMLElement>('[aria-label="Redaction"]');
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const inDialog = (label: string) => [...dialog()!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.startsWith(label))!;
const click = (b: HTMLElement) => act(async () => b.click());
const round = (v: number) => Math.round(v * 1000) / 1000;
const MARK = [round(100 / PX), round(PAGE_H - 160 / PX), round(300 / PX), round(PAGE_H - 100 / PX)];

describe("the redaction tool is its own button, not the white cover box", () => {
  it("has a red tool button beside the white box button, and the white box warning points to it", async () => {
    await mount();
    const red = redactButton();
    const white = whiteButton();
    expect(red).not.toBe(white);
    expect(red.textContent).toContain("Redact");
    expect(red.getAttribute("aria-label")).toContain("removes what is under it");
    expect(red.title).toContain("removed from a new copy of the file, not just hidden");
    expect(white.getAttribute("aria-label")).toContain("The text underneath is not removed");
    expect(white.title).toContain("does not remove the text underneath");
    expect(white.title).toContain("use Redact");
    expect(white.title).not.toContain("removed from a new copy");
  });

  it("marking draws a red outline, not a white box, and is not an edit: no unsaved change, no draft, no annotation", async () => {
    await mount();
    await click(redactButton());
    expect(bar()!.textContent).toContain("Nothing is removed until you apply the redactions");
    await dragMark();
    expect(session().redactions).toEqual([expect.objectContaining({ pageId: "base-0", page: 1, rect: MARK })]);
    const mark = el.querySelector<SVGRectElement>("rect.pdf-redact-mark")!;
    expect(mark.getAttribute("stroke")).toBe("#dc2626");
    expect(el.querySelector(".pdf-whiteout-box")).toBeNull();
    expect(session().edits.annotations).toHaveLength(0);
    expect(session().edits.markups).toHaveLength(0);
    expect(session().status).toBe("clean");
    expect(bar()!.textContent).toContain("1 mark waiting. Nothing is removed from the file until you apply the redactions.");
    expect(invokeLog.map((c) => c.cmd)).not.toContain("pdf_redact");
  });

  it("a mark is taken back with its x, and Clear marks takes them all", async () => {
    await mount();
    await click(redactButton());
    await dragMark();
    await dragMark(100, 200, 200, 260);
    expect(session().redactions).toHaveLength(2);
    await click(el.querySelector<HTMLButtonElement>('button[aria-label="Remove redaction mark"]')!);
    expect(session().redactions).toHaveLength(1);
    await click([...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Clear marks")!);
    expect(session().redactions).toHaveLength(0);
    expect(el.querySelector("rect.pdf-redact-mark")).toBeNull();
  });

  it("selected text becomes a mark for it", async () => {
    await mount();
    await click(redactButton());
    const range = document.createRange();
    range.selectNodeContents([...layers()[0].querySelectorAll("span")].find((s) => s.textContent === "Hello")!);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    await click([...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Mark selected text")!);
    const [m] = session().redactions!;
    expect(m.page).toBe(1);
    expect(m.rect[0]).toBeCloseTo(100 / PX + 0.4, 2);
    expect(m.rect[2]).toBeCloseTo(200 / PX - 0.4, 2);
    expect(m.rect[1]).toBeCloseTo(PAGE_H - 120 / PX, 2);
    expect(m.rect[3]).toBeCloseTo(PAGE_H - 100 / PX, 2);
    expect(window.getSelection()!.isCollapsed).toBe(true);
    expect(session().status).toBe("clean");
  });

  it("is off for a file that is certified against changes", async () => {
    certifiedFile = 1;
    await mount();
    expect(redactButton().disabled).toBe(true);
    expect(redactButton().title).toContain("certified");
  });
});

describe("applying redactions", () => {
  const withMark = async () => {
    await mount();
    await click(redactButton());
    await dragMark();
  };
  const apply = () => click([...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Apply redactions…")!);
  const sent = () => {
    const [body, opts] = calls("pdf_redact")[0].args as [Uint8Array, { headers: Record<string, string> }];
    const len = Number(opts.headers.jsonlen);
    return { json: JSON.parse(new TextDecoder().decode(body.slice(0, len))) as { marks: unknown[]; options: Record<string, unknown> }, pdf: body.slice(len), headers: opts.headers };
  };

  it("is disabled until there is a mark, then asks before it runs and says the original is not changed", async () => {
    await mount();
    await click(redactButton());
    expect([...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Apply redactions…")!.disabled).toBe(true);
    await dragMark();
    await apply();
    expect(dialog()!.textContent).toContain("is removed from a new redacted copy of this PDF");
    expect(dialog()!.textContent).toContain("not just");
    expect(dialog()!.textContent).toContain("Cover with white box");
    expect(dialog()!.textContent).toContain("Your original is not changed.");
    expect(calls("pdf_redact")).toHaveLength(0);
  });

  it("sends the marks in user space with the file's bytes, saves a copy, opens it, clears the marks and lists what was done", async () => {
    await withMark();
    await apply();
    await click(inDialog("Redact and save a copy"));
    await until(() => calls("pdf_redact").length === 1);
    const { json, pdf, headers } = sent();
    expect(json.marks).toEqual([{ page: 1, rect: MARK }]);
    expect(json.options).toEqual({ stripMetadata: true, acceptSignatures: false });
    expect(headers).toMatchObject({ mode: "copy", notebook: "nb-1", path: "Report.pdf" });
    expect(pdf).toEqual(pdfBytes);
    await until(() => dialog()?.textContent?.includes("Checked on the written file"));
    expect(dialog()!.textContent).toContain("Removed 5 characters of text, 1 annotation from 1 page.");
    expect(dialog()!.textContent).toContain("The document information and metadata were cleared.");
    expect(dialog()!.querySelector('ul[aria-label="Redaction notes"]')!.textContent).toContain("removed whole");
    expect(dialog()!.querySelector('ul[aria-label="Redaction checks"]')!.textContent).toContain("no character under a mark");
    expect(session().redactions).toHaveLength(0);
    // R10: the report stays on screen; the copy opens only when asked for, in a tab of its own.
    expect(useWorkspace.getState().panes[0].tabs).toHaveLength(1);
    await click(inDialog("Open the copy"));
    expect(useWorkspace.getState().panes[0].tabs.some((t) => t.file?.path === "Report (redacted).pdf")).toBe(true);
    expect(calls("pdf_save")).toHaveLength(0);
  });

  it("closing the report does not open the copy", async () => {
    await withMark();
    await apply();
    await click(inDialog("Redact and save a copy"));
    await until(() => dialog()?.textContent?.includes("Checked on the written file"));
    await click(inDialog("Close"));
    expect(dialog()).toBeNull();
    expect(useWorkspace.getState().panes[0].tabs).toHaveLength(1);
  });

  it("a signed file is saved as a copy only: no Replace button, and it says why", async () => {
    signedFile = true;
    await withMark();
    await apply();
    expect([...dialog()!.querySelectorAll("button")].some((b) => b.textContent?.startsWith("Replace the original"))).toBe(false);
    expect(dialog()!.textContent).toContain("A signed PDF is saved as a copy only.");
  });

  it("a file over 16 MB, which History cannot keep, is saved as a copy only", async () => {
    metaSize = 17 * 1024 * 1024;
    await withMark();
    await apply();
    expect([...dialog()!.querySelectorAll("button")].some((b) => b.textContent?.startsWith("Replace the original"))).toBe(false);
    expect(dialog()!.textContent).toContain("too large for History");
  });

  it("a signed file must be accepted before it can run, and then says so to Rust", async () => {
    signedFile = true;
    await withMark();
    await apply();
    expect(dialog()!.textContent).toContain("Redaction removes the digital signatures");
    expect(inDialog("Redact and save a copy").disabled).toBe(true);
    await click(dialog()!.querySelector<HTMLInputElement>(".pdf-redact-sign input")!);
    expect(inDialog("Redact and save a copy").disabled).toBe(false);
    await click(inDialog("Redact and save a copy"));
    await until(() => calls("pdf_redact").length === 1);
    expect(sent().json.options).toEqual({ stripMetadata: true, acceptSignatures: true });
  });

  it("the metadata choice goes to Rust", async () => {
    await withMark();
    await apply();
    await click(dialog()!.querySelector<HTMLInputElement>('label:not(.pdf-redact-sign) input[type="checkbox"]')!);
    await click(inDialog("Redact and save a copy"));
    await until(() => calls("pdf_redact").length === 1);
    expect(sent().json.options).toMatchObject({ stripMetadata: false });
  });

  it("a failed check is shown as an error, the marks stay and nothing is opened", async () => {
    redactResult = "fails";
    await withMark();
    await apply();
    await click(inDialog("Redact and save a copy"));
    await until(() => dialog()?.querySelector('[role="alert"]'));
    expect(dialog()!.querySelector('[role="alert"]')!.textContent).toContain("nothing was saved");
    expect(session().redactions).toHaveLength(1);
    expect(useWorkspace.getState().panes[0].tabs).toHaveLength(1);
    expect(dialog()!.textContent).not.toContain("Redactions applied");
  });

  it("cancelling the Save as dialog saves nothing and keeps the marks", async () => {
    redactResult = "cancelled";
    await withMark();
    await apply();
    await click(inDialog("Redact and save a copy"));
    await until(() => dialog()?.querySelector('[role="alert"]'));
    expect(dialog()!.querySelector('[role="alert"]')!.textContent).toBe("Cancelled. Nothing was saved.");
    expect(session().redactions).toHaveLength(1);
    expect(useWorkspace.getState().panes[0].tabs).toHaveLength(1);
  });

  it("replacing the original asks again, sends the file's stamp, and reads the file back", async () => {
    await withMark();
    await apply();
    await click(inDialog("Replace the original"));
    expect(dialog()!.textContent).toContain("stays in History");
    expect(calls("pdf_redact")).toHaveLength(0);
    await click(inDialog("Back"));
    expect(dialog()!.textContent).toContain("Apply redactions");
    await click(inDialog("Replace the original"));
    await click(inDialog("Replace the original"));
    await until(() => calls("pdf_redact").length === 1);
    expect(sent().headers).toMatchObject({ mode: "replace", sha256: "sha-pdf-1", size: String(pdfBytes.byteLength) });
    await until(() => dialog()?.textContent?.includes("Checked on the written file"));
    // The report is shown first; the file is read again when it is dismissed.
    expect(calls("pdf_meta")).toHaveLength(1);
    await click(inDialog("Done"));
    await until(() => calls("pdf_meta").length === 2);
    expect(useWorkspace.getState().panes[0].tabs).toHaveLength(1);
  });

  it("with other unsaved changes the copy is made from the saved file, and the original cannot be replaced", async () => {
    await withMark();
    act(() => addPdfMarkup(key(), { id: "n1", pageId: "base-0", subtype: "Text", quads: [], color: "#fef08a", opacity: 1, text: "note", created: "", rect: [10, 10, 30, 30] }));
    await apply();
    expect(dialog()!.textContent).toContain("Other unsaved changes to this PDF are not in the redacted copy");
    expect([...dialog()!.querySelectorAll("button")].some((b) => b.textContent?.startsWith("Replace the original"))).toBe(false);
    expect(inDialog("Redact and save a copy")).toBeTruthy();
  });
});
