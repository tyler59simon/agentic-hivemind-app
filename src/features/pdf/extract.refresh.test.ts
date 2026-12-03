import { describe, expect, it } from "vitest";
import { buildRegion, describeRefresh, extractFilesOf, overlap, refreshExtract, type ExtractItem } from "./extract";

const item = (o: Partial<ExtractItem> = {}): ExtractItem => ({ key: "12R", page: 3, rect: [50, 600, 300, 620], subtype: "Highlight", marked: "The marked text.", text: "", ...o });
const A = item();
const B = item({ key: "14R", page: 5, rect: [10, 10, 100, 30], marked: "Second.", text: "Why?" });

const refresh = (text: string, items: ExtractItem[], file = "x.pdf", name = "x.pdf") => {
  const r = refreshExtract(text, file, name, items);
  if (r.kind !== "ok") throw new Error(`damaged: ${r.reason}`);
  return r;
};
/** The note a user would have: text before, the region with their own lines added under the items, text after. */
const noteWith = (items: ExtractItem[], mine: Record<string, string> = {}) => {
  const region = buildRegion("x.pdf", "x.pdf", items).split("\n");
  const out: string[] = [];
  let key = "";
  for (const l of region) {
    out.push(l);
    key = /hivemind:item key="([^"]+)"/.exec(l)?.[1] ?? key;
    // The user's lines go under the quote line, as the design says.
    if (l.startsWith(">") && mine[key]) out.push("", ...mine[key].split("\n"));
  }
  return `# My notes\n\nSome text of mine.\n\n${out.join("\n")}\n\nText after the region.\n`;
};

