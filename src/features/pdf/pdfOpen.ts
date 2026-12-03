// Opening a PDF that is too large to hold in memory (PDF-1): pdf.js asks for byte ranges and Rust (`pdf_range`) answers them. Shared by the
// viewer and by the note-side extract refresh, so both read a large file the same way.
import { pdfRange } from "../../lib/pdf";
import { loadPdfjs, openPdfJsDocument } from "../../lib/pdfjs";

export const RANGE_CHUNK = 256 * 1024;

/** A pdf.js loading task for the file `path` of `notebook`, read by ranges. `totalSize` is the file's size. */
export async function openRangeDocument(notebook: string, path: string, totalSize: number, password?: string) {
  const pdfjs = await loadPdfjs();
  const firstChunk = await pdfRange(notebook, path, 0, Math.min(RANGE_CHUNK, totalSize));
  const transport = new pdfjs.PDFDataRangeTransport(totalSize, firstChunk);
  transport.requestDataRange = (begin: number, end: number) => {
    void pdfRange(notebook, path, begin, Math.max(0, end - begin))
      .then((chunk) => transport.onDataRange(begin, chunk))
      .catch(() => { transport.abort(); });
  };
  return openPdfJsDocument({ range: transport, rangeChunkSize: RANGE_CHUNK, enableXfa: false, ...(password ? { password } : {}) });
}
