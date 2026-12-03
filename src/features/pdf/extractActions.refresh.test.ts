// @vitest-environment jsdom
// PDF-2 Stage F: refreshing the note goes through the normal page write (a closed note is saved against the hash it was read at, an open one
// is changed in its document session), keeps the user's lines, and never overwrites unsaved edits in an open tab.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildRegion, type ExtractItem } from "./extract";

const files = new Map<string, string>();
const drafts = new Map<string, unknown>();
const saves: { path: string; text: string }[] = [];
let pdfMissing = false;
let pdfTooLarge = false;
const calls: string[] = [];
const opened: Record<string, unknown>[] = [];
let saveStale = false;
let docAnnots: unknown[] = [];
const sha = (text: string) => `sha-${text.length}-${text.slice(0, 20)}`;

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, a: Record<string, unknown>) => {
    const path = a?.path as string;
    switch (cmd) {
      case "file_read":
        if (!files.has(path)) throw new Error(`${path} does not exist`);
        return { text: files.get(path)!, sha256: sha(files.get(path)!), size: 1, mtimeMs: 1, format: { encoding: "UTF-8", bom: false, eol: "lf" }, readOnly: null, binary: false };
      case "file_save": {
        if (saveStale) return { status: "stale", sha256: "other" };
        saves.push({ path, text: a.text as string });
        files.set(path, a.text as string);
        return { status: "saved", sha256: sha(a.text as string), size: 1, mtimeMs: 2 };
      }
      case "file_create": files.set(path, a.text as string); return { sha256: sha(a.text as string), size: 1, mtimeMs: 1 };
      case "draft_put": drafts.set(a.key as string, a.value); return null;
      case "draft_get": return drafts.get(a.key as string) ?? null;
      case "draft_delete": drafts.delete(a.key as string); return null;
      case "pdf_meta": return { sha256: "p", size: pdfTooLarge ? 100 * 1024 * 1024 : 4, mtimeMs: 1, readOnly: null, tooLarge: pdfTooLarge, signed: false, certified: null };
      case "pdf_range": calls.push("pdf_range"); return new Uint8Array([37, 80, 68, 70]);
      case "pdf_bytes": calls.push("pdf_bytes"); if (pdfMissing) throw new Error(`${path} does not exist`); return new Uint8Array([37, 80, 68, 70]);
      case "notebook_tree": return { entries: [...files.keys(), "papers/x.pdf"].map((p) => ({ path: p, kind: "other", size: 1, mtimeMs: 1 })), truncated: false };
    }
    throw new Error(`unexpected ${cmd}`);
  }),
}));
vi.mock("../notes/actions", () => ({ openPage: vi.fn() }));
vi.mock("../../lib/pdfjs", () => ({
  loadPdfjs: async () => ({ PDFDataRangeTransport: class { requestDataRange = () => {}; onDataRange() {} abort() {} } }),
  openPdfJsDocument: vi.fn(async (src: Record<string, unknown>) => (opened.push(src), {
    promise: Promise.resolve({ numPages: 1, getPage: async () => ({ getAnnotations: async () => docAnnots }) }),
    destroy: async () => {},
  })),
}));

const docs = await import("../../documents/store");
const { useWorkspace } = await import("../../workspace/store");
const { useToasts } = await import("../../ui/toast");
const { extractToNote, refreshNote, refreshFromNote } = await import("./extractActions");

const NOTE = { notebook: "nb", path: "papers/x highlights.md" };
const PDF = { notebook: "nb", path: "papers/x.pdf" };
const item = (o: Partial<ExtractItem> = {}): ExtractItem => ({ key: "12R", page: 1, rect: [10, 700, 30, 720], subtype: "Text", marked: "", text: "first", ...o });
const annot = (id: string, text: string, y = 700) => ({ id, subtype: "Text", rect: [10, y, 30, y + 20], contentsObj: { str: text }, titleObj: { str: "" } });
const fakeDoc = () => ({ numPages: 1, getPage: async () => ({ getAnnotations: async () => docAnnots }) });
const toasts = () => useToasts.getState().items.map((t) => t.text);
const noteText = (items: ExtractItem[], mine = "") =>
  `# x highlights\n\n${buildRegion("papers/x.pdf", "x.pdf", items).replace("\n<!-- hivemind:end -->", `${mine}\n<!-- hivemind:end -->`)}\n`;

beforeEach(() => {
  files.clear(); drafts.clear(); saves.length = 0;
  pdfMissing = false; pdfTooLarge = false; saveStale = false; docAnnots = [];
  calls.length = 0; opened.length = 0;
  useToasts.setState({ items: [] });
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
  docs.useDocuments.setState({ docs: {}, refs: {} });
});

