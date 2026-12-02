// @vitest-environment jsdom
// OBS-1 stage C: the quick switcher lists the pages opened most recently first, offers Create when no page has the typed name
// (Shift+Enter makes it, `folder/Name` makes it in that folder), lists a page's headings after `Page#` and its blocks after
// `Page#^` and opens at the chosen one, and still finds a page by an alias.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const created: string[] = [];
const ROADMAP = "---\naliases: [Master plan]\n---\n# Roadmap\nIntro paragraph ^intro\n\n## Risks\nThe risk list.\n\n## Costs\nMoney ^costs\n";
const page = (path: string, aliases?: string[]) => ({ notebook: "nb-1", path, kind: "md", title: path, mtimeMs: 1, aliases });
vi.mock("sigma", () => ({ default: class {} }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, a: Record<string, unknown>) => {
    switch (cmd) {
      case "notebooks_list": return [{ id: "nb-1", path: "C:\\one", title: "Main", added: "" }];
      case "index_pages": return [page("Inbox.md"), page("Plan.md"), page("Roadmap.md", ["Master plan"]), page("Projects/Deep.md")];
      case "file_read": return { text: ROADMAP, sha256: "s", size: 1, mtimeMs: 1, readOnly: null, binary: false, format: { encoding: "UTF-8", bom: false, eol: "lf", confidence: "valid" } };
      case "file_create": created.push(a.path as string); return { sha256: "s", size: 0, mtimeMs: 1 };
      case "open_recent": return [];
      case "lm": return { exit_code: 0, error: null, result: { notes: [] } };
    }
    return null;
  }),
}));

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { Palette } = await import("./Palette");
const { useApp } = await import("../../store");
const { useWorkspace, activeTab } = await import("../../workspace/store");
const { useRecentPages } = await import("../../lib/recentPages");

let root: Root | null = null;
const rows = () => [...document.querySelectorAll(".palette li button")].map((b) => [...b.querySelectorAll("span")].map((s) => s.textContent).join(" | "));
const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 30)); }); };
const input = () => document.querySelector<HTMLInputElement>(".palette input")!;
async function type(text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), text);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
}
async function press(init: KeyboardEventInit) {
  await act(async () => { input().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init })); });
  await settle();
}
async function open() {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root!.render(<QueryClientProvider client={client}><Palette onSettings={() => {}} onReconnect={() => {}} /></QueryClientProvider>));
  await act(async () => useApp.getState().setPalette("notes"));
  await settle();
}

beforeEach(() => {
  created.length = 0;
  localStorage.clear();
  useRecentPages.setState({ pages: [] });
  useWorkspace.setState({ panes: [{ id: "p1", tabs: [], active: null, size: 1 }] as never, focused: "p1", reveal: null });
});
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; useApp.getState().setPalette(null); });

describe("recent pages", () => {
  it("come first when nothing is typed, newest first, then the other pages", async () => {
    useRecentPages.setState({ pages: [{ notebook: "nb-1", path: "Plan.md" }, { notebook: "nb-1", path: "Roadmap.md" }, { notebook: "nb-1", path: "Gone.md" }] });
    await open();
    expect(rows()).toEqual(["Plan | Main", "Roadmap | Main", "Inbox | Main", "Deep | Main · Projects", "Open file from disk… | any file"]);
  });
});

