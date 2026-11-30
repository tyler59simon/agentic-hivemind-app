// @vitest-environment jsdom
// DOCOS-1G Stage B: tabs with unsaved text move between windows. The source freezes, snapshots, sends and then forgets its
// sessions without writing or deleting a draft; the target takes the moved state in before it opens the tabs.
// One module graph stands for both windows here: the source's side runs `sendTabs`, and the bytes it put are given to
// `receiveTransfer` once the source has let go, as the target window would take them.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileDraft, NoteDraft } from "./drafts";
import type { TabsMove } from "./transfer";

const fake = vi.hoisted(() => ({
  listeners: [] as { event: string; handler: (e: { payload: unknown }) => unknown }[],
  calls: [] as { cmd: string; args: unknown; headers?: Record<string, string> }[],
  onPut: (_id: string) => {},
  taken: null as Uint8Array | null,
  /** The id of the last move put (each test's move has its own: a window takes each id once). */
  count: 0,
  id: "",
  /** What `draft_get` answers: the disk, written by `draft_put`. */
  disk: new Map<string, unknown>(),
  /** Holds `draft_put` open while set. */
  gate: null as Promise<void> | null,
  /** Makes draft_put fail. */
  failPut: false,
}));
const loadedFile = { text: "on disk", sha256: "s1", size: 7, mtimeMs: 1, format: { encoding: "UTF-8", bom: false, eol: "lf", confidence: "valid" }, readOnly: null, binary: false };
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args?: { key?: string; value?: unknown }, options?: { headers?: Record<string, string> }) => {
    fake.calls.push({ cmd, args, headers: options?.headers });
    if (cmd === "windows_list") return [{ label: "main", title: "Hivemind", main: true, focused: true }, { label: "doc-1", title: "Plan", main: false, focused: false }];
    if (cmd === "transfer_put") { const id = `tx-${++fake.count}`; fake.id = id; fake.taken = args as unknown as Uint8Array; queueMicrotask(() => fake.onPut(id)); return id; }
    if (cmd === "transfer_cancel") return true;
    if (cmd === "transfer_take") return fake.taken;
    if (cmd === "file_read") return loadedFile;
    if (cmd === "draft_put") { await fake.gate; if (fake.failPut) throw new Error("The disk is full"); fake.disk.set(args!.key!, args!.value); return null; }
    if (cmd === "draft_delete") { fake.disk.delete(args!.key!); return null; }
    if (cmd === "draft_get") return fake.disk.get(args!.key!) ?? null;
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
const drafts = await import("./drafts");
const store = await import("../documents/store");
const { draftKeyOf } = await import("../documents/keys");
const { startDocumentSync } = await import("../documents/sync");
const sessions = await import("../features/editor/noteSessions");
const { flushNewNotes, registerNewNote, rememberForm, trackCapture } = await import("../features/editor/newNoteFlush");
const { setUntitledText, untitledText } = await import("../features/notes/untitled");

const ws = () => useWorkspace.getState();
const page = (id: string, path: string) => ({ id, kind: "file" as const, file: { notebook: "nb", path }, mode: "live" as const });
const REF = { notebook: "nb", path: "A.md" };
const KEY = store.keyOf(REF);
const cmds = () => fake.calls.map((c) => c.cmd);
const writes = () => fake.calls.filter((c) => c.cmd === "draft_put" || c.cmd === "draft_delete");
const confirm = (ok = true, error?: string) => (id: string) => { for (const l of fake.listeners) if (l.event === "transfer-done") void l.handler({ payload: { id, ok, error } }); };
const toasts = () => useToasts.getState().items.map((i) => i.text);
const sent = () => t.unpack<TabsMove>(fake.taken!);
const later = () => new Promise((r) => setTimeout(r, 30));
const fields = (title: string) => ({ title, body: "", type: "knowledge" as const, tags: [], context: "", review_by: "", files: [] });

let stopSync = () => {};
beforeEach(() => {
  fake.listeners.length = 0; fake.calls.length = 0; fake.onPut = confirm(); fake.taken = null; fake.disk.clear(); fake.gate = null; fake.failPut = false;
  useToasts.setState({ items: [] });
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [page("a", "A.md"), page("b", "B.md")], active: "a" }], focused: "p0", dirty: {}, reveal: null });
  t.useMoving.setState({ ids: {} });
  store.setLmStore("C:/store");
  stopSync = startDocumentSync();
});
afterEach(() => {
  vi.useRealTimers();
  stopSync();
  store.afterTransferOut(KEY);
});

