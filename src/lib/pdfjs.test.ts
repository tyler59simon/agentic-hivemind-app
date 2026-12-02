// @vitest-environment jsdom
// The options every pdf.js document is opened with: WebAssembly decoders, CMaps and the standard fonts come from the app's own
// `/pdfjs/` folder, and a caller's own options win.
import { describe, expect, it, vi } from "vitest";

const getDocument = vi.fn((_opts: Record<string, unknown>) => ({ destroy: async () => {} }));
vi.mock("pdfjs-dist", () => ({ getDocument, PDFWorker: { create: () => ({ destroy: () => {} }) } }));
vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?worker", () => ({ default: class {} }));

describe("openPdfJsDocument", () => {
  it("turns WebAssembly on and points pdf.js at the bundled data folders", async () => {
    const { openPdfJsDocument } = await import("./pdfjs");
    await openPdfJsDocument({ url: "x.pdf" });
    const opts = getDocument.mock.calls[0][0];
    expect(opts).toMatchObject({ url: "x.pdf", useWasm: true, cMapPacked: true });
    expect(opts.wasmUrl).toBe(`${location.origin}/pdfjs/wasm/`);
    expect(opts.cMapUrl).toBe(`${location.origin}/pdfjs/cmaps/`);
    expect(opts.standardFontDataUrl).toBe(`${location.origin}/pdfjs/standard_fonts/`);
  });
});
