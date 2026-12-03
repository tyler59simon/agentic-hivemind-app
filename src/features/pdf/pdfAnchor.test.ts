// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { pdfPageOf } from "../links/resolve";
import { buildPdfLink, isPdfFragment, linkAlias, linkableName, markSelection, pageAlias, pdfLinkName, parsePdfPlace, parseSelection, pdfFragment, pdfPlaceOf, selectionFits, selectionOfRange } from "./pdfAnchor";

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

describe("the alias stays literal in Reading", () => {
  const readLinks = async (md: string) => {
    const { unified } = await import("unified");
    const { default: remarkParse } = await import("remark-parse");
    const { default: remarkGfm } = await import("remark-gfm");
    const { remarkWikilinks, WIKI_PREFIX } = await import("../viewer/remarkWikilinks");
    const tree = unified().use(remarkParse).use(remarkGfm).use(remarkWikilinks).runSync(unified().use(remarkParse).use(remarkGfm).parse(md)) as { children: unknown[] };
    const found: { url: string; label: string }[] = [];
    const walk = (n: any) => {
      if (n.type === "link" && String(n.url).startsWith(WIKI_PREFIX)) found.push({ url: decodeURIComponent(n.url.slice(WIKI_PREFIX.length)), label: n.children.map((c: any) => c.value).join("") });
      (n.children ?? []).forEach(walk);
    };
    walk(tree);
    return found;
  };

  it.each([
    "*emphasis* and **strong** here",
    "some `code` and a_b_c and ~~gone~~",
    "see https://example.com/a_b and www.example.com and me@example.com",
    "<b>html</b> and \*escaped\* text",
  ])("one wiki link with the text as its label: %s", async (quote) => {
    const link = buildPdfLink("x.pdf", { page: 1, selection: [2, 0, 2, 9] }, quote);
    const found = await readLinks(`See ${link} now.`);
    expect(found).toEqual([{ url: "x.pdf#page=1&selection=2,0,2,9", label: linkAlias(quote) }]);
    expect(found[0].label.length).toBeGreaterThan(0);
  });
});

describe("the file name in a link", () => {
  it("is the file name when it is unique, the shortest unique tail when not, and the path while the tree loads", () => {
    const files = ["Report.pdf", "Projects/Report.pdf", "Papers/a/Notes.pdf", "Other/b/Notes.pdf", "Solo.pdf"];
    expect(pdfLinkName("Solo.pdf", files)).toEqual({ name: "Solo.pdf", nearest: false });
    expect(pdfLinkName("Projects/Report.pdf", files)).toEqual({ name: "Projects/Report.pdf", nearest: false });
    expect(pdfLinkName("Papers/a/Notes.pdf", files)).toEqual({ name: "a/Notes.pdf", nearest: false });
    expect(pdfLinkName("Papers/a/Notes.pdf", undefined)).toEqual({ name: "Papers/a/Notes.pdf", nearest: false });
  });
  it("says so for a root file whose name another file has", () => {
    expect(pdfLinkName("Report.pdf", ["Report.pdf", "Projects/Report.pdf"])).toEqual({ name: "Report.pdf", nearest: true });
  });
  it("refuses names a wiki link cannot hold", () => {
    for (const n of ["Invoice #42.pdf", "a|b.pdf", "a[1].pdf", "a]b.pdf"]) expect(linkableName(n)).toBe(false);
    expect(linkableName("Papers/Invoice 42.pdf")).toBe(true);
  });
});

describe("a range that runs into another page", () => {
  it("is not a selection of the first page", () => {
    document.body.innerHTML = '<div id="a"><span>Hello </span><span>world</span></div><div id="b"><span>Next page</span></div>';
    const a = document.getElementById("a")!;
    const divs = [...a.querySelectorAll("span")] as HTMLElement[];
    const r = document.createRange();
    r.setStart(divs[0].firstChild!, 2);
    r.setEnd(document.getElementById("b")!, 1);
    expect(selectionOfRange(r, divs)).toBeNull();
    r.setEnd(document.getElementById("b")!.firstChild!.firstChild!, 3);
    expect(selectionOfRange(r, divs)).toBeNull();
  });
});

describe("marking a selection", () => {
  it("paints only the selected characters with the Custom Highlight API, and ends on time or on request", () => {
    vi.useFakeTimers();
    const registry = new Map<string, { ranges: Range[] }>();
    class FakeHighlight { ranges: Range[]; constructor(...r: Range[]) { this.ranges = r; } }
    (globalThis as any).CSS = { highlights: registry };
    (globalThis as any).Highlight = FakeHighlight;
    try {
      document.body.innerHTML = '<div><span>The quick brown fox</span><span>jumps over</span><span>the lazy dog</span></div>';
      const divs = [...document.querySelectorAll("span")] as HTMLElement[];
      const stop = markSelection([0, 4, 2, 3], divs);
      expect(registry.get("pdf-link-hit")!.ranges.map((r) => r.toString())).toEqual(["quick brown fox", "jumps over", "the"]);
      expect(document.querySelector(".link-hit")).toBeNull();
      vi.advanceTimersByTime(2001);
      expect(registry.has("pdf-link-hit")).toBe(false);
      const again = markSelection([1, 0, 1, 5], divs);
      again();
      expect(registry.has("pdf-link-hit")).toBe(false);
      stop();
    } finally {
      delete (globalThis as any).CSS; delete (globalThis as any).Highlight;
      vi.useRealTimers();
    }
  });
  it("falls back to the elements when the API is missing", () => {
    document.body.innerHTML = '<div><span>one</span><span>two</span></div>';
    const divs = [...document.querySelectorAll("span")] as HTMLElement[];
    const stop = markSelection([0, 1, 1, 2], divs);
    expect(document.querySelectorAll(".link-hit")).toHaveLength(2);
    stop();
    expect(document.querySelectorAll(".link-hit")).toHaveLength(0);
  });
});
