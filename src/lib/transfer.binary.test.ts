// @vitest-environment jsdom
// DOCOS-1G Stage C: Word and PDF tabs with unsaved edits move between windows. The source freezes, waits for a save, exports the
// session and puts it in the envelope; the target adopts it next to its tab; the source releases its copy only after the target
// confirmed. One module graph stands for both windows, as in transfer.sessions.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TabsMove } from "./transfer";

const fake = vi.hoisted(() => ({
  listeners: [] as { event: string; handler: (e: { payload: unknown }) => unknown }[],
  calls: [] as { cmd: string; args: unknown }[],
  onPut: (_id: string) => {},
  taken: null as Uint8Array | null,
  count: 0,
  id: "",
  /** Holds `docx_save` open while set. */
  gate: null as Promise<void> | null,
  /** Makes `transfer_put` fail with this text. */
  putError: null as string | null,
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args?: unknown) => {
    fake.calls.push({ cmd, args });
    if (cmd === "windows_list") return [{ label: "main", title: "Hivemind", main: true, focused: true }, { label: "doc-1", title: "Plan", main: false, focused: false }];
    if (cmd === "transfer_put") {
      if (fake.putError) throw new Error(fake.putError);
      const id = `tx-${++fake.count}`; fake.id = id; fake.taken = args as Uint8Array; queueMicrotask(() => fake.onPut(id)); return id;
    }
    if (cmd === "transfer_cancel") return true;
    if (cmd === "transfer_take") return fake.taken;
    if (cmd === "docx_save") { await fake.gate; return { status: "saved", sha256: "s2", size: 9, mtimeMs: 2 }; }
    if (cmd === "docx_read") return { doc: { type: "doc", content: [{ type: "paragraph" }] }, media: {}, readOnly: null, warnings: [], hasHeadersFooters: false, sha256: "s2", size: 9, mtimeMs: 2 };
    return null;
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, handler: (e: { payload: unknown }) => unknown) => {
    const entry = { event, handler };
    fake.listeners.push(entry);
    return () => { fake.listeners.splice(fake.listeners.indexOf(entry), 1); };
  }),
  emitTo: vi.fn(async () => undefined),
}));
vi.mock("@tauri-apps/api/window", () => ({ Window: { getByLabel: async () => ({ destroy: async () => {} }) } }));

const t = await import("./transfer");
const { useWorkspace } = await import("../workspace/store");
const { useToasts } = await import("../ui/toast");
const { startDocumentSync } = await import("../documents/sync");
const docx = await import("../features/docx/store");
const pdf = await import("../features/pdf/store");

const ws = () => useWorkspace.getState();
const file = (id: string, path: string) => ({ id, kind: "file" as const, file: { notebook: "nb", path }, mode: "preview" as const });
const WORD = { notebook: "nb", path: "Letter.docx" };
const SCAN = { notebook: "nb", path: "Scan.pdf" };
const WKEY = docx.docxKey(WORD);
const PKEY = pdf.pdfKey(SCAN);
const cmds = () => fake.calls.map((c) => c.cmd);
const confirm = (ok = true, error?: string) => (id: string) => { for (const l of fake.listeners) if (l.event === "transfer-done") void l.handler({ payload: { id, ok, error } }); };
const toasts = () => useToasts.getState().items.map((i) => i.text);
const sent = () => t.unpack<TabsMove>(fake.taken!);
const later = () => new Promise((r) => setTimeout(r, 30));
/** The JSON part of an envelope, as text. */
const jsonOf = (bytes: Uint8Array) => new TextDecoder().decode(bytes.subarray(12, 12 + new DataView(bytes.buffer, bytes.byteOffset).getUint32(8, true)));
const count = (text: string, part: string) => text.split(part).length - 1;
const bytesOf = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) % 256);

const stamp = { sha256: "s1", size: 5, mtimeMs: 1 };
const URL_IMG = `data:image/png;base64,${"iVBORw0KGgo".repeat(300)}`;
const image = { id: "img1", pageId: "p1", kind: "image" as const, x: 1, y: 2, width: 30, height: 40, dataUrl: URL_IMG };
const pages = [{ id: "p1", source: "base" as const, sourcePageIndex: 0, rotation: 0 as const }, { id: "m1", source: "merged" as const, mergedIndex: 0, sourcePageIndex: 0, rotation: 90 as const }];
const empty = { pages, annotations: [], formValues: {} };
const withImage = { pages, annotations: [image], formValues: { name: "x" } };

