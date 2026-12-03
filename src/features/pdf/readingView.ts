// Reading comfort of the PDF view (PDF-2 Stages D and G): the page colour (light, night, sepia) and the two-page spread. Both are view-only:
// the colour is a CSS rule on the page canvas and the spread is a layout, so nothing here reaches the file, a save, a draft or a thumbnail.
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { safeStorage } from "../../store";

export type ReadingMode = "light" | "night" | "sepia";
/** `odd` pairs pages 1-2, 3-4 ...; `even` leaves the cover alone and pairs 2-3, 4-5 ... (pdf.js' spread modes). */
export type SpreadMode = "none" | "odd" | "even";

export const READING_MODES: readonly { value: ReadingMode; label: string }[] = [
  { value: "light", label: "Light" },
  { value: "night", label: "Night" },
  { value: "sepia", label: "Sepia" },
];
export const SPREAD_MODES: readonly { value: SpreadMode; label: string }[] = [
  { value: "none", label: "One page" },
  { value: "odd", label: "Two pages (1-2, 3-4)" },
  { value: "even", label: "Two pages, cover alone (1, 2-3)" },
];

/** A page area narrower than this (in CSS pixels, after the sidebar and the padding) shows one page across whatever the setting. At this width
 *  each page of a pair is about 270 px, which fit width still draws legibly; a wider area only makes the pair larger. */
export const SPREAD_MIN_WIDTH = 560;
/** The space between the two pages of a row, in CSS pixels. */
export const SPREAD_GAP = 16;

export const parseMode = (v: unknown): ReadingMode | null => (v === "light" || v === "night" || v === "sepia" ? v : null);
export const parseSpread = (v: unknown): SpreadMode | null => (v === "none" || v === "odd" || v === "even" ? v : null);

/** The rows the pages are shown in: the indices of the pages of each row, in order. */
export function spreadRows(count: number, spread: SpreadMode): number[][] {
  const rows: number[][] = [];
  let i = 0;
  if (spread === "even" && count > 0) { rows.push([0]); i = 1; }
  for (; i < count; i += spread === "none" ? 1 : 2) {
    rows.push(spread !== "none" && i + 1 < count ? [i, i + 1] : [i]);
  }
  return rows;
}

/** The row of page `idx`. */
export const rowOfPage = (rows: readonly number[][], idx: number): number => Math.max(0, rows.findIndex((r) => r.includes(idx)));

/** The view's own settings, kept for the user across files; a file's last mode is kept with its reading place instead (`pdfState.ts`). */
interface ViewState {
  mode: ReadingMode;
  spread: SpreadMode;
  setMode: (mode: ReadingMode) => void;
  setSpread: (spread: SpreadMode) => void;
}

export const usePdfView = create<ViewState>()(persist((set) => ({
  mode: "light",
  spread: "none",
  setMode: (mode) => set({ mode }),
  setSpread: (spread) => set({ spread }),
}), {
  name: "hivemind.pdfView",
  version: 1,
  storage: createJSONStorage(() => safeStorage),
  partialize: (s) => ({ mode: s.mode, spread: s.spread }),
  merge: (stored, current) => {
    const s = (stored ?? {}) as Record<string, unknown>;
    return { ...current, mode: parseMode(s.mode) ?? current.mode, spread: parseSpread(s.spread) ?? current.spread };
  },
}));
