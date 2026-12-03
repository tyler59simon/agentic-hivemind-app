// The Notes workspace holds open documents in side-by-side panes. The layout survives restarts.
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { movedPath, sameDoc, type FileRef } from "../documents/keys";
import { isBase, isCanvas, isDocx, isDrawio, isMarkdown, isMermaid, isPdf, isSvg, pageTitle } from "../lib/notebooks";
import type { NoteType } from "../lib/lm";
import { defaultMode } from "../lib/appearance";
import { emitTo } from "@tauri-apps/api/event";
import { safeStorage, useApp } from "../store";
import { docKeysOfTab, isPopout, ownerOfTab, windowFocus, windowLabel } from "../lib/windows";
import type { PdfPlace } from "../features/pdf/pdfAnchor";
import { toast } from "../ui/toast";

export type Mode = "reading" | "live" | "source" | "history" | "bigfile" | "hex" | "board" | "preview" | "split" | "edit";
export type TabKind = "note" | "new-note" | "file" | "new-file" | "compare" | "find";
const KINDS: readonly string[] = ["note", "new-note", "file", "new-file", "compare", "find"];
export type { FileRef };
export interface Tab {
  id: string;
  kind: TabKind;
  ref?: string;           // note tabs: domain:id
  file?: FileRef;         // file tabs: a page of a folder notebook, or a loose file (notebook "@<grant>")
  compare?: { left: FileRef; right: FileRef }; // compare tabs (NS-6A): two files side by side; not kept over a restart
  mode?: Mode;            // note and file tabs
  title?: string;         // last known title, for the tab strip
  language?: string;      // file tabs: a language chosen in the status line instead of the one the file name gives
  paper?: boolean;        // true: white paper, false: the theme's colours; undefined follows the setting (documents only)
  init?: { title?: string; type?: NoteType; domain?: string; tags?: string[] }; // new-note tabs
}
/** `size` is the pane's share of the width relative to the other panes (1 each at first; DESK-LAYOUT). Read it with `paneSize`. */
export interface Pane { id: string; tabs: Tab[]; active: string | null; size?: number }

interface WorkspaceState {
  panes: Pane[];
  focused: string;
  /** Whether the context rail beside the focused note is shown: with one pane, and with several (off at first, to make room). */
  rail: boolean;
  railSplit: boolean;
  /** Whether the rail is shown over the note in a narrow window (DESK-WIN): off at first, never kept. */
  railNarrow: boolean;
  dirty: Record<string, boolean>;          // tab id -> unsaved edits (not persisted)
  reveal: { tabId: string; line: number; col?: number; at: number } | null; // outline -> scroll request (col: where the cursor lands on the line)
  openNote: (ref: string, opts?: { split?: boolean; mode?: Mode; title?: string }) => void;
  /** Open a tab, or show the one that is open. `place` (where in a PDF to show it) goes with the request to another window when that
   *  window holds the file. Returns false when another window has it (this window then shows nothing). */
  openTab: (tab: Omit<Tab, "id">, opts?: { split?: boolean; place?: PdfPlace }) => boolean | void;
  /** Add tabs that came from another window, with the ids they had, to `paneId` (else the focused pane); the last one shows. */
  insertTabs: (tabs: Tab[], paneId?: string) => void;
  /** Move a tab to `paneId` at `index` (its place among that pane's tabs as they are now, so 0 is first and the tab count is last;
   *  held to that range). Within a pane it reorders. The moved tab shows and the pane takes the focus; a pane the move empties
   *  goes, as when its last tab closes. An unknown tab or pane changes nothing, and no pane is ever added. */
  moveTabTo: (tabId: string, paneId: string, index: number) => void;
  /** Remove a tab quietly: it moved to another window, so nothing is asked and nothing is discarded. */
  takeTab: (tabId: string) => void;
  activate: (paneId: string, tabId: string) => void;
  closeTab: (paneId: string, tabId: string) => void;
  cycle: (step: 1 | -1) => void;
  split: () => void;
  focus: (paneId: string) => void;
  updateTab: (tabId: string, patch: Partial<Tab>) => void;
  setDirty: (tabId: string, dirty: boolean) => void;
  setRail: (rail: boolean, narrow?: boolean) => void;
  /** Set the sizes of the panes named (pane id to size). The caller works out what is drawn and sends sizes that reproduce it
   *  (src/shell/budget.ts, `paneShares`); a pane not named, an unknown id or a size that is not a positive number is left as it is. */
  setPaneSizes: (sizes: Record<string, number>) => void;
  revealLine: (tabId: string, line: number, col?: number) => void;
  replaceRef: (from: string, to: string) => void;
  /** A page or folder of a notebook was renamed or moved: its tabs follow. */
  retargetFile: (notebook: string, from: string, to: string) => void;
}

