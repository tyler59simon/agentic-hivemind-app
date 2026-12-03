// @vitest-environment jsdom
// PDF-2 Stage F: the command palette refreshes the PDF extract of the open Markdown note.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("sigma", () => ({ default: class {} }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => (cmd === "lm" ? { exit_code: 0, error: null, result: { domains: [], notes: [] } } : cmd === "notebooks_list" ? [] : null)),
}));
const refreshFromNote = vi.fn(async () => {});
vi.mock("../pdf/extractActions", () => ({ refreshFromNote }));

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { Palette } = await import("./Palette");
const { useApp } = await import("../../store");
const { useWorkspace } = await import("../../workspace/store");

let root: Root | null = null;
const LABEL = "Refresh PDF highlights in this note";
const labels = () => [...document.querySelectorAll(".palette li button")].map((b) => b.querySelector("span")!.textContent!);
async function open() {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Palette onSettings={() => {}} onReconnect={() => {}} /></QueryClientProvider>));
  await act(async () => useApp.getState().setPalette("commands"));
  for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
}

beforeEach(() => {
  refreshFromNote.mockClear();
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
});
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; useApp.getState().setPalette(null); });

describe("Refresh PDF highlights in this note", () => {
  it("is listed for an open Markdown note and refreshes that note", async () => {
    useWorkspace.getState().openTab({ kind: "file", file: { notebook: "nb-1", path: "papers/x highlights.md" }, mode: "live" });
    await open();
    expect(labels()).toContain(LABEL);
    const entry = [...document.querySelectorAll<HTMLButtonElement>(".palette li button")].find((b) => b.querySelector("span")!.textContent === LABEL)!;
    await act(async () => entry.click());
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(refreshFromNote).toHaveBeenCalledWith({ notebook: "nb-1", path: "papers/x highlights.md" });
    expect(useApp.getState().palette).toBeNull();
  });

  it("is not listed for a PDF, for a note outside a notebook, or with nothing open", async () => {
    useWorkspace.getState().openTab({ kind: "file", file: { notebook: "nb-1", path: "x.pdf" }, mode: "preview" });
    await open();
    expect(labels()).not.toContain(LABEL);
    await act(async () => root?.unmount());
    root = null;
    document.body.innerHTML = "";
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
    useWorkspace.getState().openTab({ kind: "file", file: { notebook: "@loose", path: "n.md" }, mode: "live" });
    await open();
    expect(labels()).not.toContain(LABEL);
  });
});
