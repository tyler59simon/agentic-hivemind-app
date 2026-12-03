// Which page a template is being inserted into (OBS-2 Stage F). The command palette and the editor's keys open the picker for a tab;
// `TemplateDialogs.tsx` shows it.
import { create } from "zustand";

export const useInsertIntent = create<{ tabId: string | null; open: (tabId: string) => void; close: () => void }>((set) => ({
  tabId: null,
  open: (tabId) => set({ tabId }),
  close: () => set({ tabId: null }),
}));
