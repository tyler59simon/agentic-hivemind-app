// @vitest-environment jsdom
// Document zoom (DOC-ZOOM): the pane body of a zoomable document tab carries --doc-zoom and the markers that hand Ctrl+wheel and
// the zoom keys to the document. File tabs are the real ones, in every mode; notes and new notes are stand-ins.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// CodeMirror measures text through ranges, which jsdom does not lay out.
Range.prototype.getClientRects = function () { return [] as unknown as DOMRectList; };
Range.prototype.getBoundingClientRect = function () { return new DOMRect(); };
Element.prototype.scrollIntoView = () => {};

// jsdom lays nothing out: the pane body is as wide as a test says, and a ResizeObserver runs when a test asks.
const layout = { width: 1728 };
Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get() { return this.classList?.contains("pane-body") ? layout.width : 0; } });
const observers = new Set<() => void>();
class FakeResizeObserver {
  constructor(private cb: () => void) {}
  observe() { observers.add(this.cb); }
  unobserve() {}
  disconnect() { observers.delete(this.cb); }
}
(globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeResizeObserver;
const resize = (width: number) => act(async () => { layout.width = width; observers.forEach((cb) => cb()); });

const files = new Map<string, string>([["A.md", "# A\n\ntext\n"], ["B.txt", "plain\n"], ["P.hmdoc", "{}"], ["BIN.dat", ""], ["HUGE.md", ""]]);
const asked: string[] = [];
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, a: Record<string, unknown>) => {
    asked.push(cmd);
    const path = a?.path as string;
    switch (cmd) {
      case "notebooks_list": return [{ id: "nb-1", path: "C:\\nb", title: "Notebook", added: "" }];
      case "notebook_tree": return { entries: [...files.keys()].map((p) => ({ path: p, kind: "page" })), truncated: false };
      case "file_read":
        // A file of bytes that are not text opens in the hex viewer by itself.
        if (path === "HUGE.md") throw new Error("HUGE.md is larger than 64 MB: open it in the large file viewer");
        if (path === "BIN.dat") return { text: "", sha256: "sha", size: 1, mtimeMs: 1, format: { encoding: "UTF-8", bom: false, eol: "lf" }, readOnly: "This file is binary", binary: true };
        return { text: files.get(path) ?? "", sha256: "sha", size: 1, mtimeMs: 1, format: { encoding: "UTF-8", bom: false, eol: "lf" }, readOnly: null, binary: false };
      case "asset_base": return "http://hmfile.localhost/g1/";
      case "ui_zoom_set": return a.zoom;
      case "bigfile_open": throw new Error("the viewer is not under test");
    }
    return null;
  }),
}));
// A memory note and a new note need Living Memory; their tab content is not what is under test.
vi.mock("../features/editor/NoteTab", () => ({ NoteTab: () => <div className="note-page" /> }));
vi.mock("../features/editor/NewNote", () => ({ NewNote: () => <article className="note editing" /> }));

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { Workspace } = await import("./Workspace");
const { useWorkspace } = await import("./store");
const { useApp } = await import("../store");
const { applyDocZoomDefault, docZoomOf, setDocZoomOf, useDocZooms, useShownZoom } = await import("../lib/docZoom");
const { applyType } = await import("../lib/typography");
const { initZoom } = await import("../lib/zoom");
const docs = await import("../documents/store");
const { startDocumentSync } = await import("../documents/sync");

const ws = () => useWorkspace.getState();
const file = (path: string) => ({ notebook: "nb-1", path });
let root: Root | null = null;
let stop = () => {};
let stopZoom = () => {};
let el: HTMLElement;