/** A PDF session with unsaved edits: bytes, a merged source, an image annotation repeated in the undo history. */
const dirtyPdf = (over: Partial<import("../features/pdf/store").PdfSession> = {}): import("../features/pdf/store").PdfSession => ({
  status: "dirty", saving: false, rev: 4, baseBytes: bytesOf(5000, 1), mergedSources: [bytesOf(300, 2), bytesOf(40, 3)], stamp, readOnly: null, encrypted: false, tooLarge: false,
  formFields: [], edits: withImage, past: [empty, withImage, { ...withImage, formValues: { name: "y" } }], future: [{ ...withImage, annotations: [] }], version: 3, error: null, ...over,
});
const putPdf = (s: import("../features/pdf/store").PdfSession) => pdf.usePdfStore.setState({ sessions: { [PKEY]: s }, refs: { [PKEY]: SCAN } });

const dirtyWord = (over: Partial<import("../features/docx/store").DocxSession> = {}): import("../features/docx/store").DocxSession => ({
  status: "dirty", saving: false, rev: 3, doc: { type: "doc", content: [{ type: "docxImage", attrs: { mediaId: "new-media-1" } }] },
  media: { m1: { id: "m1", mime: "image/png", dataUrl: `data:image/png;base64,${btoa(String.fromCharCode(...bytesOf(90, 4)))}` }, "new-media-1": { id: "new-media-1", mime: "image/jpeg", dataUrl: `data:image/jpeg;base64,${btoa(String.fromCharCode(...bytesOf(60, 5)))}` } },
  newMedia: { "new-media-1": { mime: "image/jpeg", base64: btoa(String.fromCharCode(...bytesOf(60, 5))) } },
  stamp, readOnly: null, warnings: [{ kind: "x", message: "heads up" }], hasHeadersFooters: true, version: 7, error: null, changedOnDisk: false, ...over,
});
const putWord = (s: import("../features/docx/store").DocxSession) => docx.useDocxStore.setState({ sessions: { [WKEY]: s }, refs: { [WKEY]: WORD } });

let stopSync = () => {};
beforeEach(() => {
  fake.listeners.length = 0; fake.calls.length = 0; fake.onPut = confirm(); fake.taken = null; fake.gate = null; fake.putError = null;
  useToasts.setState({ items: [] });
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [file("w", "Letter.docx"), file("s", "Scan.pdf"), file("b", "B.pdf")], active: "w" }], focused: "p0", dirty: {}, reveal: null });
  t.useMoving.setState({ ids: {} });
  docx.useDocxStore.setState({ sessions: {}, refs: {} });
  pdf.usePdfStore.setState({ sessions: {}, refs: {} });
  stopSync = startDocumentSync();
});
afterEach(() => {
  stopSync();
  vi.useRealTimers();
});

describe("the string table of the envelope", () => {
  it("stores a long string once however often it appears, and short strings in place", () => {
    const long = "x".repeat(t.STR_MIN + 5);
    const value = { a: long, list: [long, long, { deep: long }], other: "y".repeat(t.STR_MIN + 5), short: "short", blob: new Uint8Array([9, 8]) };
    const packed = t.pack(value);
    const json = jsonOf(packed);
    expect(count(json, long)).toBe(1);
    expect(json).toContain('"short"');
    const back = t.unpack<typeof value>(packed);
    expect(back).toEqual(value);
    expect(back.list[1]).toBe(back.a);
  });

  // C06: data that looks like the envelope's own references stays data.
  it("keeps literal objects shaped like a reference, nested, repeated and beside real references", () => {
    const long = "z".repeat(t.STR_MIN + 1);
    const shared = { $str: 0 };
    const value = {
      str: { $str: 3 }, blob: { $blob: 0 }, lit: { $lit: { x: 1 } }, nestedLit: { $lit: { $str: 1 } }, odd: { $str: "not a number" },
      list: [{ $blob: 1 }, shared, shared], inLit: { $str: long }, real: long, bytes: new Uint8Array([1, 2]), same: long,
    };
    const back = t.unpack<typeof value>(t.pack(value));
    expect(back).toEqual(value);
    expect(back.bytes).toBeInstanceOf(Uint8Array);
    expect(back.blob).toEqual({ $blob: 0 });
    expect(back.list[2]).toEqual({ $str: 0 });
  });

  it("keeps strings that look like references as strings", () => {
    const value = { a: '{"$str":0}', b: "$blob", c: '{"$blob":0}', d: '{"$lit":{}}', e: ["$str"] };
    expect(t.unpack(t.pack(value))).toEqual(value);
  });

  it("refuses a malformed envelope: an index that is not in a table, a blob that is not there, a bad literal", () => {
    const env = (json: string, blobs: Uint8Array[] = []) => {
      const text = new TextEncoder().encode(json);
      const out = new Uint8Array(12 + text.length + blobs.reduce((n, x) => n + 4 + x.length, 0));
      const view = new DataView(out.buffer);
      out.set([0x48, 0x4d, 0x54, 0x58], 0);
      view.setUint32(4, t.ENVELOPE_VERSION, true);
      view.setUint32(8, text.length, true);
      out.set(text, 12);
      let at = 12 + text.length;
      for (const x of blobs) { view.setUint32(at, x.length, true); out.set(x, at + 4); at += 4 + x.length; }
      return out;
    };
    expect(t.unpack(env('{"strs":["a"],"value":{"k":{"$str":0}}}'))).toEqual({ k: "a" });
    expect(() => t.unpack(env('{"strs":["a"],"value":{"k":{"$str":3}}}'))).toThrow("not there");
    expect(() => t.unpack(env('{"strs":[],"value":[{"$blob":2}]}', [new Uint8Array(1)]))).toThrow("not there");
    expect(() => t.unpack(env('{"strs":[],"value":{"$lit":5}}'))).toThrow("not there");
    expect(t.unpack(env('{"strs":[],"value":{"$lit":{"$str":9}}}'))).toEqual({ $str: 9 });
  });
});

