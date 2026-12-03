// @vitest-environment jsdom
// PDF-3 Stage C: the "Recognize text" offer beside the status line, its progress and Cancel, how a job ends, and the line for text from OCR.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let status: unknown = null;
let info: unknown = { engine: "windows", supported: true, languages: [{ tag: "en-US", name: "English" }], message: null };
let refuse: string | null = null;
const calls: { cmd: string; args: unknown }[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: unknown) => {
    calls.push({ cmd, args });
    if (cmd === "index_pdf_text") return status;
    if (cmd === "ocr_info") return info;
    if (cmd === "ocr_recognize" && refuse) throw new Error(refuse);
    if (cmd === "ocr_cancel") return true;
    return null;
  }),
}));

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { PdfTextStatus } = await import("./PdfTextStatus");
const { onOcrProgress, useOcr, ocrOffer, ocrLine } = await import("./ocr");
const { useToasts } = await import("../../ui/toast");

let root: Root | null = null;
let client: InstanceType<typeof QueryClient>;
beforeEach(() => {
  useOcr.setState({ job: null });
  useToasts.setState({ items: [] });
  info = { engine: "windows", supported: true, languages: [{ tag: "en-US", name: "English" }], message: null };
  refuse = null;
});
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; calls.length = 0; });

const ref = { notebook: "nb-1", path: "Scans/Receipt.pdf" };
const row = (state: string, over: Record<string, unknown> = {}) => ({ status: state, pages: 3, indexed: 3, textPages: 0, ocrPages: 0, note: "", ...over });
const progress = (state: string, over: Record<string, unknown> = {}) => ({ ...ref, state, done: 0, total: 3, message: "", ...over });

async function show(reply: unknown, file = ref): Promise<HTMLElement> {
  status = reply;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<QueryClientProvider client={client}><PdfTextStatus file={file} /></QueryClientProvider>));
  for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  return el;
}
const lastToast = () => { const items = useToasts.getState().items; return items[items.length - 1]; };
const button = (el: HTMLElement, name: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === name);

describe("the Recognize text offer", () => {
  it("is shown for a scan, and starts the job for this file when clicked", async () => {
    const el = await show(row("empty", { note: "no page has text" }));
    expect(el.querySelector(".pdf-text-status")?.textContent).toBe("No text layer: search finds this file by name only");
    const b = button(el, "Recognize text");
    expect(b).toBeTruthy();
    await act(async () => { b!.click(); });
    expect(calls.find((c) => c.cmd === "ocr_recognize")?.args).toEqual({ notebook: "nb-1", path: "Scans/Receipt.pdf", lang: null, first: null, last: null });
    // The tab shows the job as running at once, without waiting for the first event.
    expect(el.querySelector('[role="status"]')?.textContent).toBe("Recognizing text…");
    expect(button(el, "Recognize text")).toBeUndefined();
  });

  it("is shown for a file with some pages without text, and not for a file that has text on every page", async () => {
    expect(button(await show(row("ok", { indexed: 3, textPages: 2 })), "Recognize text")).toBeTruthy();
    await act(async () => root?.unmount());
    expect(button(await show(row("ok", { textPages: 3 })), "Recognize text")).toBeUndefined();
  });

  it("is not shown again once the pages were recognised, and the line says the text is from OCR", async () => {
    const el = await show(row("ok", { textPages: 3, ocrPages: 3 }));
    expect(el.querySelector(".pdf-text-status")?.textContent).toBe("Text from OCR: 3 of 3 pages");
    expect(button(el, "Recognize text")).toBeUndefined();
    await act(async () => root?.unmount());
    const mixed = await show(row("ok", { pages: 10, indexed: 10, textPages: 10, ocrPages: 4 }));
    expect(mixed.querySelector(".pdf-text-status")?.textContent).toBe("Text indexed: 6 of 10 pages, plus 4 from OCR");
    await act(async () => root?.unmount());
    // Pages left without text after a run (blank ones) are not offered again.
    expect(button(await show(row("ok", { textPages: 2, ocrPages: 2 })), "Recognize text")).toBeUndefined();
  });

  it("is not shown where the platform has no engine, for an encrypted or unreadable file, or for a file outside every notebook", async () => {
    info = { engine: "none", supported: false, languages: [], message: "Text recognition is not available on this platform yet." };
    expect(button(await show(row("empty")), "Recognize text")).toBeUndefined();
    await act(async () => root?.unmount());
    info = { engine: "windows", supported: true, languages: [], message: "No text recognition language" };
    expect(button(await show(row("encrypted", { note: "needs a password" })), "Recognize text")).toBeUndefined();
    await act(async () => root?.unmount());
    expect(button(await show(row("error", { pages: 0, indexed: 0, note: "broken" })), "Recognize text")).toBeUndefined();
    await act(async () => root?.unmount());
    calls.length = 0;
    expect(await show(row("empty"), { notebook: "@abc", path: "loose.pdf" }).then((e) => e.textContent)).toBe("");
    expect(calls.some((c) => c.cmd === "ocr_info")).toBe(false);
  });

  it("says why a refused job was refused, and shows nothing as running", async () => {
    refuse = "40 pages have no text; text recognition reads at most 200 pages at a time.";
    const el = await show(row("empty"));
    await act(async () => { button(el, "Recognize text")!.click(); });
    expect(useOcr.getState().job).toBeNull();
    expect(lastToast()).toMatchObject({ kind: "error" });
    expect(lastToast()?.text).toContain("at most 200 pages");
  });
});