describe("refreshing a note that is not open", () => {
  it("rewrites the quote and adds the new annotation, saves the page, and keeps the user's lines", async () => {
    files.set(NOTE.path, noteText([item()], "\nMy words under the first item.\n"));
    docAnnots = [annot("12R", "first, changed"), annot("14R", "second", 400)];
    await refreshNote({ file: PDF, doc: fakeDoc(), linkFiles: ["papers/x.pdf"], pending: 0 });
    expect(saves).toHaveLength(1);
    expect(saves[0].path).toBe(NOTE.path);
    expect(saves[0].text).toContain("(comment: first, changed)");
    expect(saves[0].text).toContain('key="14R"');
    expect(saves[0].text).toContain("\nMy words under the first item.\n");
    expect(toasts()).toEqual(["Refreshed x highlights.md: 1 added, 1 updated."]);
  });

  it("tags an annotation that is gone", async () => {
    files.set(NOTE.path, noteText([item()]));
    docAnnots = [];
    await refreshNote({ file: PDF, doc: fakeDoc(), linkFiles: ["papers/x.pdf"], pending: 0 });
    expect(saves[0].text).toContain("(removed from the PDF)");
    expect(toasts()).toEqual(["Refreshed x highlights.md: 1 removed from the PDF."]);
  });

  it("writes nothing and says so when the note is already current", async () => {
    files.set(NOTE.path, noteText([item()]));
    docAnnots = [annot("12R", "first")];
    await refreshNote({ file: PDF, doc: fakeDoc(), linkFiles: ["papers/x.pdf"], pending: 0 });
    expect(saves).toEqual([]);
    expect(toasts()).toEqual(["x highlights.md is already up to date with the saved PDF."]);
  });

  it("says unsaved markup is not included", async () => {
    files.set(NOTE.path, noteText([item()]));
    docAnnots = [annot("12R", "first, changed")];
    await refreshNote({ file: PDF, doc: fakeDoc(), linkFiles: ["papers/x.pdf"], pending: 2 });
    expect(toasts()[0]).toBe("Refreshed x highlights.md: 1 updated. 2 unsaved annotation changes are not included. Save the PDF and extract again.");
    expect(useToasts.getState().items[0].kind).toBe("warn");
  });

  it("refuses a note whose region has no end, and writes nothing", async () => {
    const broken = '# x\n\n<!-- hivemind:pdf-extract file="papers/x.pdf" -->\n<!-- hivemind:item key="12R" page="1" rect="1,2,3,4" -->\n> q\n';
    files.set(NOTE.path, broken);
    docAnnots = [annot("12R", "first")];
    await refreshNote({ file: PDF, doc: fakeDoc(), linkFiles: ["papers/x.pdf"], pending: 0 });
    expect(saves).toEqual([]);
    expect(files.get(NOTE.path)).toBe(broken);
    expect(toasts()[0]).toContain("x highlights.md was not changed. The extract that starts on line 3");
  });

  it("adds a region to a note that has none, and leaves its text", async () => {
    files.set(NOTE.path, "# Mine\n\nMy text.\n");
    docAnnots = [annot("12R", "first")];
    await refreshNote({ file: PDF, doc: fakeDoc(), linkFiles: ["papers/x.pdf"], pending: 0 });
    expect(saves[0].text.startsWith("# Mine\n\nMy text.\n\n<!-- hivemind:pdf-extract")).toBe(true);
  });

  it("adds no empty region for a PDF with nothing to extract", async () => {
    files.set(NOTE.path, "# Mine\n");
    await refreshNote({ file: PDF, doc: fakeDoc(), linkFiles: ["papers/x.pdf"], pending: 0 });
    expect(saves).toEqual([]);
    expect(toasts()[0]).toContain("nothing was added");
  });

  it("says there is no note yet when it does not exist, and makes none", async () => {
    docAnnots = [annot("12R", "first")];
    await refreshNote({ file: PDF, doc: fakeDoc(), linkFiles: ["papers/x.pdf"], pending: 0 });
    expect(files.has(NOTE.path)).toBe(false);
    expect(toasts()).toEqual(["x highlights.md does not exist yet. Use Extract to make it."]);
  });

  it("does not overwrite a note that changed on disk meanwhile", async () => {
    files.set(NOTE.path, noteText([item()]));
    docAnnots = [annot("12R", "first, changed")];
    saveStale = true;
    await refreshNote({ file: PDF, doc: fakeDoc(), linkFiles: ["papers/x.pdf"], pending: 0 });
    expect(saves).toEqual([]);
    expect(useToasts.getState().items[0].kind).toBe("error");
    expect(toasts()[0]).toContain("x highlights.md was not refreshed");
  });

  it("refuses a PDF outside a notebook", async () => {
    await refreshNote({ file: { notebook: "@x", path: "x.pdf" }, doc: fakeDoc(), pending: 0 });
    expect(toasts()[0]).toContain("not in a notebook");
    await refreshNote({ file: { notebook: "nb", path: "a#b.pdf" }, doc: fakeDoc(), linkFiles: ["a#b.pdf"], pending: 0 });
    expect(toasts()[1]).toContain("so nothing was refreshed");
  });
});