/** The page A.md open and holding `text` as unsaved edits, its draft not yet written. */
async function dirtyPage(text: string) {
  await store.open(REF);
  store.edit(KEY, text);
  ws().setDirty("a", true);
}

describe("the envelope with sessions", () => {
  it("carries drafts, untitled text and the dirty tabs through a round trip, and refuses what it does not know", () => {
    const draft = { key: "file-x", kind: "file" as const, target: REF, precondition: { sha256: "s", size: 1, mtimeMs: 1 }, format: loadedFile.format, mine: "text ✓", savedAt: "t" } as FileDraft;
    const move: TabsMove = { kind: "tabs", tabs: [page("a", "A.md"), { id: "u", kind: "new-file" }], sessions: [{ kind: "file", draft }, { kind: "untitled", tab: "u", text: "typed" }], dirty: ["a", "u"], sessionsVersion: t.SESSIONS_VERSION };
    const back = t.unpack(t.pack(move));
    expect(t.acceptTabs(back)).toHaveLength(2);
    const { sessions: got, dirty } = t.acceptSessions(back);
    expect(got).toEqual(move.sessions);
    expect(dirty).toEqual(["a", "u"]);
    // A move without sessions (a clean tab) still reads.
    expect(t.acceptSessions({ kind: "tabs", tabs: [] })).toEqual({ sessions: [], dirty: [] });
    expect(() => t.acceptSessions({ sessions: [{ kind: "graph", draft: { key: "k" } }] })).toThrow("does not know");
    expect(() => t.acceptSessions({ sessions: [{ kind: "file", draft: {} }] })).toThrow("does not know");
    expect(() => t.acceptSessions({ sessions: [], sessionsVersion: t.SESSIONS_VERSION + 1 })).toThrow("another version");
  });
});

