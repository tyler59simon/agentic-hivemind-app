// @vitest-environment jsdom
// PDF-1 Stage D: the annotation sidebar, the note popover, clickable links with back and forward, and the outline. The page data (annotations,
// text, outline, destinations, viewports) is what the real pdf.js reads from a PDF made with pdf-lib (`pdfWithLinks`); only drawing and
// pdf.js's own layers are faked. jsdom lays nothing out, so the cards and the scrolling area get fixed boxes (see `stubLayout`).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { pdfWithDisguisedLinks, pdfWithLinks } from "./annotatedPdf.testutil";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let pdfBytes: Uint8Array;
// The real pdf.js document of the test file, which the fake document answers from.
let real: { getPage(n: number): Promise<any>; getOutline(): Promise<unknown>; getDestination(n: string): Promise<unknown>; getPageIndex(r: unknown): Promise<number> };
let docEpoch = 0;
let realTask: { destroy(): Promise<void> } | undefined;
const opened: string[] = [];
// A test can ask for pdf.js's own annotation layer instead of the fake one.
let realLayer = false;
const invokeLog: { cmd: string }[] = [];

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async (u: string) => { opened.push(u); }) }));
vi.mock("../../lib/pdfjs", () => {
  class FakeTextLayer {
    textDivs: HTMLElement[] = [];
    textContentItemsStr: string[] = [];
    constructor(public o: { textContentSource: { items: { str: string }[] }; container: HTMLElement }) {}
    async render() {
      for (const it of this.o.textContentSource.items) {
        const span = document.createElement("span");
        span.textContent = it.str;
        this.textDivs.push(span);
        this.textContentItemsStr.push(it.str);
        this.o.container.append(span);
      }
    }
    cancel() {}
  }
  // As pdf.js does: one section for each annotation with an anchor in it, bound to the link service.
  class FakeAnnotationLayer {
    constructor(public o: { div: HTMLElement; linkService: { addLinkAttributes(a: HTMLAnchorElement, u: string): void; getDestinationHash(d: unknown): string } }) {}
    async render(p: { annotations: { id: string; subtype: string; url?: string; dest?: unknown }[] }) {
      for (const a of p.annotations) {
        const section = document.createElement("section");
        section.className = `${a.subtype.toLowerCase()}Annotation`;
        section.setAttribute("data-annotation-id", a.id);
        const anchor = document.createElement("a");
        if (a.url) this.o.linkService.addLinkAttributes(anchor, a.url);
        else anchor.href = this.o.linkService.getDestinationHash(a.dest ?? "");
        anchor.onclick = () => false;
        section.append(anchor);
        this.o.div.append(section);
      }
    }
  }
  const pageCache = new Map<string, unknown>();
  const wrap = (n: number, page: any) => {
    const k = `${docEpoch}:${n}`;
    if (!pageCache.has(k)) {
      pageCache.set(k, {
        rotate: page.rotate,
        view: page.view,
        pageNumber: page.pageNumber,
        getViewport: (o: unknown) => page.getViewport(o),
        render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
        getTextContent: () => page.getTextContent(),
        getAnnotations: (o: unknown) => page.getAnnotations(o),
      });
    }
    return pageCache.get(k);
  };
  return {
    loadPdfjs: vi.fn(async () => ({
      PDFDataRangeTransport: class {}, TextLayer: FakeTextLayer,
      AnnotationLayer: realLayer ? (await import("pdfjs-dist/legacy/build/pdf.mjs")).AnnotationLayer : FakeAnnotationLayer,
    })),
    openPdfJsDocument: vi.fn(async () => ({
      promise: Promise.resolve({
        numPages: 2,
        getOutline: () => real.getOutline(),
        getDestination: (n: string) => real.getDestination(n),
        getPageIndex: (r: unknown) => real.getPageIndex(r),
        getPage: async (n: number) => wrap(n, await real.getPage(n)),
      }),
      destroy: async () => {},
    })),
  };
});
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    invokeLog.push({ cmd });
    switch (cmd) {
      case "notebooks_list": return [{ id: "nb-1", path: "C:\\nb", title: "Notebook", added: "" }];
      case "pdf_meta": return { sha256: "sha-pdf-1", size: pdfBytes.byteLength, mtimeMs: 1, readOnly: null, tooLarge: false, signed: false, certified: null };
      case "pdf_bytes": return pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength);
      default: return null;
    }
  }),
}));
Element.prototype.scrollIntoView = () => {};
(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { FileTab } = await import("../notes/FileTab");
const { useWorkspace } = await import("../../workspace/store");
const { usePdfStore, addPdfMarkup, pdfKey } = await import("./store");
const { useToasts } = await import("../../ui/toast");
const { useDocZooms } = await import("../../lib/docZoom");

let root: Root | null = null;
let el: HTMLElement;
const FILE = { notebook: "nb-1", path: "Report.pdf" };
const tab = () => useWorkspace.getState().panes[0].tabs[0];
const settle = (ms = 0) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
async function until(check: () => unknown) {
  for (let i = 0; i < 150; i++) {
    if (check()) return;
    await settle(20);
  }
  throw new Error("timed out: " + el.innerHTML.slice(0, 1500));
}

// Cards are 800 px tall and stacked from 20 px; the scrolling area is 600 px tall with a scroll position the test can read.
const CARD = 800, PAD = 20;
let scrollTop = 0, scrollLeft = 0, viewW = 600, cardW = 600;
const area = () => el.querySelector<HTMLElement>(".pdf-pages-scroll")!;
function stubLayout() {
  Object.defineProperty(area(), "scrollTop", { configurable: true, get: () => scrollTop, set: (v: number) => { scrollTop = v; } });
  Object.defineProperty(area(), "scrollLeft", { configurable: true, get: () => scrollLeft, set: (v: number) => { scrollLeft = v; } });
  Object.defineProperty(area(), "clientWidth", { configurable: true, get: () => viewW });
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const box = (top: number, height: number, left = 0, width = 600) => ({ top, bottom: top + height, height, left, right: left + width, width, x: left, y: top, toJSON() {} }) as DOMRect;
    if (this.classList.contains("pdf-pages-scroll")) return box(0, 600, 0, viewW);
    if (this.dataset.pdfIndex !== undefined) return box(PAD + Number(this.dataset.pdfIndex) * CARD - scrollTop, CARD, -scrollLeft, cardW);
    return box(0, 0);
  };
}
/** The scroll position that puts `frac` down page `index` `margin` px under the top of the area. */
const scrollFor = (index: number, frac: number, margin = 0) => PAD + index * CARD + frac * CARD - margin;

