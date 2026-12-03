// @vitest-environment jsdom
// A pop-out window (DOCOS-1G): it waits for the main window's connection, takes the tabs sent to it, names itself after the open
// tab, answers the main window's quit questions, and folds its tabs back when it closes.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fake = vi.hoisted(() => ({
  calls: [] as { cmd: string; args?: unknown; headers?: Record<string, string> }[],
  listeners: [] as { event: string; target?: { label?: string }; handler: (e: { payload: unknown }) => unknown }[],
  boot: null as { label: string; linked: object | null; pending: string[] } | null,
  taken: null as Uint8Array | null,
  titles: [] as string[],
  destroyed: 0,
  closing: null as ((e: { preventDefault: () => void }) => unknown) | null,
  sent: [] as { label: string; event: string; payload: unknown }[],
  /** The main window confirms a move at once. */
  mainConfirms: true,
  /** What the main window answers: false refuses the move. */
  mainOk: true,
  /** Calls and listeners in the order they happened. */
  order: [] as string[],
  /** Runs inside window_boot, before it answers (a move put while Rust takes its snapshot). */
  onBoot: null as null | (() => unknown),
  /** A draft write the test holds open, and one that fails. */
  gate: null as Promise<void> | null,
  failDraft: false,
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args?: unknown, options?: { headers?: Record<string, string> }) => {
    fake.calls.push({ cmd, args, headers: options?.headers });
    fake.order.push(`invoke:${cmd}`);
    if (cmd === "draft_put") { await fake.gate; if (fake.failDraft) throw new Error("The disk is full"); return null; }
    if (cmd === "window_boot") { await fake.onBoot?.(); return fake.boot; }
    if (cmd === "windows_list") return [{ label: "main", title: "Hivemind", main: true, focused: false }, { label: "doc-1", title: "Plan - Hivemind", main: false, focused: true }];
    if (cmd === "transfer_take") return fake.taken;
    if (cmd === "transfer_put") {
      fake.taken = args as Uint8Array;
      if (fake.mainConfirms) queueMicrotask(() => fake.listeners.filter((l) => l.event === "transfer-done").forEach((l) => void l.handler({ payload: { id: "tx-9", ok: fake.mainOk, error: fake.mainOk ? undefined : "Main refused" } })));
      return "tx-9";
    }
    return null;
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, handler: (e: { payload: unknown }) => unknown, options?: { target?: { label?: string } }) => {
    const entry = { event, handler, target: options?.target };
    fake.order.push(`listen:${event}`);
    fake.listeners.push(entry);
    return () => { fake.listeners.splice(fake.listeners.indexOf(entry), 1); };
  }),
  emitTo: vi.fn(async (label: string, event: string, payload: unknown) => { fake.sent.push({ label, event, payload }); }),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    setTitle: async (t: string) => { fake.titles.push(t); },
    destroy: async () => { fake.destroyed++; },
    onCloseRequested: async (h: (e: { preventDefault: () => void }) => unknown) => { fake.closing = h; return () => {}; },
  }),
}));
vi.mock("../features/editor/NoteTab", () => ({ NoteTab: () => <p>a note</p> }));
vi.mock("../features/editor/NewNote", () => ({ NewNote: () => null }));
vi.mock("../features/notes/FileTab", () => ({ FileTab: ({ tab }: { tab: { file: { path: string } } }) => <p>page {tab.file.path}</p>, saveFileTab: vi.fn() }));
vi.mock("../features/notes/NewFileTab", () => ({ NewFileTab: () => null }));
vi.mock("../features/pdf/PdfDialog", () => ({ PdfDialogHost: () => null }));
vi.mock("../features/notes/printPage", () => ({ PrintHost: () => null }));
Element.prototype.scrollIntoView = () => {};

const linked = { version: { api: 3, python: "3", commands: ["doc"] }, root: "C:/store", generation: 4 };
const { default: PopoutApp } = await import("./PopoutApp");
const { useWorkspace } = await import("../workspace/store");
const { pack } = await import("../lib/transfer");
const { bridgeGeneration } = await import("../lib/lm");
const { connectedStore, keyOf, useDocuments } = await import("../documents/store");
const { setUntitledText } = await import("../features/notes/untitled");
const { useDocxStore, docxKey } = await import("../features/docx/store");
/** An open Word tab: its session is loaded and has no edits, because a Word document is only shown. */
const openWord = (path: string) => {
  const ref = { notebook: "nb", path };
  const session = { status: "clean", stamp: { sha256: "s", size: 1, mtimeMs: 1 }, readOnly: null, version: 1, error: null } as never;
  useDocxStore.setState({ sessions: { [docxKey(ref)]: session }, refs: { [docxKey(ref)]: ref } });
};
const { useConnection } = await import("../lib/connection");
const { useOtherWindows } = await import("../lib/windows");
const sessions = await import("../features/editor/noteSessions");
const { useMoving } = await import("../lib/transfer");
const { useToasts } = await import("../ui/toast");

