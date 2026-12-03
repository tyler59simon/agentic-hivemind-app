// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const created: { notebook: string; path: string; text: string }[] = [];
let createError: Error | null = null;
const opened: { notebook: string; path: string }[] = [];

vi.mock("../../documents/io", () => ({
  createDoc: vi.fn(async (notebook: string, path: string, text: string) => {
    if (createError) throw createError;
    created.push({ notebook, path, text });
    return { sha256: "s", size: text.length, mtimeMs: 1 };
  }),
}));
vi.mock("../notes/actions", () => ({ openPage: vi.fn((ref: { notebook: string; path: string }) => { opened.push(ref); }) }));

const { extractToNote, pendingNote } = await import("./extractActions");
const { useToasts } = await import("../../ui/toast");
const { LOOSE } = await import("../../lib/opens");

const doc = (annots: unknown[]) => ({ numPages: 1, getPage: async () => ({ getAnnotations: async () => annots }) });
const note = (id: string, text: string, y = 700) => ({ id, subtype: "Text", rect: [10, y, 30, y + 20], contentsObj: { str: text }, titleObj: { str: "" } });
const toasts = () => useToasts.getState().items.map((t) => ({ text: t.text, kind: t.kind }));
const file = { notebook: "nb", path: "papers/x.pdf" };

beforeEach(() => {
  created.length = 0;
  opened.length = 0;
  createError = null;
  useToasts.setState({ items: [] });
});

describe("Extract highlights to a note", () => {
  it("writes `x highlights.md` next to the PDF, opens it and says how many", async () => {
    await extractToNote({ file, doc: doc([note("5R", "first"), note("6R", "second", 400)]), linkFiles: ["papers/x.pdf", "other.md"], pending: 0 });
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ notebook: "nb", path: "papers/x highlights.md" });
    expect(created[0].text).toContain('<!-- hivemind:pdf-extract file="papers/x.pdf" -->');
    expect(created[0].text).toContain("[[x.pdf#page=1&annotation=5R|p. 1]]");
    expect(opened).toEqual([{ notebook: "nb", path: "papers/x highlights.md" }]);
    expect(toasts()).toEqual([{ text: "Extracted 2 annotations to x highlights.md.", kind: "info" }]);
  });

  it("uses the whole path in the links while the notebook's files are still loading", async () => {
    await extractToNote({ file, doc: doc([note("5R", "first")]), pending: 0 });
    expect(created[0].text).toContain("[[papers/x.pdf#page=1&annotation=5R|p. 1]]");
  });

  it("says in the toast that unsaved markup is not included", async () => {
    await extractToNote({ file, doc: doc([note("5R", "first")]), linkFiles: ["papers/x.pdf"], pending: 3 });
    expect(toasts()).toEqual([{ text: "Extracted 1 annotation to x highlights.md. 3 unsaved annotation changes are not included. Save the PDF and extract again.", kind: "warn" }]);
    expect(pendingNote(1)).toBe(" 1 unsaved annotation change is not included. Save the PDF and extract again.");
    expect(pendingNote(0)).toBe("");
  });

  it("writes no note for a PDF with nothing to extract, and says why, with the unsaved note", async () => {
    await extractToNote({ file, doc: doc([]), linkFiles: ["papers/x.pdf"], pending: 2 });
    expect(created).toEqual([]);
    expect(opened).toEqual([]);
    expect(toasts()).toEqual([{ text: "This PDF has no saved highlights, underlines, strikeouts or notes to extract. 2 unsaved annotation changes are not included. Save the PDF and extract again.", kind: "warn" }]);
  });

  it("opens the note when it already exists and does not write over it", async () => {
    createError = new Error("papers/x highlights.md already exists");
    await extractToNote({ file, doc: doc([note("5R", "first")]), linkFiles: ["papers/x.pdf"], pending: 0 });
    expect(created).toEqual([]);
    expect(opened).toEqual([{ notebook: "nb", path: "papers/x highlights.md" }]);
    expect(toasts()).toEqual([{ text: "x highlights.md already exists, so it was opened.", kind: "info" }]);
  });

  it("reports another failure and opens nothing", async () => {
    createError = new Error("disk full");
    await extractToNote({ file, doc: doc([note("5R", "first")]), linkFiles: ["papers/x.pdf"], pending: 0 });
    expect(opened).toEqual([]);
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]).toMatchObject({ kind: "error" });
    expect(toasts()[0].text).toContain("Nothing was extracted");
  });

  it("refuses a PDF that is not in a notebook", async () => {
    await extractToNote({ file: { notebook: `${LOOSE}C:/x`, path: "x.pdf" }, doc: doc([note("5R", "first")]), pending: 0 });
    expect(created).toEqual([]);
    expect(toasts()[0]).toMatchObject({ kind: "warn" });
    expect(toasts()[0].text).toContain("not in a notebook");
  });

  it("refuses a file name a link cannot hold", async () => {
    await extractToNote({ file: { notebook: "nb", path: "a#b.pdf" }, doc: doc([note("5R", "first")]), linkFiles: ["a#b.pdf"], pending: 0 });
    expect(created).toEqual([]);
    expect(toasts()[0].text).toContain("# | [ ]");
  });

  it("warns when another PDF has the same name, so the links open the nearest one", async () => {
    await extractToNote({ file: { notebook: "nb", path: "x.pdf" }, doc: doc([note("5R", "first")]), linkFiles: ["x.pdf", "sub/x.pdf"], pending: 0 });
    expect(created).toHaveLength(1);
    expect(toasts()[0].kind).toBe("warn");
    expect(toasts()[0].text).toContain("nearest");
  });
});