async function mount(mode: "preview" | "edit", linkCount = 9) {
  useWorkspace.getState().openTab({ kind: "file", file: FILE, mode });
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => { root!.render(<QueryClientProvider client={new QueryClient()}><FileTab tab={tab()} /></QueryClientProvider>); });
  await until(() => (linkCount !== 9 || el.querySelectorAll(".pdf-text-layer span").length >= 2) && el.querySelectorAll(".pdf-annot-layer a").length === linkCount);
  stubLayout();
  scrollTop = 0;
  scrollLeft = 0;
  await settle(30);
}

/** Open `bytes` as the test file: the viewer reads them, and the fake pdf.js document answers from the real pdf.js reading of them. */
async function useFile(bytes: Uint8Array) {
  await realTask?.destroy();
  pdfBytes = bytes;
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: bytes.slice(), useWorkerFetch: false, disableFontFace: true });
  realTask = task;
  real = await task.promise as unknown as typeof real;
  docEpoch++;
}

beforeEach(async () => {
  await useFile(await pdfWithLinks());
  realLayer = false;
  scrollLeft = 0;
  viewW = 600;
  cardW = 600;
  opened.length = 0;
  invokeLog.length = 0;
  scrollTop = 0;
  localStorage.clear();
  useDocZooms.setState({ zooms: {}, loose: {} });
  usePdfStore.setState({ sessions: {}, refs: {}, goto: {} });
  useToasts.setState({ items: [] });
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  await realTask?.destroy();
  realTask = undefined;
});

const toolbarButton = (label: string) => [...el.querySelectorAll<HTMLButtonElement>(".pdf-toolbar button")].find((b) => b.textContent?.trim() === label || b.getAttribute("aria-label") === label)!;
const links = () => [...el.querySelectorAll<HTMLAnchorElement>(".pdf-annot-layer a")];
// The links of page 1 from the top: Dest, named destination, https, mailto, javascript, file, Launch, GoToR, NextPage.
const LINK = { dest: 0, named: 1, https: 2, mailto: 3, javascript: 4, file: 5, launch: 6, gotor: 7, next: 8 };
const clickLink = (i: number, init: MouseEventInit = {}) => act(async () => { links()[i].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init })); });
const pageText = () => el.querySelector(".pdf-toolbar .muted")!.textContent;
const toasts = () => useToasts.getState().items.map((t) => t.text);
const key = (init: KeyboardEventInit, target: Element = el.querySelector(".pdf-shell")!) => act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });

