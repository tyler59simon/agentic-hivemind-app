// @vitest-environment jsdom
// Review fixes for PDF-1 Stage C: an overwrite never aims old object numbers at a file another program rewrote, and pending annotations are
// locked while their save is in flight.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const read = (name: string) => new Uint8Array(readFileSync(join(process.cwd(), "src/features/pdf/fixtures", name)));
let diskBytes: Uint8Array;
const annotate = vi.fn(async () => ({ status: "saved", sha256: "after", size: 1, mtimeMs: 2 }));

vi.mock("../../lib/pdf", () => ({
  pdfMeta: vi.fn(async () => ({ sha256: "new-sha", size: diskBytes.length, mtimeMs: 9, readOnly: null, tooLarge: false, signed: false, certified: null })),
  pdfBytes: vi.fn(async () => diskBytes),
  pdfAnnotate: (...a: unknown[]) => annotate(...(a as [])),
  appendPdfMarkup: vi.fn(), restorePdfVersion: vi.fn(), savePdfBytes: vi.fn(),
}));
vi.mock("../../lib/pdfjs", () => ({
  openPdfJsDocument: async (src: { data: Uint8Array }) => {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    return pdfjs.getDocument({ data: src.data, useWorkerFetch: false, disableFontFace: true });
  },
}));

const { usePdfStore, savePdfSession, updatePdfMarkup, removePdfMarkup, CHANGES_NEED_RELOAD, pdfKey } = await import("./store");

const ref = { notebook: "nb", path: "a.pdf" };
const key = pdfKey(ref);
const OLD = read("ink-note-freetext.pdf");

async function inkId(bytes: Uint8Array) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: bytes.slice(), useWorkerFetch: false, disableFontFace: true });
  const annots = await (await (await task.promise).getPage(1)).getAnnotations({ intent: "display" });
  await task.destroy();
  return (annots.find((a: { subtype: string }) => a.subtype === "Ink") as { id: string }).id;
}

const page = { id: "base-0", source: "base" as const, sourcePageIndex: 0, rotation: 0 as const };
function seed(over: Record<string, unknown> = {}) {
  usePdfStore.setState({
    refs: { [key]: ref },
    sessions: {
      [key]: {
        status: "stale", saving: false, rev: 1, baseBytes: OLD, mergedSources: [], stamp: { sha256: "old-sha", size: OLD.length, mtimeMs: 1 },
        readOnly: null, encrypted: false, tooLarge: false, signed: false, certified: null, basePages: 1, savedMarkups: [], formFields: [],
        edits: { pages: [page], annotations: [], markups: [], annotEdits: [], formValues: {} }, past: [], future: [], version: 1, error: null, ...over,
      },
    },
    goto: {},
  });
}

beforeEach(() => { annotate.mockClear(); diskBytes = OLD; });

describe("overwriting after another program rewrote the file", () => {
  it("refuses changes to existing annotations whose object numbers no longer name the same annotation", async () => {
    const id = await inkId(OLD);
    diskBytes = read("edited-and-deleted.pdf");
    expect(await inkId(diskBytes)).not.toBe(undefined);
    seed({ edits: { pages: [page], annotations: [], markups: [], annotEdits: [{ eid: "e1", id, pageId: "base-0", subtype: "Ink", delete: true, created: "" }], formValues: {} } });
    // The new file has a different annotation (or none) under that object number.
    expect(await savePdfSession(key, { forceOverwrite: true })).toBe(false);
    expect(usePdfStore.getState().sessions[key].error).toBe(CHANGES_NEED_RELOAD);
    expect(annotate).not.toHaveBeenCalled();
  });

  it("goes ahead when every target is the same annotation in the new revision, and always for new annotations", async () => {
    const id = await inkId(OLD);
    seed({ edits: { pages: [page], annotations: [], markups: [], annotEdits: [{ eid: "e1", id, pageId: "base-0", subtype: "Ink", delete: true, created: "" }], formValues: {} } });
    await savePdfSession(key, { forceOverwrite: true });
    expect(annotate).toHaveBeenCalledTimes(1);
    annotate.mockClear();
    diskBytes = read("edited-and-deleted.pdf");
    const note = { id: "n1", pageId: "base-0", subtype: "Text" as const, quads: [], color: "#fef08a", opacity: 1, text: "x", created: "", rect: [0, 0, 20, 20] };
    seed({ edits: { pages: [page], annotations: [], markups: [note], annotEdits: [], formValues: {} } });
    await savePdfSession(key, { forceOverwrite: true });
    expect(annotate).toHaveBeenCalledTimes(1);
  });
});

describe("pending annotations while their save is in flight", () => {
  const note = { id: "n1", pageId: "base-0", subtype: "Text" as const, quads: [], color: "#fef08a", opacity: 1, text: "first", created: "", rect: [0, 0, 20, 20] };
  it("cannot be changed or removed until the save ends", () => {
    seed({ status: "dirty", saving: true, edits: { pages: [page], annotations: [], markups: [note], annotEdits: [], formValues: {} } });
    updatePdfMarkup(key, "n1", { text: "typed during the save" });
    removePdfMarkup(key, "n1");
    expect(usePdfStore.getState().sessions[key].edits.markups).toEqual([note]);
    usePdfStore.setState((s) => ({ sessions: { ...s.sessions, [key]: { ...s.sessions[key], saving: false } } }));
    updatePdfMarkup(key, "n1", { text: "after" });
    expect(usePdfStore.getState().sessions[key].edits.markups![0].text).toBe("after");
  });
});
