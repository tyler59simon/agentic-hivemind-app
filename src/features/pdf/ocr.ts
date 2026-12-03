// PDF-3 Stage C: "Recognize text" for scanned PDFs. The job runs in Rust on its own thread; this keeps the last `ocr-progress`
// event for the PDF tab and starts or cancels the job. Nothing here runs unless the user asks.
import type { QueryClient } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import type { FileRef } from "../../documents/keys";
import { classify } from "../../lib/errors";
import { INDEX_KEY, OCR_BLANK, type PdfTextStatus } from "../../lib/noteindex";
import { toast } from "../../ui/toast";

/** The `ocr-progress` event, and the answer of `ocr_state`. `message` says what happened once the state is not `running`. */
export interface OcrProgress { notebook: string; path: string; state: "running" | "done" | "cancelled" | "error"; done: number; total: number; message: string }

/** What the platform can do (`ocr_info`): the engine, its languages, and why it cannot run (no engine, or no language installed). */
export interface OcrInfo { engine: string; supported: boolean; languages: { tag: string; name: string }[]; message: string | null }

export const useOcr = create<{ job: OcrProgress | null }>(() => ({ job: null }));

export const ocrInfoQuery = () => ({ queryKey: [INDEX_KEY, "ocr-info"], queryFn: () => invoke<OcrInfo | null>("ocr_info").then((r) => r ?? null), staleTime: 60_000 });

/** The `ocr-progress` event: keep it, and when the job ends say how it went and ask the index queries again (the status line and search). */
export function onOcrProgress(client: QueryClient, p: OcrProgress) {
  useOcr.setState({ job: p });
  if (p.state === "running") return;
  toast(p.message, p.state === "error" ? "error" : p.state === "cancelled" ? "warn" : undefined);
  void client.invalidateQueries({ queryKey: [INDEX_KEY] });
}

/** Pick up a job that was already running when the window opened. */
export async function resumeOcr(): Promise<void> {
  const job = await invoke<OcrProgress | null>("ocr_state").catch(() => null);
  if (job) useOcr.setState({ job });
}

/** Whether the job in the store is the one for this file. */
export const jobFor = (job: OcrProgress | null, file: Pick<FileRef, "notebook" | "path">): OcrProgress | null => (job && job.notebook === file.notebook && job.path === file.path ? job : null);

/** The offer is for a scan (no text layer) or a file with pages that have none, and not again once the user has recognised it. */
export function ocrOffer(s: PdfTextStatus | null | undefined): boolean {
  if (!s || s.pages === 0) return false;
  // A run that read pages and found no text on them is noted by the index: not offered again (the menu item still runs it).
  if (s.note.startsWith(OCR_BLANK)) return false;
  return s.status === "empty" || (s.status === "ok" && s.textPages < s.pages && s.ocrPages === 0);
}

/** "Recognizing text: 3 of 12 pages". */
export function ocrLine(p: OcrProgress): string {
  return p.total ? `Recognizing text: ${p.done} of ${p.total} pages` : "Recognizing text…";
}

/** Start the job for a file. A refusal (too many pages, a missing language, a job already running) is a toast. */
export async function startOcr(file: FileRef): Promise<void> {
  const running = useOcr.getState().job;
  if (running?.state === "running") {
    toast(`Text recognition is already running for ${running.path.split("/").pop()}. Wait for it to finish or cancel it.`, "warn");
    return;
  }
  useOcr.setState({ job: { notebook: file.notebook, path: file.path, state: "running", done: 0, total: 0, message: "" } });
  try {
    await invoke("ocr_recognize", { notebook: file.notebook, path: file.path, lang: null, first: null, last: null });
  } catch (e) {
    useOcr.setState({ job: null });
    toast(classify(e).message, "error");
  }
}

export const cancelOcr = () => invoke<boolean>("ocr_cancel").catch(() => false);
