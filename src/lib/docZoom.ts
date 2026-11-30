// Document zoom (DOC-ZOOM): each document has its own zoom, and Settings holds the zoom a document starts at. A zoom is a
// multiple of the document's size at 100% ("Actual size"), or a fit mode that follows the pane. The zoom of each document
// is kept on this computer by document key (documents/keys.ts) and follows the document when it is renamed or moved.
// The default is kept in the settings file (a localStorage copy serves the first paint) and followed in the other window.
import { useCallback, useSyncExternalStore } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { docKey, movedPath } from "../documents/keys";
import { safeStorage } from "../store";
import type { Tab } from "../workspace/store";
import { followAppearance, saveAppearance } from "./appearance";
import { isCanvas, isDocx, isDrawio, isMarkdown, isMermaid, isPdf, isRichDoc, isSvg } from "./notebooks";
import { prefs } from "./prefs";

export type DocZoom = number | "fit-width" | "fit-page";
/** What Settings offers as the starting zoom: Fit page needs pages, so only paged documents can use it. */
export type DocZoomDefault = number | "fit-width";

export const DOC_ZOOM_STEPS = [0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const MIN = DOC_ZOOM_STEPS[0], MAX = DOC_ZOOM_STEPS[DOC_ZOOM_STEPS.length - 1];

export const docZoomPercent = (zoom: number): string => `${Math.round(zoom * 100)}%`;

/** The default's choices for Settings. */
export const DOC_ZOOM_DEFAULTS: { value: DocZoomDefault; label: string }[] = [
  ...DOC_ZOOM_STEPS.map((value) => ({ value, label: docZoomPercent(value) })),
  { value: "fit-width", label: "Fit width" },
];

const isFit = (zoom: DocZoom): zoom is "fit-width" | "fit-page" => typeof zoom === "string";
const clamp = (zoom: number) => Math.min(MAX, Math.max(MIN, zoom));

/** The next step in `dir` (1 in, -1 out), staying at the end of the range. A fit mode steps from `effective`, the zoom it shows now. */
export function stepDocZoom(current: DocZoom, dir: 1 | -1, effective: number): number {
  const from = isFit(current) ? effective : current;
  // A small margin so a fit result of 0.9000001 steps past 0.9 instead of landing on it again.
  const next = dir === 1 ? DOC_ZOOM_STEPS.find((s) => s > from + 1e-6) : [...DOC_ZOOM_STEPS].reverse().find((s) => s < from - 1e-6);
  return next ?? (dir === 1 ? MAX : MIN);
}

/** The zoom a text document draws at. Both fit modes make the column fill the pane: `paneWidth` over the Document width,
 *  both in pixels (`docWidth` is null for Full, which already fills the pane, so fitting leaves it at 100%). */
export function resolveTextZoom(zoom: DocZoom, paneWidth: number, docWidth: number | null): number {
  if (!isFit(zoom)) return clamp(zoom);
  if (docWidth === null || !(docWidth > 0) || !(paneWidth > 0)) return 1;
  return clamp(paneWidth / docWidth);
}

/** Most documents the store remembers; the one zoomed longest ago goes first. */
export const DOC_ZOOM_LIMIT = 500;

/** The remembered zooms with only well-formed entries (a hand-edited or older value is dropped), newest last, at most the limit. */
export function sanitize(stored: unknown): Record<string, DocZoom> {
  const raw = (stored && typeof stored === "object" ? (stored as { zooms?: unknown }).zooms : null);
  const entries = raw && typeof raw === "object" && !Array.isArray(raw) ? Object.entries(raw as Record<string, unknown>) : [];
  const valid = entries.filter((e): e is [string, DocZoom] => e[0] !== "" && (e[1] === "fit-width" || e[1] === "fit-page" || (typeof e[1] === "number" && Number.isFinite(e[1]) && e[1] >= MIN && e[1] <= MAX)));
  return Object.fromEntries(valid.slice(-DOC_ZOOM_LIMIT));
}

interface ZoomState {
  /** Documents with a key of their own, kept over a restart. */
  zooms: Record<string, DocZoom>;
  /** New notes and new files have no key until they are saved, so their zoom lives with the tab, in memory only. */
  loose: Record<string, DocZoom>;
  set: (key: string, zoom: DocZoom) => void;
  setLoose: (tabId: string, zoom: DocZoom) => void;
  /** A new note or file was saved and its tab has a key now: the zoom it had goes to the key, if it had one. */
  adopt: (tabId: string, key: string) => void;
  moved: (notebook: string, from: string, to: string) => void;
}

export const useDocZooms = create<ZoomState>()(persist((set) => ({
  zooms: {},
  loose: {},
  // Delete first, so the key goes to the end of the order: the map's order is the use order.
  set: (key, zoom) => set((s) => {
    const zooms = { ...s.zooms };
    delete zooms[key];
    zooms[key] = isFit(zoom) ? zoom : clamp(zoom);
    return { zooms: Object.fromEntries(Object.entries(zooms).slice(-DOC_ZOOM_LIMIT)) };
  }),
  setLoose: (tabId, zoom) => set((s) => ({ loose: { ...s.loose, [tabId]: isFit(zoom) ? zoom : clamp(zoom) } })),
  adopt: (tabId, key) => {
    const zoom = useDocZooms.getState().loose[tabId];
    if (zoom === undefined) return;
    useDocZooms.getState().set(key, zoom);
    set((s) => { const loose = { ...s.loose }; delete loose[tabId]; return { loose }; });
  },
  moved: (notebook, from, to) => set((s) => {
    const prefix = `file:${notebook}:`;
    let changed = false;
    const zooms: Record<string, DocZoom> = {};
    for (const [key, zoom] of Object.entries(s.zooms)) {
      const path = key.startsWith(prefix) ? movedPath(key.slice(prefix.length), from, to) : null;
      if (path === null) { zooms[key] = zoom; continue; }
      zooms[`${prefix}${path}`] = zoom;
      changed = true;
    }
    return changed ? { zooms } : s;
  }),
}), {
  name: "hivemind.docZoom",
  version: 1,
  storage: createJSONStorage(() => safeStorage),
  partialize: (s) => ({ zooms: s.zooms }),
  merge: (stored, current) => ({ ...current, zooms: sanitize(stored) }),
}));

// The zoom is shared by every window of the app (a pop-out has its own copy of this store), so a zoom another window kept is
// read again when it arrives (DOCOS-1G).
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => { if (e.key === "hivemind.docZoom" || e.key === null) void useDocZooms.persist.rehydrate(); });
}

