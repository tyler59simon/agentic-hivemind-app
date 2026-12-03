// @vitest-environment jsdom
// OBS-2 stage I: `![[x.base]]`, `![[x.base#View]]` and a `base` fence drawn in a page in Reading (PageView): the first or the named
// view, a message for an unknown view, a missing or invalid base, a read-only definition, a refresh when the file changes (an open
// tab's unsaved text counts) and when the index changes, and no loop for a base that lists the page that embeds it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const files = new Map<string, string>();
const calls: { cmd: string; args: Record<string, unknown> }[] = [];
const sha = (text: string) => `sha-${text.length}-${text.slice(0, 40)}`;
let indexed: Record<string, unknown>[] = [];
const row = (path: string, props: Record<string, string>) => ({ notebook: "nb-1", path, title: path.replace(/^.*\//, "").replace(/\.md$/, ""), sha256: `h-${path}`, mtimeMs: 1_700_000_000_000, props });
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, a: Record<string, unknown>) => {
    calls.push({ cmd, args: a });
    const path = a?.path as string;
    switch (cmd) {
      case "notebooks_list": return [{ id: "nb-1", path: "C:\\nb", title: "Notebook", added: "" }];
      case "index_query": return indexed;
      case "file_read":
        if (!files.has(path)) throw new Error(`${path} not found`);
        return { text: files.get(path), sha256: sha(files.get(path)!), size: 1, mtimeMs: 1, format: { encoding: "UTF-8", bom: false, eol: "lf" }, readOnly: null, binary: false };
    }
    return null;
  }),
}));

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { PageView } = await import("./PageView");
const { INDEX_KEY } = await import("../../lib/noteindex");
const { notifyFilesChanged } = await import("../../documents/watch");
const docs = await import("../../documents/store");
const { useWorkspace } = await import("../../workspace/store");

const BASE = `filters:
  and:
    - 'status != "done"'
views:
  - type: table
    name: Reading
    order: [file.name, status]
  - type: list
    name: Short
    order: [file.name]
`;

let root: Root | null = null;
let client = new QueryClient();
const FILES = ["Plans.md", "Books/Library.base", "Books/Dune.md"];
const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
async function until(what: () => unknown, label: string) {
  for (let i = 0; i < 200; i++) {
    if (what()) return;
    await wait(20);
  }
  throw new Error(`timed out waiting for ${label}`);
}
async function page(text: string, opts: { notebook?: string; eager?: boolean; folder?: string; files?: string[] } = {}) {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const notebook = "notebook" in opts ? opts.notebook : "nb-1";
  await act(async () => {
    root!.render(<QueryClientProvider client={client}><PageView text={text} tabId="t" onLink={() => {}} eager={opts.eager} pictures={{ folder: opts.folder ?? "", files: opts.files ?? FILES, notebook }} /></QueryClientProvider>);
  });
  return el;
}
const names = (el: ParentNode) => [...el.querySelectorAll("tbody tr td:first-child, .page-list li")].map((c) => c.textContent?.trim());