describe("Create", () => {
  it("is offered only when no page has the typed name, case and aliases included", async () => {
    await open();
    await type("Brand new");
    expect(rows()[rows().length - 2]).toBe("Create Brand new | Shift+Enter");
    await type("inbox");
    expect(rows().some((r) => r.startsWith("Create"))).toBe(false);
    await type("master plan");
    expect(rows().some((r) => r.startsWith("Create"))).toBe(false);
    await type("Projects/Deep");
    expect(rows().some((r) => r.startsWith("Create"))).toBe(false);
    await type("Other/Deep");
    expect(rows().some((r) => r.startsWith("Create"))).toBe(true);
  });

  it("makes the page on Enter on the row and on Shift+Enter, in the folder a folder/Name names, and opens it", async () => {
    await open();
    await type("Brand new");
    await press({ key: "Enter", shiftKey: true });
    expect(created).toEqual(["Brand new.md"]);
    expect(activeTab(useWorkspace.getState())?.file).toEqual({ notebook: "nb-1", path: "Brand new.md" });
    expect(useApp.getState().palette).toBeNull();

    await act(async () => useApp.getState().setPalette("notes"));
    await settle();
    await type("Ideas/Deep/Thought");
    await press({ key: "Enter", shiftKey: true });
    expect(created).toEqual(["Brand new.md", "Ideas/Deep/Thought.md"]);
    expect(activeTab(useWorkspace.getState())?.file).toEqual({ notebook: "nb-1", path: "Ideas/Deep/Thought.md" });

    // Enter on the Create row is the same thing.
    await act(async () => useApp.getState().setPalette("notes"));
    await settle();
    await type("Third page");
    const at = rows().findIndex((r) => r.startsWith("Create"));
    for (let i = 0; i < at; i++) await press({ key: "ArrowDown" });
    await press({ key: "Enter" });
    // A bare name goes where Ctrl+N puts a page: the folder of the focused page.
    expect(created[created.length - 1]).toBe("Ideas/Deep/Third page.md");
  });
});

describe("folder/Name", () => {
  it("lists the page that exists at that path, which is also why Create is not offered", async () => {
    await open();
    await type("Projects/Deep");
    expect(rows()[0]).toBe("Deep | Main · Projects");
    expect(rows().some((r) => r.startsWith("Create"))).toBe(false);
  });
});

describe("Page# and Page#^", () => {
  it("lists the headings of the matched page, narrows them as typed and opens at the chosen one", async () => {
    await open();
    await type("Roadmap#");
    expect(rows()).toEqual(["Roadmap | # · Roadmap", "Risks | ## · Roadmap", "Costs | ## · Roadmap"]);
    await type("Roadmap#cos");
    expect(rows()).toEqual(["Costs | ## · Roadmap"]);
    // An alias finds the page too.
    await type("master#ris");
    expect(rows()).toEqual(["Risks | ## · Roadmap"]);
    await press({ key: "Enter" });
    const tab = activeTab(useWorkspace.getState())!;
    expect(tab.file).toEqual({ notebook: "nb-1", path: "Roadmap.md" });
    // The page is not loaded in a tab here, so the reveal waits for it; load it as the tab would.
    const { useDocuments, keyOf } = await import("../../documents/store");
    await act(async () => useDocuments.setState({ docs: { [keyOf(tab.file!)]: { status: "clean", text: ROADMAP, version: 1, base: null } as never } }));
    await settle();
    expect(useWorkspace.getState().reveal).toMatchObject({ tabId: tab.id, line: 6 });
  });

  it("lists the blocks with their text and opens at the chosen block", async () => {
    await open();
    await type("Roadmap#^");
    expect(rows()).toEqual(["^intro | Intro paragraph · Roadmap", "^costs | Money · Roadmap"]);
    await type("Roadmap#^cos");
    expect(rows()).toEqual(["^costs | Money · Roadmap"]);
    await press({ key: "Enter" });
    expect(activeTab(useWorkspace.getState())?.file).toEqual({ notebook: "nb-1", path: "Roadmap.md" });
  });

  it("lists nothing, and no Create row, for a page that does not exist", async () => {
    await open();
    await type("Nothing here#");
    expect(rows()).toEqual([]);
  });
});

describe("Ctrl+Enter", () => {
  it("opens the page beside the one on screen, as Ctrl+click does elsewhere", async () => {
    await open();
    await type("inbox");
    await press({ key: "Enter" });
    await act(async () => useApp.getState().setPalette("notes"));
    await settle();
    await type("plan");
    await press({ key: "Enter", ctrlKey: true });
    expect(useWorkspace.getState().panes).toHaveLength(2);
    expect(activeTab(useWorkspace.getState())?.file?.path).toBe("Plan.md");
  });
});
