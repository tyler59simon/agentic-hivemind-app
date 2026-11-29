// Document zoom (DOC-ZOOM) in App.css: the text and the reading column multiply by --doc-zoom, which is 1 wherever no pane sets it.
import { describe, expect, it } from "vitest";
import { appCss, parseCss } from "../test/css";

const rules = parseCss(appCss());
const decl = (selector: string, property: string) => rules.filter((r) => r.selectors.includes(selector) && r.media === "").map((r) => r.decls.get(property)).filter(Boolean);

describe("the document zoom in App.css", () => {
  it("scales the Markdown reading text, the editors and the large file view, with 1 where no pane sets it", () => {
    expect(decl(".markdown", "font-size")).toEqual(["calc(1.05rem * var(--doc-size, 1) * var(--doc-zoom, 1))"]);
    expect(decl(".md-editor", "font-size")).toEqual(["calc(1rem * var(--doc-size, 1) * var(--doc-zoom, 1))"]);
    expect(decl(".bigfile", "font-size")).toEqual(["calc(.86rem * var(--doc-zoom, 1))"]);
  });

  it("grows the reading column with the zoom, and a Full width column simply fills the pane", () => {
    expect(decl(".note.doc-column", "max-width")).toEqual(["calc(var(--doc-width) * var(--doc-zoom, 1))"]);
    // Full width has no length to multiply: a rule of its own, not a calc over `none`, which is invalid.
    expect(decl(':root[data-doc-width="full"] .note.doc-column', "max-width")).toEqual(["none"]);
  });

  it("lets code and text files, PDFs and the Word preview use the whole pane, not the 54rem note width", () => {
    for (const child of [".md-editor.text-editor", ".pdf-shell", ".docx-preview-shell"]) {
      expect(decl(`.note.file-editor:has(> ${child})`, "max-width")).toEqual(["none"]);
    }
  });

  it("makes a PDF or Word preview page as tall as the pane, so the viewer scrolls its own pages and Fit page sees the real height", () => {
    expect(decl(".note-page.file-page:has(.pdf-shell)", "height")).toEqual(["100%"]);
    expect(decl(".note-page.file-page:has(.docx-preview-shell)", "height")).toEqual(["100%"]);
  });

  it("never sets a minimum width on the column, so it cannot grow past the pane", () => {
    for (const r of rules.filter((x) => x.selectors.some((s) => /^\.(note|markdown|md-editor)(\.doc-column)?$/.test(s)))) {
      expect([r.selectors, r.decls.has("min-width")]).toEqual([r.selectors, false]);
    }
  });

  it("lets a PDF page wider than the area scroll sideways with its left edge reachable, and a Word page too: no centring by alignment", () => {
    expect(decl(".pdf-pages-scroll", "overflow")).toEqual(["auto"]);
    expect(decl(".pdf-pages-scroll", "align-items")).toEqual(["flex-start"]);
    expect(decl(".pdf-page-card", "margin-inline")).toEqual(["auto"]);
    expect(decl(".docx-preview-scroll", "overflow")).toEqual(["auto"]);
    expect(decl(".docx-preview-scale", "margin")).toEqual(["0 auto"]);
    expect(decl(".docx-preview-zoomed", "transform-origin")).toEqual(["0 0"]);
  });

  it("keeps what is scaled inside the box it is scaled to, so the scroll bars follow the visible page (a transform cannot shrink overflow)", () => {
    for (const selector of [".pdf-page-card", ".docx-preview-scale"]) {
      expect(decl(selector, "overflow"), selector).toEqual(["clip"]);
      // A margin, so a selection frame or a handle at the edge of a page is not cut off.
      expect(decl(selector, "overflow-clip-margin"), selector).toEqual(["14px"]);
    }
  });

  it("has one rule for the zoom label, shared by the canvases and the document zoom control", () => {
    const own = rules.filter((r) => r.selectors.includes(".canvas-zoom"));
    expect(own).toHaveLength(1);
    expect(own[0].decls.get("min-width")).toBe("3rem");
    expect(own[0].decls.get("text-align")).toBe("center");
  });
});
