// @vitest-environment jsdom
// PDF-2 Stage C: the pending edits of a PDF are kept as a draft in the drafts folder, come back when the same file is opened again, are
// offered (never applied) when the file changed, and go when the PDF is saved or the changes are discarded.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PDFDocument } from "pdf-lib";
import { beforeEach, describe, expect, it, vi } from "vitest";

const read = (name: string) => new Uint8Array(readFileSync(join(process.cwd(), "src/features/pdf/fixtures", name)));
const disk: { bytes: Uint8Array; sha: string } = { bytes: read("ink-note-freetext.pdf"), sha: "sha-1" };
const files = new Map<string, unknown>();
const calls: { cmd: string; key?: string }[] = [];
const saveBytes = vi.fn(async (..._a: unknown[]) => ({ status: "saved", sha256: "sha-saved", size: 1, mtimeMs: 2 }));
const annotate = vi.fn(async () => ({ status: "saved", sha256: "sha-saved", size: 1, mtimeMs: 2 }));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: { key: string; value?: unknown }) => {
    calls.push({ cmd, key: args?.key });
    if (cmd === "draft_put") { files.set(args.key, JSON.parse(JSON.stringify(args.value))); return null; }
    if (cmd === "draft_get") return files.get(args.key) ?? null;
    if (cmd === "draft_delete") { files.delete(args.key); return null; }
    return null;
  }),
}));
vi.mock("../../lib/pdf", () => ({
  pdfMeta: vi.fn(async () => ({ sha256: disk.sha, size: disk.bytes.length, mtimeMs: 9, readOnly: null, tooLarge: false, signed: false, certified: null })),
  pdfBytes: vi.fn(async () => disk.bytes),
  pdfAnnotate: (...a: unknown[]) => annotate(...(a as [])),
  appendPdfMarkup: vi.fn(), restorePdfVersion: vi.fn(), savePdfBytes: (...a: unknown[]) => saveBytes(...(a as [])),
}));
vi.mock("../../lib/pdfjs", () => ({ openPdfJsDocument: vi.fn() }));

const store = await import("./store");
const { pdfDraftKey } = await import("./pdfDraft");
const { usePdfStore, openPdf, pdfKey, addPdfMarkup, flushPdfDraft, flushPdfDrafts, releasePdf, rotatePdfPage, dismissPdfNotice, savePdfSession, restorePdfOffer, discardPdfOffer, discardPdfRestored, mutatePdf } = store;

const ref = { notebook: "nb", path: "a.pdf" };
const key = pdfKey(ref);
const session = () => usePdfStore.getState().sessions[key];
const draftKey = () => pdfDraftKey(ref);
const note = { id: "n1", pageId: "base-0", subtype: "Text" as const, quads: [], color: "#fef08a", opacity: 1, text: "kept", created: "2026-01-01", rect: [0, 0, 20, 20] };
const puts = () => calls.filter((c) => c.cmd === "draft_put").length;

/** What a closed app leaves: nothing in memory. */
const forgetSessions = () => usePdfStore.setState({ sessions: {}, refs: {}, goto: {} });
async function edit() {
  await openPdf(ref);
  addPdfMarkup(key, note);
  await flushPdfDraft(key);
}

beforeEach(() => {
  forgetSessions();
  files.clear();
  calls.length = 0;
  annotate.mockClear();
  saveBytes.mockClear();
  disk.bytes = read("ink-note-freetext.pdf");
  disk.sha = "sha-1";
});

