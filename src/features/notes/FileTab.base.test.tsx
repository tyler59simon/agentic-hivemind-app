// @vitest-environment jsdom
// DOCOS-1H Stage E: a `.base` file in its tab. It opens as a table or cards over the notebook's pages with Base, Source and
// History tabs; the controls edit the file's text through the document session (so it is dirty until saved); a formula is
// kept and named as not supported; a text that is not YAML shows the error and offers Source.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Range.prototype.getClientRects = function () { return [] as unknown as DOMRectList; };
Range.prototype.getBoundingClientRect = function () { return new DOMRect(); };

const files = new Map<string, string>();
const drafts = new Map<string, unknown>();
const calls: { cmd: string; args: Record<string, unknown> }[] = [];
const sha = (text: string) => `sha-${text.length}-${text.slice(0, 40)}-${text.slice(-40)}`;
const indexed = [
  { notebook: "nb-1", path: "Dune.md", title: "Dune", sha256: "h1", mtimeMs: 1_700_000_000_000, props: { status: "reading", price: "10" } },
  { notebook: "nb-1", path: "Emma.md", title: "Emma", sha256: "h2", mtimeMs: 1_600_000_000_000, props: { status: "later" } },
];
let big: unknown[] | null = null;
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, a: Record<string, unknown>) => {
    calls.push({ cmd, args: a });
    const path = a?.path as string;
    switch (cmd) {
      case "notebooks_list": return [{ id: "nb-1", path: "C:\\nb", title: "Notebook", added: "" }];
      case "notebook_tree": return { entries: [...files.keys()].map((p) => ({ path: p, kind: /\.md$/.test(p) ? "page" : "text" })), truncated: false };
      case "index_query": return big ?? indexed;
      case "file_read":
        if (!files.has(path)) throw new Error(`${path} not found`);
        return { text: files.get(path), sha256: sha(files.get(path)!), size: files.get(path)!.length, mtimeMs: 1, format: { encoding: "UTF-8", bom: false, eol: "lf" }, readOnly: null, binary: false };
      case "file_save": {
        if (sha(files.get(path)!) !== (a.pre as { sha256: string }).sha256) return { status: "stale" };
        files.set(path, a.text as string);
        return { status: "saved", sha256: sha(a.text as string), size: 1, mtimeMs: 2 };
      }
      case "file_create":
        if (files.has(path)) throw new Error(`${path} already exists`);
        files.set(path, a.text as string);
        return { sha256: sha(a.text as string), size: 1, mtimeMs: 1 };
      case "draft_put": drafts.set(a.key as string, a.value); return null;
      case "draft_get": return drafts.get(a.key as string) ?? null;
      case "draft_delete": drafts.delete(a.key as string); return null;
    }
    return null;
  }),
}));

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { FileTab, saveFileTab } = await import("./FileTab");
const actions = await import("./actions");
const { useWorkspace } = await import("../../workspace/store");
const { useApp } = await import("../../store");
const docs = await import("../../documents/store");
const { startDocumentSync } = await import("../../documents/sync");

const ref = (path: string) => ({ notebook: "nb-1", path });
const key = (path: string) => docs.keyOf(ref(path));
const ws = () => useWorkspace.getState();
let root: Root | null = null;
let stop = () => {};

async function mount(node: ReactNode, client = new QueryClient()) {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => { root!.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>); });
  return el;
}
async function until(what: () => unknown, label = "the page") {
  for (let i = 0; i < 200; i++) {
    if (what()) return;
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  }
  throw new Error(`timed out waiting for ${label}`);
}
const click = (el: Element | null) => act(async () => { (el as HTMLElement).click(); });
const button = (el: ParentNode, text: string) => [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === text) ?? null;
const tabs = (el: ParentNode) => [...el.querySelectorAll('[role="tab"]')].map((t) => t.textContent);
const saves = () => calls.filter((c) => c.cmd === "file_save");
const headers = (el: ParentNode) => [...el.querySelectorAll("thead th")].map((h) => h.textContent);