describe("the annotation sidebar", () => {
  const openSidebar = async () => { await act(async () => toolbarButton("Annotations").click()); await until(() => el.querySelector(".pdf-annots-entry")); };
  const entries = () => [...el.querySelectorAll<HTMLButtonElement>(".pdf-annots-entry")];

  it("lists every annotation by page in reading order, with author, date, contents, marked text and colour, and leaves out links", async () => {
    await mount("preview");
    await openSidebar();
    const sections = [...el.querySelectorAll(".pdf-annots section")];
    expect(sections.map((s) => s.getAttribute("aria-label"))).toEqual(["Page 1", "Page 2"]);
    expect(sections[0].querySelectorAll("button[data-key]").length).toBe(2);
    const [highlight, note] = [...sections[0].querySelectorAll<HTMLButtonElement>("button[data-key]")];
    expect(highlight.dataset.kind).toBe("Highlight");
    expect(highlight.querySelector(".pdf-annots-kind")!.textContent).toBe("Highlight");
    expect(highlight.querySelector(".pdf-annots-meta")!.textContent).toContain("Reviewer");
    expect(highlight.querySelector("time")!.getAttribute("datetime")).toBe("2026-01-02T03:04:05.000Z");
    expect(highlight.querySelector(".pdf-annots-marked")!.textContent).toBe('"beta"');
    expect(highlight.querySelector(".pdf-annots-text")!.textContent).toBe("check this");
    expect(highlight.querySelector(".pdf-annots-swatch")!.getAttribute("title")).toBe("#ffff00");
    expect(note.dataset.kind).toBe("Text");
    expect(note.querySelector(".pdf-annots-meta")!.textContent).toContain("Ann");
    expect(note.querySelector(".pdf-annots-text")!.textContent).toBe("remember this");
    const [strike] = sections[1].querySelectorAll<HTMLButtonElement>("button[data-key]");
    expect(strike.dataset.kind).toBe("StrikeOut");
    expect(strike.querySelector(".pdf-annots-marked")!.textContent).toBe('"Chapter two"');
    expect(el.querySelector('.pdf-annots [role="status"]')!.textContent).toBe("3 of 3 annotations");
  });

  it("filters by type and by author and searches the contents and the marked text", async () => {
    await mount("preview");
    await openSidebar();
    const set = (sel: HTMLSelectElement | HTMLInputElement, value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(sel), "value")!.set!.call(sel, value);
      sel.dispatchEvent(new Event(sel instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
    });
    const type = el.querySelector<HTMLSelectElement>('select[aria-label="Filter by type"]')!;
    expect([...type.options].map((o) => o.textContent)).toEqual(["All types", "Highlight", "Sticky note", "Strikethrough"]);
    await set(type, "Highlight");
    expect(entries().map((b) => b.dataset.kind)).toEqual(["Highlight"]);
    await set(type, "");
    await set(el.querySelector('select[aria-label="Filter by author"]')!, "Bob");
    expect(entries().map((b) => b.dataset.kind)).toEqual(["StrikeOut"]);
    expect(el.querySelectorAll(".pdf-annots section")).toHaveLength(1);
    await set(el.querySelector('select[aria-label="Filter by author"]')!, "");
    const search = el.querySelector<HTMLInputElement>('input[aria-label="Search annotations"]')!;
    await set(search, "REMEMBER");
    expect(entries().map((b) => b.dataset.kind)).toEqual(["Text"]);
    await set(search, "beta");
    expect(entries().map((b) => b.dataset.kind)).toEqual(["Highlight"]);
    await set(search, "nothing like this");
    expect(entries()).toHaveLength(0);
    expect(el.querySelector('.pdf-annots [role="status"]')!.textContent).toBe("0 of 3 annotations");
  });

  it("moves between the entries with the arrow keys, one tab stop for the list", async () => {
    await mount("preview");
    await openSidebar();
    expect(entries().map((b) => b.tabIndex)).toEqual([0, -1, -1]);
    await act(async () => entries()[0].focus());
    await key({ key: "ArrowDown" }, entries()[0]);
    expect(document.activeElement).toBe(entries()[1]);
    expect(entries().map((b) => b.tabIndex)).toEqual([-1, 0, -1]);
    await key({ key: "End" }, entries()[1]);
    expect(document.activeElement).toBe(entries()[2]);
    await key({ key: "ArrowDown" }, entries()[2]);
    expect(document.activeElement).toBe(entries()[2]);
    await key({ key: "Home" }, entries()[2]);
    expect(document.activeElement).toBe(entries()[0]);
  });

  it("scrolls to the annotation and flashes it in View mode", async () => {
    await mount("preview");
    await openSidebar();
    await act(async () => entries()[1].click());
    await until(() => el.querySelector(".pdf-flash"));
    // The note's top edge is y = 620 on a page 792 pt high; the entry is placed 60 px under the top of the area.
    expect(scrollTop).toBeCloseTo(scrollFor(0, (792 - 620) / 792, 60), 0);
    expect(entries()[1].getAttribute("aria-current")).toBe("true");
    expect(el.querySelector(".pdf-annot-item")).toBeNull();
    await act(async () => entries()[2].click());
    expect(scrollTop).toBeCloseTo(scrollFor(1, (792 - 412) / 792, 60), 0);
    expect(pageText()).toBe("2 / 2");
  });

  it("selects the annotation in Edit mode, with its frame and panel", async () => {
    await mount("edit");
    await openSidebar();
    await act(async () => entries()[0].click());
    await until(() => el.querySelector('[data-annot-item="10R"].on'));
    expect(el.querySelector('.pdf-annot-panel textarea[aria-label="Annotation text"]')).not.toBeNull();
    expect((el.querySelector('.pdf-annot-panel textarea') as HTMLTextAreaElement).value).toBe("check this");
    expect(scrollTop).toBeCloseTo(scrollFor(0, (792 - 712) / 792, 60), 0);
    expect(entries()[0].getAttribute("aria-current")).toBe("true");
  });

  it("lists markup that is not saved yet and marks it as unsaved", async () => {
    await mount("edit");
    act(() => addPdfMarkup(pdfKey(FILE), { id: "hl-1", pageId: "base-1", subtype: "Highlight", quads: [72, 412, 140, 412, 72, 397, 140, 397], color: "#bbf7d0", opacity: 0.4, text: "Chapter", created: "2026-03-05T09:00:00.000Z" }));
    await openSidebar();
    await until(() => entries().length === 4);
    const pending = entries().find((b) => b.dataset.key === "hl-1")!;
    expect(pending.classList.contains("pending")).toBe(true);
    expect(pending.querySelector(".pdf-annots-badge")!.textContent).toBe("Unsaved");
    expect(pending.querySelector(".pdf-annots-meta")!.textContent).toContain("You");
    expect(pending.querySelector(".pdf-annots-marked")!.textContent).toBe('"Chapter"');
    expect(entries().filter((b) => b.querySelector(".pdf-annots-badge"))).toHaveLength(1);
    // The same text as the file's strike-out is below it on page 2: the pending one is the lower of equal tops, listed after it.
    expect(entries().map((b) => b.dataset.key).slice(-2)).toEqual(["21R", "hl-1"]);
  });
});

