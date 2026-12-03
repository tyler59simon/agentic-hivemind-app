// @vitest-environment jsdom
// PDF-2 Stage C: the pending edits of a PDF are kept as a draft in the drafts folder, come back when the same file is opened again, are
// offered (never applied) when the file changed, and go when the PDF is saved or the changes are discarded.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const read = (name: string) => new Uint8Array(readFileSync(join(process.cwd(), "src/features/pdf/fixtures", name)));
const disk = { bytes: read("ink-note-freetext.pdf"), sha: "sha-1" };
const files = new Map<string, unknown>();
const calls: { cmd: string; key?: string }[] = [];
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
  appendPdfMarkup: vi.fn(), restorePdfVersion: vi.fn(), savePdfBytes: vi.fn(),
}));
vi.mock("../../lib/pdfjs", () => ({ openPdfJsDocument: vi.fn() }));

const store = await import("./store");
const { pdfDraftKey } = await import("./pdfDraft");
const { usePdfStore, openPdf, pdfKey, addPdfMarkup, flushPdfDraft, savePdfSession, restorePdfOffer, discardPdfOffer, discardPdfRestored, mutatePdf } = store;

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
});
