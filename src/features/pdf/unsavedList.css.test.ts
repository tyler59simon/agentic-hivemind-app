// The list of unsaved markup starts open, so its height is capped and it scrolls: many annotations must not squeeze the page view away.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

it("caps the height of the unsaved markup list and lets it scroll", () => {
  const css = readFileSync(join(process.cwd(), "src/App.css"), "utf8");
  const rule = [...css.matchAll(/\.pdf-unsaved ul \{([^}]*)\}/g)].map((m) => m[1]).join(" ");
  expect(rule).toMatch(/max-height:\s*\d/);
  expect(rule).toMatch(/overflow-y:\s*auto/);
});
