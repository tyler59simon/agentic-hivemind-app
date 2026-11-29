// @vitest-environment jsdom
// DOCOS-1A: Export to PDF from a Markdown page's menu or the palette's print intent. The page is drawn for print in
// `.print-root` by PrintHost, Rust is asked to save it, and the copy is gone afterwards. Only Markdown pages offer it.
// DOCOS-1E: Export to HTML and Word read the same drawn copy, save through Save As, and list what they left out. Print
// opens the print dialog on the same drawn copy and keeps it until the user is back in the page.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// CodeMirror measures text through ranges, which jsdom does not lay out.
Range.prototype.getClientRects = function () { return [] as unknown as DOMRectList; };
Range.prototype.getBoundingClientRect = function () { return new DOMRect(); };
// jsdom loads no pictures, so one would never count as drawn.
Object.defineProperty(HTMLImageElement.prototype, "complete", { get: () => true, configurable: true });

const files = new Map<string, string>();
type Saved = { notebook: string; path: string };
const exports = vi.hoisted(() => ({ asked: [] as string[], answer: null as Saved | null | Error, printRoot: [] as number[], pictures: [] as (string | null)[][], hold: null as Promise<void> | null,
  saved: [] as { name: string; bytes: Uint8Array }[], inlined: [] as string[], inlinedFor: [] as unknown[], unreadable: new Set<string>(),
  printed: [] as number[], printFails: null as Error | null }));
const grants = vi.hoisted(() => ({ wait: null as Promise<void> | null }));
const toasts = vi.hoisted(() => [] as { text: string; kind?: string }[]);
vi.mock("../../ui/toast", () => ({ toast: (text: string, kind?: string) => { toasts.push({ text, kind }); }, Toasts: () => null }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, a: Record<string, unknown>, opts?: { headers?: Record<string, string> }) => {
    const path = a?.path as string;
    switch (cmd) {
      case "notebooks_list": return [{ id: "nb-1", path: "C:\\nb", title: "Notebook", added: "" }];
      case "notebook_tree": return { entries: [...files.keys()].map((p) => ({ path: p, kind: "page" })), truncated: false };
      case "file_read":
        if (!files.has(path)) throw new Error(`${path} not found`);
        return { text: files.get(path), sha256: `sha-${path}`, size: files.get(path)!.length, mtimeMs: 1, format: { encoding: "UTF-8", bom: false, eol: "lf" }, readOnly: null, binary: false };
      case "asset_base": await grants.wait; return "http://hmfile.localhost/g1/";
      case "file_save_bytes_as":
        exports.saved.push({ name: decodeURIComponent(opts!.headers!.suggested), bytes: a as unknown as Uint8Array });
        if (exports.answer instanceof Error) throw exports.answer;
        return exports.answer && { ...exports.answer, path: decodeURIComponent(opts!.headers!.suggested) };
      case "page_inline_image":
        exports.inlined.push(path);
        exports.inlinedFor.push(a.page);
        if (exports.unreadable.has(path)) throw new Error(`${path} is not a picture Hivemind can inline`);
        return new Uint8Array([1, 2, 3]);
      case "page_print":
        // How many pages the webview shows for print while the print dialog opens.
        exports.printed.push(document.querySelectorAll(".print-root .page-view").length);
        if (exports.printFails) throw exports.printFails;
        return null;
      case "page_export_pdf":
        exports.asked.push(a.suggested as string);
        // How many pages the webview shows for print while Rust prints it.
        exports.printRoot.push(document.querySelectorAll(".print-root .page-view").length);
        exports.pictures.push([...document.querySelectorAll(".print-root img")].map((img) => img.getAttribute("src")));
        await exports.hold;
        if (exports.answer instanceof Error) throw exports.answer;
        return exports.answer;
    }
    return null;
  }),
}));

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { FileTab } = await import("./FileTab");
const { PrintHost, usePrintIntent, usePrintJob } = await import("./printPage");
const { useExportReport } = await import("./exportReport");
const { stringifyEnvelope } = await import("../hmdoc/envelope");
const { useWorkspace } = await import("../../workspace/store");
const { useApp } = await import("../../store");
const docs = await import("../../documents/store");
const { startDocumentSync } = await import("../../documents/sync");