const page = (id: string, path: string) => ({ id, kind: "file" as const, file: { notebook: "nb", path }, mode: "live" as const });
let root: Root | null = null;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const mount = async () => {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><PopoutApp /></QueryClientProvider>));
  await settle();
};
const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === name)!;

beforeEach(() => {
  (window as unknown as { __TAURI_INTERNALS__: object }).__TAURI_INTERNALS__ = {};
  window.location.hash = "#window=doc-1";
  Object.assign(fake, { calls: [], listeners: [], boot: { label: "doc-1", linked, pending: [] }, taken: null, titles: [], destroyed: 0, closing: null, sent: [], mainConfirms: true, mainOk: true, order: [], onBoot: null, gate: null, failDraft: false });
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
  useOtherWindows.setState({ docs: {} });
  useToasts.setState({ items: [] });
  useMoving.setState({ ids: {} });
  useDocxStore.setState({ sessions: {}, refs: {} });
});
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; window.location.hash = ""; });

describe("a pop-out window", () => {
  it("waits for the connection of the main window, then shows its workspace, and never connects itself", async () => {
    fake.boot = { label: "doc-1", linked: null, pending: [] };
    await mount();
    expect(document.body.textContent).toContain("Waiting for Hivemind");
    expect(document.querySelector(".workspace")).toBeNull();
    const heard = fake.listeners.find((l) => l.event === "bridge-connected")!;
    await act(async () => { await heard.handler({ payload: linked }); });
    expect(document.querySelector(".workspace")).not.toBeNull();
    expect(connectedStore()).toBe("C:/store");
    expect(bridgeGeneration()).toBe(4);
    expect(useConnection.getState().commands).toEqual(["doc"]);
    expect(fake.calls.map((c) => c.cmd)).not.toContain("connect");
  });

  it("hosts the template picker and the questions a template asks, so Insert template works there", async () => {
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [page("tab-1", "Plan.md")], active: "tab-1" }], focused: "p0" });
    await mount();
    const { useInsertIntent } = await import("../features/notes/insertTemplate");
    const { askPrompt } = await import("../features/notes/templatePrompts");
    await act(async () => useInsertIntent.getState().open("tab-1"));
    expect(document.querySelector("[role=dialog][aria-label='Insert template']")).not.toBeNull();
    await act(async () => useInsertIntent.getState().close());
    let reply: Promise<string | null> | undefined;
    await act(async () => { reply = askPrompt({ kind: "prompt", question: "Topic", initial: "", multiline: false }); });
    expect(document.querySelector("[role=dialog][aria-label='Topic']")).not.toBeNull();
    await act(async () => { [...document.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!.click(); });
    expect(await reply).toBeNull();
  });

  it("takes the moves that were waiting for it, confirms them, and shows the page", async () => {
    fake.boot = { label: "doc-1", linked, pending: ["tx-3"] };
    fake.taken = pack({ kind: "tabs", tabs: [page("tab-1", "Plan.md")] });
    await mount();
    expect(document.body.textContent).toContain("page Plan.md");
    expect(fake.calls.find((c) => c.cmd === "transfer_take")!.args).toEqual({ id: "tx-3" });
    expect(fake.calls.find((c) => c.cmd === "transfer_done")!.args).toEqual({ id: "tx-3", ok: true, error: null });
    // It listens as this window.
    expect(fake.listeners.find((l) => l.event === "tab-transfer")!.target).toEqual({ kind: "WebviewWindow", label: "doc-1" });
  });

  it("is named after the open tab, and a dot says it has unsaved edits", async () => {
    await mount();
    await act(async () => { useWorkspace.getState().insertTabs([{ id: "a", kind: "note", ref: "d:1", title: "Plan" }]); });
    await settle();
    expect(fake.titles[fake.titles.length - 1]).toBe("Plan - Hivemind");
    await act(async () => { useWorkspace.getState().setDirty("a", true); });
    await settle();
    expect(fake.titles[fake.titles.length - 1]).toBe("● Plan (unsaved) - Hivemind");
  });

  it("has no context rail, and + starts a new note", async () => {
    await mount();
    await act(async () => { useWorkspace.getState().insertTabs([page("a", "Plan.md")]); });
    const labels = [...document.querySelectorAll(".note-tabs button")].map((b) => b.getAttribute("aria-label"));
    expect(labels).toEqual(["New note", "Split"]);
  });

  it("answers the main window's quit question with its state, and the tabs that would reopen", async () => {
    await mount();
    await act(async () => { useWorkspace.getState().insertTabs([page("a", "Plan.md"), { id: "u", kind: "new-file" }]); useWorkspace.getState().setDirty("u", true); });
    const probe = fake.listeners.find((l) => l.event === "window-quit-probe")!;
    expect(probe.target).toEqual({ kind: "WebviewWindow", label: "doc-1" });
    await act(async () => { await probe.handler({ payload: { request: "r1", from: "main" } }); });
    const reply = fake.sent.find((s) => s.event === "window-reply")!;
    expect(reply.label).toBe("main");
    expect(reply.payload).toMatchObject({ request: "r1", from: "doc-1", reply: { untitled: true, binary: false, dirty: true } });
    expect((reply.payload as { reply: { tabs: { id: string }[] } }).reply.tabs.map((t) => t.id)).toEqual(["a"]);
  });

  // C01: a tab folding into the main window is still here until the main window has it, so the answer waits for the move.
  it("answers the quit question only once a move under way has settled, and then without the tab that left", async () => {
    await mount();
    await act(async () => { useWorkspace.getState().insertTabs([page("a", "Contract.pdf")]); useWorkspace.getState().setDirty("a", true); });
    useMoving.getState().set(["a"], true);
    const probe = fake.listeners.find((l) => l.event === "window-quit-probe")!;
    await act(async () => { void probe.handler({ payload: { request: "r1", from: "main" } }); });
    await settle();
    expect(fake.sent.filter((x) => x.event === "window-reply")).toEqual([]);
    await act(async () => { useWorkspace.getState().takeTab("a"); useMoving.getState().set(["a"], false); });
    await settle();
    expect(fake.sent.find((x) => x.event === "window-reply")!.payload).toMatchObject({ request: "r1", reply: { binary: false, dirty: false } });
  });

  it("closing folds its clean tabs back into the main window, then closes", async () => {
    await mount();
    await act(async () => { useWorkspace.getState().insertTabs([page("a", "Plan.md"), page("b", "B.md")]); });
    const event = { preventDefault: vi.fn() };
    await act(async () => { await fake.closing!(event); });
    await settle();
    expect(event.preventDefault).toHaveBeenCalled();
    expect(fake.calls.find((c) => c.cmd === "transfer_put")!.headers).toEqual({ to: "main" });
    expect(fake.destroyed).toBeGreaterThan(0);
  });

  // Stage C: a PDF tab with unsaved edits folds back with its session, and nothing asks first; a Word tab has no edits to carry.
  it("closing folds a Word tab back with no session, and asks nothing", async () => {
    await mount();
    await act(async () => { useWorkspace.getState().insertTabs([page("a", "Letter.docx"), page("b", "B.md")]); openWord("Letter.docx"); });
    await act(async () => { await fake.closing!({ preventDefault: vi.fn() }); });
    await settle();
    expect(document.body.textContent).not.toContain("Close with unsaved changes?");
    const put = fake.calls.find((c) => c.cmd === "transfer_put")!;
    expect(put.headers).toEqual({ to: "main" });
    const { unpack } = await import("../lib/transfer");
    const move = unpack<{ tabs: { id: string }[]; sessions: unknown[]; dirty: string[] }>(put.args as Uint8Array);
    expect(move.tabs.map((t) => t.id)).toEqual(["a", "b"]);
    expect(move.dirty).toEqual([]);
    expect(move.sessions ?? []).toEqual([]);
    // The source let the session go once the main window had the tab.
    expect(useDocxStore.getState().sessions).toEqual({});
    expect(fake.destroyed).toBeGreaterThan(0);
  });

  // Stage B: the edits of a text page, a note and a new text file no longer stay behind.
  it("closing folds a text page with unsaved edits back into the main window, with its text, and asks nothing", async () => {
    await mount();
    const ref = { notebook: "nb", path: "Plan.md" };
    const key = keyOf(ref);
    const base = { text: "on disk", stamp: { sha256: "s", size: 7, mtimeMs: 1 }, format: { encoding: "UTF-8", bom: false, eol: "lf" as const }, readOnly: null, binary: false };
    await act(async () => {
      useWorkspace.getState().insertTabs([page("a", "Plan.md"), { id: "u", kind: "new-file", title: "Notes" }]);
      useDocuments.setState({ docs: { [key]: { status: "dirty", base, text: "typed in the pop-out", version: 1 } }, refs: { [key]: ref } });
      useWorkspace.getState().setDirty("u", true);
      setUntitledText("u", "never saved");
    });
    await settle();
    expect(useWorkspace.getState().dirty.a).toBe(true);
    await act(async () => { await fake.closing!({ preventDefault: vi.fn() }); });
    await settle();
    expect(document.body.textContent).not.toContain("Close with unsaved changes?");
    const put = fake.calls.find((c) => c.cmd === "transfer_put")!;
    expect(put.headers).toEqual({ to: "main" });
    const { unpack } = await import("../lib/transfer");
    const move = unpack<{ tabs: { id: string }[]; sessions: { kind: string; text?: string; draft?: { mine: string } }[] }>(put.args as Uint8Array);
    expect(move.tabs.map((t) => t.id)).toEqual(["a", "u"]);
    expect(move.sessions.map((x) => [x.kind, x.draft?.mine ?? x.text])).toEqual([["file", "typed in the pop-out"], ["untitled", "never saved"]]);
    expect(useDocuments.getState().docs[key]).toBeUndefined();
    expect(fake.destroyed).toBeGreaterThan(0);
  });

  it("closes itself when its last tab leaves, but not before any arrived", async () => {
    await mount();
    expect(fake.destroyed).toBe(0);
    await act(async () => { useWorkspace.getState().insertTabs([page("a", "Plan.md")]); });
    expect(fake.destroyed).toBe(0);
    await act(async () => { useWorkspace.getState().takeTab("a"); });
    await settle();
    expect(fake.destroyed).toBeGreaterThan(0);
  });

  // A08: a move put while Rust takes its snapshot is heard by the listener, which is in place before the boot asks.
  it("listens for moves before it asks what is waiting, and takes a move named by both once", async () => {
    fake.boot = { label: "doc-1", linked, pending: ["tx-30"] };
    fake.taken = pack({ kind: "tabs", tabs: [page("tab-1", "Plan.md")] });
    fake.onBoot = async () => { await fake.listeners.find((l) => l.event === "tab-transfer")!.handler({ payload: { id: "tx-30" } }); };
    await mount();
    expect(fake.order.indexOf("listen:tab-transfer")).toBeGreaterThanOrEqual(0);
    expect(fake.order.indexOf("listen:tab-transfer")).toBeLessThan(fake.order.indexOf("invoke:window_boot"));
    expect(fake.order.indexOf("listen:focus-tab")).toBeLessThan(fake.order.indexOf("invoke:window_boot"));
    expect(fake.calls.filter((c) => c.cmd === "transfer_take")).toHaveLength(1);
    expect(document.body.textContent).toContain("page Plan.md");
  });

  // A01
  it("stays open and says why when the main window does not take the tabs", async () => {
    await mount();
    await act(async () => { useWorkspace.getState().insertTabs([page("a", "Plan.md")]); });
    fake.mainOk = false;
    await act(async () => { await fake.closing!({ preventDefault: vi.fn() }); });
    await settle();
    expect(fake.destroyed).toBe(0);
    expect(useWorkspace.getState().panes[0].tabs.map((t) => t.id)).toEqual(["a"]);
    expect(useToasts.getState().items.map((t) => t.text)).toEqual(["Main refused"]);
    // The window can be closed again, and goes once the main window takes the tab.
    fake.mainOk = true;
    await act(async () => { await fake.closing!({ preventDefault: vi.fn() }); });
    await settle();
    expect(fake.calls.filter((c) => c.cmd === "transfer_put")).toHaveLength(2);
    expect(fake.destroyed).toBeGreaterThan(0);
  });

  it("waits for a move under way before it folds", async () => {
    await mount();
    await act(async () => { useWorkspace.getState().insertTabs([page("a", "Plan.md"), page("b", "B.md")]); });
    useMoving.getState().set(["a"], true);
    await act(async () => { await fake.closing!({ preventDefault: vi.fn() }); });
    await settle();
    expect(fake.calls.map((c) => c.cmd)).not.toContain("transfer_put");
    await act(async () => { useMoving.getState().set(["a"], false); });
    await settle();
    expect(fake.calls.find((c) => c.cmd === "transfer_put")).toBeDefined();
    expect(fake.destroyed).toBeGreaterThan(0);
  });

  it("sends two Word tabs of one file back together, with no session", async () => {
    await mount();
    await act(async () => { useWorkspace.getState().insertTabs([page("n1", "Letter.docx"), page("n2", "Letter.docx"), page("b", "B.md"), { id: "w", kind: "new-note" }]); openWord("Letter.docx"); });
    await act(async () => { await fake.closing!({ preventDefault: vi.fn() }); });
    await settle();
    const { unpack } = await import("../lib/transfer");
    const put = fake.calls.find((c) => c.cmd === "transfer_put")!;
    const move = unpack<{ tabs: { id: string }[]; sessions: { kind: string }[] }>(put.args as Uint8Array);
    expect(move.tabs.map((t) => t.id)).toEqual(["n1", "n2", "b", "w"]);
    expect(move.sessions ?? []).toEqual([]);
    expect(fake.destroyed).toBeGreaterThan(0);
  });

  // A02, A03, A11, A14
  describe("with a draft still to be written", () => {
    const fields = (title: string) => ({ title, body: "", type: "knowledge" as const, tags: [], context: "", review_by: "", files: [] });
    const edit = () => {
      const stop = sessions.acquire("store", "d:1");
      const key = sessions.sessionKey("store", "d:1");
      sessions.patchSession(key, { st: { base: fields("Old"), rev: "r1", mine: fields("Old"), version: 1 } });
      sessions.editSession(key, { title: "New" });
      return stop;
    };
    const hold = () => { let open!: () => void; fake.gate = new Promise<void>((r) => { open = r; }); return () => { fake.gate = null; open(); }; };

    it("answers the main window flush request only once the draft is written", async () => {
      await mount();
      const stop = edit();
      const release = hold();
      const flush = fake.listeners.find((l) => l.event === "window-flush")!;
      await act(async () => { void flush.handler({ payload: { request: "r2", from: "main" } }); });
      await settle();
      expect(fake.calls.map((c) => c.cmd)).toContain("draft_put");
      expect(fake.sent.filter((s) => s.event === "window-reply")).toEqual([]);
      await act(async () => { release(); });
      await settle();
      expect(fake.sent.find((s) => s.event === "window-reply")!.payload).toMatchObject({ request: "r2", reply: [] });
      stop();
    });

    it("closing does not destroy the window before the draft is written", async () => {
      await mount();
      await act(async () => { useWorkspace.getState().insertTabs([page("a", "Plan.md")]); });
      const stop = edit();
      const release = hold();
      await act(async () => { await fake.closing!({ preventDefault: vi.fn() }); });
      await settle();
      expect(fake.destroyed).toBe(0);
      expect(fake.calls.map((c) => c.cmd)).not.toContain("transfer_put");
      await act(async () => { release(); });
      await settle();
      expect(fake.destroyed).toBeGreaterThan(0);
      stop();
    });

    it("an emptied window waits for the draft before it closes itself", async () => {
      await mount();
      await act(async () => { useWorkspace.getState().insertTabs([page("a", "Plan.md")]); });
      const stop = edit();
      const release = hold();
      await act(async () => { useWorkspace.getState().takeTab("a"); });
      await settle();
      expect(fake.destroyed).toBe(0);
      await act(async () => { release(); });
      await settle();
      expect(fake.destroyed).toBeGreaterThan(0);
      stop();
    });

    it("an emptied window stays open and says so when a draft cannot be kept", async () => {
      await mount();
      await act(async () => { useWorkspace.getState().insertTabs([page("a", "Plan.md")]); });
      const stop = edit();
      fake.failDraft = true;
      await act(async () => { useWorkspace.getState().takeTab("a"); });
      await settle();
      expect(fake.destroyed).toBe(0);
      expect(useToasts.getState().items[0].text).toContain("This window stays open");
      stop();
    });

    it("can be closed again after the user cancels the draft-loss question", async () => {
      await mount();
      await act(async () => { useWorkspace.getState().insertTabs([page("a", "Plan.md")]); });
      const stop = edit();
      fake.failDraft = true;
      await act(async () => { await fake.closing!({ preventDefault: vi.fn() }); });
      await settle();
      expect(document.body.textContent).toContain("Some unsaved edits cannot be kept");
      await act(async () => { button("Cancel").click(); });
      await settle();
      expect(fake.destroyed).toBe(0);
      // A second close asks again: the first one does not stay in progress.
      await act(async () => { await fake.closing!({ preventDefault: vi.fn() }); });
      await settle();
      expect(document.body.textContent).toContain("Some unsaved edits cannot be kept");
      // And once the disk works it goes.
      fake.failDraft = false;
      await act(async () => { button("Cancel").click(); });
      await act(async () => { await fake.closing!({ preventDefault: vi.fn() }); });
      await settle();
      expect(fake.destroyed).toBeGreaterThan(0);
      stop();
    });
  });
});
