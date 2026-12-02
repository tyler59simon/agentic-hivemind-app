// @vitest-environment jsdom
// OBS-1 stage B: the search panel's syntax help, and results that show the line or section an operator matched.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const calls: { cmd: string; args: Record<string, unknown> }[] = [];
let scanCap: number | null = null;
let meaningOut = "off";
const MARK = (s: string) => `\u0001${s}\u0002`;
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown>) => {
    calls.push({ cmd, args });
    switch (cmd) {
      case "notebooks_list": return [{ id: "nb-1", path: "C:\\one", title: "Main", added: "" }];
      case "index_tags": return [];
      case "index_search": {
        const f = args.filters as { notebook?: string };
        if (f.notebook !== "nb-1") return { hits: [], ms: 1, state: "idle", meaning: "off", scanCap: null };
        return {
          hits: [
            { notebook: "nb-1", path: "Projects/Roadmap.md", kind: "md", title: "Roadmap", titleMarked: "Roadmap", mtimeMs: 1, snippet: "",
              matches: [{ kind: "section", heading: "Risks", text: `the ${MARK("beta")} may ${MARK("slip")}` }, { kind: "line", heading: "", text: `Ship the ${MARK("beta")}` }] },
            { notebook: "nb-1", path: "Notes.md", kind: "md", title: "Notes", titleMarked: "Notes", mtimeMs: 1, snippet: "", matches: [{ kind: "regex", heading: "", text: `${MARK("Release 2.0")} candidate` }] },
            { notebook: "nb-1", path: "Plain.md", kind: "md", title: "Plain", titleMarked: "Plain", mtimeMs: 1, snippet: "a snippet" },
          ],
          ms: 1, state: "idle", meaning: meaningOut, scanCap,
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
function Box() {
  const ref = useRef<HTMLInputElement>(null);
  return <NotesSearchBox inputRef={ref} />;
}
const settle = async () => { for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 200)); }); };
const input = () => document.querySelector<HTMLInputElement>("input[role='combobox']")!;
const setValue = async (e: Element, v: string) => {
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(e, v); e.dispatchEvent(new Event("input", { bubbles: true })); });
};
const helpButton = () => document.querySelector<HTMLButtonElement>("button[aria-label='Search syntax']")!;

async function mount() {
  useConnection.setState({ commands: ["doc", "search", "taxonomy", "projects"], api: 4, capabilities: { docs: { version: 1, max_page_bytes: 1 } } });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<QueryClientProvider client={client}><Box /></QueryClientProvider>));
}

beforeEach(() => {
  calls.length = 0;
  scanCap = null;
  meaningOut = "off";
  useNotesSearch.setState({ query: "", filters: NO_FILTERS, meaning: false, open: false, focusTick: 0 });
  useApp.setState({ domain: "demo", project: null });
  useWorkspace.setState({
    panes: [{ id: "p1", tabs: [{ id: "t1", kind: "file", file: { notebook: "nb-1", path: "Inbox.md" }, mode: "live", title: "Inbox" }], active: "t1" }], focused: "p1",
  });
});
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });

describe("the search syntax help", () => {
  it("is closed until the ? is pressed, lists the operators, and says Memory notes keep their own syntax", async () => {
    await mount();
    await act(async () => input().focus());
    expect(helpButton().getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector("[role=region][aria-label='Search syntax']")).toBeNull();
    await act(async () => helpButton().click());
    expect(helpButton().getAttribute("aria-expanded")).toBe("true");
    const help = document.querySelector("[role=region][aria-label='Search syntax']")!;
    const shown = [...help.querySelectorAll("dt code")].map((c) => c.textContent).join(" | ");
    for (const op of ["path:", "file:", "tag:#plan", "[status:done]", "content:", "line:(a b)", "section:(a b)", "/re\\d+/", "a OR b", "-word"]) expect(shown).toContain(op);
    expect(help.textContent).toContain("Memory notes use their own search");
    expect(help.textContent).toContain("5000");
    await act(async () => helpButton().click());
    expect(document.querySelector("[role=region][aria-label='Search syntax']")).toBeNull();
  });

  it("sends the query to the index as typed, operators included", async () => {
    await mount();
    await act(async () => input().focus());
    await setValue(input(), "tag:plan -draft line:(beta slip)");
    await settle();
    const asked = calls.filter((c) => c.cmd === "index_search").map((c) => c.args.query);
    expect(asked).toContain("tag:plan -draft line:(beta slip)");
  });
});

