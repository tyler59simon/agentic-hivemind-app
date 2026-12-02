import type { PDFDocumentProxy } from "pdfjs-dist";
import { describe, expect, it } from "vitest";
import { classifyUrl, destFraction, linkActionOf, NavStack, resolveDest } from "./pdfLinks";

describe("which addresses a link may open", () => {
  it("opens http and https, asks about mailto, and refuses everything else", () => {
    expect(classifyUrl("https://example.com/a?b=1")).toEqual({ verdict: "open", url: "https://example.com/a?b=1" });
    expect(classifyUrl("HTTP://example.com")).toMatchObject({ verdict: "open" });
    expect(classifyUrl("mailto:a@b.c")).toEqual({ verdict: "ask", url: "mailto:a@b.c" });
    for (const bad of ["javascript:alert(1)", "file:///C:/Windows/System32/calc.exe", "data:text/html,x", "ftp://host/x", "tel:123", "vbscript:x", "calc.exe", "other.pdf#[0,{}]", "C:\\Windows\\calc.exe", "//host/share/x"]) {
      expect(classifyUrl(bad).verdict, bad).toBe("refuse");
    }
    expect(classifyUrl("javascript:alert(1)")).toMatchObject({ reason: "Links that start with javascript: are not opened." });
  });
});

describe("what a link asks for", () => {
  it("reads the destination, the named action or the address, in that order", () => {
    expect(linkActionOf({ id: "1R", dest: "chapter2" })).toEqual({ kind: "dest", dest: "chapter2" });
    expect(linkActionOf({ id: "1R", dest: [{ num: 1 }, { name: "Fit" }] })).toMatchObject({ kind: "dest" });
    expect(linkActionOf({ id: "1R", action: "NextPage" })).toEqual({ kind: "named", action: "NextPage" });
    expect(linkActionOf({ id: "1R", url: "https://a.b/", unsafeUrl: "https://a.b" })).toEqual({ kind: "url", url: "https://a.b/" });
    // pdf.js drops `url` for a scheme it does not allow and keeps the file's own text.
    expect(linkActionOf({ id: "1R", unsafeUrl: "javascript:alert(1)" })).toEqual({ kind: "url", url: "javascript:alert(1)" });
    expect(linkActionOf({ id: "1R", dest: "" })).toEqual({ kind: "none" });
  });
});

describe("destinations", () => {
  const doc = {
    getDestination: async (n: string) => (n === "named" ? [{ num: 7 }, { name: "XYZ" }, 10, 500, null] : null),
    getPageIndex: async (r: { num: number }) => r.num,
  } as unknown as PDFDocumentProxy;

  it("resolve to a page and, where the destination names one, a point", async () => {
    expect(await resolveDest(doc, [{ num: 3 }, { name: "XYZ" }, 72, 400, null])).toEqual({ pageIndex: 3, x: 72, y: 400 });
    expect(await resolveDest(doc, [{ num: 3 }, { name: "FitH" }, 250])).toEqual({ pageIndex: 3, y: 250 });
    expect(await resolveDest(doc, [{ num: 3 }, { name: "FitR" }, 1, 2, 3, 4])).toEqual({ pageIndex: 3, x: 1, y: 4 });
    expect(await resolveDest(doc, [{ num: 3 }, { name: "Fit" }])).toEqual({ pageIndex: 3 });
    expect(await resolveDest(doc, [5, { name: "XYZ" }, null, null, null])).toEqual({ pageIndex: 5, x: undefined, y: undefined });
    expect(await resolveDest(doc, "named")).toEqual({ pageIndex: 7, x: 10, y: 500 });
  });

  it("resolve to null when the name or the page is unknown", async () => {
    expect(await resolveDest(doc, "missing")).toBeNull();
    expect(await resolveDest(doc, [])).toBeNull();
    expect(await resolveDest({ getPageIndex: async () => { throw new Error("no page"); } } as unknown as PDFDocumentProxy, [{ num: 1 }])).toBeNull();
  });

  it("give how far down the page the point is, in the page as it is drawn", () => {
    const vp = { height: 800, convertToViewportPoint: (_x: number, y: number) => [0, 800 - y] };
    expect(destFraction(vp, { y: 600 })).toBeCloseTo(0.25);
    expect(destFraction(vp, {})).toBe(0);
    expect(destFraction(vp, { y: 5000 })).toBe(0);
    expect(destFraction(vp, { y: -5000 })).toBe(1);
  });
});

describe("back and forward", () => {
  const at = (page: number, frac = 0) => ({ page, frac, across: 0.5 });

  it("a jump pushes where the reader was; back and forward swap the position they leave", () => {
    const nav = new NavStack();
    expect(nav.canBack || nav.canForward).toBe(false);
    nav.push(at(0, 0.2));
    nav.push(at(3));
    expect(nav.canBack).toBe(true);
    expect(nav.goBack(at(5))).toEqual(at(3));
    expect(nav.canForward).toBe(true);
    expect(nav.goBack(at(3))).toEqual(at(0, 0.2));
    expect(nav.goBack(at(0, 0.2))).toBeNull();
    expect(nav.goForward(at(0, 0.2))).toEqual(at(3));
    expect(nav.goForward(at(3))).toEqual(at(5));
    expect(nav.goForward(at(5))).toBeNull();
  });

  it("a new jump drops what was ahead, and the same place is not pushed twice in a row", () => {
    const nav = new NavStack();
    nav.push(at(0));
    nav.goBack(at(2));
    expect(nav.canForward).toBe(true);
    nav.push(at(1));
    expect(nav.canForward).toBe(false);
    nav.push(at(1));
    expect(nav.goBack(at(4))).toEqual(at(1));
    expect(nav.canBack).toBe(false);
  });
});
