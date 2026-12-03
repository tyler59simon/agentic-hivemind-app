import { describe, expect, it } from "vitest";
import { buildRegion, extractNotePath, extractNoteTitle, newNoteText, quoteBody, quoteLine, quoteText, sortItems, usableKey, type ExtractItem } from "./extract";

const item = (o: Partial<ExtractItem> = {}): ExtractItem => ({ key: "12R", page: 3, rect: [50, 600, 300, 620], subtype: "Highlight", marked: "The marked text.", text: "", ...o });

describe("the quote line", () => {
  it("is the marked text and a link back to the annotation", () => {
    expect(quoteLine("x.pdf", item())).toBe("> The marked text.  [[x.pdf#page=3&annotation=12R|p. 3]]");
  });

  it("puts a comment after the marked text, in parentheses", () => {
    expect(quoteBody(item({ text: "check this" }))).toBe("The marked text. (comment: check this)");
  });

  it("uses the comment alone for a note with no marked text, and the kind for an empty annotation", () => {
    expect(quoteBody(item({ subtype: "Text", marked: "", text: "Ask Dana" }))).toBe("(comment: Ask Dana)");
    expect(quoteBody(item({ subtype: "Text", marked: "", text: "" }))).toBe("(note)");
    expect(quoteBody(item({ subtype: "FreeText", marked: "", text: "" }))).toBe("(text box)");
    expect(quoteBody(item({ subtype: "Underline", marked: "", text: "" }))).toBe("(underline)");
  });

  it("is one line whatever line breaks the PDF text has", () => {
    const line = quoteLine("x.pdf", item({ marked: "first\nsecond\r\n  third", text: "a\n\nb" }));
    expect(line).not.toMatch(/[\r\n]/);
    expect(line).toContain("first second third (comment: a b)");
  });

  it("names the PDF as given, with a folder when the name needs one", () => {
    expect(quoteLine("papers/x.pdf", item())).toContain("[[papers/x.pdf#page=3&annotation=12R|p. 3]]");
  });
});

describe("cleaning a quote (Markdown-active characters)", () => {
  it("drops emphasis, code, HTML, brackets, bars, escapes and autolinks, as the link alias does", () => {
    expect(quoteText("a *b* _c_ `d` ~e~ <f> [g] |h| \\i")).toBe("a b c d e f g h i");
    expect(quoteText("see https://example.com/x and www.example.org or me@example.com")).toBe("see example.com/x and example.org or me example.com");
  });

  it("cannot close or open a marker comment", () => {
    const text = quoteText("end --> <!-- hivemind:end --> start");
    expect(text).not.toContain("<");
    expect(text).not.toContain(">");
    const region = buildRegion("x.pdf", "x.pdf", [item({ marked: "oops --> <!-- hivemind:end -->", text: '"><!-- hivemind:item key="x" page="1" -->' })]);
    expect(region.split("\n").filter((l) => l.startsWith("<!--"))).toHaveLength(3);
  });

  it("keeps a # before a word from becoming a tag, and a $, == %% or ^ from starting math, a highlight, a comment or a block id", () => {
    expect(quoteText("see #todo and $x$ and ==hot== and %%c%% and ^id")).toBe("see \\#todo and \\$x\\$ and \\=\\=hot\\=\\= and \\%\\%c\\%\\% and \\^id");
  });

  it("keeps a quote that starts like a list or heading from becoming one inside the block quote", () => {
    expect(quoteText("- not a list")).toBe("\\- not a list");
    expect(quoteText("1. not a list")).toBe("\\1. not a list");
    expect(quoteText("2) not a list")).toBe("\\2) not a list");
    expect(quoteText("# not a heading")).toBe("\\# not a heading");
  });

  it("cuts a long quote and says so", () => {
    const out = quoteText("word ".repeat(300));
    expect(out.length).toBeLessThanOrEqual(603);
    expect(out.endsWith("...")).toBe(true);
  });

  it("is empty for text that is only characters it drops", () => {
    expect(quoteText("*_`")).toBe("");
    expect(quoteBody(item({ marked: "*_`", text: "" }))).toBe("(highlight)");
  });
});

describe("the region", () => {
  const two = [item(), item({ key: "14R", page: 5, rect: [10, 10, 100, 30], marked: "Second.", text: "Why?" })];

  it("has the extract comment, an item comment and quote for each annotation in the order given, and the end comment", () => {
    expect(buildRegion("x.pdf", "x.pdf", two)).toBe([
      '<!-- hivemind:pdf-extract file="x.pdf" -->',
      '<!-- hivemind:item key="12R" page="3" rect="50,600,300,620" -->',
      "> The marked text.  [[x.pdf#page=3&annotation=12R|p. 3]]",
      "",
      '<!-- hivemind:item key="14R" page="5" rect="10,10,100,30" -->',
      "> Second. (comment: Why?)  [[x.pdf#page=5&annotation=14R|p. 5]]",
      "",
      "<!-- hivemind:end -->",
    ].join("\n"));
  });

  it("rounds the box to two places and uses the line ending it is given", () => {
    const region = buildRegion("x.pdf", "x.pdf", [item({ rect: [1.23456, 2.5, 3.006, 4.1] })], "\r\n");
    expect(region).toContain('rect="1.23,2.5,3.01,4.1"');
    expect(region.split("\r\n")).toHaveLength(5);
    expect(region.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
  });

  it("keeps a quote out of the file attribute, whatever the path holds", () => {
    expect(buildRegion('we"ird <a>.pdf', "x", [])).toBe('<!-- hivemind:pdf-extract file="we%22ird %3Ca%3E.pdf" -->\n<!-- hivemind:end -->');
  });

  it("is a region with no items for a PDF with none", () => {
    expect(buildRegion("x.pdf", "x.pdf", [])).toBe('<!-- hivemind:pdf-extract file="x.pdf" -->\n<!-- hivemind:end -->');
  });
});

describe("the new note", () => {
  it("has a title and the region, and ends with a line break", () => {
    const text = newNoteText("x highlights", "x.pdf", "x.pdf", [item()]);
    expect(text.startsWith("# x highlights\n\n<!-- hivemind:pdf-extract")).toBe(true);
    expect(text.endsWith("<!-- hivemind:end -->\n")).toBe(true);
  });

  it("is `x highlights.md` next to the PDF", () => {
    expect(extractNotePath("x.pdf")).toBe("x highlights.md");
    expect(extractNotePath("papers/2026/x.PDF")).toBe("papers/2026/x highlights.md");
    expect(extractNoteTitle("papers/x.pdf")).toBe("x highlights");
  });
});

describe("the order and the keys", () => {
  it("sorts by page, then top to bottom, then left to right", () => {
    const sorted = sortItems([
      item({ key: "a", page: 2, rect: [0, 100, 10, 110] }),
      item({ key: "b", page: 1, rect: [0, 100, 10, 110] }),
      item({ key: "c", page: 1, rect: [50, 700, 60, 710] }),
      item({ key: "d", page: 1, rect: [5, 700, 15, 710] }),
    ]);
    expect(sorted.map((i) => i.key)).toEqual(["d", "c", "b", "a"]);
  });

  it("leaves out a key that the comment and the link cannot hold", () => {
    expect(usableKey("12R")).toBe(true);
    expect(usableKey("pdfjs_internal_id_5")).toBe(true);
    expect(usableKey('a"b')).toBe(false);
    expect(usableKey("")).toBe(false);
    expect(sortItems([item({ key: 'x" y' }), item({ key: "ok" })]).map((i) => i.key)).toEqual(["ok"]);
  });
});