beforeEach(() => {
  files.clear(); calls.length = 0;
  files.set("Books/Library.base", BASE);
  indexed = [row("Books/Dune.md", { status: "reading" }), row("Plans.md", { status: "later" })];
  client = new QueryClient();
  docs.useDocuments.setState({ docs: {}, refs: {} });
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

describe("a base embedded in Reading", () => {
  it("draws the first view of ![[x.base]] found by name, with no editing controls and an Open base button", async () => {
    const el = await page("Intro\n\n![[Library.base]]\n\nEnd");
    await until(() => el.querySelector("tbody tr"), "the rows");
    expect([...el.querySelectorAll("thead th")].map((h) => h.textContent)).toEqual(["Page", "file.name", "status", "Notebook"]);
    expect(names(el)).toEqual(["Dune", "Plans"]);
    expect(el.querySelector(".base-embed select, .base-embed details, .base-embed .base-bar button:not(.link)")).toBeNull();
    expect(el.querySelector(".base-edit")).toBeNull();
    expect([...el.querySelectorAll("button")].map((b) => b.textContent)).toContain("Open base");
    // Nothing was written: the definition is only read.
    expect(calls.filter((c) => c.cmd === "file_save")).toEqual([]);
  });

  it("draws the view the fragment names, whatever its case, and says which views exist for an unknown one", async () => {
    const el = await page("![[Library.base#short]]\n\n![[Library.base#Missing]]");
    await until(() => el.querySelector(".page-list li, .dv-list li, ul li"), "the list view");
    expect(el.querySelectorAll("thead").length).toBe(0);
    const text = el.textContent ?? "";
    expect(text).toContain("Library.base has no view named Missing");
    expect(text).toContain("Its views: Reading, Short.");
  });

  it("says plainly when the base is missing, is not YAML, or the page is not in a notebook", async () => {
    files.set("Books/Bad.base", "views: [unclosed");
    const el = await page("![[Nowhere.base]]\n\n![[Bad.base]]", { notebook: "nb-1" });
    // Bad.base is not in the notebook's file list, so it is missing too; add it and read again.
    expect(el.textContent).toContain("No base named Nowhere.base is in this notebook.");
    await act(async () => root?.unmount());
    const el2 = document.createElement("div");
    document.body.append(el2);
    root = createRoot(el2);
    await act(async () => {
      root!.render(<QueryClientProvider client={client}><PageView text="![[Bad.base]]" tabId="t" onLink={() => {}} pictures={{ folder: "", files: [...FILES, "Books/Bad.base"], notebook: "nb-1" }} /></QueryClientProvider>);
    });
    await until(() => el2.querySelector(".error"), "the error");
    expect(el2.textContent).toContain("This base cannot be shown");
    const loose = await page("![[Library.base]]", { notebook: undefined });
    expect(loose.textContent).toContain("this page is not in one");
  });

  it("draws a base fence from its own YAML, as its first view", async () => {
    const el = await page("```base\n" + BASE + "```\n");
    await until(() => el.querySelector("tbody tr"), "the rows");
    expect(names(el)).toEqual(["Dune", "Plans"]);
    // A fence has no file to open.
    expect([...el.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Open base");
  });

  it("is read again when the base file changes on disk, and when an open tab's text changes", async () => {
    const el = await page("![[Library.base]]");
    await until(() => el.querySelector("tbody tr"), "the rows");
    expect(el.querySelector("thead")!.textContent).toContain("status");
    files.set("Books/Library.base", BASE.replace("order: [file.name, status]", "order: [file.name]"));
    await act(async () => { notifyFilesChanged({ notebook: "nb-1", paths: ["Books/Library.base"] }); });
    await until(() => el.querySelector("thead") && !el.querySelector("thead")!.textContent!.includes("status"), "the new columns");
    // An open document's unsaved text wins over the disk.
    const key = docs.keyOf({ notebook: "nb-1", path: "Books/Library.base" });
    await act(async () => {
      docs.useDocuments.setState({ docs: { [key]: { status: "ready", text: BASE.replace("order: [file.name, status]", "order: [file.name, price]") } as never }, refs: {} });
    });
    await until(() => el.querySelector("thead")?.textContent?.includes("price"), "the unsaved text");
  });

  it("is read again when the index changes", async () => {
    const el = await page("![[Library.base]]");
    await until(() => el.querySelector("tbody tr"), "the rows");
    expect(names(el)).toEqual(["Dune", "Plans"]);
    indexed = [row("Books/Dune.md", { status: "reading" })];
    await act(async () => { await client.invalidateQueries({ queryKey: [INDEX_KEY] }); });
    await until(() => names(el).length === 1, "the new rows");
    expect(names(el)).toEqual(["Dune"]);
  });

  it("lists the page that embeds it as a link and draws no embed of its own: no loop", async () => {
    const el = await page("![[Library.base]]");
    await until(() => el.querySelector("tbody tr"), "the rows");
    expect(names(el)).toContain("Plans");
    expect(el.querySelectorAll(".base-embed").length).toBe(1);
    expect(calls.filter((c) => c.cmd === "file_read").length).toBe(1);
  });

  it("leaves out the Open button in a copy drawn to export", async () => {
    const el = await page("![[Library.base]]", { eager: true });
    await until(() => el.querySelector("tbody tr"), "the rows");
    expect([...el.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Open base");
  });

  it("finds the base in the page's folder before the notebook's root", async () => {
    files.set("Books.base", BASE.replace("name: Reading", "name: Root"));
    files.set("Projects/Books.base", BASE.replace("name: Reading", "name: Own"));
    const el = await page("![[Books.base#Own]]", { folder: "Projects", files: ["Books.base", "Projects/Books.base", "Projects/Plan.md"] });
    await until(() => el.querySelector("tbody tr"), "the rows");
    expect(calls.filter((c) => c.cmd === "file_read").map((c) => c.args.path)).toEqual(["Projects/Books.base"]);
  });

  it("draws an embed whose name or view holds underscores, which Markdown would read as emphasis", async () => {
    files.set("_Archive_.base", BASE.replace("name: Reading", "name: By _Status_"));
    const el = await page("![[_Archive_.base#By _Status_]]", { files: ["_Archive_.base"] });
    await until(() => el.querySelector("tbody tr"), "the rows");
    expect(el.querySelector(".base-embed")).not.toBeNull();
    expect(el.querySelector("em")).toBeNull();
    expect(calls.filter((c) => c.cmd === "file_read").map((c) => c.args.path)).toEqual(["_Archive_.base"]);
  });
});