describe("a draft of the unsaved edits", () => {
  it("is written from the first edit, under its own key, with the stamp of the file", async () => {
    await edit();
    const draft = files.get(await draftKey()) as { kind: string; stamp: { sha256: string }; edits: { markups: unknown[] }; target: unknown };
    expect(draft.kind).toBe("pdf");
    expect(draft.stamp.sha256).toBe("sha-1");
    expect(draft.edits.markups).toEqual([note]);
    expect(draft.target).toEqual(ref);
    expect((await draftKey()).startsWith("pdf-")).toBe(true);
  });

  it("is written 1 second after the last edit, once", async () => {
    await openPdf(ref);
    addPdfMarkup(key, note);
    addPdfMarkup(key, { ...note, id: "n2" });
    expect(puts()).toBe(0);
    await new Promise((r) => setTimeout(r, 1200));
    expect(puts()).toBe(1);
    expect((files.get(await draftKey()) as { edits: { markups: unknown[] } }).edits.markups).toHaveLength(2);
  });

  it("is not written for a PDF that was only read", async () => {
    await openPdf(ref);
    await flushPdfDraft(key);
    expect(puts()).toBe(0);
  });

  it("comes back as unsaved changes, with a notice, when the same file is opened again", async () => {
    await edit();
    forgetSessions();
    await openPdf(ref);
    expect(session().status).toBe("dirty");
    expect(session().edits.markups).toEqual([note]);
    expect(session().notice).toMatch(/Unsaved changes from .* came back/);
    expect(session().draftOffer).toBeNull();
  });

  it("brings back the page edits too", async () => {
    await openPdf(ref);
    mutatePdf(key, (e) => ({ ...e, pages: e.pages.map((p) => ({ ...p, rotation: 90 as const })) }));
    await flushPdfDraft(key);
    forgetSessions();
    await openPdf(ref);
    expect(session().edits.pages[0].rotation).toBe(90);
  });

  it("is offered, and not applied, when the file changed since", async () => {
    await edit();
    forgetSessions();
    disk.sha = "sha-2";
    await openPdf(ref);
    expect(session().status).toBe("clean");
    expect(session().edits.markups).toEqual([]);
    expect(session().draftOffer?.edits.markups).toEqual([note]);
    expect(session().notice).toBeNull();
    // The draft stays on disk until the user chooses.
    expect(files.has(await draftKey())).toBe(true);
  });

  it("is not written over while an offer waits, so a new edit cannot replace it", async () => {
    await edit();
    forgetSessions();
    disk.sha = "sha-2";
    await openPdf(ref);
    const before = puts();
    addPdfMarkup(key, { ...note, id: "n9" });
    await flushPdfDraft(key);
    expect(puts()).toBe(before);
    expect(session().draftWarn).toMatch(/Restore or discard/);
    expect((files.get(await draftKey()) as { edits: { markups: { id: string }[] } }).edits.markups[0].id).toBe("n1");
  });

  it("is applied to the changed file when the user restores it, without changes to annotations already in the file", async () => {
    await openPdf(ref);
    addPdfMarkup(key, note);
    mutatePdf(key, (e) => ({ ...e, annotEdits: [{ eid: "e1", id: "12R", pageId: "base-0", subtype: "Ink", delete: true, created: "" }] }));
    await flushPdfDraft(key);
    forgetSessions();
    disk.sha = "sha-2";
    await openPdf(ref);
    restorePdfOffer(key);
    expect(session().status).toBe("dirty");
    expect(session().edits.markups).toEqual([note]);
    expect(session().edits.annotEdits).toEqual([]);
    expect(session().notice).toMatch(/applied to the changed file.*1 change to annotations already in the file was left out/);
    expect(session().draftOffer).toBeNull();
  });

  it("is deleted when the user discards the offer", async () => {
    await edit();
    forgetSessions();
    disk.sha = "sha-2";
    await openPdf(ref);
    discardPdfOffer(key);
    await new Promise((r) => setTimeout(r, 20));
    expect(files.has(await draftKey())).toBe(false);
    expect(session().draftOffer).toBeNull();
    forgetSessions();
    await openPdf(ref);
    expect(session().status).toBe("clean");
  });

  it("is deleted when the user discards the changes that came back", async () => {
    await edit();
    forgetSessions();
    await openPdf(ref);
    await discardPdfRestored(key);
    await new Promise((r) => setTimeout(r, 20));
    expect(session().status).toBe("clean");
    expect(session().edits.markups).toEqual([]);
    expect(files.has(await draftKey())).toBe(false);
  });

  it("is deleted when the PDF is saved", async () => {
    await edit();
    expect(files.has(await draftKey())).toBe(true);
    expect(await savePdfSession(key)).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(annotate).toHaveBeenCalledTimes(1);
    expect(files.has(await draftKey())).toBe(false);
    forgetSessions();
    await openPdf(ref);
    expect(session().status).toBe("clean");
  });

  it("is not kept when it is over 32 MB: the earlier draft goes, the PDF stays unsaved, and the user is told", async () => {
    await edit();
    expect(files.has(await draftKey())).toBe(true);
    const before = puts();
    addPdfMarkup(key, { ...note, id: "big", text: "x".repeat(33 * 1024 * 1024) });
    await flushPdfDraft(key);
    expect(puts()).toBe(before);
    expect(files.has(await draftKey())).toBe(false);
    expect(session().draftWarn).toMatch(/larger than 32 MB/);
    expect(session().status).toBe("dirty");
    // Undoing the large edit makes the next write succeed and the notice go.
    store.undoPdf(key);
    await flushPdfDraft(key);
    expect(session().draftWarn).toBeNull();
    expect(files.has(await draftKey())).toBe(true);
  });

  it("follows a renamed PDF: the old path's draft goes and the new path gets one", async () => {
    await edit();
    const oldKey = await draftKey();
    store.retargetPdf("nb", "a.pdf", "b.pdf");
    await new Promise((r) => setTimeout(r, 1200));
    const moved = { notebook: "nb", path: "b.pdf" };
    expect(files.has(oldKey)).toBe(false);
    expect((files.get(await pdfDraftKey(moved)) as { target: unknown }).target).toEqual(moved);
  });

  it("keeps the file's own page list when markup-only changes are applied to a file that gained pages", async () => {
    await edit();
    forgetSessions();
    const longer = await PDFDocument.create();
    longer.addPage(); longer.addPage();
    disk.bytes = await longer.save();
    disk.sha = "sha-2";
    await openPdf(ref);
    restorePdfOffer(key);
    expect(session().edits.pages).toHaveLength(2);
    expect(session().edits.markups).toEqual([note]);
    expect(session().draftOffer).toBeNull();
  });

  it("refuses page edits on a changed file, says why, and keeps the offer and its draft", async () => {
    await openPdf(ref);
    rotatePdfPage(key, "base-0", 90);
    await flushPdfDraft(key);
    forgetSessions();
    disk.sha = "sha-2";
    await openPdf(ref);
    restorePdfOffer(key);
    expect(session().offerWhy).toMatch(/page edits/);
    expect(session().draftOffer).not.toBeNull();
    expect(session().status).toBe("clean");
    expect(session().edits.pages[0].rotation).toBe(0);
    expect(files.has(await draftKey())).toBe(true);
  });

  it("keeps the draft when its changes are on pages a shorter file no longer has", async () => {
    const longer = await PDFDocument.create();
    longer.addPage(); longer.addPage();
    disk.bytes = await longer.save();
    await openPdf(ref);
    addPdfMarkup(key, { ...note, pageId: "base-1" });
    await flushPdfDraft(key);
    forgetSessions();
    disk.bytes = read("ink-note-freetext.pdf");
    disk.sha = "sha-2";
    await openPdf(ref);
    restorePdfOffer(key);
    expect(session().offerWhy).toMatch(/no longer has/);
    expect(session().draftOffer).not.toBeNull();
    expect(files.has(await draftKey())).toBe(true);
  });

  it("is tied to the file the edits start from when a save ends while the user went on editing", async () => {
    await openPdf(ref);
    rotatePdfPage(key, "base-0", 90);
    saveBytes.mockImplementationOnce(async () => {
      addPdfMarkup(key, note);
      return { status: "saved", sha256: "sha-saved", size: 1, mtimeMs: 2 };
    });
    expect(await savePdfSession(key)).toBe(true);
    expect(session().stamp?.sha256).toBe("sha-saved");
    expect(session().status).toBe("dirty");
    await flushPdfDraft(key);
    expect((files.get(await draftKey()) as { stamp: { sha256: string } }).stamp.sha256).toBe("sha-1");
    // The saved file is on disk now: the draft is offered, not applied, so the rotation is not made twice.
    forgetSessions();
    disk.sha = "sha-saved";
    await openPdf(ref);
    expect(session().status).toBe("clean");
    expect(session().edits.pages[0].rotation).toBe(0);
    expect(session().draftOffer).not.toBeNull();
  });

  it("is kept while an offer waits and newer edits are saved", async () => {
    await edit();
    forgetSessions();
    disk.sha = "sha-2";
    await openPdf(ref);
    addPdfMarkup(key, { ...note, id: "n9" });
    expect(await savePdfSession(key)).toBe(true);
    expect(session().status).toBe("clean");
    expect(session().draftOffer?.edits.markups).toEqual([note]);
    expect(files.has(await draftKey())).toBe(true);
  });

  it("is written before the session is released, even inside the 1 second debounce", async () => {
    await openPdf(ref);
    addPdfMarkup(key, note);
    expect(files.has(await draftKey())).toBe(false);
    releasePdf(key);
    await new Promise((r) => setTimeout(r, 50));
    expect(files.has(await draftKey())).toBe(true);
    expect(session()).toBeUndefined();
  });

  it("is not written when a session is released because it went to another window", async () => {
    await openPdf(ref);
    addPdfMarkup(key, note);
    releasePdf(key, false);
    await new Promise((r) => setTimeout(r, 50));
    expect(files.has(await draftKey())).toBe(false);
    expect(session()).toBeUndefined();
  });

  it("is waited for by the quit flush, in flight writes included, and a failed write is reported", async () => {
    await openPdf(ref);
    addPdfMarkup(key, note);
    expect(await flushPdfDrafts()).toEqual([]);
    expect(files.has(await draftKey())).toBe(true);
    addPdfMarkup(key, { ...note, id: "huge", text: "x".repeat(33 * 1024 * 1024) });
    const lines = await flushPdfDrafts();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^a.pdf: .*32 MB/);
  });

  it("loses its recovery notice buttons once the user makes a new edit", async () => {
    await edit();
    forgetSessions();
    await openPdf(ref);
    expect(session().notice).not.toBeNull();
    addPdfMarkup(key, { ...note, id: "n2" });
    expect(session().notice).toBeNull();
    dismissPdfNotice(key);
    expect(session().edits.markups).toHaveLength(2);
  });

  it("is deleted when the file is deleted or its notebook removed (discardPdfUnder)", async () => {
    await edit();
    store.discardPdfUnder("nb", "a.pdf");
    await new Promise((r) => setTimeout(r, 20));
    expect(files.has(await draftKey())).toBe(false);
    expect(session()).toBeUndefined();
  });

  it("is deleted for every unsaved PDF when the user quits and loses its changes", async () => {
    await edit();
    store.discardAllPdfEdits();
    await new Promise((r) => setTimeout(r, 20));
    expect(files.has(await draftKey())).toBe(false);
    expect(session()).toBeUndefined();
  });
});