describe("a text page with unsaved edits", () => {
  it("moves: the target restores the same text, and the source writes no later draft and deletes none", async () => {
    await dirtyPage("typed text");
    expect(writes()).toEqual([]); // the draft is still on its timer
    const result = await t.sendTabs(["a"], "doc-1");
    expect(result.ok).toBe(true);
    // The source wrote the draft once, for the snapshot, and carried the record.
    expect(writes().map((w) => w.cmd)).toEqual(["draft_put"]);
    const move = sent();
    expect(move.dirty).toEqual(["a"]);
    expect(move.sessions).toMatchObject([{ kind: "file", draft: { key: await draftKeyOf(KEY), mine: "typed text", target: REF } }]);
    // The source has let go: tab, session and timer. Nothing is written or deleted afterwards, also not when the last tab closes.
    expect(ws().panes[0].tabs.map((x) => x.id)).toEqual(["b"]);
    expect(store.useDocuments.getState().docs[KEY]).toBeUndefined();
    expect(store.useDocuments.getState().refs[KEY]).toBeUndefined();
    await later();
    await new Promise((r) => setTimeout(r, 1100)); // the debounce a typed edit starts
    expect(writes()).toHaveLength(1);
    expect(ws().panes[0].tabs.map((x) => x.id)).toEqual(["b"]); // and nothing reopened it

    // The target: the disk does not matter, the moved record does.
    fake.disk.clear();
    await t.receiveTransfer(fake.id);
    expect(ws().panes[0].tabs.map((x) => x.id)).toEqual(["b", "a"]);
    await vi.waitFor(() => expect(store.useDocuments.getState().docs[KEY]).toMatchObject({ status: "dirty", text: "typed text" }));
    expect(ws().dirty.a).toBe(true);
  }, 10_000);

  it("replaces a stale entry in the target's draft cache with the moved one", async () => {
    await dirtyPage("typed text");
    await t.sendTabs(["a"], "doc-1");
    // This window once cached an older draft of the page (and the disk holds nothing).
    const key = await draftKeyOf(KEY);
    drafts.primeDraft({ ...(sent().sessions![0] as { draft: FileDraft }).draft, mine: "stale text" });
    expect((await drafts.getFileDraft(key))?.mine).toBe("stale text");
    fake.disk.clear();
    await t.receiveTransfer(fake.id);
    expect((await drafts.getFileDraft(key))?.mine).toBe("typed text");
    await vi.waitFor(() => expect(store.useDocuments.getState().docs[KEY]).toMatchObject({ status: "dirty", text: "typed text" }));
  });

  it("moves a page whose draft cannot be written (over 12 MB) through the envelope, and the source does not reopen it", async () => {
    const big = "x".repeat(13 * 1024 * 1024);
    await dirtyPage(big);
    const result = await t.sendTabs(["a"], "doc-1");
    expect(result.ok).toBe(true);
    expect(cmds()).not.toContain("draft_put"); // too large to keep
    expect((sent().sessions![0] as { draft: FileDraft }).draft.mine).toHaveLength(big.length);
    // Letting go does not take the refusal path of `release`, which would put the page back in a tab.
    await later();
    expect(ws().panes[0].tabs.map((x) => x.id)).toEqual(["b"]);
    expect(toasts()).toEqual([]);
    await t.receiveTransfer(fake.id);
    await vi.waitFor(() => expect(store.useDocuments.getState().docs[KEY]?.text).toHaveLength(big.length));
    // The target reports it honestly: still no draft on the disk, and its flush says so.
    expect(await store.flushAllDrafts()).toEqual([expect.stringContaining("too large")]);
  }, 20_000);

  it("moves a comparison with both files, and a page that is clean carries no session", async () => {
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [{ id: "c", kind: "compare" as const, compare: { left: REF, right: { notebook: "nb", path: "B.md" } } }, page("z", "Z.md")], active: "c" }], focused: "p0" });
    await store.open(REF);
    await store.open({ notebook: "nb", path: "B.md" });
    store.edit(KEY, "left edited");
    store.edit(store.keyOf({ notebook: "nb", path: "B.md" }), "right edited");
    await t.sendTabs(["c", "z"], "doc-1");
    expect((sent().sessions as { kind: string; draft: FileDraft }[]).map((s) => [s.kind, s.draft.mine]).sort()).toEqual([["file", "left edited"], ["file", "right edited"]]);
    store.afterTransferOut(store.keyOf({ notebook: "nb", path: "B.md" }));
  });

  it("is refused while a move or delete holds the page, and the tab is unfrozen with its session intact", async () => {
    await dirtyPage("typed text");
    const release = await store.hold("nb", "A.md", "move");
    const result = await t.sendTabs(["a"], "doc-1");
    release();
    expect(result.ok).toBe(false);
    expect(toasts()[0]).toContain("being moved or deleted");
    expect(cmds()).not.toContain("transfer_put");
    expect(t.isMoving("a")).toBe(false);
    expect(store.useDocuments.getState().docs[KEY]).toMatchObject({ status: "dirty", text: "typed text" });
  });

  it("stays here, unfrozen and with its session intact, when the other window refuses it", async () => {
    await dirtyPage("typed text");
    fake.onPut = confirm(false, "The other window could not open the tab.");
    const result = await t.sendTabs(["a"], "doc-1");
    expect(result.ok).toBe(false);
    expect(toasts()).toEqual(["The other window could not open the tab."]);
    expect(ws().panes[0].tabs.map((x) => x.id)).toEqual(["a", "b"]);
    expect(t.isMoving("a")).toBe(false);
    expect(store.useDocuments.getState().docs[KEY]).toMatchObject({ status: "dirty", text: "typed text" });
    expect(ws().dirty.a).toBe(true);
    expect(cmds()).not.toContain("draft_delete");
  });

  it("stays here, unfrozen and with its session intact, when the other window does not answer in time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await dirtyPage("typed text");
      fake.onPut = () => {};
      const pending = t.sendTabs(["a"], "doc-1");
      await vi.waitFor(() => expect(cmds()).toContain("transfer_put")); // the snapshot hashes the key, which takes real time
      await vi.advanceTimersByTimeAsync(t.MOVE_TIMEOUT_MS + 100);
      expect((await pending).ok).toBe(false);
      expect(cmds()).toContain("transfer_cancel");
      expect(ws().panes[0].tabs.map((x) => x.id)).toEqual(["a", "b"]);
      expect(t.isMoving("a")).toBe(false);
      expect(store.useDocuments.getState().docs[KEY]).toMatchObject({ status: "dirty", text: "typed text" });
    } finally { vi.useRealTimers(); }
  });
});

