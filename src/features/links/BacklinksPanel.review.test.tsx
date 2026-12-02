// @vitest-environment jsdom
// OBS-1 stage C review: a canvas mention has no Link button, and the link names the panel's page unambiguously.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const saved: string[] = [];
const base = { notebook: "nb-1", title: "Inbox", snippet: "x", line: 1, start: 0, end: 5, matched: "Costs", name: "Costs", alias: false, sha256: "sha-1" };
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("sigma", () => ({ default: class {} }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, a: Record<string, unknown>) => {
    switch (cmd) {
      case "notebooks_list": return [{ id: "nb-1", path: "C:\one", title: "Main", added: "" }];
      case "index_pages": return ["A/Costs.md", "B/Costs.md", "Inbox.md", "Board.canvas"].map((path) => ({ notebook: "nb-1", path, kind: "md", title: "t", mtimeMs: 1 }));
      case "index_links": return { outgoing: [], incoming: [], unlinked: [{ ...base, path: "Inbox.md" }, { ...base, path: "Board.canvas", linkable: false, matched: "" }] };
      case "file_read": return { text: "# Inbox\nCosts here", sha256: "sha-1", size: 1, mtimeMs: 1, readOnly: null, binary: false, format: { encoding: "UTF-8", bom: false, eol: "lf", confidence: "valid" } };
      case "file_save": saved.push(a.text as string); return { status: "saved", sha256: "x", size: 1, mtimeMs: 2 };
      case "lm": return { exit_code: 0, error: null, result: { notes: [] } };
    }
    return null;
  }),
}));

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { Backlinks } = await import("./BacklinksPanel");

let root: Root | null = null;
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });

describe("the Link button", () => {
  it("is not on a canvas mention, and writes a name that reaches the shown page when two pages share a name", async () => {
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Backlinks file={{ notebook: "nb-1", path: "A/Costs.md" }} /></QueryClientProvider>));
    for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(el.querySelectorAll(".mention-row").length).toBe(2);
    const buttons = el.querySelectorAll<HTMLButtonElement>(".mention-row > button.link");
    expect(buttons.length).toBe(1);
    await act(async () => { buttons[0].click(); });
    for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(saved).toEqual(["# Inbox\n[[A/Costs|Costs]] here"]);
  });
});
