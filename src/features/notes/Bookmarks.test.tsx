// @vitest-environment jsdom
// The Bookmarks section (DOCOS-1H B): one list over both stores, rows open their target, a missing target is dimmed, and the
// row menu renames, reorders and removes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const sent: { cmd: string; args: Record<string, unknown> }[] = [];
let sidecar: Record<string, unknown> = {};
let app: unknown[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown>) => {
    sent.push({ cmd, args });
    if (cmd === "notebook_meta_get") return sidecar;
    if (cmd === "notebook_meta_set") {
      for (const [k, v] of Object.entries(args.patch as Record<string, unknown>)) { if (v === null) delete sidecar[k]; else sidecar[k] = v; }
      return sidecar;
    }
    if (cmd === "bookmarks_get") return app;
    if (cmd === "bookmarks_set") { app = args.items as unknown[]; return null; }
    return null;
  }),
}));

const { BookmarksSection } = await import("./Bookmarks");
const { useWorkspace } = await import("../../workspace/store");
const { useNotesSearch } = await import("../search/store");

let root: Root | null = null;
const notebook = { id: "nb", path: "C:\\notes", title: "Notes", added: "" };
const entries = [{ path: "Plans", kind: "dir", size: 0, mtimeMs: 0 }, { path: "Plans/Q1.md", kind: "page", size: 5, mtimeMs: 0 }];
const file = (path: string, title: string) => ({ kind: "file", title, notebook: "nb", path });
const note = { kind: "note", title: "Launch plan", ref: "work:abc" };
const search = { kind: "search", title: "Search: tax", query: "tax" };