describe("a Word or PDF tab with unsaved edits", () => {
  it("still stays: its edits have no draft", async () => {
    stopSync(); // the sync would clear a dot no Word session backs
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [page("w", "Letter.docx"), page("f", "Scan.pdf")], active: "w" }], focused: "p0", dirty: { w: true } });
    expect(t.refusal([ws().panes[0].tabs[0]], ws().dirty)).toBe("Save this tab first: Word and PDF tabs with unsaved edits cannot move yet.");
    expect((await t.sendTabs(["w"], "doc-1", { quiet: true })).ok).toBe(false);
    expect(cmds()).not.toContain("transfer_put");
    // Clean ones move, as in Stage A.
    expect(t.refusal([ws().panes[0].tabs[1]], ws().dirty)).toBeNull();
  });
});

describe("a Memory note with unsaved edits", () => {
  const STORE = "C:/store";
  const REFN = "d:1";
  const note = (id: string) => ({ id, kind: "note" as const, ref: REFN, mode: "live" as const });
  const edit = () => {
    sessions.acquire(STORE, REFN);
    const key = sessions.sessionKey(STORE, REFN);
    sessions.patchSession(key, { st: { base: fields("Old"), rev: "r1", mine: fields("Old"), version: 1 } });
    sessions.editSession(key, { title: "New" }); // the draft is on its timer
    return key;
  };
  const fresh = { id: "1", domain: "d", title: "Old", type: "knowledge", status: "active", tags: [], revision: "r1", body: "" } as never;

  it("writes the draft and waits for it before the move is sent, carries it, and the target shows no restored banner", async () => {
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [note("n")], active: "n" }], focused: "p0", dirty: { n: true } });
    const key = edit();
    let open!: () => void;
    fake.gate = new Promise<void>((r) => { open = r; });
    const moving = t.sendTabs(["n"], "doc-1");
    await later();
    expect(cmds()).toContain("draft_put");
    expect(cmds()).not.toContain("transfer_put"); // waits for the write
    open();
    expect((await moving).ok).toBe(true);
    const carried = sent().sessions![0] as { kind: string; draft: NoteDraft };
    expect(carried).toMatchObject({ kind: "note", draft: { key: sessions.noteDraftKey(STORE, REFN), mine: { title: "New" }, baseRevision: "r1" } });
    const before = writes().length;
    // The source let go: no session, and nothing written or deleted after.
    expect(sessions.getSession(key)).toBeUndefined();
    await new Promise((r) => setTimeout(r, 1100));
    expect(writes()).toHaveLength(before);
    expect(cmds()).not.toContain("draft_delete");

    // The target loads the note from the moved draft, without the banner a draft restored after a restart gets.
    fake.disk.clear();
    await t.receiveTransfer(fake.id);
    sessions.acquire(STORE, REFN);
    await sessions.loadSession(key, fresh);
    expect(sessions.getSession(key)!.st!.mine.title).toBe("New");
    expect(sessions.getSession(key)!.banner).toBeNull();
    // A note reopened later is restored with the banner as before.
    sessions.dropNoteSession(STORE, REFN);
    sessions.acquire(STORE, REFN);
    await sessions.loadSession(key, fresh);
    expect(sessions.getSession(key)!.banner).toMatchObject({ kind: "restored" });
    sessions.dropNoteSession(STORE, REFN);
  }, 10_000);

  it("is refused while a merge is open, before the tab is frozen", async () => {
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [note("n")], active: "n" }], focused: "p0", dirty: { n: true } });
    const key = edit();
    sessions.patchSession(key, { merging: { base: fields("Old"), mine: fields("New"), theirs: fields("Theirs"), rev: "r2" } });
    expect(t.refusal([ws().panes[0].tabs[0]], ws().dirty)).toContain("merge");
    expect((await t.sendTabs(["n"], "doc-1")).ok).toBe(false);
    expect(toasts()[0]).toContain("merge");
    expect(cmds()).not.toContain("transfer_put");
    expect(t.isMoving("n")).toBe(false);
    expect(sessions.getSession(key)!.merging).not.toBeNull();
    // The flush itself refuses too, whoever asks.
    await expect(sessions.flushNote(STORE, REFN)).rejects.toThrow("merge");
    sessions.dropNoteSession(STORE, REFN);
  });
});

