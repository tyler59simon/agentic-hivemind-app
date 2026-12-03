// @vitest-environment jsdom
// PDF-3 Stage E: Print in the PDF tab's more menu and from the palette's intent. The saved file is printed; unsaved changes stop it.
import { PDFDocument } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let samplePdfBytes: Uint8Array;
const calls: { cmd: string; args: unknown }[] = [];
const drawn: number[] = [];
let printedWith: { pictures: number; open: boolean } | null = null;
const toasts: string[] = [];
let printFails = false;

function mockDocTask() {
  return {
    promise: Promise.resolve({
      numPages: 3,
      getOutline: async () => null,
      getPage: async (n: number) => ({
        rotate: 0,
        getViewport: ({ scale }: { scale: number }) => ({
          width: 612 * scale, height: 792 * scale, scale, transform: [scale, 0, 0, -scale, 0, 792 * scale],
          convertToPdfPoint: (vx: number, vy: number) => [vx / scale, 792 - vy / scale],
          convertToViewportPoint: (px: number, py: number) => [px * scale, (792 - py) * scale],
        }),
        render: (p?: { intent?: string }) => { if (p?.intent === "print") drawn.push(n); return { promise: Promise.resolve(), cancel: () => {} }; },
        cleanup: () => {},
        getTextContent: async () => ({ items: [] }),
      }),
    }),
    destroy: async () => {},
  };
}
vi.mock("../../lib/pdfjs", () => ({
  loadPdfjs: vi.fn(async () => ({ PDFDataRangeTransport: class { constructor(public length: number, public initialData: Uint8Array) {} } })),
  openPdfJsDocument: vi.fn(async () => mockDocTask()),
}));
vi.mock("../../ui/toast", async (orig) => ({ ...(await orig<object>()), toast: (m: string) => { toasts.push(m); } }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: unknown) => {
    calls.push({ cmd, args });
    switch (cmd) {
      case "notebooks_list": return [{ id: "nb-1", path: "C:\\nb", title: "Notebook", added: "" }];
      case "pdf_meta": return { sha256: "sha-pdf-1", size: samplePdfBytes.byteLength, mtimeMs: 1, readOnly: null, tooLarge: false };
      case "pdf_bytes": return samplePdfBytes.buffer.slice(samplePdfBytes.byteOffset, samplePdfBytes.byteOffset + samplePdfBytes.byteLength);
      case "page_print":
        printedWith = { pictures: document.querySelectorAll(".pdf-print-root img.pdf-print-page").length, open: !!document.querySelector(".pdf-print-dialog") };
        if (printFails) throw new Error("The printer is not available");
        return null;
      default: return null;
    }
  }),
}));

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { FileTab } = await import("../notes/FileTab");
const { useWorkspace } = await import("../../workspace/store");
const { addPdfAnnotation, pdfKey, usePdfStore } = await import("./store");
const { usePdfPrintIntent } = await import("./printState");

let root: Root | null = null;
let el: HTMLElement;
const ref = { notebook: "nb-1", path: "Report.pdf" };
const settle = (ms = 0) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
async function until(check: () => unknown) {
  for (let i = 0; i < 150; i++) { if (check()) return; await settle(20); }
  throw new Error("timed out");
}
const menuItem = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent === name);
async function openMenu() { await act(async () => { el.querySelector<HTMLButtonElement>('button[aria-label="PDF actions"]')!.click(); }); }

beforeEach(async () => {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]); doc.addPage([612, 792]); doc.addPage([612, 792]);
  samplePdfBytes = await doc.save();
  calls.length = 0; drawn.length = 0; toasts.length = 0; printedWith = null;
  HTMLCanvasElement.prototype.toBlob = function (cb: BlobCallback) { cb(new Blob(["x"], { type: "image/jpeg" })); };
  URL.createObjectURL = () => "blob:t";
  URL.revokeObjectURL = () => {};
  usePdfStore.setState({ sessions: {}, refs: {} });
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
  useWorkspace.getState().openTab({ kind: "file", file: ref, mode: "edit" });
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const tab = useWorkspace.getState().panes[0].tabs[0];
  await act(async () => { root!.render(<QueryClientProvider client={new QueryClient()}><FileTab tab={tab} /></QueryClientProvider>); });
  await until(() => el.querySelectorAll(".pdf-page-card").length === 3);
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