let counter = 0;
// A pop-out names its ids after its window, so a tab moved between windows keeps an id no other window makes (DOCOS-1G).
const newId = (prefix: string) => `${prefix}-${isPopout() ? `${windowLabel()}-` : ""}${Date.now().toString(36)}-${(counter++).toString(36)}`;
const firstPane = (): Pane => ({ id: newId("pane"), tabs: [], active: null, size: 1 });
/** A pane's size: 1 when it has none or a bad one, and held between 0.05 and 20 so no weight can swallow the others. */
export const paneSize = (p: Pane): number => (typeof p.size === "number" && Number.isFinite(p.size) ? Math.min(20, Math.max(0.05, p.size)) : 1);
export const MAX_PANES = 3;

/** Whether a never-saved text file holds text. It has no draft, so closing the window or quitting loses it. */
export const unsavedUntitled = (s: { panes: Pane[]; dirty: Record<string, boolean> }) =>
  s.panes.some((p) => p.tabs.some((t) => t.kind === "new-file" && s.dirty[t.id]));

/** Whether an open Word (`.docx`) file has unsaved edits. Word documents do not keep persisted drafts, so closing the window or
 *  quitting without saving loses those edits. (A PDF's unsaved edits are kept as a draft, PDF-2 Stage C.) */
export const unsavedBinaryFiles = (s: { panes: Pane[]; dirty: Record<string, boolean> }) =>
  s.panes.some((p) => p.tabs.some((t) => t.kind === "file" && !!t.file && isDocx(t.file.path) && s.dirty[t.id]));

/** A document is open at most once per pane set; a new note is always its own tab. */
export const sameTab = (a: Omit<Tab, "id">, b: Tab) => sameDoc(a, b);

/** Bring the Notes workspace into view when a document opens. A pop-out has nothing else to show. */
export function showTab() {
  if (isPopout()) return;
  const { route, go } = useApp.getState();
  if (route.page === "notes" && !route.view) return;
  go({ page: "notes" }, { replace: route.page === "notes" });
}

/** The mode a second view of a tab opens in. */
const splitMode = (tab: Tab): Mode => {
  if (tab.mode === "bigfile" || tab.mode === "hex") return tab.mode;
  if (tab.kind === "file" && tab.file) {
    const p = tab.file.path;
    if (isMarkdown(p)) return "reading";
    if (isCanvas(p) || isDrawio(p) || isBase(p)) return "board";
    if (isSvg(p) || isMermaid(p)) return tab.mode === "source" ? "preview" : "source";
    if (isDocx(p) || isPdf(p)) return "preview";
    return "source";
  }
  return "reading";
};