describe("refreshing a note that is open in a tab", () => {
  const open = async () => {
    useWorkspace.getState().openTab({ kind: "file", file: NOTE });
    await docs.open(NOTE);
  };
  const state = () => docs.useDocuments.getState().docs[docs.keyOf(NOTE)];

  it("changes the page through its session and saves it when it has no unsaved edits", async () => {
    files.set(NOTE.path, noteText([item()]));
    await open();
    docAnnots = [annot("12R", "first, changed")];
    await refreshNote({ file: PDF, doc: fakeDoc(), linkFiles: ["papers/x.pdf"], pending: 0 });
    expect(state().status).toBe("clean");
    expect(state().text).toContain("(comment: first, changed)");
    expect(saves).toHaveLength(1);
    expect(toasts()).toEqual(["Refreshed x highlights.md: 1 updated."]);
  });

  it("puts the refresh on top of unsaved edits, keeps them, saves nothing and says so", async () => {
    files.set(NOTE.path, noteText([item()]));
    await open();
    const typed = `${state().text}\nA line I am typing right now.`;
    docs.edit(docs.keyOf(NOTE), typed);
    expect(state().status).toBe("dirty");
    docAnnots = [annot("12R", "first, changed"), annot("14R", "second", 400)];
    await refreshNote({ file: PDF, doc: fakeDoc(), linkFiles: ["papers/x.pdf"], pending: 0 });
    expect(saves).toEqual([]);
    expect(state().status).toBe("dirty");
    expect(state().text).toContain("A line I am typing right now.");
    expect(state().text).toContain("(comment: first, changed)");
    expect(state().text).toContain('key="14R"');
    expect(files.get(NOTE.path)).toBe(noteText([item()]));
    expect(toasts()).toEqual(["Refreshed x highlights.md: 1 added, 1 updated. The note has unsaved edits, so the refresh is in the open note and not saved yet."]);
  });

  it("refuses a note whose markers are damaged, and leaves the unsaved edits as they are", async () => {
    files.set(NOTE.path, noteText([item()]));
    await open();
    const broken = `${state().text.replace("<!-- hivemind:end -->", "")}\nmy edit`;
    docs.edit(docs.keyOf(NOTE), broken);
    docAnnots = [annot("12R", "first, changed")];
    await refreshNote({ file: PDF, doc: fakeDoc(), linkFiles: ["papers/x.pdf"], pending: 0 });
    expect(state().text).toBe(broken);
    expect(toasts()[0]).toContain("was not changed");
  });
});

describe("the command in the PDF when the note exists", () => {
  it("opens the note and offers a refresh that does it", async () => {
    files.set(NOTE.path, noteText([item()]));
    docAnnots = [annot("12R", "first, changed")];
    // `createDoc` fails for an existing file in the real app; here the store's create overwrites, so make it fail like Rust does.
    const core = await import("@tauri-apps/api/core");
    const invoke = core.invoke as unknown as ReturnType<typeof vi.fn>;
    const real = invoke.getMockImplementation()! as (cmd: string, a: Record<string, unknown>) => Promise<unknown>;
    invoke.mockImplementation(async (cmd: string, a: Record<string, unknown>) => { if (cmd === "file_create") throw new Error("papers/x highlights.md already exists"); return real(cmd, a); });
    try {
      // R1: opening the note unmounts the viewer, which destroys its document, so the toast's action must not read that one.
      let destroyed = false;
      const viewerDoc = { numPages: 1, getPage: async () => { if (destroyed) throw new Error("Worker was destroyed"); return { getAnnotations: async () => docAnnots }; } };
      await extractToNote({ file: PDF, doc: viewerDoc, linkFiles: ["papers/x.pdf"], pending: 0 });
      destroyed = true;
      const t = useToasts.getState().items[0];
      expect(t.text).toBe("x highlights.md already exists, so it was opened.");
      expect(t.action?.label).toBe("Refresh it");
      expect(saves).toEqual([]);
      t.action!.run();
      for (let i = 0; i < 100 && !saves.length; i++) await new Promise((r) => setTimeout(r, 5));
      expect(saves[0].text).toContain("(comment: first, changed)");
      expect(opened).toHaveLength(1);
    } finally {
      invoke.mockImplementation(real);
    }
  });
});

