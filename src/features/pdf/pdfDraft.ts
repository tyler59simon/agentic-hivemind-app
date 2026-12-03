// PDF-2 Stage C: the pending edits of a PDF kept as a draft in the app's drafts folder (never in the Living Memory store), so a crash or a
// quit does not lose them. The Rust side is the Markdown drafts' (`draft_put`, `draft_get`, `draft_delete`: atomic writes, 32 MB limit).
import { invoke } from "@tauri-apps/api/core";
import { docKey, draftKeyOf, type FileRef } from "../../documents/keys";
import type { Stamp } from "../../lib/notebooks";
import type { PdfEdits } from "./pdfWriter";

/** The most a draft may hold: the Rust side refuses more, and this says so before the bytes are sent. */
export const MAX_DRAFT_CHARS = 32 * 1024 * 1024;

/** The pending edits of one PDF and the file they were made against. Undo history is not kept. */
export interface PdfDraft {
  key: string;
  kind: "pdf";
  target: FileRef;
  /** The file the edits apply to: its content hash and size (the modified time is kept for the message but does not decide). */
  stamp: Stamp;
  edits: PdfEdits;
  /** The PDFs merged into this one, as base64. */
  merged: string[];
  /** Markups an earlier save of this session already appended, so a restore does not append them again. */
  savedMarkups: string[];
  savedAt: string;
}

/** The key of the draft of `ref`: `pdf-` and the document key's hash, so it cannot meet a page draft (`file-...`) of the same path. */
export async function pdfDraftKey(ref: FileRef): Promise<string> {
  return (await draftKeyOf(docKey({ kind: "file", file: ref }))).replace(/^file-/, "pdf-");
}

export function toBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
}

export function fromBase64(text: string): Uint8Array {
  const bin = atob(text);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** The same file: equal content hash and size. */
export const sameFile = (a: Stamp, b: Stamp) => a.sha256 === b.sha256 && a.size === b.size;

/** A stored draft with the parts the store needs, or null for anything else (the draft folder holds drafts of other kinds). */
export function parseDraft(raw: unknown): PdfDraft | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Partial<PdfDraft>;
  const e = d.edits as Partial<PdfEdits> | undefined;
  const stamp = d.stamp as Partial<Stamp> | undefined;
  if (d.kind !== "pdf" || typeof d.key !== "string" || !d.target || !stamp || typeof stamp.sha256 !== "string" || typeof stamp.size !== "number") return null;
  if (!e || !Array.isArray(e.pages) || !Array.isArray(e.annotations) || !e.formValues || typeof e.formValues !== "object") return null;
  if (!Array.isArray(d.merged) || !d.merged.every((m) => typeof m === "string")) return null;
  return {
    ...(d as PdfDraft),
    savedMarkups: Array.isArray(d.savedMarkups) ? d.savedMarkups : [],
    savedAt: typeof d.savedAt === "string" ? d.savedAt : "",
  };
}

/** Can the edits be applied to a file of `basePages` pages with the draft's merged PDFs? A changed file may have fewer pages. */
export function draftFits(draft: PdfDraft, basePages: number): boolean {
  return draft.edits.pages.every((p) => (p.source === "base" ? (p.sourcePageIndex ?? Infinity) < basePages : p.source === "merged" ? (p.mergedIndex ?? Infinity) < draft.merged.length : true));
}

// Changes to one draft run one after another, so a delete made after a write never lands before it.
const queues = new Map<string, Promise<unknown>>();
function inOrder<T>(key: string, run: () => Promise<T>): Promise<T> {
  const next = (queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(run);
  queues.set(key, next);
  next.catch(() => undefined).finally(() => { if (queues.get(key) === next) queues.delete(key); });
  return next;
}

export interface DraftSource { stamp: Stamp; edits: PdfEdits; mergedSources: Uint8Array[]; savedMarkups: string[] }

/** Keep the edits. Rejects with the reason when the draft is over 32 MB (the draft already on disk is then removed: it would bring back
 *  older edits than the ones on screen) or the write fails. */
export function putPdfDraft(ref: FileRef, s: DraftSource): Promise<void> {
  return inOrder(docKey({ kind: "file", file: ref }), async () => {
    const key = await pdfDraftKey(ref);
    const draft: PdfDraft = { key, kind: "pdf", target: ref, stamp: s.stamp, edits: s.edits, merged: s.mergedSources.map(toBase64), savedMarkups: s.savedMarkups, savedAt: new Date().toISOString() };
    const json = JSON.stringify(draft);
    if (json.length > MAX_DRAFT_CHARS) {
      await invoke("draft_delete", { key });
      throw new Error("These unsaved changes are larger than 32 MB, so they are not kept as a draft. Save the PDF to keep them.");
    }
    await invoke("draft_put", { key, value: draft });
  });
}

export function getPdfDraft(ref: FileRef): Promise<PdfDraft | null> {
  return inOrder(docKey({ kind: "file", file: ref }), async () => parseDraft(await invoke<unknown>("draft_get", { key: await pdfDraftKey(ref) }))).catch(() => null);
}

export function deletePdfDraft(ref: FileRef): Promise<void> {
  return inOrder(docKey({ kind: "file", file: ref }), async () => {
    await invoke("draft_delete", { key: await pdfDraftKey(ref) });
  }).catch(() => undefined);
}