export const useWorkspace = create<WorkspaceState>()(persist((set, get) => {
  const initial = firstPane();
  const withPane = (paneId: string, fn: (p: Pane) => Pane) =>
    set((s) => ({ panes: s.panes.map((p) => (p.id === paneId ? fn(p) : p)) }));

  return {
    panes: [initial],
    focused: initial.id,
    rail: true,
    railSplit: false,
    railNarrow: false,
    dirty: {},
    reveal: null,

    openTab: (tab, opts = {}) => {
      const s = get();
      // One window per document: another window holds it, so that window shows it (two sessions of one file would race).
      const owner = ownerOfTab(tab);
      if (owner) {
        if (tab.kind === "compare") toast("A file of this comparison is open in another window. Close it there, or compare in that window.", "error");
        else { void emitTo(owner.label, "focus-tab", { keys: docKeysOfTab(tab), ...(opts.place ? { place: opts.place } : {}) }).catch(() => undefined); void windowFocus(owner.label).catch(() => undefined); }
        return false;
      }
      showTab();
      // Already open somewhere: show it (a split request still opens a second view).
      if (!opts.split) {
        for (const pane of s.panes) {
          const found = pane.tabs.find((t) => sameTab(tab, t));
          if (found) { set({ focused: pane.id }); withPane(pane.id, (p) => ({ ...p, active: found.id })); return; }
        }
      }
      let paneId = s.focused;
      if (opts.split) {
        const other = s.panes.find((p) => p.id !== s.focused);
        if (other) paneId = other.id;
        else if (s.panes.length < MAX_PANES) {
          const pane = firstPane();
          set({ panes: [...s.panes, pane] });
          paneId = pane.id;
        }
      }
      const full: Tab = { ...tab, id: newId("tab") };
      withPane(paneId, (p) => ({ ...p, tabs: [...p.tabs, full], active: full.id }));
      set({ focused: paneId });
    },

    insertTabs: (tabs, paneId) => {
      if (!tabs.length) return;
      const s = get();
      const pane = s.panes.find((p) => p.id === paneId) ?? s.panes.find((p) => p.id === s.focused) ?? s.panes[0];
      const used = new Set(s.panes.flatMap((p) => p.tabs.map((t) => t.id)));
      const added = tabs.map((t) => (used.has(t.id) ? { ...t, id: newId("tab") } : t));
      withPane(pane.id, (p) => ({ ...p, tabs: [...p.tabs, ...added], active: added[added.length - 1].id }));
      set({ focused: pane.id });
    },

    moveTabTo: (tabId, paneId, index) => {
      const s = get();
      const from = s.panes.find((p) => p.tabs.some((t) => t.id === tabId));
      const to = s.panes.find((p) => p.id === paneId);
      const tab = from?.tabs.find((t) => t.id === tabId);
      if (!from || !to || !tab) return;
      const want = Math.min(to.tabs.length, Math.max(0, Number.isFinite(index) ? Math.trunc(index) : to.tabs.length));
      const rest = from.tabs.filter((t) => t.id !== tabId);
      if (from === to) {
        // The slot was counted with the tab in place, so a slot after it shifts down by one once it is lifted out.
        const slot = want > from.tabs.indexOf(tab) ? want - 1 : want;
        set({ focused: to.id, panes: s.panes.map((p) => (p.id === to.id ? { ...p, tabs: [...rest.slice(0, slot), tab, ...rest.slice(slot)], active: tab.id } : p)) });
        return;
      }
      const at = from.tabs.indexOf(tab);
      const active = from.active === tabId ? (rest[Math.min(at, rest.length - 1)]?.id ?? null) : from.active;
      const panes = s.panes.flatMap((p) => {
        if (p.id === to.id) return [{ ...p, tabs: [...p.tabs.slice(0, want), tab, ...p.tabs.slice(want)], active: tab.id }];
        if (p.id !== from.id) return [p];
        return rest.length ? [{ ...p, tabs: rest, active }] : []; // an emptied pane goes away
      });
      set({ panes, focused: to.id });
    },

    takeTab: (tabId) => {
      const pane = get().panes.find((p) => p.tabs.some((t) => t.id === tabId));
      if (pane) get().closeTab(pane.id, tabId);
    },

    openNote: (ref, opts = {}) =>
      get().openTab({ kind: "note", ref, mode: opts.mode ?? defaultMode(), title: opts.title }, { split: opts.split }),

    activate: (paneId, tabId) => { set({ focused: paneId }); withPane(paneId, (p) => ({ ...p, active: tabId })); },

    closeTab: (paneId, tabId) => {
      const s = get();
      const pane = s.panes.find((p) => p.id === paneId);
      if (!pane) return;
      const at = pane.tabs.findIndex((t) => t.id === tabId);
      const tabs = pane.tabs.filter((t) => t.id !== tabId);
      const active = pane.active === tabId ? (tabs[Math.min(at, tabs.length - 1)]?.id ?? null) : pane.active;
      const dirty = { ...s.dirty };
      delete dirty[tabId];
      // An emptied pane goes away unless it is the last one.
      if (!tabs.length && s.panes.length > 1) {
        const panes = s.panes.filter((p) => p.id !== paneId);
        set({ panes, dirty, focused: s.focused === paneId ? panes[0].id : s.focused });
      } else {
        set({ dirty, panes: s.panes.map((p) => (p.id === paneId ? { ...p, tabs, active } : p)) });
      }
    },

    cycle: (step) => {
      const s = get();
      const pane = s.panes.find((p) => p.id === s.focused);
      if (!pane?.tabs.length) return;
      const at = pane.tabs.findIndex((t) => t.id === pane.active);
      const next = pane.tabs[(at + step + pane.tabs.length) % pane.tabs.length];
      withPane(pane.id, (p) => ({ ...p, active: next.id }));
    },

    split: () => {
      const s = get();
      const pane = s.panes.find((p) => p.id === s.focused);
      const tab = pane?.tabs.find((t) => t.id === pane.active);
      if (tab && tab.kind !== "new-note" && tab.kind !== "new-file") get().openTab({ ...tab, mode: splitMode(tab) }, { split: true });
      else if (s.panes.length < MAX_PANES) { const p = firstPane(); set({ panes: [...s.panes, p], focused: p.id }); }
    },

    focus: (paneId) => set({ focused: paneId }),
    updateTab: (tabId, patch) =>
      set((s) => ({ panes: s.panes.map((p) => ({ ...p, tabs: p.tabs.map((t) => (t.id === tabId ? { ...t, ...patch } : t)) })) })),
    setDirty: (tabId, dirty) => set((s) => (Boolean(s.dirty[tabId]) === dirty ? s : { dirty: { ...s.dirty, [tabId]: dirty } })),
    setRail: (shown, narrow = false) => set((s) => (narrow ? { railNarrow: shown } : s.panes.length > 1 ? { railSplit: shown } : { rail: shown })),
    setPaneSizes: (sizes) => set((s) => ({
      panes: s.panes.map((p) => (typeof sizes[p.id] === "number" && Number.isFinite(sizes[p.id]) && sizes[p.id] > 0 ? { ...p, size: sizes[p.id] } : p)),
    })),
    revealLine: (tabId, line, col) => set({ reveal: { tabId, line, ...(col ? { col } : {}), at: Date.now() } }),
    // After a new note is captured, its tab becomes a note tab.
    replaceRef: (from, to) =>
      set((s) => ({ panes: s.panes.map((p) => ({ ...p, tabs: p.tabs.map((t) => (t.ref === from ? { ...t, ref: to } : t)) })) })),
    retargetFile: (notebook, from, to) =>
      set((s) => ({
        panes: s.panes.map((p) => ({
          ...p,
          tabs: p.tabs.map((t) => {
            // A comparison follows a renamed file on either side (NS-6A).
            if (t.kind === "compare" && t.compare) {
              const move = (f: FileRef): FileRef => { const path = f.notebook === notebook ? movedPath(f.path, from, to) : null; return path === null ? f : { notebook, path }; };
              const left = move(t.compare.left), right = move(t.compare.right);
              return left === t.compare.left && right === t.compare.right ? t : { ...t, compare: { left, right }, title: undefined };
            }
            if (t.kind !== "file" || t.file?.notebook !== notebook) return t;
            const path = movedPath(t.file.path, from, to);
            return path === null ? t : { ...t, file: { notebook, path }, title: undefined };
          }),
        })),
      })),
  };
}, {
  name: "hivemind.workspace",
  version: 5,
  storage: createJSONStorage(() => safeStorage),
  // Version 1 also kept graph, project, system and session tabs; those are pages now. Version 2 had notes only and loads
  // as it is. Version 4 drops the tabs of hosted notebooks, which CON-18 retired (2026-11-24). Version 5 gives every pane a size
  // of 1 (DESK-LAYOUT).
  migrate: (stored, version) =>
    withPaneSizes(withoutHostedTabs(version >= 2 ? (stored as WorkspaceState) : notesOnly(stored as { panes?: Pane[]; focused?: string; panel?: string | null }))),
  // Tabs of a kind this build does not know (written by a newer one) are dropped.
  merge: (stored, current) => ({ ...current, ...normalizedSizes(knownKinds(stored as Partial<WorkspaceState>)) }),
  partialize: (s) => savedLayout(s),
}));