describe("a note's popover (View mode)", () => {
  const noteButton = () => el.querySelector<HTMLButtonElement>("button[data-note-id]")!;

  it("opens with the note's author, date and text when the icon is clicked, and closes on Escape", async () => {
    await mount("preview");
    expect(el.querySelector(".pdf-note-popover")).toBeNull();
    await act(async () => noteButton().click());
    const pop = el.querySelector<HTMLElement>(".pdf-note-popover")!;
    expect(pop.getAttribute("role")).toBe("dialog");
    expect(pop.textContent).toContain("Ann");
    expect(pop.textContent).toContain("remember this");
    // It is no taller than the room on its side of the icon, and no wider than the page.
    expect(pop.style.maxHeight).toMatch(/^\d+px$/);
    expect(pop.style.width).toMatch(/^\d+px$/);
    expect(noteButton().getAttribute("aria-expanded")).toBe("true");
    await key({ key: "Escape" }, pop);
    expect(el.querySelector(".pdf-note-popover")).toBeNull();
    expect(document.activeElement).toBe(noteButton());
    expect(noteButton().getAttribute("aria-expanded")).toBe("false");
  });

  it("closes on a click elsewhere, and toggles with the icon", async () => {
    await mount("preview");
    await act(async () => noteButton().click());
    await act(async () => noteButton().click());
    expect(el.querySelector(".pdf-note-popover")).toBeNull();
    await act(async () => noteButton().click());
    await act(async () => { el.querySelector(".pdf-page-badge")!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); });
    expect(el.querySelector(".pdf-note-popover")).toBeNull();
  });

  it("is not there in Edit mode, where the icon keeps its title", async () => {
    await mount("edit");
    expect(el.querySelector("button[data-note-id]")).toBeNull();
    expect(el.querySelector(".pdf-note-icon")!.getAttribute("title")).toBe("Ann: remember this");
  });
});

