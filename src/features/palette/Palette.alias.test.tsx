// @vitest-environment jsdom
// OBS-1: Ctrl+O finds a page by an alias from its front matter and says which alias matched.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const page = (path: string, aliases?: string[]) => ({ notebook: "nb-1", path, kind: "md", title: path, mtimeMs: 1, aliases });
vi.mock("sigma", () => ({ default: class {} }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    switch (cmd) {
      case "notebooks_list": return [{ id: "nb-1", path: "C:\\one", title: "Main", added: "" }];
      case "index_pages": return [page("Roadmap.md", ["Master plan", "Q4 map"]), page("Inbox.md"), page("Plan.md")];
      case "open_recent": return [];
      case "lm": return { exit_code: 0, error: null, result: { notes: [] } };
    }
    return null;
  }),
}));

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { Palette } = await import("./Palette");
const { useApp } = await import("../../store");

let root: Root | null = null;
const rows = () => [...document.querySelectorAll(".palette li button")].map((b) => [...b.querySelectorAll("span")].map((s) => s.textContent).join(" | "));
const settle = async () => { for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 30)); }); };
async function type(text: string) {
  const input = document.querySelector<HTMLInputElement>(".palette input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; useApp.getState().setPalette(null); });

describe("Ctrl+O and aliases", () => {
  it("finds a page by an alias and shows the alias, and an exact name still ranks first", async () => {
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root!.render(<QueryClientProvider client={client}><Palette onSettings={() => {}} onReconnect={() => {}} /></QueryClientProvider>));
    await act(async () => useApp.getState().setPalette("notes"));
    await settle();
    await type("master");
    expect(rows()[0]).toBe("Roadmap | alias Master plan · Main");
    await type("q4 map");
    expect(rows()[0]).toBe("Roadmap | alias Q4 map · Main");
    // A page's own name matches without naming an alias.
    await type("road");
    expect(rows()[0]).toBe("Roadmap | Main");
  });
});