describe("progress, cancel and the end of a job", () => {
  it("shows the pages done with Cancel, and Cancel asks the command to stop", async () => {
    const el = await show(row("empty"));
    await act(async () => onOcrProgress(client, progress("running", { done: 2, total: 3 }) as never));
    expect(el.querySelector('[role="status"]')?.textContent).toBe("Recognizing text: 2 of 3 pages");
    expect(button(el, "Recognize text")).toBeUndefined();
    await act(async () => { button(el, "Cancel")!.click(); });
    expect(calls.some((c) => c.cmd === "ocr_cancel")).toBe(true);
  });

  it("keeps the offer off for another file while a job runs elsewhere", async () => {
    const el = await show(row("empty"));
    await act(async () => onOcrProgress(client, { ...progress("running", { done: 1 }), path: "Other.pdf" } as never));
    expect(el.querySelector('[role="status"]')).toBeNull();
    expect(button(el, "Recognize text")?.disabled).toBe(true);
  });

  it("says how a job ended, asks the index again, and for a cancel keeps the pages done", async () => {
    const el = await show(row("empty"));
    const asked = calls.filter((c) => c.cmd === "index_pdf_text").length;
    await act(async () => onOcrProgress(client, progress("cancelled", { done: 1, message: "Cancelled after 1 of 3 pages; the 1 read are kept." }) as never));
    expect(el.textContent).toContain("Cancelled after 1 of 3 pages; the 1 read are kept.");
    expect(lastToast()).toMatchObject({ kind: "warn", text: "Cancelled after 1 of 3 pages; the 1 read are kept." });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(calls.filter((c) => c.cmd === "index_pdf_text").length).toBeGreaterThan(asked);
    // The line follows the index once it has the text.
    status = row("ok", { textPages: 1, ocrPages: 1, pages: 3, indexed: 3 });
    await act(async () => { await client.invalidateQueries(); await new Promise((r) => setTimeout(r, 20)); });
    expect(el.querySelector(".pdf-text-status")?.textContent).toBe("Text from OCR: 1 of 3 pages");
  });

  it("shows a missing OCR language as the job's error with the Windows setting", async () => {
    const el = await show(row("empty"));
    const why = "No text recognition language is installed for your Windows languages. In Windows, open Settings, Time & language, Language & region, choose a language, Language options, and install its \"Optical character recognition\" feature.";
    await act(async () => onOcrProgress(client, progress("error", { message: why }) as never));
    expect(el.querySelector(".error")?.textContent).toBe(why);
    expect(lastToast()).toMatchObject({ kind: "error", text: why });
  });
});

describe("the helpers", () => {
  it("offers a scan, and a file with pages without text that was not recognised, and nothing else", () => {
    const s = (over: Record<string, unknown>) => row("ok", over) as never;
    expect(ocrOffer(null)).toBe(false);
    expect(ocrOffer(s({ status: "empty" }))).toBe(true);
    expect(ocrOffer(s({ textPages: 3 }))).toBe(false);
    expect(ocrOffer(s({ textPages: 2 }))).toBe(true);
    expect(ocrOffer(s({ textPages: 2, ocrPages: 1 }))).toBe(false);
    expect(ocrOffer(s({ status: "truncated", textPages: 1 }))).toBe(false);
    expect(ocrOffer(s({ status: "empty", pages: 0 }))).toBe(false);
    // Pages recognised with no text found are not offered again (the index says so in its note).
    expect(ocrOffer(s({ status: "empty", note: "OCR found no text on 3 pages" }))).toBe(false);
    expect(ocrOffer(s({ textPages: 2, note: "OCR found no text on 1 page" }))).toBe(false);
  });

  it("words the progress", () => {
    expect(ocrLine(progress("running", { done: 5, total: 12 }) as never)).toBe("Recognizing text: 5 of 12 pages");
    expect(ocrLine(progress("running", { total: 0 }) as never)).toBe("Recognizing text…");
  });
});
