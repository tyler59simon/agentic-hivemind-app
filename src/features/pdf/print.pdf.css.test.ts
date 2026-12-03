// PDF-3 Stage E: the print rules of the PDF tab (jsdom has no print media, so App.css is read as text).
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
  it("put each page picture on its own sheet, with no filter", () => {
    expect(rules).toContain(".pdf-print-root .pdf-print-page { display: block; margin: 0; padding: 0; break-after: page; filter: none; }");
    expect(rules).toContain(".pdf-print-root .pdf-print-page:last-of-type { break-after: auto; }");
  });
});