/** A file or folder moved: the zoom of each document under it follows to its new key. */
export const docZoomMoved = (notebook: string, from: string, to: string): void => useDocZooms.getState().moved(notebook, from, to);

// The default for documents with no zoom of their own.
const listeners = new Set<() => void>();
let current: DocZoomDefault = 1;

/** Use `value` as the default in this window; with `save`, also keep it in the settings file, which tells the other window. */
export function applyDocZoomDefault(value: DocZoomDefault, save = true): void {
  current = value === "fit-width" || DOC_ZOOM_STEPS.includes(value) ? value : 1;
  if (save) { prefs.setDocZoom(current); saveAppearance("document_zoom", current); }
  listeners.forEach((l) => l());
}

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export const docZoomDefault = (): DocZoomDefault => current;
export const useDocZoomDefault = (): DocZoomDefault => useSyncExternalStore(subscribe, docZoomDefault);

/** Apply the default from the first-paint copy before the first render, then follow the settings file and the other window. */
export function initDocZoomDefault(): void {
  applyDocZoomDefault(prefs.docZoom(), false);
  followAppearance("document_zoom", () => prefs.storedDocZoom(), (value) => { prefs.setDocZoom(value); applyDocZoomDefault(value, false); });
}

/** A new note or file was saved: its tab now shows the document at `key`, which gets the zoom the tab had. */
export const adoptLooseZoom = (tabId: string, key: string): void => useDocZooms.getState().adopt(tabId, key);

type ZoomTab = Pick<Tab, "id" | "kind" | "ref" | "file" | "compare" | "mode">;

