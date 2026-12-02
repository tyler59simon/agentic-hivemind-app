// @vitest-environment jsdom
// OBS-2 stage B: a `dataview` TABLE (and a grouped LIST or TASK) drawn as a real table in Reading and in the Live widget, with
// links, lists and dates shown as Dataview shows them.
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Range.prototype.getClientRects = function () { return [] as unknown as DOMRectList; };
Range.prototype.getBoundingClientRect = function () { return new DOMRect(); };

type Page = { notebook: string; path: string; title: string; sha256: string; mtimeMs: number; ctimeMs: number; size: number; tags: string[]; props: Record<string, string | string[]>; fields: { line: number; item: boolean; key: string; value: string }[]; tasks: { line: number; done: boolean; text: string; due: string | null; owner: string | null; priority: string | null }[] };
const make = (path: string, extra: Partial<Page> = {}): Page => ({ notebook: "nb-1", path, title: path.replace(/\.md$/, "").split("/").pop()!, sha256: `h-${path}`, mtimeMs: new Date(2026, 10, 15).getTime(), ctimeMs: new Date(2026, 9, 1).getTime(), size: 10, tags: [], props: {}, fields: [], tasks: [], ...extra });
const field = (key: string, value: string, line = 1) => ({ line, item: false, key, value });
let pages: Page[] = [];
const calls: { cmd: string; args: Record<string, unknown> }[] = [];

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown>) => {
    calls.push({ cmd, args });
    if (cmd === "notebooks_list") return [{ id: "nb-1", path: "C:\\one", title: "Main", added: "" }];
    if (cmd === "index_dql") return { pages, truncated: false };
    return null;
  }),
}));

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { DataviewBlock } = await import("./DataviewBlock");
const { PageView } = await import("./PageView");
const { useWorkspace } = await import("../../workspace/store");
const { useApp } = await import("../../store");
const docs = await import("../../documents/store");
const { livePreview } = await import("../editor/livePreview");
const { richEditing, richLanguage, richPreview } = await import("../editor/rich/index");

let root: Root | null = null;
let views: EditorView[] = [];
let client: InstanceType<typeof QueryClient>;
const settle = async () => { for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 30)); }); };

async function render(node: React.ReactNode) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>));
  await settle();
}

beforeEach(() => {
  calls.length = 0;
  pages = [
    make("Books/Dune.md", { tags: ["scifi", "classic"], props: { status: "read" }, fields: [field("author", "Herbert"), field("finished", "2026-12-01"), field("with", "[[Ana]]", 3)] }),
    make("Books/Emma.md", { tags: ["classic"], props: { status: "reading" }, fields: [field("author", "Austen"), field("started", "2026-11-20T09:05")] }),
    make("Notes/Ana.md"),
    make("Notes/Idea.md", { props: { status: "read" } }),
  ];
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
  useApp.setState({ route: { page: "notes" }, back: [] });
  docs.useDocuments.setState({ docs: {}, refs: {} });
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  views.forEach((v) => v.destroy());
  views = [];
  document.body.innerHTML = "";
});

const rows = () => [...document.querySelectorAll(".dv-table tbody tr")].map((r) => [...r.querySelectorAll("td")].map((c) => c.textContent));
const heads = () => [...document.querySelectorAll(".dv-table thead th")].map((h) => h.textContent);

