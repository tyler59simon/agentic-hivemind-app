// PDF-3 Stage E: the print rules of the PDF tab (jsdom has no print media, so App.css is read as text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { rawCss } from "../../test/css";

const css = rawCss();
const print = css.slice(css.indexOf("@media print {"));
const rules = print.slice(0, print.indexOf("\n}\n"));

describe("print rules for the PDF tab", () => {
  it("never print the night or sepia tint of the viewer's pages", () => {
    // The tints are filters on `.pdf-page-canvas`; the print rule clears them, and the viewer itself is hidden when printing.
    expect(css).toContain('.pdf-pages-scroll[data-pdf-mode="night"] .pdf-page-canvas { filter: invert(1) hue-rotate(180deg); }');
    expect(rules).toContain(".pdf-page-canvas { filter: none !important; }");
    expect(rules).toContain("body > :not(.print-root) { display: none !important; }");
  });
  it("put each page in a block of its own that ends the sheet (a named page applies to blocks), with no filter on the picture", () => {
    expect(rules).toContain(".pdf-print-root .pdf-print-sheet { display: block; margin: 0; padding: 0; overflow: hidden; break-after: page; break-inside: avoid; }");
    expect(rules).toContain(".pdf-print-root .pdf-print-sheet:last-of-type { break-after: auto; }");
    expect(rules).toContain(".pdf-print-root .pdf-print-page { display: block; width: 100%; height: 100%; margin: 0; padding: 0; filter: none; }");
  });
  it("draw the pages from a source the app's CSP allows for pictures (data:, not blob:)", () => {
    const conf = JSON.parse(readFileSync(resolve(__dirname, "../../../src-tauri/tauri.conf.json"), "utf8"));
    const img = String(conf.app.security.csp).split(";").map((d: string) => d.trim()).find((d: string) => d.startsWith("img-src"))!;
    const sources = img.split(/\s+/).slice(1);
    expect(sources).toContain("data:");
  });
});
