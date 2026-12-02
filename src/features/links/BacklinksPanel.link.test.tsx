// @vitest-environment jsdom
// OBS-1 stage C: each unlinked mention has a Link button that links that occurrence; a second mention on the same line still lands
// on its own text after the first was linked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const saved: string[] = [];
const text = "# Inbox\nCosts then costs.";
const one = { notebook: "nb-1", path: "Inbox.md", title: "Inbox", snippet: "\u0001Costs\u0002 then costs.", line: 1, start: 0, end: 5, matched: "Costs", name: "Costs", alias: false, sha256: "sha-1" };
const two = { ...one, snippet: "Costs then \u0001costs\u0002.", start: 11, end: 16, matched: "costs" };
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("sigma", () => ({ default: class {} }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, a: Record<string, unknown>) => {
    switch (cmd) {
      case "notebooks_list": return [{ id: "nb-1", path: "C:\\one", title: "Main", added: "" }];
      case "index_pages": return ["Costs.md", "Inbox.md"].map((path) => ({ notebook: "nb-1", path, kind: "md", title: path.slice(0, -3), mtimeMs: 1 }));
      case "index_links": return { outgoing: [], incoming: [], unlinked: [one, two] };
      case "file_read": return { text: saved.length ? saved[saved.length - 1] : text, sha256: "sha-1", size: 1, mtimeMs: 1, readOnly: null, binary: false, format: { encoding: "UTF-8", bom: false, eol: "lf", confidence: "valid" } };
      case "file_save": saved.push(a.text as string); return { status: "saved", sha256: "sha-1", size: 1, mtimeMs: 2 };
      case "lm": return { exit_code: 0, error: null, result: { notes: [] } };
    }
    return null;
  }),
}));

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { Backlinks } = await import("./BacklinksPanel");

let root: Root | null = null;
const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 20)); }); };
beforeEach(() => { saved.length = 0; });
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });

describe("the Link button", () => {
  it("links the mention it belongs to, then the next one on the same line at its moved column", async () => {
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Backlinks file={{ notebook: "nb-1", path: "Costs.md" }} /></QueryClientProvider>));
    await settle();
    const buttons = () => [...el.querySelectorAll<HTMLButtonElement>(".mention-row > button.link")];
    expect(el.querySelector("section:nth-of-type(2) h3")?.textContent).toBe("Unlinked mentions 2");
    expect(buttons().map((b) => b.textContent)).toEqual(["Link", "Link"]);
    // The first Link button belongs to the first mention (Costs), not to the page's first text match.
    await act(async () => { buttons()[0].click(); });
    await settle();
    expect(saved).toEqual(["# Inbox\n[[Costs]] then costs."]);
    expect(el.querySelector("section:nth-of-type(2) h3")?.textContent).toBe("Unlinked mentions 1");
    // The second mention's column moved by the four brackets; the panel says so, so the link lands on "costs" and not before it.
    await act(async () => { buttons()[0].click(); });
    await settle();
    expect(saved[1]).toBe("# Inbox\n[[Costs]] then [[Costs|costs]].");
  });
});