describe("refreshing keeps the user's text", () => {
  const MINE = { "12R": "My thoughts on this.\n\n- a list\n  - with *emphasis*, [[links]] and #tags\n\ttabs and trailing spaces   ", "14R": "" };

  it("changes nothing for a note that is current, and says so", () => {
    const text = noteWith([A, B], MINE);
    const r = refresh(text, [A, B]);
    expect(r.text).toBe(text);
    expect(r.changed).toBe(false);
    expect(r.counts).toEqual({ added: 0, updated: 0, rekeyed: 0, removed: 0, skipped: 0 });
  });

  it("rewrites the quote line when the PDF text changed, and every other byte stays", () => {
    const text = noteWith([A, B], MINE);
    const r = refresh(text, [{ ...A, marked: "A better quote." }, B]);
    expect(r.counts.updated).toBe(1);
    expect(r.text).toBe(text.replace("> The marked text.  ", "> A better quote.  "));
    expect(r.text).toContain(MINE["12R"]);
  });

  it("updates the page and box in the item comment and the link when the annotation moved to another page", () => {
    const text = noteWith([A], MINE);
    const r = refresh(text, [{ ...A, page: 4, rect: [60, 610, 310, 630] }]);
    expect(r.text).toContain('<!-- hivemind:item key="12R" page="4" rect="60,610,310,630" -->');
    expect(r.text).toContain("[[x.pdf#page=4&annotation=12R|p. 4]]");
    expect(r.text).toContain(MINE["12R"]);
  });

  it("keeps extra attributes and spacing in an item comment", () => {
    const text = noteWith([A]).replace('<!-- hivemind:item key="12R"', '<!--   hivemind:item key="12R" mine="keep"').replace('rect="50,600,300,620" -->', 'rect="50,600,300,620"   -->');
    const r = refresh(text, [{ ...A, page: 4 }]);
    expect(r.text).toContain('<!--   hivemind:item key="12R" mine="keep" page="4" rect="50,600,300,620"   -->');
  });

  it("does not touch lines outside the region, and does not touch the user's lines when the quote of the next item changes", () => {
    const text = noteWith([A, B], MINE);
    const r = refresh(text, [A, { ...B, text: "Because." }]);
    expect(r.text.startsWith("# My notes\n\nSome text of mine.\n\n")).toBe(true);
    expect(r.text.endsWith("\n\nText after the region.\n")).toBe(true);
    expect(r.text).toContain("(comment: Because.)");
    expect(r.text).toContain(MINE["12R"]);
  });

  it("keeps Windows line endings, in the lines it writes and in the user's", () => {
    const text = noteWith([A, B], MINE).replace(/\n/g, "\r\n");
    const r = refresh(text, [{ ...A, marked: "New." }, B, item({ key: "20R", page: 6, marked: "Third." })]);
    expect(r.text.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
    expect(r.text).toContain("> New.  [[x.pdf#page=3&annotation=12R|p. 3]]\r\n");
    expect(r.text).toContain("> Third.  [[x.pdf#page=6&annotation=20R|p. 6]]\r\n\r\n<!-- hivemind:end -->");
    expect(r.text).toContain(MINE["12R"].replace(/\n/g, "\r\n"));
  });

  it("is the same after a second refresh", () => {
    const once = refresh(noteWith([A, B], MINE), [{ ...A, marked: "Changed." }, item({ key: "99R", page: 9, marked: "New." })]);
    const twice = refresh(once.text, [{ ...A, marked: "Changed." }, item({ key: "99R", page: 9, marked: "New." })]);
    expect(twice.changed).toBe(false);
    expect(twice.text).toBe(once.text);
  });
});

describe("new and removed annotations", () => {
  it("appends new annotations at the end of the region, in page order, after the user's lines", () => {
    const text = noteWith([A, B], { "14R": "mine under the last item" });
    const C = item({ key: "20R", page: 1, rect: [0, 0, 10, 10], marked: "Early." });
    const D = item({ key: "21R", page: 8, rect: [0, 0, 10, 10], marked: "Late." });
    const r = refresh(text, [C, A, B, D]);
    expect(r.counts.added).toBe(2);
    const keys = [...r.text.matchAll(/hivemind:item key="([^"]+)"/g)].map((m) => m[1]);
    expect(keys).toEqual(["12R", "14R", "20R", "21R"]);
    expect(r.text).toContain("mine under the last item\n\n<!-- hivemind:item key=\"20R\"");
    expect(r.text.endsWith("\n\nText after the region.\n")).toBe(true);
  });

  it("does not reorder items the user moved", () => {
    const base = noteWith([A, B]);
    const lines = base.split("\n");
    const at = (k: string) => lines.findIndex((l) => l.includes(`key="${k}"`));
    // Swap the two items (each is a comment, a quote and a blank line).
    const a = lines.splice(at("12R"), 3);
    lines.splice(at("14R") + 3, 0, ...a);
    const swapped = lines.join("\n");
    const r = refresh(swapped, [A, B]);
    expect(r.text).toBe(swapped);
  });

  it("tags an annotation that is gone, keeping its item and the user's text, and does it once", () => {
    const text = noteWith([A, B], { "12R": "my words" });
    const r = refresh(text, [B]);
    expect(r.counts.removed).toBe(1);
    expect(r.text).toContain("> The marked text.  [[x.pdf#page=3&annotation=12R|p. 3]] (removed from the PDF)\n");
    expect(r.text).toContain("my words");
    const again = refresh(r.text, [B]);
    expect(again.changed).toBe(false);
    expect(again.counts.removed).toBe(0);
  });

  it("drops the tag when the annotation is back", () => {
    const gone = refresh(noteWith([A]), []);
    expect(gone.text).toContain("(removed from the PDF)");
    const back = refresh(gone.text, [A]);
    expect(back.text).not.toContain("(removed from the PDF)");
    expect(back.counts.updated).toBe(1);
  });

  it("with no annotations left, tags them all and adds nothing", () => {
    const r = refresh(noteWith([A, B]), []);
    expect(r.counts).toMatchObject({ added: 0, removed: 2 });
  });
});

describe("a note with no region", () => {
  it("gets one at the end, after text that ends with a line break, with a blank line between", () => {
    const r = refresh("# Notes\n\nMy text.\n", [A]);
    expect(r.text).toBe(`# Notes\n\nMy text.\n\n${buildRegion("x.pdf", "x.pdf", [A])}\n`);
    expect(r.counts.added).toBe(1);
  });

  it("gets one after text with no final line break, and the text is kept as it was", () => {
    const r = refresh("My text", [A]);
    expect(r.text.startsWith("My text\n\n<!-- hivemind:pdf-extract")).toBe(true);
  });

  it("is only the region for an empty note", () => {
    expect(refresh("", [A]).text).toBe(`${buildRegion("x.pdf", "x.pdf", [A])}\n`);
  });

  it("gets a second region when the existing one is for another PDF, which is not touched", () => {
    const other = buildRegion("y.pdf", "y.pdf", [item({ key: "1R" })]);
    const text = `${other}\n`;
    const r = refresh(text, [A]);
    expect(r.text.startsWith(text)).toBe(true);
    expect(extractFilesOf(r.text).files).toEqual(["y.pdf", "x.pdf"]);
  });

  it("does not take a region in a code block for its own", () => {
    const text = `Example:\n\n\`\`\`\n${buildRegion("x.pdf", "x.pdf", [A])}\n\`\`\`\n`;
    const r = refresh(text, [B]);
    expect(r.text.startsWith(text)).toBe(true);
    expect(r.counts.added).toBe(1);
    expect(r.text).toContain('key="14R"');
  });
});

describe("re-keying after the file was rewritten", () => {
  const rekey = (o: Partial<ExtractItem>) => ({ ...A, key: "7R", ...o });

  it("moves an item to the one annotation that covers its box and says the same text", () => {
    const text = noteWith([A, B], { "12R": "my words" });
    const r = refresh(text, [rekey({}), B]);
    expect(r.counts).toEqual({ added: 0, updated: 0, rekeyed: 1, removed: 0, skipped: 0 });
    expect(r.text).toContain('<!-- hivemind:item key="7R" page="3" rect="50,600,300,620" -->');
    expect(r.text).toContain("[[x.pdf#page=3&annotation=7R|p. 3]]");
    expect(r.text).toContain("my words");
    expect(r.text).not.toContain('key="12R"');
    expect(r.text).not.toContain("removed from the PDF");
  });

  it("takes a box that overlaps by 90% and refuses one that overlaps by less", () => {
    const text = noteWith([A]);
    // 250 x 20 box; 24 points of the width moved off is 90.4% overlap, 30 points is 88%.
    expect(refresh(text, [rekey({ rect: [74, 600, 324, 620] })]).counts.rekeyed).toBe(1);
    const far = refresh(text, [rekey({ rect: [80, 600, 330, 620] })]);
    expect(far.counts).toMatchObject({ rekeyed: 0, removed: 1, added: 1 });
  });

  it("refuses an annotation on another page, or with other marked text", () => {
    expect(refresh(noteWith([A]), [rekey({ page: 4 })]).counts).toMatchObject({ rekeyed: 0, removed: 1, added: 1 });
    expect(refresh(noteWith([A]), [rekey({ marked: "Other words." })]).counts).toMatchObject({ rekeyed: 0, removed: 1, added: 1 });
  });

  it("does not re-key when two annotations could be the one", () => {
    const text = noteWith([A], { "12R": "my words" });
    const r = refresh(text, [rekey({ key: "7R" }), rekey({ key: "8R" })]);
    expect(r.counts).toEqual({ added: 2, updated: 0, rekeyed: 0, removed: 1, skipped: 0 });
    expect(r.text).toContain("(removed from the PDF)");
    expect(r.text).toContain("my words");
    expect(r.text).toContain('key="12R"');
  });

  it("does not re-key when two items want the same annotation", () => {
    const twin = item({ key: "13R" });
    const text = noteWith([A, twin]);
    const r = refresh(text, [rekey({ key: "7R" })]);
    expect(r.counts).toMatchObject({ rekeyed: 0, removed: 2, added: 1 });
  });

  it("tells a note or text box apart by its whole text", () => {
    const n1 = item({ key: "1R", subtype: "Text", marked: "", text: "Ask Dana", rect: [10, 10, 30, 30] });
    const text = noteWith([n1]);
    expect(refresh(text, [{ ...n1, key: "2R" }]).counts.rekeyed).toBe(1);
    expect(refresh(text, [{ ...n1, key: "2R", text: "Ask Sam" }]).counts.rekeyed).toBe(0);
  });

  it("lets a comment change on a highlight, because the marked text decides", () => {
    const text = noteWith([item({ text: "old comment" })]);
    const r = refresh(text, [rekey({ text: "new comment" })]);
    expect(r.counts.rekeyed).toBe(1);
    expect(r.text).toContain("(comment: new comment)");
  });

  it("never re-keys an item whose box was lost from its comment", () => {
    const text = noteWith([A]).replace(' rect="50,600,300,620"', "");
    expect(refresh(text, [rekey({})]).counts).toMatchObject({ rekeyed: 0, removed: 1, added: 1 });
  });

  it("measures overlap against the larger box and is 0 for a box with no area", () => {
    expect(overlap([0, 0, 10, 10], [0, 0, 10, 10])).toBe(1);
    expect(overlap([0, 0, 10, 10], [0, 0, 5, 10])).toBe(0.5);
    expect(overlap([0, 0, 10, 10], [20, 20, 30, 30])).toBe(0);
    expect(overlap([5, 5, 5, 5], [5, 5, 5, 5])).toBe(0);
    expect(overlap([10, 10, 0, 0], [0, 0, 10, 10])).toBe(1);
  });
});

describe("damaged or edited markers", () => {
  it("refuses a region with no closing comment, and a second start before the end", () => {
    const open = `<!-- hivemind:pdf-extract file="x.pdf" -->\n<!-- hivemind:item key="12R" page="3" rect="1,2,3,4" -->\n> q\n`;
    expect(refreshExtract(open, "x.pdf", "x.pdf", [A]).kind).toBe("damaged");
    const twice = `${open}<!-- hivemind:pdf-extract file="y.pdf" -->\n<!-- hivemind:end -->\n`;
    const r = refreshExtract(twice, "y.pdf", "y.pdf", [A]);
    expect(r.kind).toBe("damaged");
    expect(r.kind === "damaged" && r.reason).toContain("line 1");
  });

  it("refuses two regions for the same PDF", () => {
    const r = refreshExtract(`${buildRegion("x.pdf", "x.pdf", [A])}\n\n${buildRegion("x.pdf", "x.pdf", [B])}\n`, "x.pdf", "x.pdf", [A]);
    expect(r.kind).toBe("damaged");
  });

  it("leaves an item alone when the user removed its quote line, and counts it", () => {
    const text = noteWith([A, B]).replace("> The marked text.  [[x.pdf#page=3&annotation=12R|p. 3]]\n", "my own line instead\n");
    const r = refresh(text, [{ ...A, marked: "Changed." }, { ...B, marked: "Changed too." }]);
    expect(r.counts).toMatchObject({ skipped: 1, updated: 1 });
    expect(r.text).toContain("my own line instead\n");
    expect(r.text).not.toContain("Changed.  ");
  });

  it("does not tag or re-key an item with no quote line", () => {
    const text = noteWith([A]).replace("> The marked text.  [[x.pdf#page=3&annotation=12R|p. 3]]\n", "own\n");
    const r = refresh(text, [{ ...A, key: "7R" }]);
    expect(r.counts).toMatchObject({ skipped: 1, rekeyed: 0, removed: 0, added: 1 });
    expect(r.text).toContain("own\n");
  });

  it("ignores an item comment with no key, a bad page or a key that cannot be written, as text of the item before", () => {
    const junk = ['<!-- hivemind:item page="3" -->', '<!-- hivemind:item key="a" page="zero" -->', '<!-- hivemind:item key="bad key" page="3" -->'];
    const text = noteWith([A], { "12R": junk.join("\n") });
    const r = refresh(text, [A]);
    expect(r.text).toBe(text);
  });

  it("leaves the second of two items with the same key alone", () => {
    const text = noteWith([A, A]);
    const r = refresh(text, [{ ...A, marked: "Changed." }]);
    expect(r.counts).toMatchObject({ updated: 1, skipped: 1 });
    expect(r.text.match(/> Changed\./g)).toHaveLength(1);
    expect(r.text.match(/> The marked text\./g)).toHaveLength(1);
  });

  it("reads a marker with extra spaces and a different case of nothing else, and an end comment with spaces", () => {
    const text = noteWith([A]).replace("<!-- hivemind:end -->", "<!--hivemind:end-->");
    expect(refresh(text, [A]).changed).toBe(false);
  });

  it("does not take an item comment in a code block inside the region", () => {
    const fenced = "```\n<!-- hivemind:item key=\"50R\" page=\"1\" rect=\"1,1,2,2\" -->\n> fake\n```";
    const text = noteWith([A], { "12R": fenced });
    const r = refresh(text, [A]);
    expect(r.text).toBe(text);
    expect(r.counts.removed).toBe(0);
  });

  it("does not take an end comment in a code block for the end of the region", () => {
    const fenced = "```\n<!-- hivemind:end -->\n```";
    const text = noteWith([A], { "12R": fenced });
    const r = refresh(text, [A, B]);
    expect(r.text).toContain(fenced);
    expect(r.text.indexOf('key="14R"')).toBeGreaterThan(r.text.indexOf(fenced));
  });

  it("reads the file name back from an encoded value", () => {
    expect(extractFilesOf(buildRegion('we"ird.pdf', "x", [])).files).toEqual(['we"ird.pdf']);
    expect(refreshExtract(buildRegion('we"ird.pdf', "x", [A]), 'we"ird.pdf', "x", [A]).kind).toBe("ok");
  });

  it("a user line that looks like a quote is theirs, and a line before the first item is kept", () => {
    const text = noteWith([A]).replace("<!-- hivemind:item", "A line before the first item.\n<!-- hivemind:item");
    const r = refresh(text, [{ ...A, marked: "New." }]);
    expect(r.text).toContain("A line before the first item.\n<!-- hivemind:item");
  });
});

describe("the counts as text", () => {
  it("lists what changed in the design's words", () => {
    expect(describeRefresh({ added: 3, updated: 1, rekeyed: 0, removed: 1, skipped: 0 })).toBe("3 added, 1 updated, 1 removed from the PDF");
    expect(describeRefresh({ added: 0, updated: 0, rekeyed: 2, removed: 0, skipped: 1 })).toBe("2 re-keyed, 1 left alone because their markers or quote line were edited");
    expect(describeRefresh({ added: 0, updated: 0, rekeyed: 0, removed: 0, skipped: 0 })).toBe("nothing changed");
  });
});
