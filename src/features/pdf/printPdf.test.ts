// @vitest-environment jsdom
// PDF-3 Stage E: the page selection, the print container, and what is left behind after the print dialog.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const renders: { intent?: string; annotationMode?: number; background?: string; viewport: { scale: number } }[] = [];
const opened: { destroyed: boolean }[] = [];
const sizes: Record<number, [number, number]> = { 1: [612, 792], 2: [792, 612], 3: [612, 792] };
let docsGate: Promise<void> = Promise.resolve();
const seen: { whenPrinted: { pages: number; names: string[]; sources: string[]; hasStyle: boolean; inBody: boolean } | null } = { whenPrinted: null };
let renderFails: (() => Promise<never>) | null = null;
let decodeFails = false;
let printFails = false;

vi.mock("../../lib/pdfjs", () => ({
  openPdfJsDocument: vi.fn(async () => {
    const state = { destroyed: false };
    opened.push(state);
    const doc = {
      numPages: 3,
      getPage: async (n: number) => {
        await docsGate;
        const [w, h] = sizes[n] ?? [612, 792];
        return {
          getViewport: ({ scale }: { scale: number }) => ({ width: w * scale, height: h * scale, scale }),
          render: (p: (typeof renders)[number]) => { renders.push(p); return { promise: renderFails ? renderFails() : Promise.resolve(), cancel: vi.fn() }; },
          cleanup: () => {},
        };
      },
    };
    return { promise: Promise.resolve(doc), destroy: async () => { state.destroyed = true; } };
  }),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    if (cmd === "page_print") {
      const root = document.querySelector(".pdf-print-root");
      seen.whenPrinted = {
        pages: root?.querySelectorAll(".pdf-print-sheet > img.pdf-print-page").length ?? 0,
        names: [...(root?.querySelectorAll<HTMLElement>(".pdf-print-sheet") ?? [])].map((s) => s.dataset.page ?? ""),
        sources: [...(root?.querySelectorAll<HTMLImageElement>("img") ?? [])].map((i) => i.getAttribute("src") ?? ""),
        hasStyle: !!root?.querySelector("style"),
        inBody: root?.parentElement === document.body,
      };
      if (printFails) throw new Error("The printer is not available");
    }
    return null;
  }),
}));

const { MAX_PRINT_PAGES, PRINT_DPI, MAX_SIDE_PX, pageRules, parsePageRange, printPdfBytes, printScale, printing, selectPages } = await import("./printPdf");
const { usePrintJob } = await import("../notes/printPage");

beforeEach(() => {
  renders.length = 0;
  opened.length = 0;
  seen.whenPrinted = null;
  docsGate = Promise.resolve();
  HTMLCanvasElement.prototype.toBlob = function (cb: BlobCallback) { cb(new Blob(["x"], { type: "image/jpeg" })); };
  renderFails = null;
  decodeFails = false;
  printFails = false;
  // jsdom has no image decoder: a picture "decodes" unless the test says it is broken.
  HTMLImageElement.prototype.decode = () => (decodeFails ? Promise.reject(new Error("broken")) : Promise.resolve());
});
afterEach(() => { document.body.innerHTML = ""; usePrintJob.setState({ job: null }); });

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
/** Wait until the print dialog has been opened (the mocked `page_print` ran). */
async function dialogOpen() {
  for (let i = 0; i < 500 && !seen.whenPrinted; i++) await tick(10);
  if (!seen.whenPrinted) throw new Error("the print dialog never opened");
}
/** The user is back in the app after the dialog. */
const back = () => window.dispatchEvent(new Event("pointerdown"));