describe("a PDF that cannot be read completely (R2)", () => {
  it("leaves the note unchanged and says why, instead of tagging live annotations as removed", async () => {
    const before = noteText([item()]);
    files.set(NOTE.path, before);
    const broken = { numPages: 1, getPage: async () => ({ getAnnotations: async () => { throw new Error("stream error"); } }) };
    await refreshNote({ file: PDF, doc: broken, linkFiles: ["papers/x.pdf"], pending: 0 });
    expect(saves).toEqual([]);
    expect(files.get(NOTE.path)).toBe(before);
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]).toContain("x highlights.md was not refreshed: Page 1 could not be read (stream error), so nothing was changed");
    expect(useToasts.getState().items[0].kind).toBe("error");
  });
});

describe("a PDF too large to hold in memory (R7)", () => {
  it("is read by ranges from the note, not with pdf_bytes", async () => {
    pdfTooLarge = true;
    files.set(NOTE.path, noteText([item()]));
    docAnnots = [annot("12R", "first, changed")];
    await refreshFromNote(NOTE);
    expect(calls).toContain("pdf_range");
    expect(calls).not.toContain("pdf_bytes");
    expect(opened[0]).toHaveProperty("range");
    expect(saves).toHaveLength(1);
  });

  it("is read from bytes when it is small", async () => {
    files.set(NOTE.path, noteText([item()]));
    docAnnots = [annot("12R", "first, changed")];
    await refreshFromNote(NOTE);
    expect(calls).toEqual(["pdf_bytes"]);
    expect(opened[0]).toHaveProperty("data");
  });
});

describe("items left alone (R9)", () => {
  it("says so when nothing was written because every change was skipped, not that the note is up to date", async () => {
    const text = noteText([item()]).replace(/> first.*\n/, "my own line instead\n").replace(/> \(comment: first\).*\n/, "my own line instead\n");
    files.set(NOTE.path, text);
    docAnnots = [annot("12R", "first, changed")];
    await refreshNote({ file: PDF, doc: fakeDoc(), linkFiles: ["papers/x.pdf"], pending: 0 });
    expect(saves).toEqual([]);
    expect(toasts()[0]).toContain("1 left alone because their markers or quote line were edited");
    expect(toasts()[0]).not.toContain("up to date");
  });
});

describe("the command in the note", () => {
  it("reads the PDF each region names and refreshes from it", async () => {
    files.set(NOTE.path, noteText([item()], "\nmine\n"));
    docAnnots = [annot("12R", "first, changed")];
    await refreshFromNote(NOTE);
    expect(saves).toHaveLength(1);
    expect(saves[0].text).toContain("(comment: first, changed)");
    expect(saves[0].text).toContain("\nmine\n");
    expect(toasts()).toEqual(["Refreshed x highlights.md: 1 updated."]);
  });

  it("uses the text of the open tab, so a region typed but not saved is found", async () => {
    files.set(NOTE.path, "# empty\n");
    useWorkspace.getState().openTab({ kind: "file", file: NOTE });
    await docs.open(NOTE);
    docs.edit(docs.keyOf(NOTE), noteText([item()]));
    docAnnots = [annot("12R", "first, changed")];
    await refreshFromNote(NOTE);
    expect(docs.useDocuments.getState().docs[docs.keyOf(NOTE)].text).toContain("(comment: first, changed)");
    expect(saves).toEqual([]);
  });

  it("says when the note has no extract", async () => {
    files.set(NOTE.path, "# Just a note\n");
    await refreshFromNote(NOTE);
    expect(saves).toEqual([]);
    expect(toasts()[0]).toContain("has no PDF extract to refresh");
  });

  it("says when the markers are damaged", async () => {
    files.set(NOTE.path, '<!-- hivemind:pdf-extract file="papers/x.pdf" -->\nno end\n');
    await refreshFromNote(NOTE);
    expect(saves).toEqual([]);
    expect(toasts()[0]).toContain("x highlights.md was not changed. The extract that starts on line 1");
  });

  it("says when the PDF cannot be read, and changes nothing", async () => {
    files.set(NOTE.path, noteText([item()]));
    pdfMissing = true;
    await refreshFromNote(NOTE);
    expect(saves).toEqual([]);
    expect(toasts()[0]).toContain("papers/x.pdf could not be read, so x highlights.md was not refreshed from it");
  });
});
