// @vitest-environment jsdom
// Tray Quit with a never-saved text file open (Codex review of 52051c8, D1).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const handlers = new Map<string, (e?: unknown) => unknown>();
const invoked: string[] = [];
let pdfRunning: { domain: string; scope: string } | null = null;
// Pop-outs (DOCOS-1G): the windows `windows_list` names, and what each answers to a question from the main window. A window
// the table has no answer for stays silent.
const NO_ANSWER = Symbol("no answer");
let popouts: { label: string; title: string }[] = [];
let answers: Record<string, Record<string, unknown>> = {};
const asked: string[] = [];
// Runs when the main window asks a pop-out, before it answers (a tab folding in from the pop-out lands here).
let onAsk: ((label: string, event: string) => void) | null = null;
let closeHandler: ((e: { preventDefault: () => void }) => Promise<void>) | null = null;
const destroyed = vi.fn();
// A draft write the test holds open: quitting must wait for it.
const drafts: { gate: Promise<void> | null } = { gate: null };
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: (e?: unknown) => unknown) => { handlers.set(name, handler); return () => {}; }),
  emitTo: vi.fn(async (label: string, event: string, body: { request: string }) => {
    asked.push(`${label}:${event}`);
    onAsk?.(label, event);
    const reply = answers[label]?.[event] ?? NO_ANSWER;
    if (reply !== NO_ANSWER) await handlers.get("window-reply")?.({ payload: { request: body.request, from: label, reply } });
  }),
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ onCloseRequested: async (h: typeof closeHandler) => { closeHandler = h; return () => {}; }, destroy: destroyed, hide: async () => {} }) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
// The graph view draws with WebGL, which jsdom lacks; quitting never shows it.
vi.mock("./features/graph/GraphCanvas", () => ({ GraphCanvas: () => null }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    invoked.push(cmd);
    if (cmd === "pdf_agent_running") return pdfRunning;
    if (cmd === "draft_put") { await drafts.gate; return null; }
    if (cmd === "windows_list") return [{ label: "main", title: "Hivemind", main: true, focused: true }, ...popouts.map((p) => ({ ...p, main: false, focused: false }))];
    return cmd === "term_list" || cmd === "agent_sessions" ? [] : null;
  }),
}));

const { useCloseGuard, useQuitRequest } = await import("./App");
const { useWorkspace } = await import("./workspace/store");
const sessions = await import("./features/editor/noteSessions");
const { usePdfStore, pdfKey } = await import("./features/pdf/store");

function Host() {
  return <>{useQuitRequest()}</>;
}
function CloseHost() {
  return <>{useCloseGuard()}</>;
}
const idle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const clean = () => useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });

describe("tray Quit", () => {
  it("asks before quitting when a new text file holds text that was never saved", async () => {
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
    useWorkspace.getState().openTab({ kind: "new-file" });
    const tab = useWorkspace.getState().panes[0].tabs[0];
    useWorkspace.getState().setDirty(tab.id, true);
    const el = document.createElement("div");
    document.body.append(el);
    const root = createRoot(el);
    await act(async () => { root.render(<Host />); });
    await act(async () => { await handlers.get("quit-requested")!(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(invoked).not.toContain("app_quit");
    expect(document.body.textContent).toContain("Quit with an unsaved new text file?");
    const quit = [...document.querySelectorAll("button")].find((b) => b.textContent === "Quit")!;
    await act(async () => { quit.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(invoked).toContain("app_quit");
    await act(async () => root.unmount());
    el.remove();
  });

  it("asks before quitting when a Word (.docx) file has unsaved edits", async () => {
    invoked.length = 0;
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
    useWorkspace.getState().openTab({ kind: "file", file: { notebook: "nb-1", path: "Contract.docx" } });
    const tab = useWorkspace.getState().panes[0].tabs[0];
    useWorkspace.getState().setDirty(tab.id, true);
    const el = document.createElement("div");
    document.body.append(el);
    const root = createRoot(el);
    await act(async () => { root.render(<Host />); });
    await act(async () => { await handlers.get("quit-requested")!(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(invoked).not.toContain("app_quit");
    expect(document.body.textContent).toContain("Unsaved Word (.docx) edits");
    const quit = [...document.querySelectorAll("button")].find((b) => b.textContent === "Quit")!;
    await act(async () => { quit.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(invoked).toContain("app_quit");
    await act(async () => root.unmount());
    el.remove();
  });

  // PDF1-H1: a PDF document build Rust runs (here one this window never heard of, as after a reload) is named before it stops.
  it("names a running PDF document build before quitting", async () => {
    invoked.length = 0;
    pdfRunning = { domain: "demo", scope: "hm-brief" };
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
    const el = document.createElement("div");
    document.body.append(el);
    const root = createRoot(el);
    await act(async () => { root.render(<Host />); });
    await act(async () => { await handlers.get("quit-requested")!(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(invoked).not.toContain("app_quit");
    expect([...document.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["PDF document build: hm-brief"]);
    pdfRunning = null;
    await act(async () => root.unmount());
    el.remove();
  });

  describe("with pop-out windows", () => {
    const probe = (over: object = {}) => ({ untitled: false, binary: false, dirty: false, tabs: [], ...over });
    const mount = async (ui: React.ReactElement) => {
      const el = document.createElement("div");
      document.body.append(el);
      const root = createRoot(el);
      await act(async () => { root.render(ui); });
      return async () => { await act(async () => root.unmount()); el.remove(); };
    };
    const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === name)!;

    beforeEach(() => { invoked.length = 0; asked.length = 0; destroyed.mockClear(); clean(); popouts = []; answers = {}; onAsk = null; localStorage.clear(); });
    afterEach(() => { vi.useRealTimers(); });

    it("asks when a pop-out holds unsaved Word edits, writes its drafts and quits", async () => {
      popouts = [{ label: "doc-1", title: "Contract - Hivemind" }];
      answers = { "doc-1": { "window-quit-probe": probe({ binary: true, dirty: true }), "window-flush": [] } };
      const stop = await mount(<Host />);
      await act(async () => { await handlers.get("quit-requested")!(); });
      await idle();
      expect(invoked).not.toContain("app_quit");
      expect(document.body.textContent).toContain("Unsaved Word (.docx) edits");
      await act(async () => { button("Quit").click(); });
      await idle();
      expect(asked).toContain("doc-1:window-flush");
      expect(invoked).toContain("app_quit");
      await stop();
    });

    it("quits at once when the pop-outs hold nothing unsaved, and keeps their reopenable tabs in the saved layout", async () => {
      popouts = [{ label: "doc-1", title: "Plan - Hivemind" }];
      const saved = [{ id: "tab-doc-1-a", kind: "file", file: { notebook: "nb", path: "Plan.md" }, mode: "live" }];
      answers = { "doc-1": { "window-quit-probe": probe({ tabs: saved }), "window-flush": [] } };
      useWorkspace.getState().openNote("d:1");
      const stop = await mount(<Host />);
      await act(async () => { await handlers.get("quit-requested")!(); });
      await idle();
      expect(invoked).toContain("app_quit");
      // Behind the tabs main already had, and not shown.
      const pane = useWorkspace.getState().panes[0];
      expect(pane.tabs.map((t) => t.id)).toContain("tab-doc-1-a");
      expect(pane.tabs[0].ref).toBe("d:1");
      expect(pane.active).toBe(pane.tabs[0].id);
      expect(JSON.parse(localStorage.getItem("hivemind.workspace")!).state.panes[0].tabs.map((t: { id: string }) => t.id)).toContain("tab-doc-1-a");
      await stop();
    });

    it("names a pop-out that does not answer, and still quits when the user says so", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      popouts = [{ label: "doc-1", title: "Plan - Hivemind" }];
      const stop = await mount(<Host />);
      await act(async () => { void handlers.get("quit-requested")!(); await vi.advanceTimersByTimeAsync(2500); });
      await act(async () => { await vi.advanceTimersByTimeAsync(10); });
      expect(invoked).not.toContain("app_quit");
      expect(document.body.textContent).toContain("Quit without checking every window?");
      expect(document.body.textContent).toContain("Hivemind could not reach Plan - Hivemind");
      await act(async () => { button("Quit").click(); await vi.advanceTimersByTimeAsync(10); });
      await act(async () => { await vi.advanceTimersByTimeAsync(7000); });
      expect(invoked).toContain("app_quit");
      await stop();
    });

    it("closing the main window asks about a pop-out's unsaved edits too", async () => {
      popouts = [{ label: "doc-1", title: "Contract - Hivemind" }];
      answers = { "doc-1": { "window-quit-probe": probe({ untitled: true, dirty: true }) } };
      const stop = await mount(<CloseHost />);
      const event = { preventDefault: vi.fn() };
      await act(async () => { await closeHandler!(event); });
      expect(event.preventDefault).toHaveBeenCalled();
      expect(document.body.textContent).toContain("Quit with unsaved changes?");
      expect(document.body.textContent).toContain("A new text file that was never saved is lost.");
      await stop();
    });

    // C01: a dirty Word tab folds from the pop-out into the main window while the main window asks. The pop-out answers once the
    // tab is gone and the main window has it, so the main window must read its own tabs after the answers.
    const foldIn = () => {
      onAsk = (label, event) => {
        if (label !== "doc-1" || event !== "window-quit-probe") return;
        useWorkspace.getState().openTab({ kind: "file", file: { notebook: "nb-1", path: "Contract.docx" } });
        const tab = useWorkspace.getState().panes[0].tabs[0];
        useWorkspace.getState().setDirty(tab.id, true);
      };
      popouts = [{ label: "doc-1", title: "Contract - Hivemind" }];
      answers = { "doc-1": { "window-quit-probe": probe(), "window-flush": [] } };
    };

    it("tray Quit warns about a dirty Word file that folded in from a pop-out while it asked", async () => {
      foldIn();
      const stop = await mount(<Host />);
      await act(async () => { await handlers.get("quit-requested")!(); });
      await idle();
      expect(invoked).not.toContain("app_quit");
      expect(document.body.textContent).toContain("Unsaved Word (.docx) edits");
      await stop();
    });

    it("closing the main window warns about a dirty Word file that folded in from a pop-out while it asked", async () => {
      foldIn();
      const stop = await mount(<CloseHost />);
      const event = { preventDefault: vi.fn() };
      await act(async () => { await closeHandler!(event); });
      await idle();
      expect(event.preventDefault).toHaveBeenCalled();
      expect(document.body.textContent).toContain("Unsaved Word (.docx) edits");
      expect(destroyed).not.toHaveBeenCalled();
      await stop();
    });

    it("closing the main window with clean pop-outs writes their drafts and then closes", async () => {
      popouts = [{ label: "doc-1", title: "Plan - Hivemind" }];
      answers = { "doc-1": { "window-quit-probe": probe(), "window-flush": [] } };
      const stop = await mount(<CloseHost />);
      const event = { preventDefault: vi.fn() };
      await act(async () => { await closeHandler!(event); });
      await idle();
      expect(asked).toContain("doc-1:window-flush");
      expect(destroyed).toHaveBeenCalled();
      await stop();
    });

    it("closing the main window with no pop-out behaves as it did", async () => {
      const stop = await mount(<CloseHost />);
      const event = { preventDefault: vi.fn() };
      await act(async () => { await closeHandler!(event); });
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(asked).toEqual([]);
      await stop();
    });
  });
});

// A Memory note edited less than a second before a quit is still in its draft debounce (DOCOS-1G review, A02).
describe("a note edited a moment ago", () => {
  const fields = (title: string) => ({ title, body: "", type: "knowledge" as const, tags: [], context: "", review_by: "", files: [] });
  const edit = () => {
    const stop = sessions.acquire("store", "d:1");
    const key = sessions.sessionKey("store", "d:1");
    sessions.patchSession(key, { st: { base: fields("Old"), rev: "r1", mine: fields("Old"), version: 1 } });
    sessions.editSession(key, { title: "New" });
    return stop;
  };
  const hold = () => { let open!: () => void; drafts.gate = new Promise<void>((r) => { open = r; }); return () => { drafts.gate = null; open(); }; };
  const mount = async (ui: React.ReactElement) => {
    const el = document.createElement("div");
    document.body.append(el);
    const root = createRoot(el);
    await act(async () => { root.render(ui); });
    return async () => { await act(async () => root.unmount()); el.remove(); };
  };
  beforeEach(() => { invoked.length = 0; destroyed.mockClear(); clean(); popouts = []; answers = {}; });

  it("tray Quit does not exit before the note's draft is written", async () => {
    const stopEdit = edit();
    const release = hold();
    const stop = await mount(<Host />);
    await act(async () => { await handlers.get("quit-requested")!(); });
    await idle();
    await idle();
    expect(invoked).toContain("draft_put"); // the flush wrote it now, not after the debounce
    expect(invoked).not.toContain("app_quit");
    await act(async () => { release(); });
    await idle();
    expect(invoked).toContain("app_quit");
    await stop();
    stopEdit();
  });

  /** A PDF tab with unsaved changes, as the store and the workspace hold it (it has a stamp, so its draft can be written). */
  const dirtyPdf = () => {
    const ref = { notebook: "nb-1", path: "Contract.pdf" };
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
    useWorkspace.getState().openTab({ kind: "file", file: ref });
    useWorkspace.getState().setDirty(useWorkspace.getState().panes[0].tabs[0].id, true);
    const session = { status: "dirty", rev: 1, stamp: { sha256: "s", size: 1, mtimeMs: 1 }, mergedSources: [], savedMarkups: [], edits: { pages: [], annotations: [], formValues: {} } };
    usePdfStore.setState({ refs: { [pdfKey(ref)]: ref }, sessions: { [pdfKey(ref)]: session as never }, goto: {} });
    return () => usePdfStore.setState({ refs: {}, sessions: {}, goto: {} });
  };

  it("tray Quit with only an unsaved PDF keeps its draft, waits for the write, and does not say it will be lost", async () => {
    const forget = dirtyPdf();
    const release = hold();
    const stop = await mount(<Host />);
    await act(async () => { await handlers.get("quit-requested")!(); });
    await idle();
    await idle();
    expect(document.body.textContent).not.toContain("will be lost");
    expect(invoked).toContain("draft_put");
    expect(invoked).not.toContain("draft_delete");
    expect(invoked).not.toContain("app_quit");
    await act(async () => { release(); });
    await idle();
    expect(invoked).toContain("app_quit");
    expect(invoked).not.toContain("draft_delete");
    await stop();
    forget();
  });

  it("closing the window with an unsaved PDF keeps its draft and does not say it will be lost", async () => {
    const forget = dirtyPdf();
    const release = hold();
    const stop = await mount(<CloseHost />);
    await act(async () => { await closeHandler!({ preventDefault: vi.fn() }); });
    await idle();
    expect(document.body.textContent).toContain("Quit with unsaved changes?");
    expect(document.body.textContent).not.toContain("will be lost");
    await act(async () => { [...document.querySelectorAll("button")].find((b) => b.textContent === "Quit")!.click(); });
    await idle();
    await idle();
    expect(invoked).toContain("draft_put");
    expect(destroyed).not.toHaveBeenCalled();
    await act(async () => { release(); });
    await idle();
    expect(destroyed).toHaveBeenCalled();
    expect(invoked).not.toContain("draft_delete");
    await stop();
    forget();
  });

  it("closing the window does not destroy it before the note's draft is written", async () => {
    const stopEdit = edit();
    const release = hold();
    const stop = await mount(<CloseHost />);
    const event = { preventDefault: vi.fn() };
    await act(async () => { await closeHandler!(event); });
    await idle();
    expect(event.preventDefault).toHaveBeenCalled();
    expect(destroyed).not.toHaveBeenCalled();
    await act(async () => { release(); });
    await idle();
    expect(destroyed).toHaveBeenCalled();
    await stop();
    stopEdit();
  });
});
