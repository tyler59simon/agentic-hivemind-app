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
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args?: unknown, options?: { headers?: Record<string, string> }) => {
    fake.calls.push({ cmd, args, headers: options?.headers });
    if (cmd === "window_boot") return fake.boot;
    if (cmd === "windows_list") return [{ label: "main", title: "Hivemind", main: true, focused: false }, { label: "doc-1", title: "Plan - Hivemind", main: false, focused: true }];
    if (cmd === "transfer_take") return fake.taken;
    if (cmd === "transfer_put") {
      fake.taken = args as Uint8Array;
      if (fake.mainConfirms) queueMicrotask(() => fake.listeners.filter((l) => l.event === "transfer-done").forEach((l) => void l.handler({ payload: { id: "tx-9", ok: true } })));
      return "tx-9";
    }
    return null;
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, handler: (e: { payload: unknown }) => unknown, options?: { target?: { label?: string } }) => {
    const entry = { event, handler, target: options?.target };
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
const { connectedStore } = await import("../documents/store");
const { useConnection } = await import("../lib/connection");
const { useOtherWindows } = await import("../lib/windows");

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
  Object.assign(fake, { calls: [], listeners: [], boot: { label: "doc-1", linked, pending: [] }, taken: null, titles: [], destroyed: 0, closing: null, sent: [], mainConfirms: true });
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
  useOtherWindows.setState({ docs: {} });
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

  it("closing with unsaved edits asks first, and sends back only the tabs without edits", async () => {
    await mount();
    await act(async () => { useWorkspace.getState().insertTabs([{ id: "a", kind: "note", ref: "d:1", title: "Plan" }, page("b", "B.md")]); useWorkspace.getState().setDirty("a", true); });
    await act(async () => { await fake.closing!({ preventDefault: vi.fn() }); });
    expect(document.body.textContent).toContain("Close with unsaved changes?");
    expect(fake.calls.map((c) => c.cmd)).not.toContain("transfer_put");
    expect(fake.destroyed).toBe(0);
    await act(async () => { button("Close").click(); });
    await settle();
    const put = fake.calls.find((c) => c.cmd === "transfer_put")!;
    expect(put.headers).toEqual({ to: "main" });
    const { unpack } = await import("../lib/transfer");
    expect(unpack<{ tabs: { id: string }[] }>(put.args as Uint8Array).tabs.map((t) => t.id)).toEqual(["b"]);
    expect(fake.destroyed).toBeGreaterThan(0);
  });

  it("keeps the window when the user says no", async () => {
    await mount();
    await act(async () => { useWorkspace.getState().insertTabs([{ id: "a", kind: "note", ref: "d:1", title: "Plan" }]); useWorkspace.getState().setDirty("a", true); });
    await act(async () => { await fake.closing!({ preventDefault: vi.fn() }); });
    await act(async () => { button("Cancel").click(); });
    await settle();
    expect(fake.destroyed).toBe(0);
    expect(useWorkspace.getState().panes[0].tabs).toHaveLength(1);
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
});
