// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readExtractItems, type ExtractDoc } from "./extractRead";

const TEXT = { items: [{ str: "Hello", transform: [12, 0, 0, 12, 100, 705], width: 100, height: 12 }, { str: "world", transform: [12, 0, 0, 12, 200, 705], width: 100, height: 12 }] };
const annot = (o: Record<string, unknown>) => ({ rect: [100, 700, 300, 720], contentsObj: { str: "" }, titleObj: { str: "" }, ...o });

/** A fake document with these annotations on each page. */
const fake = (pages: unknown[][]): ExtractDoc => ({
  numPages: pages.length,
  getPage: async (n) => {
    const page = { getAnnotations: async () => pages[n - 1], getTextContent: async () => TEXT };
    return page;
  },
});

describe("reading the annotations of a saved file", () => {
  it("gives a highlight its marked text and comment, with the page and the box", async () => {
    const items = await readExtractItems(fake([[annot({ id: "12R", subtype: "Highlight", quadPoints: [100, 720, 300, 720, 100, 700, 300, 700], contentsObj: { str: "check this" } })]]));
    expect(items).toEqual([{ key: "12R", page: 1, rect: [100, 700, 300, 720], subtype: "Highlight", marked: "Hello world", text: "check this" }]);
  });

  it("covers highlight, underline, strikeout, squiggly, note and text box, and leaves out ink, shapes, links and fields", async () => {
    const quad = [100, 720, 300, 720, 100, 700, 300, 700];
    const items = await readExtractItems(fake([[
      annot({ id: "1R", subtype: "Highlight", quadPoints: quad }),
      annot({ id: "2R", subtype: "Underline", quadPoints: quad }),
      annot({ id: "3R", subtype: "StrikeOut", quadPoints: quad }),
      annot({ id: "4R", subtype: "Squiggly", quadPoints: quad }),
      annot({ id: "5R", subtype: "Text", contentsObj: { str: "a note" } }),
      annot({ id: "6R", subtype: "FreeText", contentsObj: { str: "a box" } }),
      annot({ id: "7R", subtype: "Ink" }),
      annot({ id: "8R", subtype: "Square" }),
      annot({ id: "9R", subtype: "Link" }),
      annot({ id: "10R", subtype: "Widget" }),
      annot({ id: "11R", subtype: "Popup" }),
    ]]));
    expect(items.map((i) => i.subtype).sort()).toEqual(["FreeText", "Highlight", "Squiggly", "StrikeOut", "Text", "Underline"]);
  });

  it("lists pages in order and, on a page, top to bottom", async () => {
    const items = await readExtractItems(fake([
      [annot({ id: "1R", subtype: "Text", rect: [10, 100, 20, 110] }), annot({ id: "2R", subtype: "Text", rect: [10, 500, 20, 510] })],
      [annot({ id: "3R", subtype: "Text" })],
    ]));
    expect(items.map((i) => [i.page, i.key])).toEqual([[1, "2R"], [1, "1R"], [2, "3R"]]);
  });

  it("skips a hidden annotation and one with no box", async () => {
    const items = await readExtractItems(fake([[annot({ id: "1R", subtype: "Text", hidden: true }), annot({ id: "2R", subtype: "Text", rect: undefined })]]));
    expect(items).toEqual([]);
  });

  it("fails, naming the page, when a page, its annotations or its text cannot be read (R2)", async () => {
    const page = (o: Record<string, unknown>) => ({ getAnnotations: async () => [annot({ id: "1R", subtype: "Highlight", quadPoints: [100, 720, 300, 720, 100, 700, 300, 700] })], ...o });
    const bad = (make: (n: number) => Promise<unknown>): ExtractDoc => ({ numPages: 2, getPage: make as ExtractDoc["getPage"] });
    await expect(readExtractItems(bad(async (n) => { if (n === 2) throw new Error("bad page"); return page({}); }))).rejects.toThrow(/Page 2 could not be read \(bad page\)/);
    await expect(readExtractItems(bad(async () => page({ getAnnotations: async () => { throw new Error("no annots"); } })))).rejects.toThrow(/Page 1 could not be read \(no annots\)/);
    await expect(readExtractItems(bad(async () => page({ getTextContent: async () => { throw new Error("no text"); } })))).rejects.toThrow(/\(no text\)/);
  });

  it("reads a real file: the note and the text box of the fixture, and not its drawing", async () => {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const data = new Uint8Array(readFileSync(join(process.cwd(), "src/features/pdf/fixtures/ink-note-freetext.pdf")));
    const task = pdfjs.getDocument({ data, useWorkerFetch: false, disableFontFace: true });
    const items = await readExtractItems(await task.promise);
    await task.destroy();
    expect(items.map((i) => i.subtype).sort()).toEqual(["FreeText", "Text"]);
    expect(items.find((i) => i.subtype === "Text")!.text).toBe("Check this");
  });
});
