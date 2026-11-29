// @vitest-environment jsdom
// PDF-1: the command palette opens Export PDF, and lists it only when Living Memory can print PDFs.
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
const { useConnection } = await import("../../lib/connection");
const { usePdfDialog } = await import("../pdf/PdfDialog");

let root: Root | null = null;
const labels = () => [...document.querySelectorAll(".palette li button")].map((b) => b.querySelector("span")!.textContent!);
async function open() {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Palette onSettings={() => {}} onReconnect={() => {}} /></QueryClientProvider>));
  await act(async () => useApp.getState().setPalette("commands"));
  for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
}

beforeEach(() => usePdfDialog.setState({ preset: null }));
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; useApp.getState().setPalette(null); });

describe("Export memory as PDF in the palette", () => {
  it("is not listed without the pdf capability", async () => {
    useConnection.setState({ capabilities: {} });
    await open();
    expect(labels()).not.toContain("Export memory as PDF…");
  });

  it("opens Export PDF and closes the palette", async () => {
    useConnection.setState({ capabilities: { pdf: { version: 1 } } });
    await open();
    const entry = [...document.querySelectorAll<HTMLButtonElement>(".palette li button")].find((b) => b.querySelector("span")!.textContent === "Export memory as PDF…")!;
    await act(async () => entry.click());
    expect(usePdfDialog.getState().preset).toEqual({});
    expect(useApp.getState().palette).toBeNull();
  });
});