/** The layout that is kept: what `partialize` saves, and what a named workspace stores (DOCOS-1H C). New-note tabs hold unsaved
 *  text in drafts, not here, and a new text file has none; a comparison and a search are not reopened (NS-6A, NS-6B). Only
 *  reopenable tabs stay. */
export function savedLayout(s: Pick<WorkspaceState, "panes" | "focused" | "rail" | "railSplit">) {
  return {
    panes: s.panes.map((p) => ({ ...p, tabs: p.tabs.filter((t) => t.kind !== "new-note" && t.kind !== "new-file" && t.kind !== "compare" && t.kind !== "find") })),
    focused: s.focused,
    rail: s.rail,
    railSplit: s.railSplit,
  };
}

/** A saved layout cleaned as a restart cleans it: no hosted tabs, no tabs of unknown kinds, sane pane sizes. */
export const cleanedLayout = (stored: Partial<WorkspaceState>): Partial<WorkspaceState> => normalizedSizes(knownKinds(withoutHostedTabs(stored)));

/** `panes` with new ids for every pane and tab, so a saved layout never collides with ids in this window (a pop-out's ids carry
 *  its label). `focused` follows its pane. */
export function withFreshIds(panes: Pane[], focused: string): { panes: Pane[]; focused: string } {
  const paneIds = new Map<string, string>();
  const out = panes.map((p) => {
    const tabIds = new Map<string, string>();
    const tabs = p.tabs.map((t) => { const id = newId("tab"); tabIds.set(t.id, id); return { ...t, id }; });
    const id = newId("pane");
    paneIds.set(p.id, id);
    return { ...p, id, tabs, active: p.active ? tabIds.get(p.active) ?? tabs[0]?.id ?? null : tabs[0]?.id ?? null };
  });
  return { panes: out, focused: paneIds.get(focused) ?? out[0].id };
}

