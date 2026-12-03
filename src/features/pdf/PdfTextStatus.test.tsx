// @vitest-environment jsdom
// PDF-3 Stage B: the PDF tab's status line for the file's text index, one for each status the index can hold.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let answer: unknown = null;
let failure: string | null = null;
const calls: { cmd: string; args: unknown }[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: unknown) => {
    calls.push({ cmd, args });
    if (cmd === "index_pdf_text" && failure) throw new Error(failure);
    return cmd === "index_pdf_text" ? answer : null;
  }),
}));

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { PdfTextStatus } = await import("./PdfTextStatus");

let root: Root | null = null;
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; calls.length = 0; failure = null; vi.useRealTimers(); });

async function line(file: { notebook: string; path: string }, reply: unknown): Promise<string | null> {
  answer = reply;
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><PdfTextStatus file={file} /></QueryClientProvider>));
  for (let i = 0; i < 3; i++) await act(async () => { if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(10); else await new Promise((r) => setTimeout(r, 10)); });
  return el.querySelector(".pdf-text-status")?.textContent ?? null;
}
const ref = { notebook: "nb-1", path: "Reports/Q3.pdf" };
const row = (status: string, over: Record<string, unknown> = {}) => ({ status, pages: 10, indexed: 10, textPages: 10, ocrPages: 0, note: "", ...over });

describe("the PDF text status line", () => {
  it("asks the index about the file and says how many pages are indexed", async () => {
    expect(await line(ref, row("ok", { indexed: 9, textPages: 8, note: "some pages could not be read: page 3: bad" }))).toBe("Text indexed: 9 of 10 pages (some pages could not be read: page 3: bad)");
    expect(calls[0]).toEqual({ cmd: "index_pdf_text", args: { notebook: "nb-1", path: "Reports/Q3.pdf" } });
  });

  it("says truncated, no text layer, engine missing, password and error with their reasons", async () => {
    expect(await line(ref, row("truncated", { pages: 3000, indexed: 2000, note: "only the first 2000 pages are read" }))).toBe("Text partly indexed: 2000 of 3000 pages, truncated (only the first 2000 pages are read)");
    await act(async () => root?.unmount());
    expect(await line(ref, row("empty", { textPages: 0, note: "no page has text" }))).toBe("No text layer: search finds this file by name only");
    await act(async () => root?.unmount());
    expect(await line(ref, row("no-engine", { pages: 0, indexed: 0, textPages: 0, note: "no PDFium library found" }))).toBe("Text not indexed: the PDF engine is missing (no PDFium library found)");
    await act(async () => root?.unmount());
    expect(await line(ref, row("encrypted", { note: "needs a password" }))).toBe("Text not indexed: the file needs a password");
    await act(async () => root?.unmount());
    expect(await line(ref, row("error", { pages: 0, indexed: 0, textPages: 0, note: "page 1: broken" }))).toBe("Text not indexed: page 1: broken");
  });

  it("says why the status could not be read, and does not keep asking", async () => {
    vi.useFakeTimers();
    failure = "the index is busy";
    const text = await line(ref, null);
    expect(text).toBe("Text status unavailable: the index is busy");
    const asked = calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(35_000); });
    expect(calls.length).toBe(asked);
  });

  it("asks again every 10 seconds while the index has answered with no row", async () => {
    vi.useFakeTimers();
    expect(await line(ref, null)).toBe("Text not indexed yet");
    const asked = calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(25_000); });
    expect(calls.length).toBeGreaterThan(asked);
  });

  it("says the file is not read yet when the index has no row, and shows nothing for a file outside every notebook", async () => {
    expect(await line(ref, null)).toBe("Text not indexed yet");
    await act(async () => root?.unmount());
    calls.length = 0;
    expect(await line({ notebook: "@abc", path: "loose.pdf" }, row("ok"))).toBeNull();
    expect(calls.some((c) => c.cmd === "index_pdf_text")).toBe(false);
  });
});