describe("a PDF with unsaved edits", () => {
  it("moves with its bytes, merged sources, undo history and stale state, with the image data URL in the envelope once", async () => {
    const original = dirtyPdf({ status: "stale" });
    putPdf(original);
    useWorkspace.getState().setDirty("s", true);
    const result = await t.sendTabs(["s"], "doc-1");
    expect(result.ok).toBe(true);
    // Once in the envelope: the history repeats the annotation in `edits`, `past` and `future`.
    expect(count(jsonOf(fake.taken!), URL_IMG)).toBe(1);
    const move = sent();
    expect(move.dirty).toEqual(["s"]);
    const carried = move.sessions![0] as { kind: string; session: import("../features/pdf/store").PdfMoved };
    expect(carried.kind).toBe("pdf");
    // The bytes are blobs, not JSON.
    expect(carried.session.session.baseBytes).toBeInstanceOf(Uint8Array);
    expect(jsonOf(fake.taken!)).not.toContain("5000");
    // The source let go once the target confirmed, and its tab went with it.
    expect(pdf.usePdfStore.getState().sessions[PKEY]).toBeUndefined();
    expect(pdf.usePdfStore.getState().refs[PKEY]).toBeUndefined();
    expect(ws().panes[0].tabs.map((x) => x.id)).toEqual(["w", "b"]);

    // The target adopts it next to the tab, and the document sync does not let it go.
    await t.receiveTransfer(fake.id);
    await later();
    const got = pdf.usePdfStore.getState().sessions[PKEY];
    expect(got).toBeDefined();
    expect(got.baseBytes).toEqual(original.baseBytes);
    expect(got.mergedSources).toEqual(original.mergedSources);
    expect(got.edits).toEqual(original.edits);
    expect(got.past).toEqual(original.past);
    expect(got.future).toEqual(original.future);
    expect(got.past).toHaveLength(3);
    expect(got.status).toBe("stale");
    expect(got.stamp).toEqual(stamp);
    expect(got.saving).toBe(false);
    expect(got.version).toBe(1); // the viewer loads it afresh
    expect(pdf.usePdfStore.getState().refs[PKEY]).toEqual(SCAN);
    expect(ws().panes[0].tabs.map((x) => x.id)).toEqual(["w", "b", "s"]);
    expect(ws().dirty.s).toBe(true);
    // The bytes are the target's own: the envelope is not kept alive by them.
    expect(got.baseBytes!.buffer).not.toBe(fake.taken!.buffer);
    // Undo works on what arrived.
    pdf.undoPdf(PKEY);
    expect(pdf.usePdfStore.getState().sessions[PKEY].edits).toEqual(original.past[2]);
  });

  it("sends no bytes for a PDF over 64 MB, which is read-only: the target opens it again", async () => {
    putPdf(dirtyPdf({ status: "readOnly", baseBytes: null, mergedSources: [], tooLarge: true, readOnly: "larger than 64 MB", edits: empty, past: [], future: [] }));
    const result = await t.sendTabs(["s"], "doc-1");
    expect(result.ok).toBe(true);
    expect(sent().sessions).toEqual([]);
    expect(fake.taken!.length).toBeLessThan(2000);
    expect(pdf.usePdfStore.getState().sessions[PKEY]).toBeUndefined();
    await t.receiveTransfer(fake.id);
    expect(pdf.usePdfStore.getState().sessions[PKEY]).toBeUndefined(); // nothing adopted; the tab opens the file itself
    expect(ws().panes[0].tabs.map((x) => x.id)).toContain("s");
  });

  it("carries nothing for an encrypted PDF (read-only): the target asks for the password again", async () => {
    putPdf(dirtyPdf({ status: "readOnly", encrypted: true, readOnly: "password-protected", past: [], future: [] }));
    expect((await t.sendTabs(["s"], "doc-1")).ok).toBe(true);
    expect(sent().sessions).toEqual([]);
  });

  it("is refused while its session is still loading, before anything freezes", async () => {
    putPdf(dirtyPdf({ status: "loading" }));
    const result = await t.sendTabs(["s"], "doc-1");
    expect(result.ok).toBe(false);
    expect(toasts()).toEqual(["Wait for Scan.pdf to finish opening, then move it."]);
    expect(cmds()).not.toContain("transfer_put");
    expect(t.isMoving("s")).toBe(false);
    expect(pdf.usePdfStore.getState().sessions[PKEY]).toBeDefined();
  });

  it("stays here with its session untouched when the other window refuses it", async () => {
    const original = dirtyPdf();
    putPdf(original);
    fake.onPut = confirm(false, "The other window could not open the tab.");
    const result = await t.sendTabs(["s"], "doc-1");
    expect(result.ok).toBe(false);
    expect(toasts()).toEqual(["The other window could not open the tab."]);
    expect(pdf.usePdfStore.getState().sessions[PKEY]).toBe(original);
    expect(ws().panes[0].tabs.map((x) => x.id)).toEqual(["w", "s", "b"]);
    expect(t.isMoving("s")).toBe(false);
  });

  it("is released only after the target confirmed", async () => {
    putPdf(dirtyPdf());
    let during: unknown = "unset";
    fake.onPut = (id) => { during = pdf.usePdfStore.getState().sessions[PKEY]; confirm()(id); };
    expect((await t.sendTabs(["s"], "doc-1")).ok).toBe(true);
    expect(during).toBeDefined();
    expect(pdf.usePdfStore.getState().sessions[PKEY]).toBeUndefined();
  });

  it("tells the user to save first when the stash refuses it as too large, and keeps the session", async () => {
    const original = dirtyPdf();
    putPdf(original);
    fake.putError = "The tab is too large to move (256 MB at most)";
    const result = await t.sendTabs(["s"], "doc-1");
    expect(result.ok).toBe(false);
    expect(toasts()).toEqual(["Save Scan.pdf first: it is too large to move unsaved."]);
    expect(pdf.usePdfStore.getState().sessions[PKEY]).toBe(original);
    expect(t.isMoving("s")).toBe(false);
  });

  it("moves two tabs of one PDF with one session", async () => {
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [file("s", "Scan.pdf"), file("s2", "Scan.pdf")], active: "s" }], focused: "p0", dirty: {} });
    putPdf(dirtyPdf());
    expect((await t.sendTabs(["s"], "doc-1")).ok).toBe(true);
    expect(sent().tabs.map((x) => x.id)).toEqual(["s", "s2"]);
    expect((sent().sessions ?? []).map((x) => x.kind)).toEqual(["pdf"]);
  });

  it("moves clean, with no session, when it has no edits", async () => {
    putPdf(dirtyPdf({ status: "clean", edits: empty, past: [], future: [] }));
    expect((await t.sendTabs(["s"], "doc-1")).ok).toBe(true);
    expect(sent().sessions).toEqual([]);
    expect(pdf.usePdfStore.getState().sessions[PKEY]).toBeUndefined();
  });
});