describe("page selection", () => {
  it("parses pages, ranges and an open end, sorted and without repeats", () => {
    expect(parsePageRange("3, 1-2, 2", 10)).toEqual({ pages: [1, 2, 3] });
    expect(parsePageRange("8-", 10)).toEqual({ pages: [8, 9, 10] });
    expect(parsePageRange(" 5 ", 5)).toEqual({ pages: [5] });
  });
  it("says what is wrong with a selection", () => {
    expect(parsePageRange("", 5)).toMatchObject({ error: expect.stringContaining("Enter the pages") });
    expect(parsePageRange("abc", 5)).toMatchObject({ error: '"abc" is not a page or a range' });
    expect(parsePageRange("0", 5)).toMatchObject({ error: "Pages count from 1" });
    expect(parsePageRange("6", 5)).toMatchObject({ error: "This PDF has 5 pages" });
    expect(parsePageRange("4-2", 5)).toMatchObject({ error: '"4-2" runs backwards' });
  });
  it("does all, the current page (kept inside the file) or the typed range", () => {
    expect(selectPages("all", 3, 1, "")).toEqual({ pages: [1, 2, 3] });
    expect(selectPages("current", 3, 2, "")).toEqual({ pages: [2] });
    expect(selectPages("current", 3, 9, "")).toEqual({ pages: [3] });
    expect(selectPages("range", 9, 1, "2-3")).toEqual({ pages: [2, 3] });
  });
  it("refuses more than the page cap, with the reason", () => {
    const r = selectPages("all", MAX_PRINT_PAGES + 1, 1, "");
    expect(r).toMatchObject({ error: expect.stringContaining(`At most ${MAX_PRINT_PAGES} pages`) });
    expect(selectPages("all", MAX_PRINT_PAGES, 1, "")).toHaveProperty("pages");
  });
});

describe("page size", () => {
  it("draws at 200 dpi and keeps a huge sheet under the pixel limit", () => {
    expect(printScale(612, 792)).toBeCloseTo(PRINT_DPI / 72);
    expect(printScale(5000, 3000) * 5000).toBeLessThanOrEqual(MAX_SIDE_PX);
  });
  it("names one @page per distinct size, so a landscape page prints landscape", () => {
    const { css, names } = pageRules([{ w: 612, h: 792 }, { w: 792, h: 612 }, { w: 612, h: 792 }]);
    expect(names).toEqual(["pdf-p0", "pdf-p1", "pdf-p0"]);
    expect(css).toContain("@page pdf-p0 { size: 612.0pt 792.0pt; margin: 0; }");
    expect(css).toContain("@page pdf-p1 { size: 792.0pt 612.0pt; margin: 0; }");
  });
});

