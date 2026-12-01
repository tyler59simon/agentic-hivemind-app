// @vitest-environment jsdom
// DOCOS-1H D: the palette has a command that switches every CSS snippet off, the way out of one that hides the app.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const invoke = vi.hoisted(() => vi.fn(async (cmd: string) => {
  switch (cmd) {
    case "notebooks_list": return [];
    case "lm": return { exit_code: 0, error: null, result: { domains: [], notes: [] } };
  }
  return null;
}));
vi.mock("sigma", () => ({ default: class {} }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ isFullscreen: async () => false, setFullscreen: async () => {} }) }));
vi.mock("../../lib/native", () => ({ inTauri: () => true }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { Palette } = await import("./Palette");
const { useApp } = await import("../../store");

let root: Root | null = null;
const settle = async () => { for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 20)); }); };

beforeEach(async () => {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Palette onSettings={() => {}} onReconnect={() => {}} /></QueryClientProvider>));
  await act(async () => useApp.getState().setPalette("commands"));
  await settle();
});
afterEach(async () => { await act(async () => root?.unmount()); root = null; useApp.getState().setPalette(null); document.body.innerHTML = ""; });

describe("the Turn off CSS snippets command", () => {
  it("asks Rust to switch every snippet off", async () => {
    const row = [...document.querySelectorAll<HTMLButtonElement>(".palette li button")].find((b) => b.querySelector("span")!.textContent === "Turn off CSS snippets");
    expect(row).toBeTruthy();
    await act(async () => row!.click());
    expect(invoke).toHaveBeenCalledWith("snippets_turn_off");
  });
});
