// DOCOS-1A: the print rules Export to PDF depends on (jsdom has no print media, so App.css is read as text).
import { describe, expect, it } from "vitest";
import { rawCss } from "../../test/css";

const css = rawCss();

describe("the print rules", () => {
  const print = css.slice(css.indexOf("@media print {"));
  const rules = print.slice(0, print.indexOf("\n}\n"));

  it("hide the copy on screen and show only it when printing, everything else in the body hidden", () => {
    expect(css).toContain("\n.print-root { display: none; }\n");
    expect(css.indexOf(".print-root { display: none; }")).toBeLessThan(css.indexOf("@media print {"));
    expect(rules).toContain("body > :not(.print-root) { display: none !important; }");
    expect(rules).toContain(".print-root { display: block;");
  });

  it("wrap what scrolls sideways on screen (Codex review of f38e4c3, P2)", () => {
    expect(rules).toContain(".print-root .query-board { overflow: visible; flex-wrap: wrap; }");
    expect(rules).toContain(".print-root pre { white-space: pre-wrap; overflow-wrap: anywhere; }");
  });

  it("print an embedded base whole: no scroll clipping, wrapping cells (OBS-2 stage I)", () => {
    expect(rules).toContain(".print-root .base-embed, .print-root .base-embed .base-view, .print-root .base-embed .query-scroll { overflow: visible; max-height: none; }");
    expect(rules).toContain(".print-root .base-embed th, .print-root .base-embed td { white-space: normal; overflow-wrap: anywhere; }");
  });

  it("let the page run over as many sheets as it needs", () => {
    expect(rules).toContain("html, body { background: #fff !important; height: auto !important; overflow: visible !important; }");
    expect(rules).toMatch(/\.print-root pre, .*\{ break-inside: avoid; \}/);
    expect(rules).toMatch(/\.print-root h6 \{ break-after: avoid; \}/);
  });
});
