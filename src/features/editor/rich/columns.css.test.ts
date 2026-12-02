import { describe, expect, it } from "vitest";
import { appCss, parseCss } from "../../../test/css";

// MD-1 stage D review (44cd89c): the column rules in App.css, read as text.
const rules = parseCss(appCss());
const decl = (selector: string, prop: string, media = "") =>
  rules.filter((r) => r.selectors.includes(selector) && r.media === media).map((r) => r.decls.get(prop)).find((v) => v !== undefined);

describe("columns CSS", () => {
  it("makes the column editor's own scroller visible, and no other editor inside a column (a code range's scrolls)", () => {
    expect(decl(".md-editor .cm-columns-col > .cm-editor > .cm-scroller", "overflow")).toBe("visible");
    const loose = rules.filter((r) => r.selectors.some((s) => /\.cm-columns-col\s+\.cm-(scroller|editor)\b/.test(s)));
    expect(loose.map((r) => r.selectors.join())).toEqual([]);
  });

  it("lets a grid item shrink and scrolls a wide table inside its column, wrapping it in print", () => {
    expect(decl(".callout-columns-grid > *", "min-width")).toBe("0");
    expect(decl(".cm-columns-grid > *", "min-width")).toBe("0");
    expect(decl(".callout-columns-grid table", "display")).toBe("block");
    expect(decl(".callout-columns-grid table", "overflow-x")).toBe("auto");
    const print = rules.find((r) => r.media.startsWith("@media print") && r.selectors.includes(".print-root .callout-columns-grid table"))!;
    expect(print.decls.get("display")).toBe("table");
    expect(print.decls.get("overflow")).toBe("visible");
  });
});
