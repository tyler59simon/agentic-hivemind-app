// The notebook pages opened most recently in this app, newest first, for the quick switcher (OBS-1 stage C). Kept over a restart
// like the other per-user layout state. The page on screen in the focused pane is recorded whenever it changes, so a page opened
// from a tree row, a link, a bookmark or a tab all count; files from outside a notebook do not.
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { FileRef } from "../documents/keys";
import { safeStorage } from "../store";
import { activeTab, useWorkspace } from "../workspace/store";
import { isLoose } from "./opens";

export const RECENT_PAGES = 30;

interface RecentPages {
  pages: FileRef[];
  /** Put the page first; an earlier entry for it goes. */
  push: (ref: FileRef) => void;
  /** A page or folder moved: entries under it follow. */
  moved: (notebook: string, from: string, to: string) => void;
  forget: (ref: FileRef) => void;
}

const same = (a: FileRef, b: FileRef) => a.notebook === b.notebook && a.path === b.path;

export const useRecentPages = create<RecentPages>()(persist((set) => ({
  pages: [],
  push: (ref) => set((s) => (s.pages[0] && same(s.pages[0], ref) ? s : { pages: [{ notebook: ref.notebook, path: ref.path }, ...s.pages.filter((p) => !same(p, ref))].slice(0, RECENT_PAGES) })),
  moved: (notebook, from, to) => set((s) => ({
    // A page moved onto a name already listed would be there twice: the first (newest) entry stays.
    pages: s.pages.map((p) => (p.notebook !== notebook ? p : p.path === from ? { notebook, path: to } : p.path.startsWith(`${from}/`) ? { notebook, path: `${to}${p.path.slice(from.length)}` } : p)).filter((p, i, all) => all.findIndex((q) => same(q, p)) === i),
  })),
  forget: (ref) => set((s) => ({ pages: s.pages.filter((p) => !same(p, ref)) })),
}), { name: "hivemind.recent-pages", storage: createJSONStorage(() => safeStorage), partialize: (s) => ({ pages: s.pages }) as never }));

/** Record the page on screen whenever the focused pane's active tab changes to a notebook page. */
function record() {
  const tab = activeTab(useWorkspace.getState());
  if (tab?.kind === "file" && tab.file && !isLoose(tab.file)) useRecentPages.getState().push(tab.file);
}
let watching = false;
/** Start recording (once). The page already on screen at startup counts. */
export function watchRecentPages() {
  if (watching) return;
  watching = true;
  record();
  useWorkspace.subscribe(record);
}