const settle = () => act(async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); });
async function mount() {
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => { root!.render(<QueryClientProvider client={new QueryClient()}><Workspace /></QueryClientProvider>); });
  await settle();
}
const body = (n = 0) => el.querySelectorAll<HTMLElement>(".pane-body")[n];
const zoomVar = (n = 0) => body(n).style.getPropertyValue("--doc-zoom");
const show = async (tabId: string) => { await act(async () => ws().activate("p0", tabId)); await settle(); };
const tabs = () => [
  { id: "read", kind: "file" as const, file: file("A.md"), mode: "reading" as const },
  { id: "live", kind: "file" as const, file: file("A.md"), mode: "live" as const },
  { id: "src", kind: "file" as const, file: file("A.md"), mode: "source" as const },
  { id: "text", kind: "file" as const, file: file("B.txt") },
  { id: "page", kind: "file" as const, file: file("P.hmdoc") },
  { id: "note", kind: "note" as const, ref: "d:1", mode: "reading" as const },
  { id: "new", kind: "new-note" as const },
  { id: "newfile", kind: "new-file" as const },
  { id: "pdf", kind: "file" as const, file: file("R.pdf") },
  { id: "docx", kind: "file" as const, file: file("W.docx"), mode: "preview" as const },
  { id: "docxedit", kind: "file" as const, file: file("W.docx"), mode: "edit" as const },
  { id: "bin", kind: "file" as const, file: file("BIN.dat") },
  // Opened the way openPage opens a file: with the mode of an editor, whatever the file turns out to be.
  { id: "binsrc", kind: "file" as const, file: file("BIN.dat"), mode: "source" as const },
  { id: "huge", kind: "file" as const, file: file("HUGE.md"), mode: "live" as const },
];

beforeEach(() => {
  (window as unknown as { __TAURI_INTERNALS__: object }).__TAURI_INTERNALS__ = {};
  layout.width = 1728;
  asked.length = 0;
  localStorage.clear();
  applyDocZoomDefault(1, false);
  applyType("doc_width", "normal", false);
  useDocZooms.setState({ zooms: {}, loose: {} });
  useShownZoom.setState({ byTab: {} });
  useWorkspace.setState({ panes: [{ id: "p0", tabs: tabs(), active: "read" }], focused: "p0", dirty: {}, reveal: null });
  useApp.setState({ route: { page: "notes" }, back: [] });
  docs.useDocuments.setState({ docs: {}, refs: {} });
  stop = startDocumentSync();
  stopZoom = initZoom();
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  stop();
  stopZoom();
  delete (window as unknown as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__;
  applyType("doc_width", "normal", false);
});

const ZOOMABLE = ["read", "live", "src", "text", "note", "new", "newfile"];

describe("the pane of a document tab", () => {
  it("carries --doc-zoom and the markers for every zoomable kind of tab, at the default zoom", async () => {
    applyDocZoomDefault(1.25, false);
    await mount();
    for (const id of ZOOMABLE) {
      await show(id);
      expect([id, zoomVar(), body().hasAttribute("data-doc-zoom"), body().hasAttribute("data-own-zoom"), body().hasAttribute("data-own-zoom-keys")]).toEqual([id, "1.25", true, true, true]);
    }
  });

  it("carries nothing for a rich page, or when no tab is open", async () => {
    await mount();
    await show("page");
    expect([zoomVar(), body().hasAttribute("data-doc-zoom"), body().hasAttribute("data-own-zoom"), body().hasAttribute("data-own-zoom-keys")]).toEqual(["", false, false, false]);
    await act(async () => useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }] }));
    expect(el.querySelector("[data-doc-zoom]")).toBeNull();
    expect(body().style.getPropertyValue("--doc-zoom")).toBe("");
  });

  it("never marks the tab bar or the pane around the body", async () => {
    await mount();
    expect(el.querySelectorAll("[data-doc-zoom]")).toHaveLength(1);
    expect(el.querySelector(".note-tabs")!.closest("[data-doc-zoom]")).toBeNull();
    expect(el.querySelector(".pane")!.hasAttribute("data-doc-zoom")).toBe(false);
  });

  it("follows the document, not the tab: every tab of a file shares it and another file keeps the default", async () => {
    await mount();
    await act(async () => setDocZoomOf(ws().panes[0].tabs[0], 1.5));
    for (const id of ["read", "live", "src"]) {
      await show(id);
      expect([id, zoomVar()]).toEqual([id, "1.5"]);
    }
    await show("text");
    expect(zoomVar()).toBe("1");
    await act(async () => setDocZoomOf(ws().panes[0].tabs[3], 0.75));
    expect(zoomVar()).toBe("0.75");
    await show("live");
    expect(zoomVar()).toBe("1.5");
  });

  it("keeps the zoom of a new note per tab, apart from the others", async () => {
    await mount();
    await show("new");
    await act(async () => setDocZoomOf(ws().panes[0].tabs[6], 2));
    expect(zoomVar()).toBe("2");
    await show("newfile");
    expect(zoomVar()).toBe("1");
  });

  it("restores the zoom when a closed file is opened again", async () => {
    await mount();
    await show("live");
    await act(async () => setDocZoomOf(ws().panes[0].tabs[1], 1.75));
    await act(async () => { for (const id of ["read", "live", "src"]) ws().closeTab("p0", id); });
    await settle();
    await act(async () => ws().openTab({ kind: "file", file: file("A.md"), mode: "live" }));
    await settle();
    expect(zoomVar()).toBe("1.75");
  });

  it("shows a split of the same document at the same zoom, and a change in one shows in the other", async () => {
    await mount();
    await show("live");
    await act(async () => ws().split());
    await settle();
    expect(el.querySelectorAll(".pane-body")).toHaveLength(2);
    await act(async () => setDocZoomOf(ws().panes[0].tabs.find((t) => t.id === "live")!, 2));
    expect([zoomVar(0), zoomVar(1)]).toEqual(["2", "2"]);
    // The other pane's wheel changes the one document, so both panes follow.
    await act(async () => { body(1).dispatchEvent(new WheelEvent("wheel", { ctrlKey: true, deltaY: 100, bubbles: true, cancelable: true })); });
    expect([zoomVar(0), zoomVar(1)]).toEqual(["1.75", "1.75"]);
  });
});