describe("links in View mode", () => {
  it("get a hover cursor (the layer is live) and a title with the target", async () => {
    await mount("preview");
    expect(el.querySelector(".pdf-annot-layer")!.classList.contains("links-live")).toBe(true);
    await until(() => links()[LINK.next].title);
    expect(links().map((a) => a.title)).toEqual([
      "Go to page 2", "Go to page 2", "Open https://example.com/", "Write to someone@example.com",
      "javascript:alert(1) (Hivemind does not open this)", "file:///C:/Windows/System32/calc.exe (Hivemind does not open this)",
      "calc.exe (Hivemind does not open this)", expect.stringContaining("other.pdf"), "Go to the next page",
    ]);
    expect(links().every((a) => a.getAttribute("tabindex") === "0" && a.getAttribute("href") === "#")).toBe(true);
  });

  it("an internal link scrolls to the page and the position and puts the place it left on the Back stack", async () => {
    await mount("preview");
    expect(toolbarButton("Back").disabled).toBe(true);
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => { links()[LINK.dest].dispatchEvent(click); });
    expect(click.defaultPrevented).toBe(true);
    // The destination is page 2 at y = 400 of 792, 8 px under the top of the area.
    await until(() => pageText() === "2 / 2");
    expect(scrollTop).toBeCloseTo(scrollFor(1, (792 - 400) / 792, 8), 0);
    expect(toolbarButton("Back").disabled).toBe(false);
    expect(toolbarButton("Forward").disabled).toBe(true);
    expect(opened).toEqual([]);
  });

  it("a named destination and the NextPage action jump the same way", async () => {
    await mount("preview");
    await clickLink(LINK.named);
    await until(() => pageText() === "2 / 2");
    expect(scrollTop).toBeCloseTo(scrollFor(1, (792 - 400) / 792, 8), 0);
    await act(async () => toolbarButton("Back").click());
    await until(() => pageText() === "1 / 2");
    await clickLink(LINK.next);
    await until(() => pageText() === "2 / 2");
    expect(scrollTop).toBeCloseTo(scrollFor(1, 0, 8), 0);
  });

  it("Back and Forward buttons restore the positions", async () => {
    await mount("preview");
    scrollTop = 100;
    await clickLink(LINK.dest);
    await until(() => pageText() === "2 / 2");
    await act(async () => toolbarButton("Back").click());
    expect(scrollTop).toBeCloseTo(100, 0);
    expect(pageText()).toBe("1 / 2");
    expect(toolbarButton("Back").disabled).toBe(true);
    expect(toolbarButton("Forward").disabled).toBe(false);
    await act(async () => toolbarButton("Forward").click());
    expect(scrollTop).toBeCloseTo(scrollFor(1, (792 - 400) / 792, 8), 0);
    expect(pageText()).toBe("2 / 2");
    expect(toolbarButton("Forward").disabled).toBe(true);
    expect(toolbarButton("Back").disabled).toBe(false);
  });

  it("Alt+Left and Alt+Right do the same, and other Alt keys and plain arrows do not", async () => {
    await mount("preview");
    await clickLink(LINK.dest);
    await until(() => pageText() === "2 / 2");
    const plain = new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true });
    await act(async () => { el.querySelector(".pdf-shell")!.dispatchEvent(plain); });
    expect(pageText()).toBe("2 / 2");
    await key({ key: "ArrowLeft", altKey: true, ctrlKey: true });
    expect(pageText()).toBe("2 / 2");
    const back = new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true, bubbles: true, cancelable: true });
    await act(async () => { el.querySelector(".pdf-shell")!.dispatchEvent(back); });
    expect(back.defaultPrevented).toBe(true);
    expect(pageText()).toBe("1 / 2");
    await key({ key: "ArrowRight", altKey: true });
    expect(pageText()).toBe("2 / 2");
  });

  it("an external https link opens through the opener at once, and is no history", async () => {
    await mount("preview");
    await clickLink(LINK.https);
    expect(opened).toEqual(["https://example.com/"]);
    expect(toolbarButton("Back").disabled).toBe(true);
  });

  it("a mailto link asks first: Cancel opens nothing, Open opens it", async () => {
    await mount("preview");
    await clickLink(LINK.mailto);
    const dialog = () => document.body.querySelector('[role="dialog"][aria-label="Open email link"]');
    expect(dialog()).not.toBeNull();
    expect(dialog()!.textContent).toContain("mailto:someone@example.com");
    expect(opened).toEqual([]);
    await act(async () => [...dialog()!.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!.click());
    expect(dialog()).toBeNull();
    expect(opened).toEqual([]);
    await clickLink(LINK.mailto);
    await act(async () => [...dialog()!.querySelectorAll("button")].find((b) => b.textContent === "Open")!.click());
    expect(opened).toEqual(["mailto:someone@example.com"]);
  });

  it("refuses javascript:, file:, a Launch action and a link to another file, and says so", async () => {
    await mount("preview");
    for (const i of [LINK.javascript, LINK.file, LINK.launch, LINK.gotor]) await clickLink(i);
    expect(opened).toEqual([]);
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(toasts()).toEqual([
      "Links that start with javascript: are not opened.", "Links that start with file: are not opened.",
      "This link opens a file or program, which Hivemind does not do.", "This link opens a file or program, which Hivemind does not do.",
    ]);
    expect(toolbarButton("Back").disabled).toBe(true);
  });

  it("a link to a page that is no longer in the document says so and does not move", async () => {
    await mount("edit");
    // Deleting page 2 leaves the link to it with nowhere to go.
    const { deletePdfPage } = await import("./store");
    act(() => deletePdfPage(pdfKey(FILE), "base-1"));
    await settle(30);
    await act(async () => { links()[LINK.dest].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true })); });
    await until(() => toasts().length);
    expect(toasts()).toEqual(["The page this link points at is no longer in the document."]);
    expect(toolbarButton("Back").disabled).toBe(true);
  });
});

