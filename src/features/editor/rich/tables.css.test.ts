import { describe, expect, it } from "vitest";
import { appCss, parseCss } from "../../../test/css";

describe("table CSS (review of d94ec97)", () => {
  it("draws an error cell in the error colour over the grid's own input colour", () => {
    const rules = parseCss(appCss());
    const rule = rules.find((r) => r.selectors.includes(".md-editor .cm-rich-table input.cm-rich-formula-error"));
    expect(rule?.decls.get("color")).toBe("var(--error)");
  });
  it("draws front matter as muted monospace source", () => {
    const rule = parseCss(appCss()).find((r) => r.selectors.includes(".md-editor .cm-rich-front"));
    expect(rule?.decls.get("font-family")).toBe("var(--font-mono)");
  });
});