const ws = () => useWorkspace.getState();
let root: Root | null = null;
let host: Root | null = null;
let stop = () => {};

async function until(what: () => unknown, label: string) {
  for (let i = 0; i < 200; i++) {
    if (what()) return;
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  }
  throw new Error(`timed out waiting for ${label}`);
}
const item = (text: string) => [...document.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent?.trim() === text) ?? null;
const click = (el: Element | null) => act(async () => { (el as HTMLElement).click(); });

const client = { current: new QueryClient() };

/** Open `path` in a tab beside the app's print host, which lives in its own root so the tab can go while it exports. */
async function open(path: string, node?: (tab: ReturnType<typeof ws>["panes"][0]["tabs"][0]) => ReactNode, ready = ".cm-content") {
  ws().openTab({ kind: "file", file: { notebook: "nb-1", path }, mode: "source" });
  const tabs = ws().panes[0].tabs;
  const tab = tabs[tabs.length - 1];
  const el = document.createElement("div");
  const hostEl = document.createElement("div");
  document.body.append(el, hostEl);
  root = createRoot(el);
  host = createRoot(hostEl);
  await act(async () => { host!.render(<QueryClientProvider client={client.current}><PrintHost /></QueryClientProvider>); });
  await act(async () => { root!.render(<QueryClientProvider client={client.current}>{node ? node(tab) : <FileTab tab={tab} />}</QueryClientProvider>); });
  await until(() => el.querySelector(ready), path);
  return { el, tab };
}