const BASE = `# my reading list
filters:
  and:
    - 'status != "done"'
formulas:
  ppu: "price / age"
properties:
  status:
    displayName: Status
views:
  - type: table
    name: Reading
    order: [file.name, status, formula.ppu]
    sort:
      - property: file.name
        direction: ASC
  - type: cards
    name: Shelf
    order: [status]
    groupBy: status
`;

async function open(path: string, mode?: "board" | "source") {
  ws().openTab({ kind: "file", file: ref(path), mode: mode ?? "board" });
  const el = await mount(<FileTab tab={ws().panes[0].tabs[0]} />);
  await until(() => el.querySelector(".base-view, .cm-content, .center.error"), path);
  return el;
}

beforeEach(() => {
  files.clear(); drafts.clear(); calls.length = 0; big = null;
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
  useApp.setState({ route: { page: "notes" }, back: [] });
  docs.useDocuments.setState({ docs: {}, refs: {} });
  stop = startDocumentSync();
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  stop();
});

describe("a base in its tab", () => {
  it("opens as a table with Base, Source and History, display names, file columns and a marked formula, and writes nothing", async () => {
    files.set("Reading.base", BASE);
    const el = await open("Reading.base");
    expect(tabs(el)).toEqual(["Base", "Source", "History"]);
    await until(() => el.querySelector("tbody tr"), "the rows");
    expect(headers(el)).toEqual(["Page", "file.name", "Status", "ppu", "Notebook"]);
    expect([...el.querySelectorAll("tbody tr")].map((r) => [...r.querySelectorAll("td")].map((c) => c.textContent))).toEqual([
      ["Dune", "Dune.md", "reading", "", "Notebook"], ["Emma", "Emma.md", "later", "", "Notebook"],
    ]);
    // The formula is computed (age is missing, so its cells are empty) and nothing is left unsupported.
    expect(el.querySelector('[role="note"]')).toBeNull();
    // The status filter went to the index; the notebook is the file's own.
    const q = calls.find((c) => c.cmd === "index_query")!.args.query as { from: { notebooks: string[] }; where: unknown[] };
    expect(q.from.notebooks).toEqual(["nb-1"]);
    expect(q.where).toEqual([{ prop: "status", op: "ne", value: "done" }]);
    expect(calls.some((c) => c.cmd === "file_save")).toBe(false);
    expect(docs.useDocuments.getState().docs[key("Reading.base")].status).toBe("clean");
  });

  it("shows an inline field as a column and filters on it, and does not offer to edit it", async () => {
    big = [
      { notebook: "nb-1", path: "Dune.md", title: "Dune", sha256: "h1", mtimeMs: 1, props: { status: "reading", author: "Herbert" }, inline: ["author"] },
    ];
    files.set("Inline.base", "filters:\n  and:\n    - 'author != \"Austen\"'\nviews:\n  - type: table\n    name: V\n    order: [status, author]\n");
    const el = await open("Inline.base");
    await until(() => el.querySelector("tbody tr"), "the rows");
    // The filter on the inline field went to the index, which reads inline fields as properties (the mock returns what it left).
    expect((calls.find((c) => c.cmd === "index_query")!.args.query as { where: unknown[] }).where).toEqual([{ prop: "author", op: "ne", value: "Austen" }]);
    expect([...el.querySelectorAll("tbody tr")].map((r) => [...r.querySelectorAll("td")].map((c) => c.textContent))).toEqual([["Dune", "reading", "Herbert", "Notebook"]]);
    const cells = [...el.querySelectorAll("tbody tr td")];
    expect(cells[1].querySelector("button.cell")).not.toBeNull();
    expect(cells[2].querySelector("button.cell")).toBeNull();
  });

  it("switches views, and draws cards in groups", async () => {
    files.set("Reading.base", BASE);
    const el = await open("Reading.base");
    await until(() => el.querySelector("tbody tr"), "the rows");
    const select = el.querySelector<HTMLSelectElement>('select[aria-label="View"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, "1");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await until(() => el.querySelector(".query-card"), "the cards");
    expect([...el.querySelectorAll(".base-group h3")].map((h) => h.textContent)).toEqual(["later 1", "reading 1"]);
  });

  it("an edit through the controls makes the tab dirty without saving it", async () => {
    files.set("Reading.base", BASE);
    const el = await open("Reading.base");
    await until(() => el.querySelector("tbody tr"), "the rows");
    await click(button(el, "Add view"));
    const doc = () => docs.useDocuments.getState().docs[key("Reading.base")];
    expect(doc().status).toBe("dirty");
    expect(doc().text).toBe(`${BASE}  - type: table
    name: View 3
`);
    expect(files.get("Reading.base")).toBe(BASE);
    expect(calls.some((c) => c.cmd === "file_save")).toBe(false);
  });

  it("Source mode shows the YAML text as it is", async () => {
    files.set("Reading.base", BASE);
    const el = await open("Reading.base", "source");
    expect(el.querySelector(".base-view")).toBeNull();
    expect(el.querySelector(".cm-content")!.textContent).toContain("# my reading list");
    expect(el.querySelector(".cm-content")!.textContent).toContain('ppu: "price / age"');
  });

  it("an edit to the columns keeps the comment, the formula and every other line", async () => {
    files.set("Reading.base", BASE);
    const el = await open("Reading.base");
    await until(() => el.querySelector("tbody tr"), "the rows");
    const columns = [...el.querySelectorAll<HTMLInputElement>(".base-edit input")].find((i) => i.value.startsWith("file.name"))!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(columns, "status, file.name");
      columns.dispatchEvent(new Event("input", { bubbles: true }));
      columns.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(docs.useDocuments.getState().docs[key("Reading.base")].text).toBe(BASE.replace("[file.name, status, formula.ppu]", "[status, file.name]"));
  });

  it("names an unsupported filter and says the rows can be wider; applies the rest", async () => {
    files.set("W.base", "views:\n  - type: table\n    name: V\n    filters:\n      and:\n        - file.hasLink(\"Home\")\n        - file.inFolder(\"Books\")\n");
    const el = await open("W.base");
    await until(() => el.querySelector('[role="note"]'), "the note");
    expect(el.querySelector('[role="note"]')!.textContent).toContain("Filter not applied: file.hasLink(\"Home\") (file.hasLink() is not read from the index)");
    expect(el.querySelector('[role="note"]')!.textContent).toContain("wider than in Obsidian");
    // The folder went to the index; the unsupported test was left out of the query, so the rows are not cut by it.
    await until(() => el.querySelector("tbody tr"), "the rows");
    const q = calls.find((c) => c.cmd === "index_query")!.args.query as { from: { folder: string | null }; where: unknown[] };
    expect(q.from.folder).toBe("Books");
    expect(q.where).toEqual([]);
  });

  it("applies an or filter and a file sort over the rows the index returns, up to its 1,000 row cap", async () => {
    files.set("O.base", "views:\n  - type: table\n    name: V\n    order: [file.mtime]\n    filters:\n      or:\n        - 'status == \"reading\"'\n        - 'status == \"x\"'\n    sort:\n      - property: file.mtime\n        direction: DESC\n");
    const el = await open("O.base");
    await until(() => el.querySelector("tbody tr"), "the rows");
    expect([...el.querySelectorAll("tbody tr")].map((r) => r.querySelector("td")!.textContent)).toEqual(["Dune"]);
    expect(el.querySelectorAll("tbody tr")[0].querySelectorAll("td")[1].textContent).toMatch(/^2023-11-1[45] \d\d:\d\d$/);
    const q = calls.find((c) => c.cmd === "index_query")!.args.query as { limit: number; sort: unknown[] };
    expect(q).toMatchObject({ limit: 1000, sort: [] });
  });

  it("says a view type it cannot draw is not supported and draws nothing", async () => {
    files.set("M.base", "views:\n  - type: map\n    name: Places\n");
    const el = await open("M.base");
    await until(() => el.querySelector('[role="note"]'), "the note");
    expect(el.querySelector('[role="note"]')!.textContent).toContain('View "Places" is of type map, which is not supported');
    expect(el.querySelector("table")).toBeNull();
    expect(calls.some((c) => c.cmd === "index_query")).toBe(false);
  });

  it("a text that is not YAML shows the error and Open Source, and is not written", async () => {
    files.set("Bad.base", "views: [\n");
    const el = await open("Bad.base");
    expect(el.querySelector(".base-view .error")!.textContent).toContain("This base cannot be shown: The file is not valid YAML");
    await click(button(el, "Open Source"));
    expect(ws().panes[0].tabs[0].mode).toBe("source");
    expect(calls.some((c) => c.cmd === "file_save")).toBe(false);
  });
});

describe("making and opening a base", () => {
  it("New base makes Untitled.base with one table view and opens it as a base; a second takes a free name", async () => {
    const client = new QueryClient();
    expect(await actions.newBase(client, "nb-1")).toBe("Untitled.base");
    expect(files.get("Untitled.base")).toBe("views:\n  - type: table\n    name: Table\n");
    expect(ws().panes[0].tabs[0]).toMatchObject({ kind: "file", mode: "board", file: { notebook: "nb-1", path: "Untitled.base" } });
    expect(await actions.newBase(client, "nb-1")).toBe("Untitled 2.base");
  });
});

describe("review fixes in the tab (E07, E12, E14)", () => {
  const typeInto = (input: HTMLInputElement, value: string) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value); };
  const field = (el: ParentNode, label: string) => [...el.querySelectorAll<HTMLLabelElement>(".base-edit label")].find((l) => l.textContent?.startsWith(label))!.querySelector("input")!;

  it("says the results may be incomplete when the index returned its cap and a filter ran here, also with no rows left", async () => {
    big = Array.from({ length: 1000 }, (_, i) => ({ notebook: "nb-1", path: `P${i}.md`, title: `P${i}`, sha256: "h", mtimeMs: 1, props: { status: "x" } }));
    files.set("Cap.base", "views:\n  - type: table\n    name: V\n    filters:\n      or:\n        - 'status == \"reading\"'\n        - 'status == \"zz\"'\n");
    const el = await open("Cap.base");
    await until(() => el.textContent?.includes("No page matches this view"), "the empty answer");
    expect(el.textContent).toContain("Only the first 1,000 pages of the notebook were checked");
  });

  it("applies a value typed in a control when the tab is saved, before the save", async () => {
    files.set("Reading.base", BASE);
    const el = await open("Reading.base");
    await until(() => el.querySelector("tbody tr"), "the rows");
    typeInto(field(el, "Columns"), "status");
    await act(async () => { await saveFileTab(key("Reading.base")); });
    await until(() => saves().length === 1, "the save");
    expect(files.get("Reading.base")).toBe(BASE.replace("[file.name, status, formula.ppu]", "[status]"));
  });

  it("does not save, and says why with Open Source, when a typed value is refused", async () => {
    const withExtra = "views:\n  - type: table\n    name: V\n    sort:\n      - property: a\n        direction: ASC\n        extra: 1\n";
    files.set("X.base", withExtra);
    const el = await open("X.base");
    typeInto(field(el, "Sort"), "b desc");
    await act(async () => { await saveFileTab(key("X.base")); });
    expect(saves()).toHaveLength(0);
    expect(docs.useDocuments.getState().docs[key("X.base")].text).toBe(withExtra);
    expect(el.querySelector('[role="alert"]')!.textContent).toContain("fields the controls do not keep");
    await click(button(el.querySelector('[role="alert"]')!, "Open Source"));
    expect(ws().panes[0].tabs[0].mode).toBe("source");
  });
});