describe("links in Edit mode", () => {
  it("are inert with the Select tool unless Ctrl or Cmd is held, so the editing frames keep working", async () => {
    await mount("edit");
    const layer = () => el.querySelector(".pdf-annot-layer")!;
    expect(layer().classList.contains("links-live")).toBe(false);
    expect(links().every((a) => a.getAttribute("tabindex") === "-1")).toBe(true);
    await clickLink(LINK.https);
    await clickLink(LINK.dest);
    expect(opened).toEqual([]);
    expect(toolbarButton("Back").disabled).toBe(true);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Control", ctrlKey: true })); });
    expect(layer().classList.contains("links-live")).toBe(true);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keyup", { key: "Control" })); });
    expect(layer().classList.contains("links-live")).toBe(false);
  });

  it("are followed with Ctrl (or Cmd) held, and not with another tool", async () => {
    await mount("edit");
    await clickLink(LINK.https, { ctrlKey: true });
    expect(opened).toEqual(["https://example.com/"]);
    await clickLink(LINK.dest, { metaKey: true });
    await until(() => pageText() === "2 / 2");
    expect(toolbarButton("Back").disabled).toBe(false);
    await act(async () => toolbarButton("Back").click());
    await act(async () => [...el.querySelectorAll<HTMLButtonElement>(".pdf-edit-bar button")].find((b) => b.title === "Highlight")!.click());
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Control", ctrlKey: true })); });
    expect(el.querySelector(".pdf-annot-layer")!.classList.contains("links-live")).toBe(false);
  });
});

describe("the outline", () => {
  const openOutline = async () => { await act(async () => toolbarButton("Outline").click()); await until(() => el.querySelector(".pdf-outline")); };
  const outlineButton = (title: string) => [...el.querySelectorAll<HTMLButtonElement>(".pdf-outline button")].find((b) => b.textContent === title)!;

  it("lists the bookmarks, and a click jumps to the page and the point and can be undone with Back", async () => {
    await mount("preview");
    await until(() => toolbarButton("Outline"));
    await openOutline();
    expect([...el.querySelectorAll(".pdf-outline button")].map((b) => b.textContent)).toEqual(["Chapter 1", "Chapter 2", "Section 2.1"]);
    await act(async () => outlineButton("Section 2.1").click());
    // The bookmark's named destination is page 2 at y = 300.
    await until(() => pageText() === "2 / 2");
    expect(scrollTop).toBeCloseTo(scrollFor(1, (792 - 300) / 792, 8), 0);
    expect(toolbarButton("Back").disabled).toBe(false);
    await act(async () => toolbarButton("Back").click());
    expect(pageText()).toBe("1 / 2");
    await act(async () => outlineButton("Chapter 2").click());
    await until(() => pageText() === "2 / 2");
    expect(scrollTop).toBeCloseTo(scrollFor(1, (792 - 400) / 792, 8), 0);
  });
});