describe("a new note", () => {
  it("moves with its domain, type and tags and keeps its id, and is no longer refused", async () => {
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [{ id: "w", kind: "new-note" as const, title: "New note", init: { domain: "d" } }], active: "w" }], focused: "p0", dirty: {} });
    // The editor's flusher, as NewNote registers it: it hands the whole state over while the tab is frozen.
    const state = { key: "new-w", domain: "e", mine: { ...fields("Plan"), type: "decision" as const, tags: ["subject/project"] }, savedAt: "t", tagsPicked: true };
    const stop = registerNewNote("w", async () => { rememberForm("w", state, false); return null; });
    expect(t.refusal(ws().panes[0].tabs, ws().dirty)).toBeNull();
    const result = await t.sendTabs(["w"], "doc-1");
    stop();
    expect(result.ok).toBe(true);
    expect(sent().tabs.map((x) => x.id)).toEqual(["w"]);
    expect(sent().sessions).toEqual([{ kind: "new-note", tab: "w", draft: state }]);
    expect(ws().panes[0].tabs).toEqual([]);
    // The source forgot its cache entry; the target has the state, under the draft key its editor reads, with the tab's id.
    fake.disk.clear();
    await t.receiveTransfer(fake.id);
    expect(ws().panes[0].tabs[0]).toMatchObject({ id: "w", kind: "new-note", init: { domain: "d" } });
    expect(await drafts.getDraft("new-w")).toEqual(state);
    drafts.forgetDrafts(["new-w"]);
  });
});

describe("a text file that was never saved", () => {
  it("arrives with its text and its id, and the source drops the text", async () => {
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [{ id: "u", kind: "new-file" as const, title: "Notes" }, page("b", "B.md")], active: "u" }], focused: "p0", dirty: { u: true } });
    setUntitledText("u", "never saved\ntext");
    const result = await t.sendTabs(["u"], "doc-1");
    expect(result.ok).toBe(true);
    expect(sent().sessions).toEqual([{ kind: "untitled", tab: "u", text: "never saved\ntext" }]);
    expect(untitledText("u")).toBe(""); // the source's buffer went with the tab
    expect(cmds().filter((c) => c.startsWith("draft_"))).toEqual([]); // untitled text never has a draft
    await t.receiveTransfer(fake.id);
    expect(untitledText("u")).toBe("never saved\ntext");
    expect(ws().panes[0].tabs.find((x) => x.id === "u")).toMatchObject({ kind: "new-file", title: "Notes" });
    expect(ws().dirty.u).toBe(true);
  });

  it("keeps its text here when the move fails", async () => {
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [{ id: "u", kind: "new-file" as const }], active: "u" }], focused: "p0", dirty: { u: true } });
    setUntitledText("u", "never saved");
    fake.onPut = confirm(false, "no");
    expect((await t.sendTabs(["u"], "doc-1")).ok).toBe(false);
    expect(untitledText("u")).toBe("never saved");
    expect(ws().panes[0].tabs.map((x) => x.id)).toEqual(["u"]);
    expect(t.isMoving("u")).toBe(false);
  });
});