describe("Export to PDF", () => {
  beforeEach(() => {
    files.clear();
    exports.asked.length = 0; exports.printRoot.length = 0; exports.pictures.length = 0; exports.answer = { notebook: "nb-1", path: "Plan.pdf" }; exports.hold = null;
    exports.saved.length = 0; exports.inlined.length = 0; exports.inlinedFor.length = 0; exports.unreadable.clear();
    grants.wait = null;
    client.current = new QueryClient();
    usePrintJob.setState({ job: null });
    toasts.length = 0;
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
    useApp.setState({ route: { page: "notes" }, back: [] });
    docs.useDocuments.setState({ docs: {}, refs: {} });
    usePrintIntent.setState({ tabId: null });
    stop = startDocumentSync();
  });
  afterEach(async () => {
    await act(async () => root?.unmount());
    await act(async () => host?.unmount());
    root = null; host = null;
    document.body.innerHTML = "";
    stop();
  });

  it("the page's menu draws the page for print, asks Rust to save it as <name>.pdf, says where, and removes the copy", async () => {
    files.set("Plan.md", "# Plan\n\nSome *text*.\n");
    await open("Plan.md");
    await click(document.querySelector('[aria-label="Page actions"]'));
    await click(item("Export to PDF…"));
    await until(() => toasts.length, "the toast");
    expect(exports.asked).toEqual(["Plan.pdf"]);
    expect(exports.printRoot).toEqual([1]);
    expect(toasts).toEqual([{ text: "Saved Plan.pdf", kind: undefined }]);
    // The copy drawn for print is in light colours and is gone once the export ends.
    expect(document.querySelector(".print-root")).toBeNull();
  });

  it("a cancelled save dialog says nothing, and a refusal shows as an error", async () => {
    files.set("Plan.md", "# Plan\n");
    await open("Plan.md");
    exports.answer = null;
    await click(document.querySelector('[aria-label="Page actions"]'));
    await click(item("Export to PDF…"));
    await until(() => exports.asked.length === 1 && !document.querySelector(".print-root"), "the cancelled export");
    expect(toasts).toEqual([]);
    exports.answer = new Error("This is inside a .git folder, which Hivemind does not edit");
    await click(document.querySelector('[aria-label="Page actions"]'));
    await click(item("Export to PDF…"));
    await until(() => toasts.length, "the error");
    expect(toasts).toEqual([{ text: "This is inside a .git folder, which Hivemind does not edit", kind: "error" }]);
  });

  it("the palette's print intent exports the tab it names", async () => {
    files.set("Notes/Daily.markdown", "Today\n");
    exports.answer = { notebook: "nb-1", path: "Notes/Daily.pdf" };
    const { tab } = await open("Notes/Daily.markdown");
    await act(async () => { usePrintIntent.getState().request(tab.id); });
    await until(() => toasts.length, "the toast");
    expect(exports.asked).toEqual(["Daily.pdf"]);
    expect(toasts).toEqual([{ text: "Saved Daily.pdf", kind: undefined }]);
    expect(usePrintIntent.getState().tabId).toBeNull();
  });

  it("runs one export at a time: a second request while the first prints is told to wait (Codex review of f38e4c3, P1)", async () => {
    files.set("Plan.md", "# Plan\n");
    let release = () => {};
    exports.hold = new Promise((r) => { release = r; });
    const { tab } = await open("Plan.md");
    await click(document.querySelector('[aria-label="Page actions"]'));
    await click(item("Export to PDF…"));
    await until(() => exports.asked.length === 1, "the first export");
    await act(async () => { usePrintIntent.getState().request(tab.id); });
    await until(() => toasts.length, "the warning");
    expect(toasts).toEqual([{ text: "Another page is still being exported to PDF", kind: "warn" }]);
    expect(exports.printRoot).toEqual([1]);
    await act(async () => { release(); });
    await until(() => !document.querySelector(".print-root"), "the end of the export");
    expect(exports.asked).toEqual(["Plan.pdf"]);
  });

  it("keeps exporting when the page's tab goes away while the save dialog is open (Codex review of f38e4c3, P2)", async () => {
    files.set("Plan.md", "# Plan\n\nBody\n");
    let release = () => {};
    exports.hold = new Promise((r) => { release = r; });
    await open("Plan.md");
    await click(document.querySelector('[aria-label="Page actions"]'));
    await click(item("Export to PDF…"));
    await until(() => exports.asked.length === 1, "the export");
    await act(async () => root?.unmount());
    root = null;
    expect(document.querySelector(".print-root .page-view")?.textContent).toContain("Body");
    await act(async () => { release(); });
    await until(() => toasts.length, "the toast");
    expect(toasts).toEqual([{ text: "Saved Plan.pdf", kind: undefined }]);
  });

  it("waits for the page's picture prefix before drawing it for print (Codex review of f38e4c3, P2)", async () => {
    files.set("Plan.md", "# Plan\n\n![a](a.png)\n");
    let grant = () => {};
    grants.wait = new Promise((r) => { grant = r; });
    await open("Plan.md");
    await click(document.querySelector('[aria-label="Page actions"]'));
    await click(item("Export to PDF…"));
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(exports.asked).toEqual([]);
    await act(async () => { grant(); });
    await until(() => exports.asked.length === 1, "the export");
    // Drawn as a picture, not the placeholder a page shows before its prefix is known.
    expect(exports.pictures).toEqual([["http://hmfile.localhost/g1/a.png"]]);
  });

  it("shows a PDF saved into the notebook in its tree (Codex review of f38e4c3, P3)", async () => {
    files.set("Plan.md", "# Plan\n");
    await open("Plan.md");
    const invalidate = vi.spyOn(client.current, "invalidateQueries");
    await click(document.querySelector('[aria-label="Page actions"]'));
    await click(item("Export to PDF…"));
    await until(() => toasts.length, "the toast");
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["notebook-tree", "nb-1"] });
  });

  it("is offered only for Markdown pages", async () => {
    files.set("notes.txt", "plain\n");
    await open("notes.txt");
    await click(document.querySelector('[aria-label="Page actions"]'));
    expect(item("Copy path")).not.toBeNull();
    expect(item("Export to PDF…")).toBeNull();
    expect(item("Export to HTML…")).toBeNull();
    expect(item("Export to Word…")).toBeNull();
  });
});