describe("results of line:, section: and /regex/", () => {
  it("shows the matching line or section under the page, with the matched words marked", async () => {
    await mount();
    await act(async () => input().focus());
    await setValue(input(), "line:(beta slip)");
    await settle();
    const rows = [...document.querySelectorAll<HTMLElement>("[role=option]")];
    const roadmap = rows.find((r) => r.textContent?.includes("Roadmap"))!;
    const matches = [...roadmap.querySelectorAll(".search-match")];
    expect(matches.map((m) => m.querySelector(".search-match-kind")?.textContent)).toEqual(["section Risks", "line"]);
    expect(matches.map((m) => m.querySelector(".search-match-text")?.textContent)).toEqual(["the beta may slip", "Ship the beta"]);
    expect([...matches[0].querySelectorAll("mark")].map((m) => m.textContent)).toEqual(["beta", "slip"]);
    const notes = rows.find((r) => r.textContent?.includes("Notes"))!;
    expect(notes.querySelector(".search-match-kind")?.textContent).toBe("regex");
    expect(notes.querySelector(".search-match mark")?.textContent).toBe("Release 2.0");
    // A page with no operator match shows its snippet only.
    const plain = rows.find((r) => r.textContent?.includes("Plain"))!;
    expect(plain.querySelector(".search-match")).toBeNull();
    expect(plain.querySelector(".search-snippet")?.textContent).toBe("a snippet");
  });

  it("says when the scan was cut short by the page cap, and not otherwise", async () => {
    scanCap = 5000;
    await mount();
    await act(async () => input().focus());
    await setValue(input(), "/beta/");
    await settle();
    expect(document.querySelector(".search-panel")?.textContent).toContain("read only the first 5000 pages");
    await act(async () => root?.unmount());
    document.body.innerHTML = "";
    scanCap = null;
    useNotesSearch.setState({ query: "", open: false });
    await mount();
    await act(async () => input().focus());
    await setValue(input(), "/beta/");
    await settle();
    expect(document.querySelector(".search-panel")?.textContent).not.toContain("read only the first");
  });

  it("drops the cap note when a memory-only filter hides the notebook results", async () => {
    scanCap = 5000;
    await mount();
    await act(async () => input().focus());
    await setValue(input(), "/beta/");
    await settle();
    expect(document.querySelector(".search-panel")?.textContent).toContain("read only the first 5000 pages");
    await act(async () => { useNotesSearch.getState().setFilters({ noteType: "plan" }); });
    await settle();
    expect(document.querySelector(".search-panel")?.textContent).not.toContain("read only the first");
  });
});

describe("meaning search with operators", () => {
  it("says meaning was skipped and does not show the model install prompt", async () => {
    meaningOut = "operators";
    useNotesSearch.setState({ meaning: true });
    await mount();
    await act(async () => input().focus());
    await setValue(input(), "tag:plan");
    await settle();
    const text = document.querySelector(".search-panel")?.textContent ?? "";
    expect(text).toContain("Meaning search is skipped for searches that use operators");
    expect(text).not.toContain("Semantic search needs");
  });

  it("still shows the install prompt when the query uses meaning and the model is missing", async () => {
    meaningOut = "missing";
    useNotesSearch.setState({ meaning: true });
    await mount();
    await act(async () => input().focus());
    await setValue(input(), "plain words");
    await settle();
    expect(document.querySelector(".search-panel")?.textContent).toContain("Semantic search needs");
  });
});