// B04: a draft the source could not write is the target window's to write, until a write succeeds.
describe("a draft the source could not write", () => {
  const STORE = "C:/store";
  const REFN = "d:1";

  it("is written by the target flush of a Memory note, which reports it until it is", async () => {
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [{ id: "n", kind: "note" as const, ref: REFN, mode: "live" as const }], active: "n" }], focused: "p0", dirty: { n: true } });
    sessions.acquire(STORE, REFN);
    const key = sessions.sessionKey(STORE, REFN);
    sessions.patchSession(key, { st: { base: fields("Old"), rev: "r1", mine: fields("Old"), version: 1 } });
    sessions.editSession(key, { title: "New" });
    fake.failPut = true;
    expect((await t.sendTabs(["n"], "doc-1")).ok).toBe(true);
    expect(sent().sessions).toMatchObject([{ kind: "note", unwritten: true, draft: { mine: { title: "New" } } }]);
    expect(fake.disk.size).toBe(0);
    await t.receiveTransfer(fake.id);
    // Nothing loads the note here yet, as for a tab that is not in front: the flush at quit must still care.
    expect(sessions.noteDraftsPending()).toBe(true);
    expect(await sessions.flushNoteDrafts()).toEqual([expect.stringContaining("The disk is full")]);
    fake.failPut = false;
    expect(await sessions.flushNoteDrafts()).toEqual([]);
    expect(fake.disk.get(sessions.noteDraftKey(STORE, REFN))).toMatchObject({ mine: { title: "New" } });
    expect(sessions.noteDraftsPending()).toBe(false);
    // Written once: a later flush writes nothing.
    const puts = fake.calls.filter((c) => c.cmd === "draft_put").length;
    await sessions.flushNoteDrafts();
    expect(fake.calls.filter((c) => c.cmd === "draft_put")).toHaveLength(puts);
  });

  it("is written by the target flush of a new note with no editor open", async () => {
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [{ id: "w", kind: "new-note" as const }, page("b", "B.md")], active: "w" }], focused: "p0", dirty: {} });
    const state = { key: "new-w", domain: "e", mine: { ...fields("Plan"), tags: ["subject/project"] }, savedAt: "t" };
    const stop = registerNewNote("w", async () => { rememberForm("w", state, true); return "Plan: The disk is full"; });
    expect((await t.sendTabs(["w"], "doc-1")).ok).toBe(true);
    stop();
    expect(sent().sessions).toMatchObject([{ kind: "new-note", tab: "w", unwritten: true }]);
    await t.receiveTransfer(fake.id);
    fake.failPut = true;
    expect(await flushNewNotes()).toEqual([expect.stringContaining("The disk is full")]);
    fake.failPut = false;
    expect(await flushNewNotes()).toEqual([]);
    expect(fake.disk.get("new-w")).toMatchObject({ domain: "e", mine: { title: "Plan" } });
    drafts.forgetDrafts(["new-w"]);
  });

  it("is written by the target flush of a page too: the page opens dirty and is not marked kept", async () => {
    await dirtyPage("typed text");
    fake.failPut = true;
    expect((await t.sendTabs(["a"], "doc-1")).ok).toBe(true);
    expect(fake.disk.size).toBe(0);
    await t.receiveTransfer(fake.id);
    await vi.waitFor(() => expect(store.useDocuments.getState().docs[KEY]).toMatchObject({ status: "dirty", text: "typed text" }));
    fake.failPut = false;
    // The page opened dirty and not kept, so the target flush writes it. (A page whose write fails again keeps its error shown
    // and is not retried until it is edited: that is how pages already behave.)
    expect(await store.flushAllDrafts()).toEqual([]);
    expect([...fake.disk.values()]).toMatchObject([{ mine: "typed text" }]);
  });
});