async function mount(opts: { app?: unknown[]; inNotebook?: unknown[]; recent?: unknown[] } = {}) {
  app = opts.app ?? [note, search];
  sidecar = { bookmarks: opts.inNotebook ?? [file("Plans/Q1.md", "Q1 plan"), file("Gone.md", "Old page")] };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["notebooks"], [notebook]);
  client.setQueryData(["bookmarks"], app);
  client.setQueryData(["notebook-meta", "nb"], sidecar);
  client.setQueryData(["notebook-tree", "nb"], { entries, truncated: false });
  client.setQueryData(["open-recent"], opts.recent ?? []);
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<QueryClientProvider client={client}><BookmarksSection /></QueryClientProvider>));
}
const rows = () => [...document.querySelectorAll<HTMLElement>(".bookmark-row")];
const titles = () => rows().map((r) => r.querySelector(".tree-label")?.textContent);
const row = (title: string) => rows().find((r) => r.querySelector(".tree-label")?.textContent === title)!;
const click = (el: Element) => act(async () => { (el as HTMLElement).click(); });
const choose = async (title: string, item: string) => {
  await click(row(title).querySelector(".menu-button")!);
  await click([...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((i) => i.textContent === item)!);
};

beforeEach(() => {
  sent.length = 0;
  useWorkspace.setState({ panes: [{ id: "p", tabs: [], active: null }], focused: "p", dirty: {} });
  useNotesSearch.setState({ query: "", open: false });
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

describe("the bookmarks section", () => {
  it("is absent when there are no bookmarks", async () => {
    await mount({ app: [], inNotebook: [] });
    expect(document.querySelector(".bookmarks")).toBeNull();
  });

  it("lists the app bookmarks first, then the notebook's", async () => {
    await mount();
    expect(titles()).toEqual(["Launch plan", "Search: tax", "Q1 plan", "Old page"]);
  });

  it("collapses and expands", async () => {
    await mount();
    await click(document.querySelector(".notebook-toggle")!);
    expect(rows()).toHaveLength(0);
    await click(document.querySelector(".notebook-toggle")!);
    expect(rows()).toHaveLength(4);
  });

  it("opens a file, a note and a search from their rows", async () => {
    await mount();
    await click(row("Q1 plan").querySelector(".bookmark-open")!);
    await click(row("Launch plan").querySelector(".bookmark-open")!);
    expect(useWorkspace.getState().panes[0].tabs.map((t) => [t.kind, t.file?.path ?? t.ref])).toEqual([["file", "Plans/Q1.md"], ["note", "work:abc"]]);
    await click(row("Search: tax").querySelector(".bookmark-open")!);
    expect(useNotesSearch.getState().query).toBe("tax");
  });

  it("shows a bookmark whose file is gone as missing and does not open it", async () => {
    await mount();
    const gone = row("Old page");
    expect(gone.classList.contains("missing")).toBe(true);
    expect(gone.textContent).toContain("missing");
    expect(row("Q1 plan").classList.contains("missing")).toBe(false);
    await click(gone.querySelector(".bookmark-open")!);
    expect(useWorkspace.getState().panes[0].tabs).toHaveLength(0);
    await choose("Old page", "Remove bookmark");
    expect((sidecar.bookmarks as unknown[])).toEqual([{ kind: "file", title: "Q1 plan", path: "Plans/Q1.md" }]);
  });

  it("shows a loose file the recent list lost as missing", async () => {
    const loose = { kind: "file", title: "todo.txt", notebook: "@a1", path: "todo.txt" };
    await mount({ app: [loose], inNotebook: [], recent: [{ id: "b2", path: "C:\\x\\other.txt", name: "other.txt", opened: "", exists: true }] });
    expect(row("todo.txt").classList.contains("missing")).toBe(true);
  });

  it("moves a bookmark down and up inside its own store, and disables the edges", async () => {
    await mount();
    await choose("Q1 plan", "Move down");
    expect((sidecar.bookmarks as { title: string }[]).map((b) => b.title)).toEqual(["Old page", "Q1 plan"]);
    expect(sent.some((s) => s.cmd === "bookmarks_set")).toBe(false);
    await click(row("Launch plan").querySelector(".menu-button")!);
    const items = [...document.querySelectorAll<HTMLButtonElement>("[role=menuitem]")];
    expect(items.find((i) => i.textContent === "Move up")!.disabled).toBe(true);
    expect(items.find((i) => i.textContent === "Move down")!.disabled).toBe(false);
  });

  it("renames a bookmark's title in its store", async () => {
    await mount();
    await choose("Launch plan", "Rename bookmark");
    const input = document.querySelector<HTMLInputElement>("input[aria-label='Bookmark name']")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Launch");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect((app as { title: string }[]).map((b) => b.title)).toEqual(["Launch", "Search: tax"]);
  });

  it("removes a note bookmark from the app list and offers Open in split only where there is a page", async () => {
    await mount();
    await click(row("Search: tax").querySelector(".menu-button")!);
    expect([...document.querySelectorAll("[role=menuitem]")].map((i) => i.textContent)).not.toContain("Open in split");
    await click(document.body);
    await choose("Launch plan", "Remove bookmark");
    expect((app as { title: string }[]).map((b) => b.title)).toEqual(["Search: tax"]);
  });
});

describe("focus in the list (B14)", () => {
  const menuButton = (title: string) => row(title).querySelector<HTMLElement>(".menu-button")!;

  it("keeps the focus on the moved row's menu button", async () => {
    await mount();
    const before = row("Q1 plan");
    await choose("Q1 plan", "Move down");
    expect(row("Q1 plan")).toBe(before);
    expect(document.activeElement).toBe(menuButton("Q1 plan"));
  });

  it("moves the focus to the next row when a bookmark is removed, else the one before, else the section toggle", async () => {
    await mount();
    await choose("Search: tax", "Remove bookmark");
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(document.activeElement).toBe(row("Q1 plan").querySelector(".bookmark-open"));
    await choose("Old page", "Remove bookmark");
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(document.activeElement).toBe(row("Q1 plan").querySelector(".bookmark-open"));
  });

  it("returns the focus to the row's open button after a rename ends with Enter or Escape", async () => {
    await mount();
    for (const key of ["Enter", "Escape"]) {
      await choose("Launch plan", "Rename bookmark");
      const input = document.querySelector<HTMLInputElement>("input[aria-label='Bookmark name']")!;
      await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
      expect(document.activeElement).toBe(row("Launch plan").querySelector(".bookmark-open"));
    }
  });
});
