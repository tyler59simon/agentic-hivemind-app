// @vitest-environment jsdom
// PDF-3 Stage B: a PDF hit in the search pane carries its page and opens the PDF there.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MARK = (s: string) => `\u0001${s}\u0002`;
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown>) => {
    switch (cmd) {
      case "notebooks_list": return [{ id: "nb-1", path: "C:\\one", title: "Main", added: "" }];
      case "index_tags": return [];
      case "index_search": {
        const f = args.filters as { notebook?: string };
        if (f.notebook !== "nb-1") return { hits: [], ms: 1, state: "idle", meaning: "off", scanCap: null };
        return {
          hits: [
            { notebook: "nb-1", path: "Roadmap.md", kind: "md", title: "Roadmap", titleMarked: "Roadmap", mtimeMs: 1, snippet: `the ${MARK("zebra")} plan` },
            { notebook: "nb-1", path: "Roadmap.pdf", kind: "pdf", title: "Roadmap", titleMarked: "Roadmap", mtimeMs: 1, snippet: `gamma ${MARK("zebra")} here`, page: 3 },
            { notebook: "nb-1", path: "Name only.pdf", kind: "pdf", title: "Name only", titleMarked: "Name only", mtimeMs: 1, snippet: "" },
          ],
          ms: 1, state: "idle", meaning: "off", scanCap: null,
        };
      }
      case "lm": return { exit_code: 0, error: null, result: {} };
    }
    return null;
  }),
}));

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { NotesSearchBox } = await import("./NotesSearch");
const { useNotesSearch, NO_FILTERS } = await import("./store");
const { useWorkspace } = await import("../../workspace/store");
const { useConnection } = await import("../../lib/connection");
const { useApp } = await import("../../store");

let root: Root | null = null;
const opened: { tab: Record<string, unknown>; opts?: Record<string, unknown> }[] = [];
function Box() {
  const ref = useRef<HTMLInputElement>(null);
  return <NotesSearchBox inputRef={ref} />;
}
const settle = async () => { for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 200)); }); };
const input = () => document.querySelector<HTMLInputElement>("input[role='combobox']")!;
const rows = () => [...document.querySelectorAll<HTMLElement>("[role=option]")];
const setValue = async (e: Element, v: string) => {
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(e, v); e.dispatchEvent(new Event("input", { bubbles: true })); });
};

beforeEach(async () => {
  opened.length = 0;
  useNotesSearch.setState({ query: "", filters: NO_FILTERS, meaning: false, open: false, focusTick: 0 });
  useApp.setState({ domain: "demo", project: null });
  useWorkspace.setState({
    panes: [{ id: "p1", tabs: [{ id: "t1", kind: "file", file: { notebook: "nb-1", path: "Inbox.md" }, mode: "live", title: "Inbox" }], active: "t1" }], focused: "p1",
    openTab: ((tab: Record<string, unknown>, opts?: Record<string, unknown>) => { opened.push({ tab, opts }); }) as never,
  });
  useConnection.setState({ commands: ["doc", "search", "taxonomy", "projects"], api: 4, capabilities: { docs: { version: 1, max_page_bytes: 1 } } });
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Box /></QueryClientProvider>));
  await act(async () => input().focus());
  await setValue(input(), "zebra");
  await settle();
});
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });

describe("PDF results in the search pane", () => {
  it("tells a PDF from a Markdown page of the same name, shows its page and the snippet of that page", () => {
    const titles = rows().map((r) => r.querySelector(".search-title")?.textContent);
    expect(titles).toEqual(["Roadmap", "Roadmap.pdf · page 3", "Name only.pdf"]);
    expect(rows()[1].querySelector(".search-snippet")?.textContent).toBe("gamma zebra here");
    expect(rows()[1].querySelector(".search-snippet mark")?.textContent).toBe("zebra");
  });

  it("opens the PDF at the page that matched", async () => {
    await act(async () => rows()[1].click());
    expect(opened).toHaveLength(1);
    expect(opened[0].tab).toMatchObject({ kind: "file", file: { notebook: "nb-1", path: "Roadmap.pdf" } });
    expect(opened[0].opts).toMatchObject({ place: { page: 3 } });
  });

  it("opens a PDF found by its name, and a Markdown page, with no place", async () => {
    await act(async () => rows()[2].click());
    expect(opened[0].tab).toMatchObject({ file: { path: "Name only.pdf" } });
    expect(opened[0].opts?.place).toBeUndefined();
  });
});
