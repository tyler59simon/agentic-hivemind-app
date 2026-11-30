// Rust commands of the OneNote importer (DOCOS-1F, src-tauri/src/import). Rust picks and reads the export files; the
// pictures of a `.mht` stay in Rust until `importAttach` saves one as an attachment.
import { invoke } from "@tauri-apps/api/core";
import type { Stamp } from "./notebooks";

export type ImportKind = "mht" | "docx";
export interface HtmlPart { location: string | null; cid: string | null; html: string }
export interface PartInfo { index: number; location: string | null; cid: string | null; mime: string; size: number }
/** One picked file: a OneNote section. A `.mht` has its HTML parts and pictures; a `.docx` an index for `importDocx`. */
export interface PickedSection { name: string; html: HtmlPart[]; root: number; parts: PartInfo[]; warnings: string[]; docx: number | null }
export interface Picked { session: string; sections: PickedSection[] }
export interface Attached { path: string; stamp: Stamp }

/** Null when the user cancelled the dialog. */
export const importPick = (kind: ImportKind) => invoke<Picked | null>("import_pick", { kind });

export async function importDocx(session: string, index: number): Promise<ArrayBuffer> {
  const res = await invoke<ArrayBuffer | Uint8Array | number[]>("import_docx", { session, index });
  if (res instanceof ArrayBuffer) return res;
  const bytes = res instanceof Uint8Array ? res : new Uint8Array(res);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export const importAttach = (session: string, part: number, notebook: string, page: string, name: string) =>
  invoke<Attached>("import_attach", { session, part, notebook, page, name });

export const importClose = (session: string) => invoke<void>("import_close", { session });
