// Tauri IPC wrappers for `.docx` read (stamp and read-only reason), layout bytes, and binary history restore.
import { invoke } from "@tauri-apps/api/core";
import type { SaveOutcome, Stamp } from "./notebooks";

/** What the preview needs of `docx_read`: the file's stamp and why it is read-only, if it is. */
export interface DocxLoaded extends Stamp {
  readOnly: string | null;
}

export const readDocx = (notebook: string, path: string) =>
  invoke<DocxLoaded>("docx_read", { notebook, path });

export const rawDocx = async (notebook: string, path: string): Promise<ArrayBuffer> => {
  const res = await invoke<ArrayBuffer | Uint8Array | number[]>("docx_raw", { notebook, path });
  if (res instanceof ArrayBuffer) return res;
  if (res instanceof Uint8Array) return new Uint8Array(res).buffer;
  return new Uint8Array(res).buffer;
};

/** Restore a binary `.docx` or `.pdf` snapshot from Hivemind's version history by snapshot id. */
export const restoreBinaryVersion = (notebook: string, path: string, id: number, pre: Stamp) =>
  invoke<SaveOutcome>("binary_restore", { notebook, path, id, pre });