describe("formulas, summaries and the list view (OBS-2 Stage H)", () => {
  // A controlled input needs the native setter and an input event before React sees the value.
  const typeInto = (input: HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const rowsOf = (el: ParentNode) => [...el.querySelectorAll("tbody tr")].map((r) => [...r.querySelectorAll("td")].map((c) => c.textContent));
  const FORMULAS = [
    "formulas:", "  double: \"price * 2\"", "  oops: \"1 / 0\"", "views:", "  - type: table", "    name: V",
    "    order: [file.name, price, formula.double, formula.oops]", "    summaries:", "      price: Sum", "      formula.double: Average",
    "    sort:", "      - property: formula.double", "        direction: DESC", "",
  ].join("\n");

  it("draws a formula as a column (an error in a cell, not a crash), sorts by it, and shows the summaries in a footer", async () => {
    files.set("F.base", FORMULAS);
    const el = await open("F.base");
    await until(() => el.querySelector("tbody tr"), "the rows");
    expect(headers(el)).toEqual(["Page", "file.name", "price", "double", "oops", "Notebook"]);
    const rows = rowsOf(el);
    expect(rows[0]).toEqual(["Dune", "Dune.md", "10", "20", "Error: Division by zero", "Notebook"]);
    // A page with no price has an empty formula cell and is last in the sort.
    expect(rows[1][0]).toBe("Emma");
    expect(rows[1][3]).toBe("");
    const foot = [...el.querySelectorAll("tfoot td")].map((c) => c.textContent);
    expect(foot).toEqual(["", "Sum 10", "Average 20", "", ""]);
    expect(el.querySelector("tfoot th")!.textContent).toBe("Summary");
    expect(el.querySelector('[role="note"]')).toBeNull();
    // The sort by a formula ran over the rows here, not in the index.
    expect(calls.find((c) => c.cmd === "index_query")!.args.query).toMatchObject({ sort: [], limit: 1000 });
  });

  it("draws the list view as a bulleted list of page links with the chosen properties", async () => {
    files.set("L.base", "views:\n  - type: list\n    name: L\n    order: [file.name, status]\n    sort:\n      - property: file.name\n        direction: DESC\n");
    const el = await open("L.base");
    await until(() => el.querySelector(".query-list li"), "the list");
    const items = [...el.querySelectorAll(".query-list li")].map((li) => li.textContent);
    expect(items).toEqual(["Emma status later", "Dune status reading"]);
    expect(el.querySelector("table")).toBeNull();
    await click(el.querySelector(".query-list li button.link"));
    expect(useWorkspace.getState().panes[0].tabs.some((t) => t.kind === "file" && t.file?.path === "Emma.md")).toBe(true);
  });

  it("adds a formula and a summary from the controls, keeping the rest of the file, and writes only on Save", async () => {
    const text = "# mine\nunknown: { keep: me }\nviews:\n  - type: table\n    name: V\n    order: [file.name, price]\n";
    files.set("E.base", text);
    const el = await open("E.base");
    await until(() => el.querySelector("tbody tr"), "the rows");
    await typeInto(el.querySelector<HTMLInputElement>('input[aria-label="Formula name"]')!, "triple");
    await typeInto(el.querySelector<HTMLInputElement>('input[aria-label="Formula expression"]')!, "price * 3");
    await click(button(el, "Save formula"));
    expect(saves()).toHaveLength(0);
    expect(docs.useDocuments.getState().docs[key("E.base")].text).toBe(`${text}formulas:\n  triple: 'price * 3'\n`);
  });

  it("refuses a formula that does not parse, says why, and leaves the text as it was", async () => {
    const text = "views:\n  - type: table\n    name: V\n";
    files.set("B.base", text);
    const el = await open("B.base");
    await typeInto(el.querySelector<HTMLInputElement>('input[aria-label="Formula name"]')!, "x");
    await typeInto(el.querySelector<HTMLInputElement>('input[aria-label="Formula expression"]')!, "price *");
    await click(button(el, "Save formula"));
    expect(el.querySelector('[role="alert"]')!.textContent).toContain("The formula is not valid");
    expect(docs.useDocuments.getState().docs[key("B.base")].text).toBe(text);
  });
});

describe("list labels (review fixes of e5a5949)", () => {
  it("shows only links for a list whose columns are the file name, though it sorts by a property (R9)", async () => {
    files.set("N.base", "views:\n  - type: list\n    name: L\n    order: [file.name]\n    sort:\n      - property: status\n");
    const el = await open("N.base");
    await until(() => el.querySelector(".query-list li"), "the list");
    expect([...el.querySelectorAll(".query-list li")].map((li) => li.textContent)).toEqual(["Emma", "Dune"]);
    expect(el.querySelector(".query-list")!.textContent).not.toContain("status");
  });
});
