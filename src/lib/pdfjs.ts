// Shared lazy `pdfjs-dist` loader with Vite-bundled worker. WebAssembly decoders (JPEG 2000, JBIG2), CMaps and the standard
// fonts are served from `/pdfjs/` (see `pdfjsAssets` in vite.config.ts); the CSP allows `wasm-unsafe-eval` for them.
// Each opened document gets its own `PDFWorker` tied strictly to that loading task's lifecycle so
// closing or reloading one PDF tab or rich-page embed can never invalidate another open viewer.
type Pdfjs = typeof import("pdfjs-dist");
type PdfWorkerCtor = new () => Worker;

/** Where pdf.js finds its data files: the app's own origin, never the network. */
const dataUrl = (folder: string) => `${location.origin}/pdfjs/${folder}/`;

let parts: Promise<{ pdfjs: Pdfjs; PdfWorker: PdfWorkerCtor }> | null = null;

function loadParts() {
  parts ??= Promise.all([
    import("pdfjs-dist"),
    import("pdfjs-dist/build/pdf.worker.min.mjs?worker"),
  ]).then(([pdfjs, mod]) => ({ pdfjs, PdfWorker: mod.default }));
  return parts;
}

export async function loadPdfjs(): Promise<Pdfjs> {
  return (await loadParts()).pdfjs;
}

export async function openPdfJsDocument(
  src: Exclude<Parameters<Pdfjs["getDocument"]>[0], string | URL | Uint8Array | ArrayBuffer>,
) {
  const { pdfjs, PdfWorker } = await loadParts();
  const worker = pdfjs.PDFWorker.create({ port: new PdfWorker() });
  const task = pdfjs.getDocument({
    useWasm: true,
    wasmUrl: dataUrl("wasm"),
    cMapUrl: dataUrl("cmaps"),
    cMapPacked: true,
    standardFontDataUrl: dataUrl("standard_fonts"),
    ...src,
    worker,
  });
  const origDestroy = task.destroy.bind(task);
  task.destroy = async () => {
    try {
      await origDestroy();
    } finally {
      try { worker.destroy(); } catch { /* ignore */ }
    }
  };
  return task;
}