describe("addresses that pdf.js reports but that are not URI actions", () => {
  // pdf.js's own AnnotationLayer, not the fake: it draws no anchor for a link it will not follow, and gives a Launch, a GoToR and a script
  // the same `url` as a URI action.
  const byTitle = (start: string) => links().find((a) => a.title.startsWith(start))!;

  it("refuses a Launch, a GoToR and a script whose address is https, and gives the refused javascript: link a target that says why", async () => {
    await useFile(await pdfWithDisguisedLinks());
    realLayer = true;
    await mount("preview", 5);
    await until(() => links().every((a) => a.title));
    expect(links().map((a) => a.title.replace(/#\S* \(/, " (")).sort()).toEqual([
      "Open https://example.com/", "https://js.example/ (Hivemind does not open this)", "https://launch.example/x.exe (Hivemind does not open this)",
      "https://remote.example/other.pdf (Hivemind does not open this)", "javascript:alert(1) (Hivemind does not open this)",
    ].sort());
    for (const start of ["https://launch.example", "https://remote.example", "https://js.example", "javascript:"]) {
      await act(async () => byTitle(start).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
      await until(() => toasts().length);
    }
    expect(opened).toEqual([]);
    expect(toasts()).toEqual([
      "This link opens a file or program, which Hivemind does not do.", "This link opens a file or program, which Hivemind does not do.",
      "Links that run a script are not opened.", "Links that start with javascript: are not opened.",
    ]);
    await act(async () => byTitle("Open https://example.com/").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
    expect(opened).toEqual(["https://example.com/"]);
  });
});

describe("placing a jump", () => {
  it("does not pull the reader back after they scroll, and an older jump does not undo a newer one", async () => {
    await mount("preview");
    await clickLink(LINK.dest);
    await act(async () => { area().dispatchEvent(new Event("wheel", { bubbles: true })); scrollTop = 100; });
    await settle(450);
    expect(scrollTop).toBe(100);
    // Jump and at once go Back: the position of Back stands.
    await clickLink(LINK.dest);
    await act(async () => toolbarButton("Back").click());
    const back = scrollTop;
    await settle(450);
    expect(scrollTop).toBe(back);
  });

  it("pans sideways to a target outside the view and leaves a target inside it", async () => {
    viewW = 200;
    cardW = 1200;
    await mount("preview");
    viewW = 200;
    cardW = 1200;
    await act(async () => toolbarButton("Annotations").click());
    await until(() => el.querySelector(".pdf-annots-entry"));
    const entries = [...el.querySelectorAll<HTMLButtonElement>(".pdf-annots-entry")];
    // The note is at x = 50 of 612: 98 px along the card, inside the 200 px view.
    await act(async () => entries[1].click());
    expect(scrollLeft).toBe(0);
    // The highlight starts at x = 106: 208 px along the card, outside it: the view centres on it.
    await act(async () => entries[0].click());
    expect(scrollLeft).toBeCloseTo((106.02 / 612) * 1200 - 100, 0);
  });
});

describe("back and forward after the pages change", () => {
  const leavePageOne = async () => {
    await mount("edit");
    await clickLink(LINK.dest, { ctrlKey: true });
    await until(() => pageText() === "2 / 2");
  };

  it("find the page they left by its id after a move", async () => {
    const { reorderPdfPages } = await import("./store");
    await leavePageOne();
    act(() => reorderPdfPages(pdfKey(FILE), 0, 1));
    await settle(30);
    // The page the reader left is the second page now; Back goes to it, not to the first.
    await act(async () => toolbarButton("Back").click());
    expect(pageText()).toBe("2 / 2");
  });

  it("skip a page that was deleted", async () => {
    const { deletePdfPage } = await import("./store");
    await leavePageOne();
    act(() => deletePdfPage(pdfKey(FILE), "base-0"));
    await settle(30);
    const at = scrollTop;
    await act(async () => toolbarButton("Back").click());
    expect(scrollTop).toBe(at);
    expect(toolbarButton("Back").disabled).toBe(true);
  });
});

describe("page actions at the ends of the document", () => {
  it("NextPage on the last page does nothing and is no history", async () => {
    await mount("preview");
    await clickLink(LINK.dest);
    await until(() => pageText() === "2 / 2");
    await clickLink(LINK.next);
    expect(pageText()).toBe("2 / 2");
    await act(async () => toolbarButton("Back").click());
    expect(toolbarButton("Back").disabled).toBe(true);
  });
});

describe("links over the editing frames", () => {
  it("come to the front while Ctrl or Cmd is held in Edit mode with the Select tool, and not otherwise", async () => {
    await mount("edit");
    const layer = () => el.querySelector(".pdf-annot-layer")!;
    expect(layer().classList.contains("links-over")).toBe(false);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Control", ctrlKey: true })); });
    expect(layer().classList.contains("links-over")).toBe(true);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keyup", { key: "Control" })); });
    expect(layer().classList.contains("links-over")).toBe(false);
  });

  it("are not raised in View mode, where nothing is above them", async () => {
    await mount("preview");
    expect(el.querySelector(".pdf-annot-layer")!.classList.contains("links-over")).toBe(false);
  });
});

// PDF-2 Stage A: a link that names a place in the PDF, and the links the viewer copies.
describe("links to a place in the PDF", () => {
  const ask = async (place: import("./pdfAnchor").PdfPlace) => {
    const { requestPdfPage } = await import("./store");
    await act(async () => requestPdfPage(FILE, place));
  };
  const written: string[] = [];
  beforeEach(() => {
    written.length = 0;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => { written.push(t); } } });
    window.getSelection()?.removeAllRanges();
  });
  const openSidebar = async () => { await act(async () => toolbarButton("Annotations").click()); await until(() => el.querySelector(".pdf-annots-entry")); };
  const highlightKey = () => el.querySelector<HTMLElement>('.pdf-annots-entry[data-kind="Highlight"]')!.dataset.key!;

  it("marks the text a selection link names, and takes the request", async () => {
    await mount("preview");
    await ask({ page: 1, selection: [0, 6, 0, 10] });
    await until(() => el.querySelector(".pdf-text-layer span.link-hit"));
    expect(el.querySelectorAll(".pdf-text-layer span.link-hit")).toHaveLength(1);
    expect(usePdfStore.getState().goto).toEqual({});
    expect(toasts()).toEqual([]);
  });

  it("marks only the selected characters when the Custom Highlight API is there", async () => {
    const registry = new Map<string, { ranges: Range[] }>();
    (globalThis as any).CSS = { highlights: registry };
    (globalThis as any).Highlight = class { ranges: Range[]; constructor(...r: Range[]) { this.ranges = r; } };
    try {
      await mount("preview");
      await ask({ page: 1, selection: [0, 6, 0, 10] });
      await until(() => registry.get("pdf-link-hit"));
      expect(registry.get("pdf-link-hit")!.ranges.map((r) => r.toString())).toEqual(["beta"]);
      expect(el.querySelector(".pdf-text-layer span.link-hit")).toBeNull();
    } finally {
      delete (globalThis as any).CSS; delete (globalThis as any).Highlight;
    }
  });

  it("does not mark the selection again when the text layer is built again", async () => {
    await mount("edit");
    await ask({ page: 1, selection: [0, 6, 0, 10] });
    await until(() => el.querySelector(".pdf-text-layer span.link-hit"));
    await act(async () => el.querySelector<HTMLButtonElement>('button[title="Rotate page right"]')!.click());
    await settle(100);
    expect(el.querySelector(".pdf-text-layer span")).not.toBeNull();
    expect(el.querySelector(".pdf-text-layer span.link-hit")).toBeNull();
  });

  it("opens the page and says so when the selection no longer fits the text", async () => {
    await mount("preview");
    await ask({ page: 2, selection: [0, 0, 5, 3] });
    await until(() => toasts().length);
    expect(toasts()).toEqual(["That selection is no longer in this PDF. The page is shown."]);
    expect(el.querySelector(".pdf-text-layer span.link-hit")).toBeNull();
  });

  it("flashes the annotation a link names", async () => {
    await mount("preview");
    await openSidebar();
    const id = highlightKey();
    await ask({ page: 1, annotation: id });
    await until(() => el.querySelector(".pdf-flash"));
    expect(toasts()).toEqual([]);
  });

  it("selects the annotation in Edit mode", async () => {
    await mount("edit");
    await openSidebar();
    const id = highlightKey();
    await ask({ page: 1, annotation: id });
    await until(() => el.querySelector(".pdf-flash"));
    expect(el.querySelector(`.pdf-annots-entry.on[data-key="${id}"]`)).not.toBeNull();
  });

  it("opens the page and says so when the annotation is gone, or the page is past the end", async () => {
    await mount("preview");
    await ask({ page: 1, annotation: "999R" });
    await until(() => toasts().length);
    expect(toasts()).toEqual(["That annotation is no longer in this PDF. The page is shown."]);
    useToasts.setState({ items: [] });
    await ask({ page: 9 });
    await until(() => toasts().length);
    expect(toasts()).toEqual(["This PDF has 2 pages, so page 9 was not found."]);
    expect(pageText()).toBe("2 / 2");
  });

  it("copies a link to the page the reader is on", async () => {
    await mount("preview");
    await act(async () => toolbarButton("Copy link").click());
    await until(() => written.length);
    expect(written).toEqual(["[[Report.pdf#page=1|Report.pdf, p. 1]]"]);
    expect(toasts()).toEqual(["Link copied"]);
  });

  it("copies a link to the selected text, with the text as the alias", async () => {
    await mount("preview");
    const text = el.querySelector(".pdf-text-layer span")!.firstChild!;
    await act(async () => { window.getSelection()!.setBaseAndExtent(text, 6, text, 10); });
    await act(async () => toolbarButton("Copy link").click());
    await until(() => written.length);
    expect(written).toEqual(["[[Report.pdf#page=1&selection=0,6,0,10|beta]]"]);
  });

  it("copies a link to an annotation from the sidebar", async () => {
    await mount("preview");
    await openSidebar();
    const id = highlightKey();
    await act(async () => el.querySelector<HTMLButtonElement>('button[aria-label^="Copy link to highlight"]')!.click());
    await until(() => written.length);
    expect(written).toEqual([`[[Report.pdf#page=1&annotation=${id}|beta]]`]);
  });

  it("keeps the list one tab stop and copies the link of the focused row with Ctrl+C", async () => {
    await mount("preview");
    await openSidebar();
    // The rows of the list are one tab stop; the Extract button above them is a control of its own.
    const stops = [...el.querySelectorAll<HTMLButtonElement>(".pdf-annots-entry, .pdf-annots-copy")].filter((b) => b.tabIndex === 0);
    expect(stops).toHaveLength(1);
    expect([...el.querySelectorAll<HTMLButtonElement>(".pdf-annots-copy")].every((b) => b.tabIndex === -1)).toBe(true);
    const id = highlightKey();
    await key({ key: "c", ctrlKey: true }, el.querySelector(`.pdf-annots-entry[data-key="${id}"]`)!);
    await until(() => written.length);
    expect(written).toEqual([`[[Report.pdf#page=1&annotation=${id}|beta]]`]);
  });

  it("refuses a file name a link cannot hold", async () => {
    const was = FILE.path;
    FILE.path = "Invoice #42.pdf";
    try {
      await mount("preview");
      await act(async () => toolbarButton("Copy link").click());
      await settle(20);
      expect(written).toEqual([]);
      expect(toasts().join(" ")).toContain("cannot hold the characters");
    } finally {
      FILE.path = was;
    }
  });

  it("uses the whole path while the folder is still loading", async () => {
    const was = FILE.path;
    FILE.path = "Projects/Report.pdf";
    try {
      await mount("preview");
      await act(async () => toolbarButton("Copy link").click());
      await until(() => written.length);
      expect(written).toEqual(["[[Projects/Report.pdf#page=1|Report.pdf, p. 1]]"]);
    } finally {
      FILE.path = was;
    }
  });

  it("offers the copy button for each annotation that is in the file", async () => {
    await mount("preview");
    await openSidebar();
    expect(el.querySelectorAll(".pdf-annots-copy")).toHaveLength(3);
  });
});