describe("a TABLE block", () => {
  it("draws a real table: a File column of links, the columns with their names, and Dataview's text for each value", async () => {
    await render(<DataviewBlock source={'TABLE author AS "Written by", finished, file.tags AS Tags, with FROM "Books" SORT file.name'} />);
    expect(heads()).toEqual(["File", "Written by", "finished", "Tags", "with"]);
    expect(rows()).toEqual([
      ["Dune", "Herbert", "December 01, 2026", "#scifi, #classic", "Ana"],
      ["Emma", "Austen", "-", "#classic", "-"],
    ]);
    expect(document.querySelector(".dv-table")!.closest(".query-scroll")).not.toBeNull();
    // The first column and a link to a page that was read are buttons; a missing value is a dash.
    expect([...document.querySelectorAll(".dv-table tbody tr:first-child .dv-link")].map((l) => l.textContent)).toEqual(["Dune", "Ana"]);
    expect(calls.find((c) => c.cmd === "index_dql")!.args).toEqual({ query: { from: { notebooks: [], folder: "Books", tag: null }, tasks: false } });
  });

  it("opens the page of a link in the table", async () => {
    await render(<DataviewBlock source={'TABLE with FROM "Books" WHERE with'} />);
    await act(async () => document.querySelectorAll<HTMLButtonElement>(".dv-table .dv-link")[1].click());
    expect(useWorkspace.getState().panes[0].tabs[0]).toMatchObject({ file: { path: "Notes/Ana.md" } });
  });

  it("shows a date with a time and a duration the way Dataview does", async () => {
    await render(<DataviewBlock source={'TABLE WITHOUT ID started, date(2026-12-02) - started, started + dur(1 week) FROM "Books" WHERE started'} />);
    expect(heads()).toEqual(["started", "date(2026-12-02) - started", "started + dur(1 week)"]);
    expect(rows()).toEqual([["9:05 AM - November 20, 2026", "1 week, 4 days, 14 hours, 55 minutes", "9:05 AM - November 27, 2026"]]);
  });

  it("has no File column with WITHOUT ID, and says when nothing matches", async () => {
    await render(<DataviewBlock source={'TABLE WITHOUT ID status FROM "Books" SORT status'} />);
    expect(heads()).toEqual(["status"]);
    expect(rows()).toEqual([["read"], ["reading"]]);
    await act(async () => root?.unmount());
    root = null;
    document.body.innerHTML = "";
    await render(<DataviewBlock source={'TABLE status WHERE status = "none"'} />);
    expect(document.querySelector(".dataview")!.textContent).toContain("No page matches this query.");
    expect(document.querySelector(".dv-table")).toBeNull();
  });

  it("groups: a Group column of keys and the rows of each group", async () => {
    await render(<DataviewBlock source={"TABLE length(rows) AS Pages, rows.file.name AS Names GROUP BY file.folder"} />);
    expect(heads()).toEqual(["Group", "Pages", "Names"]);
    expect(rows()).toEqual([["Books", "2", "Dune, Emma"], ["Notes", "2", "Ana, Idea"]]);
  });

  it("flattens a list into rows, and says when it cut at LIMIT", async () => {
    await render(<DataviewBlock source={"TABLE WITHOUT ID tag, file.name FLATTEN file.tags AS tag SORT tag, file.name LIMIT 2"} />);
    expect(rows()).toEqual([["#classic", "Dune"], ["#classic", "Emma"]]);
    expect(document.querySelector(".dataview")!.textContent).toContain("Showing the first 2.");
  });

  it("refuses an unknown function with the plain message and no table", async () => {
    await render(<DataviewBlock source={"TABLE nosuch(status)"} />);
    expect(document.querySelector(".dataview")!.textContent).toContain("This Dataview query cannot run here: Unknown function nosuch.");
    expect(document.querySelector(".dv-table")).toBeNull();
    expect(calls.some((c) => c.cmd === "index_dql")).toBe(false);
  });

  it("is drawn by a page's Reading view", async () => {
    await render(<PageView text={'# Page\n\n```dataview\nTABLE status FROM "Books" SORT file.name\n```\n'} tabId="t" onLink={() => {}} />);
    expect(rows()).toEqual([["Dune", "read"], ["Emma", "reading"]]);
  });
});

