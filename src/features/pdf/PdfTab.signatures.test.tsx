// @vitest-environment jsdom
// PDF-3 Stage F: a signed PDF's banner opens the Signatures panel; an unsigned one has no such button.
import { PDFDocument } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let samplePdfBytes: Uint8Array;
let signed = true;
const calls: { cmd: string; args: unknown }[] = [];

function mockDocTask() {
  return {
    promise: Promise.resolve({
      numPages: 1,
      getOutline: async () => null,
      getPage: async () => ({
        rotate: 0,
        getViewport: ({ scale }: { scale: number }) => ({
          width: 612 * scale, height: 792 * scale, transform: [scale, 0, 0, -scale, 0, 792 * scale],
          convertToPdfPoint: (vx: number, vy: number) => [vx / scale, 792 - vy / scale],
          convertToViewportPoint: (px: number, py: number) => [px * scale, (792 - py) * scale],
        }),
        render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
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
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: unknown) => {
    calls.push({ cmd, args });
    switch (cmd) {
      case "notebooks_list": return [{ id: "nb-1", path: "C:\\nb", title: "Notebook", added: "" }];
      case "pdf_meta": return { sha256: "sha-pdf-1", size: samplePdfBytes.byteLength, mtimeMs: 1, readOnly: null, tooLarge: false, signed, certified: null };
      case "pdf_bytes": return samplePdfBytes.buffer.slice(samplePdfBytes.byteOffset, samplePdfBytes.byteOffset + samplePdfBytes.byteLength);
      case "pdf_signatures":
        return { engine: "windows-cryptoapi", available: true, note: null, signatures: [{
          index: 1, verdict: "unknown", headline: "Signature intact, signer not trusted: the certificate chain ends at a root that this computer does not trust",
          signer: "Test Signer", signerFrom: "certificate", time: "2026-12-03 12:00:00 UTC", timeFrom: "signature", reason: null, location: null, certified: null,
          integrity: { state: "ok", detail: "The signed bytes match the signature." }, trust: { state: "failed", detail: "the certificate chain ends at a root that this computer does not trust" },
          coverage: { whole: true, appendedBytes: 0, changes: [], allowed: true }, notes: [],
        }] };
      default: return null;
    }
  }),
}));

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { FileTab } = await import("../notes/FileTab");
const { useWorkspace } = await import("../../workspace/store");
const { usePdfStore } = await import("./store");

let root: Root | null = null;
let el: HTMLElement;
async function until(check: () => unknown) {
  for (let i = 0; i < 150; i++) { if (check()) return; await act(async () => { await new Promise((r) => setTimeout(r, 20)); }); }
  throw new Error("timed out");
}
async function open() {
  useWorkspace.getState().openTab({ kind: "file", file: { notebook: "nb-1", path: "Contract.pdf" }, mode: "preview" });
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const tab = useWorkspace.getState().panes[0].tabs[0];
  await act(async () => { root!.render(<QueryClientProvider client={new QueryClient()}><FileTab tab={tab} /></QueryClientProvider>); });
  await until(() => el.querySelectorAll(".pdf-page-card").length === 1);
}
const button = () => [...el.querySelectorAll<HTMLButtonElement>(".banner button")].find((b) => b.textContent === "Check signatures…");

beforeEach(async () => {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  samplePdfBytes = await doc.save();
  calls.length = 0;
  signed = true;
  usePdfStore.setState({ sessions: {}, refs: {} });
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
});
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });

describe("Signatures in the PDF tab", () => {
  it("opens the panel from the signed banner and shows what Rust found, without running anything before", async () => {
    await open();
    expect(calls.some((c) => c.cmd === "pdf_signatures")).toBe(false);
    await act(async () => { button()!.click(); });
    await until(() => document.querySelector(".pdf-sig"));
    expect(calls.find((c) => c.cmd === "pdf_signatures")?.args).toEqual({ notebook: "nb-1", path: "Contract.pdf" });
    expect(document.querySelector(".pdf-sig-verdict")?.textContent).toBe("Unknown");
    expect(document.body.textContent).toContain("Signature intact, signer not trusted");
    // Close.
    await act(async () => { [...document.querySelectorAll<HTMLButtonElement>(".actions button")].find((b) => b.textContent === "Close")!.click(); });
    expect(document.querySelector(".pdf-signatures")).toBeNull();
  });

  it("has no such button on an unsigned PDF", async () => {
    signed = false;
    await open();
    expect(button()).toBeUndefined();
  });
});