/** A stored version-1 layout with only its note tabs, and empty panes dropped (one pane always remains). */
export function notesOnly(stored: { panes?: Pane[]; focused?: string; panel?: string | null }) {
  const kept = (stored.panes ?? []).map((p) => {
    const tabs = p.tabs.filter((t) => t.kind === "note" && t.ref);
    return { ...p, tabs, active: tabs.some((t) => t.id === p.active) ? p.active : tabs[0]?.id ?? null };
  });
  const panes = kept.filter((p) => p.tabs.length);
  const all = panes.length ? panes : [kept[0] ?? firstPane()];
  return { panes: all, focused: all.some((p) => p.id === stored.focused) ? stored.focused! : all[0].id, rail: stored.panel !== null };
}

/** A stored layout without the tabs of hosted notebooks (container `lm:<domain>:<notebook>`, retired by CON-18). A pane whose
 *  active tab went shows its first tab; a pane left with none stays empty, as a pane of closed tabs does. */
export function withoutHostedTabs<T extends { panes?: Pane[] }>(stored: T): T {
  if (!stored?.panes) return stored;
  const panes = stored.panes.map((p) => {
    const tabs = p.tabs.filter((t) => !(t.kind === "file" && t.file?.notebook.startsWith("lm:")));
    return tabs.length === p.tabs.length ? p : { ...p, tabs, active: tabs.some((t) => t.id === p.active) ? p.active : tabs[0]?.id ?? null };
  });
  return { ...stored, panes };
}