describe("Fit width and Fit page", () => {
  const fit = async (id: string, mode: "fit-width" | "fit-page" = "fit-width") => {
    await show(id);
    await act(async () => setDocZoomOf(ws().panes[0].tabs.find((t) => t.id === id)!, mode));
  };

  it("makes the column of a Markdown page fill the pane: the pane width over the Document width", async () => {
    await mount();
    await fit("live");   // Normal is 54rem, 864 px at 16 px a rem; the pane is 1728 px
    expect(zoomVar()).toBe("2");
    expect(useShownZoom.getState().byTab.live).toBe(2);
    await resize(1296);
    expect(zoomVar()).toBe("1.5");
    await resize(432);
    expect(zoomVar()).toBe("0.5");   // held to the range
    await resize(10000);
    expect(zoomVar()).toBe("3");
  });

  it("treats Fit page as Fit width for a document without pages, and follows a change of the Document width", async () => {
    await mount();
    await fit("read", "fit-page");
    expect(zoomVar()).toBe("2");
    await act(async () => applyType("doc_width", "narrow", false));   // 46rem, 736 px
    expect(zoomVar()).toBe(String(1728 / 736));
    await act(async () => applyType("doc_width", "wide", false));     // 72rem, 1152 px
    expect(zoomVar()).toBe("1.5");
  });

  it("is 100% when the Document width is Full, and for code and text files and notes without a column", async () => {
    await mount();
    await fit("live");
    await act(async () => applyType("doc_width", "full", false));
    expect(zoomVar()).toBe("1");
    await act(async () => applyType("doc_width", "normal", false));
    expect(zoomVar()).toBe("2");
    await fit("text");
    expect(zoomVar()).toBe("1");
    await fit("newfile");
    expect(zoomVar()).toBe("1");
    await fit("note");
    expect(zoomVar()).toBe("2");
  });

  it("steps from what the pane draws, not from the mode", async () => {
    await mount();
    await fit("live");
    await resize(1296);   // draws at 1.5
    await act(async () => { body().dispatchEvent(new WheelEvent("wheel", { ctrlKey: true, deltaY: 100, bubbles: true, cancelable: true })); });
    expect(zoomVar()).toBe("1.25");
  });
});

