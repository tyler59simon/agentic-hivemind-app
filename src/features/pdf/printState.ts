// PDF-3 Stage E: the small shared state of printing from the PDF tab, apart from `printPdf.ts` so the viewer does not load the print code.
import { create } from "zustand";

/** The tab the palette asked to print; the tab itself starts it, since only it has the saved bytes. */
export const usePdfPrintIntent = create<{ tabId: string | null; request: (tabId: string) => void; clear: () => void }>((set) => ({
  tabId: null,
  request: (tabId) => set({ tabId }),
  clear: () => set({ tabId: null }),
}));

/** The page (from 1) each PDF viewer shows, for "Current page". Keyed like the PDF store. */
export const useViewedPage = create<{ pages: Record<string, number> }>(() => ({ pages: {} }));
export const setViewedPage = (key: string, page: number) =>
  useViewedPage.setState((s) => (s.pages[key] === page ? s : { pages: { ...s.pages, [key]: page } }));
export const clearViewedPage = (key: string) =>
  useViewedPage.setState((s) => {
    if (!(key in s.pages)) return s;
    const { [key]: _gone, ...rest } = s.pages;
    return { pages: rest };
  });
