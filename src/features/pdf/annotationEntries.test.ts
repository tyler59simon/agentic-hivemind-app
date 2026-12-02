import { describe, expect, it } from "vitest";
import { buildEntries, filterEntries, groupByPage, markedText, NO_AUTHOR, NO_FILTER, parsePdfDate, type FileAnnot } from "./annotationEntries";
import type { PdfAnnotEdit, PdfMarkup } from "./pdfWriter";

describe("PDF dates", () => {
  it("are read with their zone, and partial ones fill in the rest", () => {
    expect(parsePdfDate("D:20260102030405Z")!.toISOString()).toBe("2026-01-02T03:04:05.000Z");
    expect(parsePdfDate("D:20260102030405+01'00'")!.toISOString()).toBe("2026-01-02T02:04:05.000Z");
    expect(parsePdfDate("D:20260102030405-05'30")!.toISOString()).toBe("2026-01-02T08:34:05.000Z");
    expect(parsePdfDate("D:2026")!.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect(parsePdfDate("not a date")).toBeNull();
    expect(parsePdfDate(null)).toBeNull();
  });
});

describe("the text under a text markup", () => {
  const items = [
    { str: "Alpha beta gamma", transform: [12, 0, 0, 12, 72, 700], width: 100, height: 12 },
    { str: "second line here", transform: [12, 0, 0, 12, 72, 680], width: 100, height: 12 },
  ];
  const quad = (x1: number, x2: number, y1: number, y2: number) => [x1, y2, x2, y2, x1, y1, x2, y1];

  it("is the whole item when the quad covers it, and the covered words when it covers part", () => {
    expect(markedText(quad(70, 180, 698, 714), items)).toBe("Alpha beta gamma");
    expect(markedText(quad(105, 130, 697, 712), items)).toBe("beta");
  });

  it("widens a quad that covers only the start of a long word to the whole word, not to nothing", () => {
    const long = [{ str: "Supercalifragilistic next", transform: [12, 0, 0, 12, 72, 700], width: 100, height: 12 }];
    expect(markedText(quad(72, 80, 698, 714), long)).toBe("Supercalifragilistic");
    expect(markedText(quad(72, 80, 698, 714), [{ ...long[0], str: "Supercalifragilistic" }])).toBe("Supercalifragilistic");
  });

  it("joins the quads of a markup that spans lines, and ignores text on other lines", () => {
    expect(markedText([...quad(105, 180, 698, 714), ...quad(70, 110, 678, 694)], items)).toBe("beta gamma second");
    expect(markedText(quad(70, 180, 600, 620), items)).toBe("");
  });
});

const hl: FileAnnot = { id: "10R", subtype: "Highlight", rect: [10, 700, 50, 712], titleObj: { str: "Reviewer" }, contentsObj: { str: "check this" }, modificationDate: "D:20260102030405Z", color: [255, 255, 0] };
const note: FileAnnot = { id: "11R", subtype: "Text", rect: [10, 600, 30, 620], contentsObj: { str: "remember" } };
const link: FileAnnot = { id: "12R", subtype: "Link", rect: [0, 0, 5, 5] };
const popup: FileAnnot = { id: "13R", subtype: "Popup", rect: [0, 0, 5, 5] };
const high: FileAnnot = { id: "14R", subtype: "Ink", rect: [100, 750, 120, 760], titleObj: { str: "Bob" } };

describe("the list of annotations", () => {
  const pages = [
    { pageId: "p1", pageIndex: 0, annots: [note, link, popup, hl], marked: new Map([["10R", "beta"]]) },
    { pageId: "p2", pageIndex: 1, annots: [high], marked: new Map() },
  ];
  const mk = (over: Partial<PdfMarkup>): PdfMarkup => ({ id: "m1", pageId: "p2", subtype: "Highlight", quads: [0, 20, 10, 20, 0, 10, 10, 10], color: "#ffff00", opacity: 0.4, text: "chosen", created: "2026-03-01T10:00:00.000Z", ...over });

  it("leaves out links and popups, and lists the rest page by page from top to bottom", () => {
    const all = buildEntries(pages, [], [], (id) => ["p1", "p2"].indexOf(id));
    expect(all.map((e) => [e.pageIndex, e.key])).toEqual([[0, "10R"], [0, "11R"], [1, "14R"]]);
    expect(all[0]).toMatchObject({ kind: "Highlight", author: "Reviewer", text: "check this", marked: "beta", color: "#ffff00", pending: false });
    expect(all[0].date!.toISOString()).toBe("2026-01-02T03:04:05.000Z");
    expect(all[1].author).toBe(NO_AUTHOR);
  });

  it("adds markups not saved yet as pending, and shows a change waiting for an annotation in the file", () => {
    const edit: PdfAnnotEdit = { eid: "e1", id: "11R", pageId: "p1", subtype: "Text", contents: "changed", created: "x" };
    const del: PdfAnnotEdit = { eid: "e2", id: "10R", pageId: "p1", subtype: "Highlight", delete: true, created: "x" };
    const all = buildEntries(pages, [mk({}), mk({ id: "m2", subtype: "Text", text: "a note", rect: [5, 5, 25, 25] })], [edit, del], (id) => ["p1", "p2"].indexOf(id));
    const by = Object.fromEntries(all.map((e) => [e.key, e]));
    expect(by.m1).toMatchObject({ pending: true, author: "You", marked: "chosen", text: "", pageIndex: 1, rect: [0, 10, 10, 20] });
    expect(by.m2).toMatchObject({ pending: true, text: "a note", marked: "" });
    expect(by["11R"]).toMatchObject({ changed: true, text: "changed", deleted: false });
    expect(by["10R"]).toMatchObject({ changed: true, deleted: true });
    expect(groupByPage(all).map((g) => [g.pageIndex, g.entries.length])).toEqual([[0, 2], [1, 3]]);
  });

  it("filters by type, by author and by a search over the text, the marked text and the author", () => {
    const all = buildEntries(pages, [], [], (id) => ["p1", "p2"].indexOf(id));
    expect(filterEntries(all, { ...NO_FILTER, type: "Highlight" }).map((e) => e.key)).toEqual(["10R"]);
    expect(filterEntries(all, { ...NO_FILTER, author: "Bob" }).map((e) => e.key)).toEqual(["14R"]);
    expect(filterEntries(all, { ...NO_FILTER, query: "BETA" }).map((e) => e.key)).toEqual(["10R"]);
    expect(filterEntries(all, { ...NO_FILTER, query: "remember" }).map((e) => e.key)).toEqual(["11R"]);
    expect(filterEntries(all, { type: "Text", author: "Bob", query: "" })).toEqual([]);
  });
});