// B05: a save or a capture under way when the move starts ends first.
describe("a save under way when the move starts", () => {
  const STORE = "C:/store";
  const REFN = "d:1";
  const note = (id: string, ref = REFN) => ({ id, kind: "note" as const, ref, mode: "live" as const });

  it("is waited for, and the tabs are read again once it ended: a saved note moves clean", async () => {
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [note("n")], active: "n" }], focused: "p0", dirty: { n: true } });
    sessions.acquire(STORE, REFN);
    const key = sessions.sessionKey(STORE, REFN);
    sessions.patchSession(key, { st: { base: fields("Old"), rev: "r1", mine: fields("Old"), version: 1 } });
    sessions.editSession(key, { title: "New" });
    const saving = sessions.getSession(key)!.st!;
    const end = sessions.trackNoteSave(STORE, REFN);
    const moving = t.sendTabs(["n"], "doc-1");
    await later();
    expect(cmds()).not.toContain("transfer_put"); // waits for the save
    expect(t.isMoving("n")).toBe(true);
    // The save reaches Living Memory: the note is clean, its draft is gone.
    await sessions.savedNote(STORE, REFN, saving, { id: "1", domain: "d", title: "New", type: "knowledge", status: "active", tags: [], revision: "r2", body: "" } as never);
    ws().setDirty("n", false);
    end();
    expect((await moving).ok).toBe(true);
    expect(sent().sessions).toEqual([]);
    expect(sent().dirty).toEqual([]);
    sessions.dropNoteSession(STORE, REFN);
  });

  it("is waited for at most SAVE_WAIT_MS, then the tab stays here, unfrozen", async () => {
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [note("n")], active: "n" }], focused: "p0", dirty: { n: true } });
    const end = sessions.trackNoteSave(STORE, REFN);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const moving = t.sendTabs(["n"], "doc-1");
      await vi.advanceTimersByTimeAsync(t.SAVE_WAIT_MS + 100);
      expect((await moving).ok).toBe(false);
      expect(toasts()[0]).toContain("save is still running");
      expect(cmds()).not.toContain("transfer_put");
      expect(t.isMoving("n")).toBe(false);
      expect(ws().panes[0].tabs.map((x) => x.id)).toEqual(["n"]);
    } finally { vi.useRealTimers(); end(); }
  });

  it("moves a new note that was captured meanwhile as the note it is now, with the tabs that show that note", async () => {
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [{ id: "w", kind: "new-note" as const, title: "Plan" }, page("b", "B.md")], active: "w" }, { id: "p1", tabs: [note("x", "d:9")], active: "x" }], focused: "p0", dirty: { w: true } });
    const end = trackCapture("w");
    const moving = t.sendTabs(["w"], "doc-1");
    await later();
    expect(cmds()).not.toContain("transfer_put");
    // The capture ends: the tab is a note tab here, and its draft is gone.
    ws().updateTab("w", { kind: "note", ref: "d:9", mode: "live", title: "Plan" });
    ws().setDirty("w", false);
    end();
    expect((await moving).ok).toBe(true);
    const move = sent();
    expect(move.tabs.map((x) => [x.id, x.kind])).toEqual([["w", "note"], ["x", "note"]]); // the twin joined
    expect(move.sessions).toEqual([]);
    expect(t.isMoving("x")).toBe(false);
    expect(ws().panes.flatMap((p) => p.tabs.map((x) => x.id))).toEqual(["b"]);
  });
});
