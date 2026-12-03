// The last-read place of a PDF (PDF-2 Stage B), kept by the Rust side under the app's data folder (`pdf-state`), never in the Living Memory store.
import { invoke } from "@tauri-apps/api/core";
import { docKey, draftKeyOf, type FileRef } from "../documents/keys";
import type { ReadingMode } from "../features/pdf/readingView";
import type { DocZoom } from "./docZoom";

/** Where the reader was: the page (from 1), how far down it the top of the view was (0 to 1), and the zoom. `mode` is the page colour the
 *  reader chose in this file (Stage D); a file where none was chosen has none and follows the user's last choice. */
export interface ReadingPlace {
  page: number;
  frac: number;
  zoom?: DocZoom;
  mode?: ReadingMode;
  at: number;
}

const ZOOM_MIN = 0.5, ZOOM_MAX = 3;

/** A stored place with only well-formed parts, or null (a damaged or hand-edited file is no place). */
export function parsePlace(raw: unknown): ReadingPlace | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.page !== "number" || !Number.isInteger(r.page) || r.page < 1) return null;
  const frac = typeof r.frac === "number" && Number.isFinite(r.frac) ? Math.min(1, Math.max(0, r.frac)) : 0;
  const zoom = r.zoom === "fit-width" || r.zoom === "fit-page" ? r.zoom : typeof r.zoom === "number" && Number.isFinite(r.zoom) && r.zoom >= ZOOM_MIN && r.zoom <= ZOOM_MAX ? r.zoom : undefined;
  const mode = r.mode === "light" || r.mode === "night" || r.mode === "sepia" ? r.mode : undefined;
  return { page: r.page, frac, ...(zoom !== undefined ? { zoom } : {}), ...(mode ? { mode } : {}), at: typeof r.at === "number" ? r.at : 0 };
}

/** The place for a file with `pageCount` pages: a page past the end (the file got shorter) is the last page, from its top. */
export function clampPlace(place: ReadingPlace, pageCount: number): { page: number; frac: number } {
  if (pageCount < 1) return { page: 1, frac: 0 };
  return place.page > pageCount ? { page: pageCount, frac: 0 } : { page: place.page, frac: place.frac };
}

const keyOf = async (ref: FileRef) => draftKeyOf(docKey({ kind: "file", file: ref }));

export async function getPlace(ref: FileRef): Promise<ReadingPlace | null> {
  try {
    return parsePlace(await invoke<unknown>("pdf_state_get", { key: await keyOf(ref) }));
  } catch {
    return null;
  }
}

export async function putPlace(ref: FileRef, place: ReadingPlace): Promise<void> {
  try {
    await invoke<void>("pdf_state_put", { key: await keyOf(ref), value: place });
  } catch {
    // A place that cannot be kept costs the reader nothing but the convenience.
  }
}