describe("a Word document with unsaved edits", () => {
  it("moves with its document, media and new media rebuilt as the same text, and keeps stale", async () => {
    const original = dirtyWord({ status: "stale", changedOnDisk: true });
    putWord(original);
    useWorkspace.getState().setDirty("w", true);
    const result = await t.sendTabs(["w"], "doc-1");
    expect(result.ok).toBe(true);
    // The pictures travel as bytes, not as base64 text.
    const json = jsonOf(fake.taken!);
    expect(json).not.toContain(original.newMedia["new-media-1"].base64);
    expect(json).not.toContain(original.media.m1.dataUrl.split(",")[1]);
    expect(docx.useDocxStore.getState().sessions[WKEY]).toBeUndefined();

    await t.receiveTransfer(fake.id);
    await later();
    const got = docx.useDocxStore.getState().sessions[WKEY];
    expect(got.media).toEqual(original.media);
    expect(got.newMedia).toEqual(original.newMedia);
    expect(got.doc).toEqual(original.doc);
    expect(got.status).toBe("stale");
    expect(got.changedOnDisk).toBe(true);
    expect(got.warnings).toEqual(original.warnings);
    expect(got.hasHeadersFooters).toBe(true);
    expect(got.stamp).toEqual(stamp);
    expect(got.rev).toBe(3);
    expect(got.version).toBe(1); // the editor loads the carried document
    expect(docx.useDocxStore.getState().refs[WKEY]).toEqual(WORD);
    expect(ws().dirty.w).toBe(true);
    expect(ws().panes[0].tabs.map((x) => x.id)).toEqual(["s", "b", "w"]);
  });

  it("keeps base64 text that does not rebuild from bytes as it was", async () => {
    const odd = `${btoa("abcdef")}\n`; // a line break the encoder would not write
    putWord(dirtyWord({ media: { m1: { id: "m1", mime: "image/png", dataUrl: `data:image/png;base64,${odd}` }, m2: { id: "m2", mime: "image/png", dataUrl: "not a data url" } }, newMedia: { m1: { mime: "image/png", base64: odd } } }));
    expect((await t.sendTabs(["w"], "doc-1")).ok).toBe(true);
    await t.receiveTransfer(fake.id);
    const got = docx.useDocxStore.getState().sessions[WKEY];
    expect(got.media.m1.dataUrl).toBe(`data:image/png;base64,${odd}`);
    expect(got.media.m2.dataUrl).toBe("not a data url");
    expect(got.newMedia.m1.base64).toBe(odd);
  });

  it("waits for a save under way, and moves clean when the save succeeded", async () => {
    putWord(dirtyWord());
    useWorkspace.getState().setDirty("w", true);
    let open!: () => void;
    fake.gate = new Promise<void>((r) => { open = r; });
    const saving = docx.saveDocxSession(WKEY);
    await later();
    const moving = t.sendTabs(["w"], "doc-1");
    await later();
    expect(cmds()).toContain("docx_save");
    expect(cmds()).not.toContain("transfer_put"); // waits for the save
    expect(t.isMoving("w")).toBe(true);
    open();
    expect(await saving).toBe(true);
    expect((await moving).ok).toBe(true);
    // The save reloaded the file: the session is clean, so nothing is carried and the target reads the file.
    expect(sent().sessions).toEqual([]);
    expect(sent().dirty).toEqual([]);
  });

  it("is refused while its session is still loading", async () => {
    putWord(dirtyWord({ status: "loading" }));
    const result = await t.sendTabs(["w"], "doc-1");
    expect(result.ok).toBe(false);
    expect(toasts()).toEqual(["Wait for Letter.docx to finish opening, then move it."]);
    expect(cmds()).not.toContain("transfer_put");
    expect(docx.useDocxStore.getState().sessions[WKEY]).toBeDefined();
  });

  it("stays here with its session untouched when the move fails", async () => {
    const original = dirtyWord();
    putWord(original);
    fake.onPut = confirm(false, "no");
    expect((await t.sendTabs(["w"], "doc-1")).ok).toBe(false);
    expect(docx.useDocxStore.getState().sessions[WKEY]).toBe(original);
    expect(ws().panes[0].tabs.map((x) => x.id)).toContain("w");
  });
});