describe("Export to HTML and Word", () => {
  const dialog = () => document.querySelector('[role="dialog"]');
  const lines = () => [...document.querySelectorAll('[role="dialog"] li')].map((li) => li.textContent);
  /** The page's menu, opened, as the labels of its export entries. */
  const exportItems = async () => {
    await click(document.querySelector('[aria-label="Page actions"]'));
    return [...document.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent?.trim()).filter((t) => t?.startsWith("Export"));
  };

  beforeEach(() => {
    files.clear();
    exports.asked.length = 0; exports.saved.length = 0; exports.inlined.length = 0; exports.inlinedFor.length = 0; exports.unreadable.clear(); exports.hold = null;
    exports.answer = { notebook: "nb-1", path: "Plan.html" };
    grants.wait = null;
    client.current = new QueryClient();
    usePrintJob.setState({ job: null });
    toasts.length = 0;
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
    useApp.setState({ route: { page: "notes" }, back: [] });
    docs.useDocuments.setState({ docs: {}, refs: {} });
    usePrintIntent.setState({ tabId: null, kind: "pdf" });
    useExportReport.setState({ shown: null });
    stop = startDocumentSync();
  });
  afterEach(async () => {
    await act(async () => root?.unmount());
    await act(async () => host?.unmount());
    root = null; host = null;
    document.body.innerHTML = "";
    stop();
  });

  it("a Markdown page's menu offers PDF, HTML and Word, in that order", async () => {
    files.set("Plan.md", "# Plan\n");
    await open("Plan.md");
    expect(await exportItems()).toEqual(["Export to PDF…", "Export to HTML…", "Export to Word…"]);
  });

  it("Export to HTML saves one self-contained file through Save As, with its picture inlined, and shows no report when nothing was left out", async () => {
    files.set("Notes/Plan.md", "# Plan\n\nSome *text* and ![chart](chart.png)\n");
    exports.answer = { notebook: "nb-1", path: "Notes/Plan.html" };
    await open("Notes/Plan.md");
    await click(document.querySelector('[aria-label="Page actions"]'));
    await click(item("Export to HTML…"));
    await until(() => toasts.length, "the toast");
    expect(exports.saved.map((f) => f.name)).toEqual(["Plan.html"]);
    expect(exports.inlined).toEqual(["Notes/chart.png"]);
    // The page's own path goes with it, which names a file opened from outside any notebook.
    expect(exports.inlinedFor).toEqual(["Notes/Plan.md"]);
    const html = new TextDecoder().decode(exports.saved[0].bytes);
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain("<title>Plan</title>");
    expect(html).toContain("data:image/png;base64,AQID");
    expect(html).not.toContain("http://hmfile.localhost");
    expect(toasts).toEqual([{ text: "Saved Plan.html", kind: undefined }]);
    expect(dialog()).toBeNull();
    expect(document.querySelector(".print-root")).toBeNull();
  });

  it("Export to HTML lists a picture it could not read, in a dialog after the toast", async () => {
    files.set("Plan.md", "# Plan\n\n![chart](chart.png)\n\n[[Other]]\n");
    exports.unreadable.add("chart.png");
    await open("Plan.md");
    await click(document.querySelector('[aria-label="Page actions"]'));
    await click(item("Export to HTML…"));
    await until(() => dialog(), "the report");
    expect(toasts).toEqual([{ text: "Saved Plan.html", kind: undefined }]);
    expect(dialog()!.getAttribute("aria-label")).toBe("Exported to HTML");
    expect(lines()).toEqual(["Links to other pages (1) are plain text", 'Picture "chart.png" is shown as its text: chart.png is not a picture Hivemind can inline']);
    expect(dialog()!.textContent).toContain("Plan.html");
    await click(dialog()!.querySelector(".actions button"));
    expect(dialog()).toBeNull();
  });

  it("Export to Word saves a .docx and lists what Word cannot hold", async () => {
    files.set("Plan.md", "# Plan\n\nInline $x^2$ here.\n\n- one\n- two\n");
    exports.answer = { notebook: "nb-1", path: "Plan.docx" };
    await open("Plan.md");
    await click(document.querySelector('[aria-label="Page actions"]'));
    await click(item("Export to Word…"));
    await until(() => dialog(), "the report");
    expect(exports.saved.map((f) => f.name)).toEqual(["Plan.docx"]);
    // A .docx is a zip file.
    expect([...exports.saved[0].bytes.slice(0, 2)]).toEqual([0x50, 0x4b]);
    expect(toasts).toEqual([{ text: "Saved Plan.docx", kind: undefined }]);
    expect(dialog()!.getAttribute("aria-label")).toBe("Exported to Word");
    expect(lines()).toEqual(["Math (1) is written as its TeX source"]);
  });

  it("a cancelled save dialog says nothing and shows no report", async () => {
    files.set("Plan.md", "# Plan\n\n![chart](chart.png)\n");
    exports.unreadable.add("chart.png");
    exports.answer = null;
    await open("Plan.md");
    await click(document.querySelector('[aria-label="Page actions"]'));
    await click(item("Export to HTML…"));
    await until(() => exports.saved.length === 1 && !document.querySelector(".print-root"), "the cancelled export");
    expect(toasts).toEqual([]);
    expect(dialog()).toBeNull();
  });

  it("the palette's print intent exports the kind it names", async () => {
    files.set("Notes/Daily.markdown", "Today\n");
    exports.answer = { notebook: "nb-1", path: "Notes/Daily.html" };
    const { tab } = await open("Notes/Daily.markdown");
    await act(async () => { usePrintIntent.getState().request(tab.id, "html"); });
    await until(() => toasts.length, "the toast");
    expect(exports.saved.map((f) => f.name)).toEqual(["Daily.html"]);
    expect(usePrintIntent.getState().tabId).toBeNull();
  });

  it("a second request while one export runs is told which one", async () => {
    files.set("Plan.md", "# Plan\n");
    let release = () => {};
    exports.hold = new Promise((r) => { release = r; });
    const { tab } = await open("Plan.md");
    await click(document.querySelector('[aria-label="Page actions"]'));
    await click(item("Export to PDF…"));
    await until(() => exports.asked.length === 1, "the first export");
    await act(async () => { usePrintIntent.getState().request(tab.id, "docx"); });
    await until(() => toasts.length, "the warning");
    expect(toasts).toEqual([{ text: "Another page is still being exported to PDF", kind: "warn" }]);
    await act(async () => { release(); });
    await until(() => !document.querySelector(".print-root"), "the end of the export");
  });

  it("a rich page offers Word only, and exports through its Markdown", async () => {
    const heading = { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Plan" }] };
    const hello = { type: "paragraph", content: [{ type: "text", text: "Hello" }] };
    files.set("Plan.hmdoc", stringifyEnvelope({ schemaVersion: 1, format: "hivemind-rich", meta: { title: "Plan" }, content: { type: "doc", content: [heading, hello] } } as never));
    exports.answer = { notebook: "nb-1", path: "Plan.docx" };
    await open("Plan.hmdoc", undefined, ".rich-doc");
    expect(await exportItems()).toEqual(["Export to Markdown…", "Export to Word…"]);
    await click(item("Export to Word…"));
    await until(() => toasts.length, "the toast");
    expect(exports.saved.map((f) => f.name)).toEqual(["Plan.docx"]);
    expect(new TextDecoder().decode(exports.saved[0].bytes.slice(0, 2))).toBe("PK");
    expect(dialog()).toBeNull();
  });
});

describe("Print", () => {
  const printRoot = () => document.querySelector(".print-root");

  beforeEach(() => {
    files.clear();
    exports.asked.length = 0; exports.printed.length = 0; exports.printRoot.length = 0; exports.printFails = null; exports.hold = null;
    exports.answer = { notebook: "nb-1", path: "Plan.pdf" };
    grants.wait = null;
    client.current = new QueryClient();
    usePrintJob.setState({ job: null });
    toasts.length = 0;
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
    useApp.setState({ route: { page: "notes" }, back: [] });
    docs.useDocuments.setState({ docs: {}, refs: {} });
    usePrintIntent.setState({ tabId: null, kind: "pdf" });
    stop = startDocumentSync();
  });
  afterEach(async () => {
    await act(async () => root?.unmount());
    await act(async () => host?.unmount());
    root = null; host = null;
    document.body.innerHTML = "";
    stop();
  });

  it("the page's menu draws the page, opens the print dialog on it, and keeps it until the user is back in the page", async () => {
    files.set("Plan.md", "# Plan\n\nSome *text*.\n");
    await open("Plan.md");
    await click(document.querySelector('[aria-label="Page actions"]'));
    await click(item("Print…"));
    await until(() => exports.printed.length, "the print dialog");
    expect(exports.printed).toEqual([1]);
    // The dialog is up and nothing was saved, so there is no toast, but the preview can still redraw from the copy.
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(printRoot()).not.toBeNull();
    expect(usePrintJob.getState().job).not.toBeNull();
    await act(async () => { window.dispatchEvent(new Event("pointerdown")); });
    await until(() => !printRoot(), "the end of the print");
    expect(usePrintJob.getState().job).toBeNull();
    expect(toasts).toEqual([]);
    expect(exports.asked).toEqual([]);
  });

  it("a key press in the page also ends the wait", async () => {
    files.set("Plan.md", "# Plan\n");
    await open("Plan.md");
    await click(document.querySelector('[aria-label="Page actions"]'));
    await click(item("Print…"));
    await until(() => exports.printed.length, "the print dialog");
    await act(async () => { window.dispatchEvent(new Event("keydown")); });
    await until(() => !printRoot(), "the end of the print");
  });

  it("a refusal from the print dialog shows as an error and removes the copy", async () => {
    files.set("Plan.md", "# Plan\n");
    exports.printFails = new Error("This WebView2 runtime cannot show the print dialog; update Microsoft Edge WebView2 and try again");
    await open("Plan.md");
    await click(document.querySelector('[aria-label="Page actions"]'));
    await click(item("Print…"));
    await until(() => toasts.length, "the error");
    expect(toasts).toEqual([{ text: "This WebView2 runtime cannot show the print dialog; update Microsoft Edge WebView2 and try again", kind: "error" }]);
    await until(() => !printRoot(), "the end of the print");
    expect(usePrintJob.getState().job).toBeNull();
  });

  it("the palette's print intent prints the tab it names", async () => {
    files.set("Notes/Daily.markdown", "Today\n");
    const { tab } = await open("Notes/Daily.markdown");
    await act(async () => { usePrintIntent.getState().request(tab.id, "print"); });
    await until(() => exports.printed.length, "the print dialog");
    expect(exports.printed).toEqual([1]);
    expect(usePrintIntent.getState().tabId).toBeNull();
  });

  it("an export started while the print dialog is open replaces the waiting copy instead of being refused", async () => {
    files.set("Plan.md", "# Plan\n");
    await open("Plan.md");
    await click(document.querySelector('[aria-label="Page actions"]'));
    await click(item("Print…"));
    await until(() => exports.printed.length, "the print dialog");
    await click(document.querySelector('[aria-label="Page actions"]'));
    await click(item("Export to PDF…"));
    await until(() => toasts.length, "the toast");
    expect(toasts).toEqual([{ text: "Saved Plan.pdf", kind: undefined }]);
    // One copy was drawn for the PDF, not two, and the ended print did not take the new job's copy away.
    expect(exports.printRoot).toEqual([1]);
    await until(() => !printRoot(), "the end of the export");
  });

  it("is offered only for Markdown pages", async () => {
    files.set("notes.txt", "plain\n");
    await open("notes.txt");
    await click(document.querySelector('[aria-label="Page actions"]'));
    expect(item("Copy path")).not.toBeNull();
    expect(item("Print…")).toBeNull();
  });

  it("is not offered for a rich page", async () => {
    const hello = { type: "paragraph", content: [{ type: "text", text: "Hello" }] };
    files.set("Plan.hmdoc", stringifyEnvelope({ schemaVersion: 1, format: "hivemind-rich", meta: { title: "Plan" }, content: { type: "doc", content: [hello] } } as never));
    await open("Plan.hmdoc", undefined, ".rich-doc");
    await click(document.querySelector('[aria-label="Page actions"]'));
    expect(item("Export to Word…")).not.toBeNull();
    expect(item("Print…")).toBeNull();
  });
});
