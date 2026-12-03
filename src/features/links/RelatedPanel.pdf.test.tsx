// @vitest-environment jsdom
// PDF-3 Stage B: a PDF in the Related section shows its extension, and a click opens it at its page.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const hit = (path: string, kind: string, page?: number) => ({ notebook: "nb-1", path, kind, title: path.replace(/\.(md|pdf)$/, ""), titleMarked: "", mtimeMs: 1, snippet: "", ...(page ? { page } : {}) });
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    if (cmd === "index_related") return { pages: [hit("Roadmap.md", "md"), hit("Roadmap.pdf", "pdf", 2)], query: "", meaning: "ready" };
    return null;
  }),
}));

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { RelatedPages } = await import("./RelatedPanel");
const { useWorkspace } = await import("../../workspace/store");
const { useApp } = await import("../../store");

const opened: { tab: Record<string, unknown>; opts?: Record<string, unknown> }[] = [];
let root: Root | null = null;

beforeEach(() => {
  opened.length = 0;
  useApp.setState({ domain: null });
  useWorkspace.setState({ openTab: ((tab: Record<string, unknown>, opts?: Record<string, unknown>) => { opened.push({ tab, opts }); }) as never });
});
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });

it("names a PDF with its extension and opens it at the page that matched", async () => {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><RelatedPages file={{ notebook: "nb-1", path: "Inbox.md" }} /></QueryClientProvider>));
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  const buttons = [...el.querySelectorAll<HTMLElement>("section")[0].querySelectorAll<HTMLElement>(".back-row")];
  expect(buttons.map((b) => b.querySelector(".back-title")?.textContent)).toEqual(["Roadmap", "Roadmap.pdf"]);
  await act(async () => buttons[1].click());
  expect(opened[0].tab).toMatchObject({ file: { path: "Roadmap.pdf" } });
  expect(opened[0].opts).toMatchObject({ place: { page: 2 } });
  await act(async () => buttons[0].click());
  expect(opened[1].opts?.place).toBeUndefined();
});