describe("a grouped LIST and TASK block", () => {
  it("lists the group keys, with the value after each", async () => {
    await render(<DataviewBlock source={"LIST length(rows) GROUP BY status"} />);
    expect([...document.querySelectorAll(".dv-list li")].map((li) => li.textContent)).toEqual(["read: 2", "reading: 1", "-: 1"]);
  });

  it("gives each row of a flattened LIST a key of its own", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await render(<DataviewBlock source={"LIST WITHOUT ID tag FLATTEN file.tags AS tag"} />);
    expect([...document.querySelectorAll(".dv-list li")]).toHaveLength(3);
    expect(spy.mock.calls.flat().join(" ")).not.toContain("same key");
    spy.mockRestore();
  });

  it("lists only the value with WITHOUT ID", async () => {
    await render(<DataviewBlock source={'LIST WITHOUT ID author + " (" + file.name + ")" FROM "Books" SORT file.name'} />);
    expect([...document.querySelectorAll(".dv-list li")].map((li) => li.textContent)).toEqual(["Herbert (Dune)", "Austen (Emma)"]);
  });

  it("shows tasks under the key they were grouped by, a page's link when the key is one", async () => {
    pages = [
      make("A.md", { tasks: [{ line: 2, done: false, text: "one", due: null, owner: null, priority: null }, { line: 3, done: true, text: "two", due: null, owner: null, priority: null }] }),
      make("B.md", { tasks: [{ line: 1, done: false, text: "three", due: null, owner: null, priority: null }] }),
    ];
    await render(<DataviewBlock source={"TASK WHERE !completed GROUP BY file.link"} />);
    expect([...document.querySelectorAll(".task-group")].map((g) => [g.querySelector("h3")!.textContent, ...[...g.querySelectorAll("li .task-text")].map((t) => t.textContent)])).toEqual([["A", "one"], ["B", "three"]]);
    expect(document.querySelectorAll(".task-group h3 .dv-link")).toHaveLength(2);
    await act(async () => root?.unmount());
    root = null;
    document.body.innerHTML = "";
    await render(<DataviewBlock source={"TASK GROUP BY completed"} />);
    expect([...document.querySelectorAll(".task-group h3")].map((h) => h.textContent)).toEqual(["false", "true"]);
  });
});

describe("a TABLE block in Live", () => {
  it("draws the table through the widget, and shows the source when the cursor enters it", async () => {
    const c = {
      pictureUrl: () => null, readEmbed: async () => null, renderEmbed: () => () => {}, openPage: vi.fn(), openHref: vi.fn(), fail: vi.fn(), folder: "",
      renderQuery: (el: HTMLElement, source: string) => {
        const r = createRoot(el);
        const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        act(() => r.render(<QueryClientProvider client={qc}><DataviewBlock source={source} /></QueryClientProvider>));
        return () => queueMicrotask(() => r.unmount());
      },
    };
    const doc = 'Intro\n\n```dataview\nTABLE status FROM "Books" SORT file.name\n```\n\nEnd';
    const parent = document.createElement("div");
    document.body.append(parent);
    const view = new EditorView({ parent, state: EditorState.create({ doc, selection: { anchor: 0 }, extensions: [richLanguage(), livePreview, ...richEditing(c as never), richPreview] }) });
    ensureSyntaxTree(view.state, view.state.doc.length, 5000);
    view.dispatch({ effects: [] });
    views.push(view);
    await settle();
    const table = view.dom.querySelector(".cm-rich-dataview table.dv-table");
    expect(table).not.toBeNull();
    expect([...table!.querySelectorAll("tbody tr")].map((r) => [...r.querySelectorAll("td")].map((x) => x.textContent))).toEqual([["Dune", "read"], ["Emma", "reading"]]);
    expect([...table!.querySelectorAll("thead th")].map((h) => h.textContent)).toEqual(["File", "status"]);
    // With the cursor inside the fence the source is shown instead.
    view.dispatch({ selection: { anchor: doc.indexOf("TABLE") + 2 } });
    await settle();
    expect(view.dom.querySelector(".cm-rich-dataview")).toBeNull();
    expect(view.dom.textContent).toContain("TABLE status");
  });
});
