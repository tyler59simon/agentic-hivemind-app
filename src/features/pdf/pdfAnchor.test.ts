// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { pdfPageOf } from "../links/resolve";
import { buildPdfLink, isPdfFragment, linkAlias, pageAlias, parsePdfPlace, parseSelection, pdfFragment, pdfPlaceOf, selectionFits, selectionOfRange } from "./pdfAnchor";

describe("parsing a place", () => {
  it("reads a page, a selection and an annotation", () => {
    expect(parsePdfPlace("page=3")).toEqual({ page: 3 });
    expect(parsePdfPlace("page=3&selection=12,0,14,18")).toEqual({ page: 3, selection: [12, 0, 14, 18] });
    expect(parsePdfPlace("page=3&annotation=12R")).toEqual({ page: 3, annotation: "12R" });
    expect(parsePdfPlace("page=3&selection=1,2,1,5&annotation=7R")).toEqual({ page: 3, selection: [1, 2, 1, 5], annotation: "7R" });
  });

  it("ignores keys it does not know and keeps the page when a part is unreadable", () => {
    expect(parsePdfPlace("page=2&color=yellow&offset=1,2,3")).toEqual({ page: 2 });
    expect(parsePdfPlace("page=2&selection=1,2,3")).toEqual({ page: 2 });
    expect(parsePdfPlace("page=2&selection=5,0,3,0")).toEqual({ page: 2 });
    expect(parsePdfPlace("page=2&selection=3,4,3,4")).toEqual({ page: 2 });
    expect(parsePdfPlace("page=2&selection=a,b,c,d")).toEqual({ page: 2 });
    expect(parsePdfPlace("page=2&annotation=bad id!")).toEqual({ page: 2 });
  });

  it("needs a page that is a whole number from 1", () => {
    for (const f of ["", "selection=1,0,2,3", "page=0", "page=x", "page=-1", "Heading", "page=1.5"]) expect(parsePdfPlace(f)).toBeNull();
  });

  it("reads a link target, with an alias and without", () => {
    expect(pdfPlaceOf("a.pdf#page=4&selection=1,0,2,3|the quote")).toEqual({ page: 4, selection: [1, 0, 2, 3] });
    expect(pdfPlaceOf("a.pdf")).toBeNull();
    expect(pdfPlaceOf("a.pdf|page=3")).toBeNull();
    expect(pdfPageOf("a.pdf#page=4&annotation=9R")).toBe(4);
    expect(parseSelection("0,0,0,1")).toEqual([0, 0, 0, 1]);
    expect(isPdfFragment("page=3&selection=1,0,2,3")).toBe(true);
    expect(isPdfFragment("Heading")).toBe(false);
  });
});

describe("building a link", () => {
  it("writes each kind and reads it back", () => {
    expect(buildPdfLink("x.pdf", { page: 3 })).toBe("[[x.pdf#page=3]]");
    expect(buildPdfLink("x.pdf", { page: 3, selection: [12, 0, 14, 18] }, "A quote")).toBe("[[x.pdf#page=3&selection=12,0,14,18|A quote]]");
    expect(buildPdfLink("Papers/x.pdf", { page: 3, annotation: "12R" }, "p. 3")).toBe("[[Papers/x.pdf#page=3&annotation=12R|p. 3]]");
    for (const place of [{ page: 9 }, { page: 2, selection: [1, 2, 3, 4] as const }, { page: 5, annotation: "40R" }]) {
      expect(parsePdfPlace(pdfFragment(place))).toEqual(place);
    }
  });

  it("makes the alias one clean line", () => {
    expect(linkAlias("line one\nline [two] | three")).toBe("line one line two three");
    expect(linkAlias("x".repeat(80))).toBe(`${"x".repeat(60)}...`);
    expect(buildPdfLink("x.pdf", { page: 1 }, "a|b]]c")).toBe("[[x.pdf#page=1|abc]]");
    expect(pageAlias("Papers/x.pdf", 3)).toBe("x.pdf, p. 3");
  });
});

describe("a selection against the page's text", () => {
  const strings = ["Hello ", "world", "", "again"];
  it("fits when the items and offsets exist", () => {
    expect(selectionFits([0, 0, 1, 5], strings)).toBe(true);
    expect(selectionFits([0, 2, 3, 5], strings)).toBe(true);
  });
  it("does not fit when the text changed", () => {
    expect(selectionFits([0, 0, 4, 1], strings)).toBe(false);
    expect(selectionFits([0, 0, 1, 6], strings)).toBe(false);
    expect(selectionFits([0, 7, 1, 2], strings)).toBe(false);
  });
});

describe("a DOM range as a selection", () => {
  const layer = () => {
    document.body.innerHTML = '<div id="l"><span>Hello </span><br><span>world</span><span></span><span>again</span></div>';
    const host = document.getElementById("l")!;
    return { host, divs: [...host.querySelectorAll("span")] as HTMLElement[] };
  };
  it("inside one item", () => {
    const { divs } = layer();
    const r = document.createRange();
    r.setStart(divs[0].firstChild!, 1); r.setEnd(divs[0].firstChild!, 4);
    expect(selectionOfRange(r, divs)).toEqual([0, 1, 0, 4]);
  });
  it("across items, leaving out an item that the range only touches at its start", () => {
    const { divs } = layer();
    const r = document.createRange();
    r.setStart(divs[0].firstChild!, 2); r.setEnd(divs[3].firstChild!, 0);
    expect(selectionOfRange(r, divs)).toEqual([0, 2, 1, 5]);
  });
  it("from the layer element itself, as a select-all or a drag across the gaps gives", () => {
    const { host, divs } = layer();
    const r = document.createRange();
    r.setStart(host, 0); r.setEnd(host, host.childNodes.length);
    expect(selectionOfRange(r, divs)).toEqual([0, 0, 3, 5]);
  });
  it("is null outside the layer", () => {
    const { divs } = layer();
    const out = document.createElement("p"); out.textContent = "x"; document.body.append(out);
    const r = document.createRange();
    r.setStart(out.firstChild!, 0); r.setEnd(out.firstChild!, 1);
    expect(selectionOfRange(r, divs)).toBeNull();
  });
});