/** How the document a tab shows zooms with DOC-ZOOM: "text" is notes and pages as text, code and text files, and the large file
 *  view, which the pane scales with --doc-zoom; "paged" is the PDF view and the Word preview, which scale their own pages and
 *  tell the pane what they draw at. Null for everything else: rich pages (.hmdoc), canvases, drawings, SVG and Mermaid files (they
 *  zoom themselves), the hex view, history, and the Word editor (no zoom of its own to drive). */
export function zoomKindOf(tab: ZoomTab | undefined): "text" | "paged" | null {
  if (!tab) return null;
  if (tab.kind === "note" || tab.kind === "new-note" || tab.kind === "new-file") return "text";
  if (tab.kind !== "file" || !tab.file) return null;
  const path = tab.file.path;
  if (tab.mode === "hex" || tab.mode === "history") return null;
  if (isPdf(path)) return "paged";
  if (isDocx(path)) return tab.mode === "edit" ? null : "paged";
  return isRichDoc(path) || isCanvas(path) || isDrawio(path) || isSvg(path) || isMermaid(path) ? null : "text";
}

/** Whether the document a tab shows zooms at all (see `zoomKindOf`). */
export const isZoomableTab = (tab: ZoomTab | undefined): boolean => zoomKindOf(tab) !== null;

/** Whether a zoomable tab draws its text in the Document width column, so that Fit width can fill the pane with it. Code and
 *  text files and the large file view fill the pane already. */
export function hasTextColumn(tab: ZoomTab | undefined): boolean {
  if (zoomKindOf(tab) !== "text" || !tab) return false;
  if (tab.kind === "file") return !!tab.file && isMarkdown(tab.file.path) && tab.mode !== "bigfile";
  return tab.kind !== "new-file";
}

/** What the pane of each tab draws at now (a number even in a fit mode), for the zoom control and the keys, which step from it. */
export const useShownZoom = create<{ byTab: Record<string, number>; show: (tabId: string, zoom: number | null) => void }>()((set) => ({
  byTab: {},
  show: (tabId, zoom) => set((s) => {
    if (zoom === null) { if (!(tabId in s.byTab)) return s; const byTab = { ...s.byTab }; delete byTab[tabId]; return { byTab }; }
    return s.byTab[tabId] === zoom ? s : { byTab: { ...s.byTab, [tabId]: zoom } };
  }),
}));

const zoomKeyOf = (tab: ZoomTab): string | null => (tab.kind === "new-note" || tab.kind === "new-file" ? null : docKey(tab));

/** The zoom a tab's document has now, read outside a component (the keys, the wheel and the palette). */
export function docZoomOf(tab: ZoomTab): DocZoom {
  const key = zoomKeyOf(tab), state = useDocZooms.getState();
  return (key !== null ? state.zooms[key] : state.loose[tab.id]) ?? current;
}

export function setDocZoomOf(tab: ZoomTab, zoom: DocZoom): void {
  const key = zoomKeyOf(tab);
  if (key !== null) useDocZooms.getState().set(key, zoom);
  else useDocZooms.getState().setLoose(tab.id, zoom);
}

/** One step in or out for a tab's document, or back to 100% (`dir` 0), from what the pane draws now. */
export function stepTabZoom(tab: ZoomTab, dir: 1 | -1 | 0): void {
  const zoom = docZoomOf(tab);
  const shown = useShownZoom.getState().byTab[tab.id] ?? (typeof zoom === "number" ? zoom : 1);
  setDocZoomOf(tab, dir === 0 ? 1 : stepDocZoom(zoom, dir, shown));
}

/** The zoom of the document a tab shows, and how to change it. A document that has none yet shows the default. */
export function useDocZoom(tab: ZoomTab | undefined): { zoom: DocZoom; setZoom: (zoom: DocZoom) => void } {
  const fallback = useDocZoomDefault();
  const key = tab ? zoomKeyOf(tab) : null;
  const tabId = tab?.id ?? null;
  const own = useDocZooms((s) => (key !== null ? s.zooms[key] : tabId !== null ? s.loose[tabId] : undefined));
  const setZoom = useCallback((zoom: DocZoom) => {
    if (key !== null) useDocZooms.getState().set(key, zoom);
    else if (tabId !== null) useDocZooms.getState().setLoose(tabId, zoom);
  }, [key, tabId]);
  return { zoom: own ?? fallback, setZoom };
}