describe("Ctrl+wheel and the zoom keys", () => {
  const wheel = (target: Element, deltaY: number) => {
    const e = new WheelEvent("wheel", { ctrlKey: true, deltaY, bubbles: true, cancelable: true });
    target.dispatchEvent(e);
    return e;
  };
  const key = (target: Element, init: KeyboardEventInit) => {
    const e = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(e);
    return e;
  };
  const windowZooms = () => asked.filter((c) => c === "ui_zoom_set").length;

  it("zoom the document, not the window, while the pointer or focus is in the pane", async () => {
    await mount();
    await show("live");
    const inside = body().querySelector(".note-page") ?? body();
    let e!: WheelEvent;
    await act(async () => { e = wheel(inside, -100); });
    expect(e.defaultPrevented).toBe(true);
    expect(zoomVar()).toBe("1.1");
    await act(async () => { wheel(inside, 100); wheel(inside, 100); });
    expect(zoomVar()).toBe("0.9");
    await act(async () => { key(inside, { key: "=", ctrlKey: true }); });
    expect(zoomVar()).toBe("1");
    await act(async () => { key(inside, { key: "=", ctrlKey: true }); key(inside, { key: "=", ctrlKey: true }); });
    expect(zoomVar()).toBe("1.25");
    await act(async () => { key(inside, { key: "-", ctrlKey: true }); });
    expect(zoomVar()).toBe("1.1");
    await act(async () => { key(inside, { key: "0", ctrlKey: true }); });
    expect(zoomVar()).toBe("1");
    expect(useDocZooms.getState().zooms["file:nb-1:A.md"]).toBe(1);
    expect(windowZooms()).toBe(0);
  });

  it("add up small wheel steps before they move a level", async () => {
    await mount();
    await show("live");
    await act(async () => { wheel(body(), -40); wheel(body(), -40); });
    expect(zoomVar()).toBe("1");
    await act(async () => { wheel(body(), -40); });
    expect(zoomVar()).toBe("1.1");
  });

  it("zoom the window outside the pane, as before", async () => {
    await mount();
    await show("live");
    await act(async () => { wheel(el.querySelector(".note-tabs")!, -100); });
    await act(async () => { key(document.body, { key: "=", ctrlKey: true }); });
    await settle();
    expect(windowZooms()).toBe(2);
    expect(zoomVar()).toBe("1");
  });

  it("leave a view inside the pane that zooms itself alone", async () => {
    await mount();
    await show("live");
    const board = document.createElement("div");
    board.setAttribute("data-own-zoom", "");
    board.setAttribute("data-own-zoom-keys", "");
    const input = document.createElement("input");
    board.append(input);
    body().append(board);
    const seen: boolean[] = [];
    board.addEventListener("wheel", (e) => seen.push(e.defaultPrevented));
    await act(async () => { wheel(input, -100); key(input, { key: "=", ctrlKey: true }); });
    await settle();
    expect(zoomVar()).toBe("1");
    expect(windowZooms()).toBe(0);
    expect(seen).toEqual([false]);   // nobody above it took the wheel
    board.remove();
  });

  it("do nothing for a tab that does not zoom as a document (the window zooms)", async () => {
    await mount();
    await show("page");
    await act(async () => { wheel(body(), -100); });
    await settle();
    expect(windowZooms()).toBe(1);
  });
});

describe("PDF and Word preview tabs", () => {
  const wheel = (target: Element, deltaY: number) => { target.dispatchEvent(new WheelEvent("wheel", { ctrlKey: true, deltaY, bubbles: true, cancelable: true })); };

  it("get the markers, so the wheel and the zoom keys zoom them, but no --doc-zoom: they scale their own pages", async () => {
    await mount();
    for (const id of ["pdf", "docx"]) {
      await show(id);
      expect([id, zoomVar(), body().hasAttribute("data-doc-zoom"), body().hasAttribute("data-own-zoom"), body().hasAttribute("data-own-zoom-keys")]).toEqual([id, "", true, true, true]);
    }
  });

  it("do not zoom the Word editor, which has no zoom to drive: the markers are not there", async () => {
    await mount();
    await show("docxedit");
    expect([zoomVar(), body().hasAttribute("data-doc-zoom"), body().hasAttribute("data-own-zoom")]).toEqual(["", false, false]);
  });

  it("step the PDF's own zoom on Ctrl+wheel inside it, and do not call ui_zoom_set", async () => {
    await mount();
    await show("pdf");
    const pdf = ws().panes[0].tabs.find((t) => t.id === "pdf")!;
    expect(docZoomOf(pdf)).toBe(1);
    await act(async () => { wheel(body(), -100); });
    expect(docZoomOf(pdf)).toBe(1.1);
    // The view reports what a fit mode draws at; the next step goes from there.
    await act(async () => { setDocZoomOf(pdf, "fit-width"); useShownZoom.getState().show("pdf", 1.3); });
    await act(async () => { wheel(body(), 100); });
    expect(docZoomOf(pdf)).toBe(1.25);
    expect(zoomVar()).toBe("");
    expect(asked.filter((c) => c === "ui_zoom_set")).toHaveLength(0);
  });

  it("keep the report the view made: the pane does not clear it", async () => {
    await mount();
    await show("pdf");
    await act(async () => { useShownZoom.getState().show("pdf", 1.75); });
    await settle();
    expect(useShownZoom.getState().byTab.pdf).toBe(1.75);
  });
});

