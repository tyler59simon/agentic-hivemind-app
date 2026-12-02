// Tauri IPC wrappers for binary `.pdf` metadata, raw bytes, atomic save, create, merge picker, and history restore.
import { invoke } from "@tauri-apps/api/core";
import type { SaveOutcome, Stamp } from "./notebooks";
import { restoreBinaryVersion } from "./docx";

export interface PdfMeta extends Stamp {
  readOnly: string | null;
  tooLarge: boolean;
  /** The file has a digital signature: only an incremental append may change it. */
  signed: boolean;
  /** DocMDP permission of a certifying signature: 1 and 2 forbid new annotations. */
  certified: 1 | 2 | 3 | null;
}

export const pdfMeta = (notebook: string, path: string) =>
  invoke<PdfMeta>("pdf_meta", { notebook, path });

export const pdfBytes = async (notebook: string, path: string): Promise<Uint8Array> => {
  const res = await invoke<ArrayBuffer | Uint8Array | number[]>("pdf_bytes", { notebook, path });
  if (res instanceof Uint8Array) return new Uint8Array(res);
  if (res instanceof ArrayBuffer) return new Uint8Array(res);
  return new Uint8Array(res);
};

export const pdfRange = async (notebook: string, path: string, offset: number, length: number): Promise<Uint8Array> => {
  const res = await invoke<ArrayBuffer | Uint8Array | number[]>("pdf_range", { notebook, path, offset, length });
  if (res instanceof Uint8Array) return new Uint8Array(res);
  if (res instanceof ArrayBuffer) return new Uint8Array(res);
  return new Uint8Array(res);
};

/** The body Rust splits: the markup as JSON, then the PDF (the PDF alone when there is no markup). */
function withMarkup(bytes: Uint8Array, annotations: NewPdfAnnotation[]): { body: Uint8Array; markuplen: string } {
  if (!annotations.length) return { body: bytes, markuplen: "0" };
  const json = new TextEncoder().encode(JSON.stringify(annotations));
  const body = new Uint8Array(json.length + bytes.length);
  body.set(json, 0);
  body.set(bytes, json.length);
  return { body, markuplen: String(json.length) };
}

/** Save `bytes` over the file; with `annotations`, Rust appends them to `bytes` first, so a rewrite and its markup replace the file once. */
export const savePdfBytes = (notebook: string, path: string, bytes: Uint8Array, pre: Stamp, source = "you", annotations: NewPdfAnnotation[] = []) => {
  const { body, markuplen } = withMarkup(bytes, annotations);
  return invoke<SaveOutcome>("pdf_save", body, {
    headers: {
      notebook: encodeURIComponent(notebook),
      path: encodeURIComponent(path),
      sha256: encodeURIComponent(pre.sha256),
      size: String(pre.size),
      mtimeMs: String(pre.mtimeMs),
      source: encodeURIComponent(source),
      markuplen,
    },
  });
};

/** The bytes `bytes` would have with the annotations appended, nothing saved. */
export const appendPdfMarkup = async (bytes: Uint8Array, annotations: NewPdfAnnotation[]): Promise<Uint8Array> => {
  const { body, markuplen } = withMarkup(bytes, annotations);
  const res = await invoke<ArrayBuffer | Uint8Array | number[]>("pdf_append_markup", body, { headers: { markuplen } });
  return res instanceof Uint8Array ? new Uint8Array(res) : new Uint8Array(res as ArrayBuffer);
};

/** An annotation to add (or the change to one already in the file, when `target` is set) for `pdfAnnotate`. Geometry is in the page's
 *  default user space; `quadPoints` are 8 numbers per quad (top-left, top-right, bottom-left, bottom-right). Mirrors `NewAnnot` in
 *  `src-tauri/src/pdf_annots.rs`. */
export interface NewPdfAnnotation {
  page: number;
  /** `Highlight`, `Underline`, `StrikeOut`, `Ink`, `Text` or `FreeText`; ignored for a change or delete. */
  subtype: string;
  quadPoints?: number[];
  /** `#rrggbb`; for `FreeText` the text colour. Left out on a change that keeps the colour. */
  color?: string;
  opacity?: number;
  contents?: string;
  author?: string;
  created?: string;
  id?: string;
  /** `[x1, y1, x2, y2]`: the box of a `Text` (icon) or `FreeText`, or the new box on a move. */
  rect?: number[];
  inkList?: number[][];
  width?: number;
  fontSize?: number;
  align?: number;
  icon?: "Comment" | "Note";
  fill?: string;
  /** Object number of an annotation in the file to change or delete. */
  target?: number;
  delete?: boolean;
}

/** Append annotations to the PDF on disk as an incremental update (the original bytes stay as they are). */
export const pdfAnnotate = (notebook: string, path: string, pre: Stamp, annotations: NewPdfAnnotation[], source = "you") =>
  invoke<SaveOutcome>("pdf_annotate", { notebook, path, pre, annotations, source });

export const createPdfBytes = (notebook: string, path: string, bytes: Uint8Array) =>
  invoke<Stamp>("pdf_create", bytes, {
    headers: {
      notebook: encodeURIComponent(notebook),
      path: encodeURIComponent(path),
    },
  });

export const pickPdfForMerge = async (): Promise<Uint8Array | null> => {
  const res = await invoke<ArrayBuffer | Uint8Array | number[] | null>("pdf_pick_merge");
  if (!res) return null;
  if (res instanceof Uint8Array) return res.byteLength ? new Uint8Array(res) : null;
  if (res instanceof ArrayBuffer) return res.byteLength ? new Uint8Array(res) : null;
  return res.length ? new Uint8Array(res) : null;
};

export const restorePdfVersion = restoreBinaryVersion;
