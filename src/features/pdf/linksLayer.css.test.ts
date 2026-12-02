// With Ctrl or Cmd held in Edit mode the link layer must sit above the editing frames (z-index 3), or a link under a frame cannot be followed.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

it("raises the link layer above the editing frames while links are live over them", () => {
  const css = readFileSync(join(process.cwd(), "src/App.css"), "utf8");
  const rule = [...css.matchAll(/\.pdf-annot-layer\.links-over \{([^}]*)\}/g)].map((m) => m[1]).join(" ");
  expect(Number(/z-index:\s*(\d+)/.exec(rule)?.[1])).toBeGreaterThan(3);
  const frame = [...css.matchAll(/\.pdf-annot-item \{([^}]*)\}/g)].map((m) => m[1]).join(" ");
  expect(Number(/z-index:\s*(\d+)/.exec(frame)?.[1])).toBe(3);
});
