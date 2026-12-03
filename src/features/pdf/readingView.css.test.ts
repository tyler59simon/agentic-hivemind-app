// PDF-2 Stage D: the page colour is a rule on the page canvas and nothing else (jsdom has no layout, so App.css is read as text).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const css = readFileSync(join(process.cwd(), "src/App.css"), "utf8").replace(/\r\n/g, "\n");

it("tints the page canvas alone, never a thumbnail, and not in print", () => {
  const filters = [...css.matchAll(/([^{}]+)\{[^{}]*\bfilter:\s*([^;}]+)/g)].map((m) => m[1].trim().split("\n").pop()!.trim());
  expect(filters.filter((s) => s.includes("pdf-page-canvas"))).toHaveLength(3);
  expect(filters.some((s) => s.includes("thumb"))).toBe(false);
  expect(css).toContain('.pdf-pages-scroll[data-pdf-mode="night"] .pdf-page-canvas { filter: invert(1) hue-rotate(180deg); }');
  expect(css).toContain('.pdf-pages-scroll[data-pdf-mode="sepia"] .pdf-page-canvas { filter: sepia(.45) brightness(.95); }');
  const print = css.slice(css.indexOf("@media print {"));
  expect(print.slice(0, print.indexOf("\n}\n"))).toContain(".pdf-page-canvas { filter: none !important; }");
});

it("keeps a pending highlight visible on a dark page", () => {
  expect(css).toContain("polygon.pdf-markup-pending { mix-blend-mode: multiply; }");
  expect(css).toContain('.pdf-pages-scroll[data-pdf-mode="night"] polygon.pdf-markup-pending { mix-blend-mode: normal; }');
});

it("puts the page operations under the thumbnail, in a row of their own", () => {
  expect(css).toMatch(/\.pdf-thumb-row \{[^}]*flex-wrap: wrap/);
  expect(css).toMatch(/\.pdf-thumb-ops \{[^}]*flex: 0 0 100%/);
});