/** A stored layout whose panes all have a size of 1: before version 5 they shared the width equally. */
export function withPaneSizes<T extends { panes?: Pane[] }>(stored: T): T {
  return stored?.panes ? { ...stored, panes: stored.panes.map((p) => ({ ...p, size: 1 })) } : stored;
}

/** A stored layout whose pane sizes are sane: each one finite and between 0.05 and 20, then scaled so they average 1 (the shares
 *  stay the same). A file edited by hand or written by a bug cannot make a pane weigh nothing or everything. */
export function normalizedSizes<T extends { panes?: Pane[] }>(stored: T): T {
  if (!stored?.panes?.length) return stored;
  const sum = stored.panes.reduce((n, p) => n + paneSize(p), 0);
  return { ...stored, panes: stored.panes.map((p) => ({ ...p, size: (paneSize(p) * stored.panes!.length) / sum })) };
}

/** A stored layout without tabs of unknown kinds. A tab saved in Rich mode, which was deleted (CON-19), opens in Live. */
export function knownKinds(stored: Partial<WorkspaceState> | undefined): Partial<WorkspaceState> {
  if (!stored?.panes) return stored ?? {};
  const panes = stored.panes.map((p) => {
    const tabs = p.tabs.filter((t) => KINDS.includes(t.kind) && (t.kind !== "file" || !!t.file))
      .map((t) => (t.paper === undefined || typeof t.paper === "boolean" ? t : { ...t, paper: undefined }))
      .map((t) => ((t.mode as string) === "rich" ? { ...t, mode: "live" as const } : t));
    return { ...p, tabs, active: tabs.some((t) => t.id === p.active) ? p.active : tabs[0]?.id ?? null };
  });
  return { ...stored, panes };
}

/** A tab's name in the tab strip and the top bar's last crumb. */
export const tabLabel = (tab: Tab) => (tab.kind === "note" ? tab.title || tab.ref?.split(":")[1]?.slice(0, 8) || "Note"
  : tab.kind === "file" ? tab.title || pageTitle(tab.file?.path ?? "") || "Page"
  : tab.kind === "new-file" ? tab.title || "Untitled" : tab.kind === "compare" ? tab.title || "Compare" : tab.kind === "find" ? "Find in files" : tab.title || "New note");

/** The tab shown in the focused pane. */
export function activeTab(s: Pick<WorkspaceState, "panes" | "focused">): Tab | undefined {
  const pane = s.panes.find((p) => p.id === s.focused) ?? s.panes[0];
  return pane?.tabs.find((t) => t.id === pane.active);
}

/** Whether the context rail is shown for the current number of panes. */
/** Whether the context rail shows. A narrow window has its own switch, so turning the rail on there does not cover the note
 *  again once the window is wide (DESK-WIN). */
export const railShown = (s: Pick<WorkspaceState, "panes" | "rail" | "railSplit"> & { railNarrow?: boolean }, narrow = false) =>
  (narrow ? !!s.railNarrow : s.panes.length > 1 ? s.railSplit : s.rail);

/** Whether any document is open. */
export const hasTabs = (s: Pick<WorkspaceState, "panes">) => s.panes.some((p) => p.tabs.length > 0);