describe("printPdfBytes", () => {
  it("draws the chosen pages for print with annotations on, opens the dialog on a container in the body, and cleans up when the user is back", async () => {
    const progress: number[] = [];
    let ready = 0;
    const done = printPdfBytes(new Uint8Array([1, 2, 3]), [1, 3], { onProgress: (d) => progress.push(d), onReady: () => { ready++; } });
    await dialogOpen();
    await tick(20);
    // The dialog is open: the container is in the body with a picture per chosen page, each on a named page of its size.
    expect(seen.whenPrinted).toMatchObject({ pages: 2, names: ["pdf-p0", "pdf-p0"], hasStyle: true, inBody: true });
    // The pictures are data: URLs: the app's CSP allows those and not blob: URLs.
    expect(seen.whenPrinted!.sources.every((s) => s.startsWith("data:image/jpeg;base64,"))).toBe(true);
    expect(renders.map((r) => [r.intent, r.annotationMode, r.background])).toEqual([["print", 1, "#ffffff"], ["print", 1, "#ffffff"]]);
    expect(progress).toEqual([1, 2]);
    expect(ready).toBe(1);
    // Still there, and the next print is refused, until the user is back in the app.
    expect(document.querySelector(".pdf-print-root")).not.toBeNull();
    expect(printing()).toBe(true);
    await expect(printPdfBytes(new Uint8Array([1]), [1])).rejects.toThrow("Another print");
    back();
    await done;
    expect(document.querySelector(".pdf-print-root")).toBeNull();
    expect(opened[0].destroyed).toBe(true);
    expect(printing()).toBe(false);
  });

  it("gives a landscape page its own page size, on a block of its own that has that size (a named page applies to blocks)", async () => {
    const done = printPdfBytes(new Uint8Array([1]), [1, 2]);
    await dialogOpen();
    await tick(20);
    expect(seen.whenPrinted?.names).toEqual(["pdf-p0", "pdf-p1"]);
    const sheets = [...document.querySelectorAll<HTMLElement>(".pdf-print-root > .pdf-print-sheet")];
    expect(sheets.map((s) => [s.style.width, s.style.height])).toEqual([["612pt", "792pt"], ["792pt", "612pt"]]);
    expect(sheets.every((s) => s.children.length === 1 && s.firstElementChild!.tagName === "IMG")).toBe(true);
    const css = document.querySelector(".pdf-print-root style")!.textContent!;
    expect(css).toContain("@page pdf-p0 { size: 612.0pt 792.0pt; margin: 0; }");
    expect(css).toContain("@page pdf-p1 { size: 792.0pt 612.0pt; margin: 0; }");
    back();
    await done;
  });

  it("stops with an error, and opens no preview, when a page picture cannot be loaded", async () => {
    decodeFails = true;
    await expect(printPdfBytes(new Uint8Array([1]), [1, 2])).rejects.toThrow("Page 1 could not be loaded for printing");
    expect(seen.whenPrinted).toBeNull();
    expect(document.querySelector(".pdf-print-root")).toBeNull();
    expect(printing()).toBe(false);
  });

  it("reports a render that was cancelled by Cancel as a cancel, not as a render error", async () => {
    const abort = new AbortController();
    renderFails = () => { abort.abort(); return Promise.reject(Object.assign(new Error("Rendering cancelled"), { name: "RenderingCancelledException" })); };
    await expect(printPdfBytes(new Uint8Array([1]), [1], { signal: abort.signal })).rejects.toMatchObject({ name: "AbortError" });
    // A render that fails with no cancel keeps its own error.
    renderFails = () => Promise.reject(new Error("bad page"));
    await expect(printPdfBytes(new Uint8Array([1]), [1])).rejects.toThrow("bad page");
    expect(printing()).toBe(false);
  });

  it("is never given the night or sepia tint: the pictures are drawn by pdf.js onto white, with no class of the viewer's canvases", async () => {
    const done = printPdfBytes(new Uint8Array([1]), [1]);
    await dialogOpen();
    await tick(20);
    const img = document.querySelector(".pdf-print-root img")!;
    expect(img.className).toBe("pdf-print-page");
    expect(img.closest(".pdf-pages-scroll")).toBeNull();
    back();
    await done;
  });

  it("stops and cleans up when cancelled while pages are being drawn, and opens no dialog", async () => {
    let release!: () => void;
    docsGate = new Promise<void>((r) => { release = r; });
    const abort = new AbortController();
    const done = printPdfBytes(new Uint8Array([1]), [1, 2], { signal: abort.signal });
    const failed = expect(done).rejects.toMatchObject({ name: "AbortError" });
    await tick(5);
    abort.abort();
    release();
    await failed;
    expect(seen.whenPrinted).toBeNull();
    expect(document.querySelector(".pdf-print-root")).toBeNull();
    expect(opened[0].destroyed).toBe(true);
    expect(printing()).toBe(false);
  });

  it("is refused while a note is being exported, and with no pages", async () => {
    usePrintJob.setState({ job: { id: 1, kind: "pdf", notebook: "n", text: "", tabId: "t", path: "a.md", onLink: () => {} } as never });
    await expect(printPdfBytes(new Uint8Array([1]), [1])).rejects.toThrow("Another print");
    usePrintJob.setState({ job: null });
    await expect(printPdfBytes(new Uint8Array([1]), [])).rejects.toThrow("no pages");
    expect(printing()).toBe(false);
  });
});
