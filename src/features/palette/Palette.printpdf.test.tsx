// @vitest-environment jsdom
// PDF-3 Stage E: the palette lists Print PDF for the PDF tab on screen and asks that tab to print. Ctrl+P stays the palette's own key.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("sigma", () => ({ default: class {} }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => (cmd === "lm" ? { exit_code: 0, error: null, result: { domains: [], notes: [] } } : cmd === "notebooks_list" ? [] : null)),
}));

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { Palette } = await import("./Palette");
const { useApp } = await import("../../store");
const { useWorkspace } = await import("../../workspace/store");
const { usePdfPrintIntent } = await import("../pdf/printState");

let root: Root | null = null;
const labels = () => [...document.querySelectorAll(".palette li button")].map((b) => b.querySelector("span")!.textContent!);
async function open() {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Palette onSettings={() => {}} onReconnect={() => {}} /></QueryClientProvider>));
  await act(async () => useApp.getState().setPalette("commands"));
  const input = document.querySelector<HTMLInputElement>(".palette input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Print PDF");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
}
const tabs = (path: string, mode: string) => useWorkspace.setState({ panes: [{ id: "p0", tabs: [{ id: "tab-1", kind: "file", file: { notebook: "nb-1", path }, mode }], active: "tab-1" }] } as never);

beforeEach(() => {
  usePdfPrintIntent.setState({ tabId: null });
  useApp.setState({ route: { page: "notes" } });
});
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; useApp.getState().setPalette(null); });

describe("Print PDF in the palette", () => {
  it("is listed for a PDF tab and asks that tab to print", async () => {
    tabs("a.pdf", "preview");
    await open();
    expect(labels()).toEqual(["Print PDF…"]);
    await act(async () => { document.querySelector<HTMLButtonElement>(".palette li button")!.click(); });
    expect(usePdfPrintIntent.getState().tabId).toBe("tab-1");
    expect(document.querySelector(".palette")).toBeNull();
  });

  it("is not listed for a note, for a PDF in History or hex view, or away from the Notes page", async () => {
    tabs("a.md", "reading");
    await open();
    expect(labels()).not.toContain("Print PDF…");
    await act(async () => root?.unmount()); root = null;
    for (const mode of ["history", "hex"]) {
      tabs("a.pdf", mode);
      await open();
      expect(labels()).not.toContain("Print PDF…");
      await act(async () => root?.unmount()); root = null;
    }
    useApp.setState({ route: { page: "home" } });
    tabs("a.pdf", "preview");
    await open();
    expect(labels()).not.toContain("Print PDF…");
  });
});
