// @vitest-environment jsdom
// A bookmark of a folder shows it in the tree through the rows that are really there (DOCOS-1H B12).
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

const { NotebookTree } = await import("./NotebookTree");
const { useTreeReveal } = await import("../../lib/bookmarks");

let root: Root | null = null;
const notebook = { id: "nb-1", path: "C:\notes", title: "Notes", added: "" };
const entry = (path: string, kind: string) => ({ path, kind, size: 0, mtimeMs: 0 });
const entries = [entry("Plan.md", "page"), entry("Plan", "dir"), entry("Plan/Step.md", "page"), entry("Docs", "dir"), entry("Docs/Deep", "dir"), entry("Docs/Deep/x.md", "page")];

async function mount() {
  localStorage.clear();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["notebook-tree", notebook.id], { entries, truncated: false });
  client.setQueryData(["notebook-meta", notebook.id], {});
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<QueryClientProvider client={client}><NotebookTree notebook={notebook} onSettings={() => {}} /></QueryClientProvider>));
}
const focused = () => (document.activeElement as HTMLElement | null)?.dataset.treePath;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  useTreeReveal.setState({ target: null });
});

describe("showing a bookmarked folder", () => {
  it("opens the folders above a nested one and focuses it, then drops the request", async () => {
    await mount();
    await act(async () => useTreeReveal.getState().show("nb-1", "Docs/Deep"));
    expect(focused()).toBe("Docs/Deep");
    expect(useTreeReveal.getState().target).toBeNull();
  });

  it("focuses the page that holds a folder of the same name", async () => {
    await mount();
    await act(async () => useTreeReveal.getState().show("nb-1", "Plan"));
    expect(focused()).toBe("Plan.md");
    expect(document.querySelector("[data-tree-path='Plan/Step.md']")).not.toBeNull();
    expect(useTreeReveal.getState().target).toBeNull();
  });

  it("keeps the request for a notebook that is not this one", async () => {
    await mount();
    await act(async () => useTreeReveal.getState().show("other", "Plan"));
    expect(useTreeReveal.getState().target).not.toBeNull();
  });
});
