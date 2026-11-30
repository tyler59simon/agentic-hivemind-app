// A OneNote section exported as `.docx`, as HTML (DOCOS-1F): mammoth (loaded on first use) converts it, with each page
// break written as the marker `onenote.ts` splits pages at. Pictures come back as data URLs.
import { BREAK_CLASS } from "./onenote";

export async function docxToHtml(bytes: ArrayBuffer): Promise<{ html: string; warnings: string[] }> {
  const mammoth = (await import("mammoth")).default;
  // `buffer` too: vitest runs mammoth's Node build, which reads that name; the webview's browser build reads `arrayBuffer`.
  const input = { arrayBuffer: bytes, buffer: bytes } as unknown as Parameters<typeof mammoth.convertToHtml>[0];
  const result = await mammoth.convertToHtml(input, { styleMap: [`br[type='page'] => hr.${BREAK_CLASS}`] });
  return { html: result.value, warnings: [...new Set(result.messages.map((m) => m.message))] };
}