describe("a file that opens in the hex viewer by itself", () => {
  it("is not a zoomable document: the wheel zooms the window, as before", async () => {
    await mount();
    await show("bin");
    await settle();
    expect(body().hasAttribute("data-doc-zoom")).toBe(false);
    await act(async () => { body().dispatchEvent(new WheelEvent("wheel", { ctrlKey: true, deltaY: -100, bubbles: true, cancelable: true })); });
    await settle();
    expect(asked.filter((c) => c === "ui_zoom_set")).toHaveLength(1);
  });
});

describe("a file that opens in a viewer although its tab has an editor's mode", () => {
  it("a binary file in the hex view leaves the wheel to the window, also when opened in Source", async () => {
    await mount();
    await show("binsrc");
    await settle();
    expect([body().hasAttribute("data-doc-zoom"), zoomVar()]).toEqual([false, ""]);
    await act(async () => { body().dispatchEvent(new WheelEvent("wheel", { ctrlKey: true, deltaY: -100, bubbles: true, cancelable: true })); });
    await settle();
    expect(asked.filter((c) => c === "ui_zoom_set")).toHaveLength(1);
  });

  it("an oversized Markdown file in the large file viewer is zoomed with no Markdown column: Fit width is 100%", async () => {
    await mount();
    await show("huge");
    await settle();
    expect(body().hasAttribute("data-doc-zoom")).toBe(true);
    await act(async () => setDocZoomOf(ws().panes[0].tabs.find((t) => t.id === "huge")!, "fit-width"));
    expect(zoomVar()).toBe("1");
    // A Markdown page in Live mode still fills the pane with its column.
    await show("live");
    await act(async () => setDocZoomOf(ws().panes[0].tabs.find((t) => t.id === "live")!, "fit-width"));
    expect(zoomVar()).toBe("2");
  });
});

describe("the zoom control in a file's header", () => {
  const control = () => body().querySelector<HTMLElement>(".zoom-control");
  const press = async (label: string) => { await act(async () => body().querySelector<HTMLButtonElement>(`.zoom-control button[aria-label="${label}"]`)!.click()); };

  it("is in the header of a Markdown page in every mode and of a text file, and not of a rich page", async () => {
    await mount();
    for (const id of ["read", "live", "src", "text"]) {
      await show(id);
      expect([id, body().querySelectorAll(".zoom-control").length]).toEqual([id, 1]);
    }
    await show("page");
    expect(control()).toBeNull();
  });

  it("shows what the pane draws and changes the zoom of the document", async () => {
    await mount();
    await show("live");
    expect(control()!.querySelector("[role=status]")!.textContent).toBe("100%");
    await press("Zoom in");
    expect(zoomVar()).toBe("1.1");
    expect(control()!.querySelector("[role=status]")!.textContent).toBe("110%");
    await press("Zoom out");
    await press("Zoom out");
    expect(zoomVar()).toBe("0.9");
    // A fit mode shows the percent it comes to, and a step goes from there.
    await act(async () => setDocZoomOf(ws().panes[0].tabs[1], "fit-width"));
    expect(control()!.querySelector("[role=status]")!.textContent).toBe("200%");
    await press("Zoom out");
    expect(zoomVar()).toBe("1.75");
  });
});