describe("Print in the PDF tab", () => {
  it("opens the page choice from the more menu, draws only the chosen pages, opens the print dialog, and leaves nothing behind", async () => {
    await openMenu();
    expect(menuItem("Print…")).toBeTruthy();
    await act(async () => { menuItem("Print…")!.click(); });
    const dialog = () => document.querySelector(".pdf-print-dialog");
    expect(dialog()).not.toBeNull();
    // A bad range stops before anything is drawn.
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Pages to print"]')!;
    const setText = (v: string) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v); input.dispatchEvent(new Event("input", { bubbles: true })); };
    await act(async () => { setText("9"); });
    const printBtn = () => [...document.querySelectorAll<HTMLButtonElement>(".actions button")].find((b) => b.textContent === "Print…")!;
    await act(async () => { printBtn().click(); });
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("This PDF has 3 pages");
    expect(drawn).toEqual([]);
    // Pages 2 and 3.
    await act(async () => { setText("2-3"); });
    await act(async () => { printBtn().click(); });
    await until(() => printedWith);
    expect(drawn).toEqual([2, 3]);
    expect(printedWith).toEqual({ pictures: 2, open: false });
    expect(calls.filter((c) => c.cmd === "page_print")).toHaveLength(1);
    // The container stays for the dialog and goes when the user is back in the app.
    expect(document.querySelector(".pdf-print-root")).not.toBeNull();
    await act(async () => { window.dispatchEvent(new Event("keydown")); });
    await until(() => !document.querySelector(".pdf-print-root"));
  });

  it("prints the current page when asked", async () => {
    await openMenu();
    await act(async () => { menuItem("Print…")!.click(); });
    const radios = [...document.querySelectorAll<HTMLInputElement>('input[name="pdf-print-pages"]')];
    await act(async () => { radios[1].click(); });
    await act(async () => { [...document.querySelectorAll<HTMLButtonElement>(".actions button")].find((b) => b.textContent === "Print…")!.click(); });
    await until(() => printedWith);
    expect(drawn).toEqual([1]);
    await act(async () => { window.dispatchEvent(new Event("keydown")); });
    await until(() => !document.querySelector(".pdf-print-root"));
  });

  it("refuses with a message when there are unsaved changes, and draws nothing", async () => {
    await act(async () => { addPdfAnnotation(pdfKey(ref), { id: "n1", pageId: "base-0", kind: "note", x: 120, y: 500, text: "Review", color: "#fef08a" }); });
    await openMenu();
    await act(async () => { menuItem("Print…")!.click(); });
    expect(toasts).toEqual(["Save this PDF first. Print uses the saved file, and this one has unsaved changes."]);
    expect(document.querySelector(".pdf-print-dialog")).toBeNull();
    expect(drawn).toEqual([]);
  });

  it("says that printing does not support an encrypted PDF, not that it is too large", async () => {
    const key = pdfKey(ref);
    await act(async () => { usePdfStore.setState((s) => ({ sessions: { ...s.sessions, [key]: { ...s.sessions[key], encrypted: true } } })); });
    await openMenu();
    await act(async () => { menuItem("Print…")!.click(); });
    expect(toasts).toEqual(["Printing does not support password-protected PDFs yet."]);
    expect(document.querySelector(".pdf-print-dialog")).toBeNull();
  });

  it("reports an error from the native print dialog with a toast, since the choice dialog is gone by then", async () => {
    printFails = true;
    try {
      await openMenu();
      await act(async () => { menuItem("Print…")!.click(); });
      await act(async () => { [...document.querySelectorAll<HTMLButtonElement>(".actions button")].find((b) => b.textContent === "Print…")!.click(); });
      await until(() => toasts.length > 0);
      expect(toasts).toEqual(["The printer is not available"]);
      expect(document.querySelector(".pdf-print-dialog")).toBeNull();
      await until(() => !document.querySelector(".pdf-print-root"));
    } finally { printFails = false; }
  });

  it("starts from the palette's request, and clears it", async () => {
    const tab = useWorkspace.getState().panes[0].tabs[0];
    await act(async () => { usePdfPrintIntent.getState().request(tab.id); });
    await until(() => document.querySelector(".pdf-print-dialog"));
    expect(usePdfPrintIntent.getState().tabId).toBeNull();
  });
});