describe("exporting a session", () => {
  it("throws while it is saving or loading, and gives null for a clean one", () => {
    putWord(dirtyWord({ saving: true }));
    expect(() => docx.exportDocxSession(WKEY)).toThrow("still saving");
    putWord(dirtyWord({ status: "loading" }));
    expect(() => docx.exportDocxSession(WKEY)).toThrow("still opening");
    putWord(dirtyWord({ status: "clean" }));
    expect(docx.exportDocxSession(WKEY)).toBeNull();
    putPdf(dirtyPdf({ saving: true }));
    expect(() => pdf.exportPdfSession(PKEY)).toThrow("still saving");
    putPdf(dirtyPdf({ status: "clean" }));
    expect(pdf.exportPdfSession(PKEY)).toBeNull();
    expect(pdf.exportPdfSession("none")).toBeNull();
  });

  it("is accepted by the receiver when well formed, and refused when it is not", () => {
    const good = { kind: "docx", session: { ref: WORD, session: {} } };
    expect(t.acceptSessions({ sessions: [good] }).sessions).toHaveLength(1);
    expect(() => t.acceptSessions({ sessions: [{ kind: "pdf", session: {} }] })).toThrow("does not know");
    expect(() => t.acceptSessions({ sessions: [{ kind: "pdf", session: { ref: SCAN } }] })).toThrow("does not know");
  });
});
