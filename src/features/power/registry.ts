// The editor of each file tab, so the command palette and the status line can act on it (NS-6A).
import type { EditorView } from "@codemirror/view";

const editors = new Map<string, EditorView>();

/** A file tab's editor, while it is showing source. `null` removes it. */
export function setEditor(tabId: string, view: EditorView | null) {
  if (view) editors.set(tabId, view);
  else editors.delete(tabId);
}

/** The tab's editor, if it has one now. */
export const editorOf = (tabId: string | undefined) => (tabId ? editors.get(tabId) : undefined);

// The status line's counts follow the selection in every mode that shows an editor (Live as well as source), so the editor is
// also listed here, apart from `editors` above, which is only for source mode's power tools.
const shown = new Map<string, EditorView>();
const listeners = new Set<(tabId: string) => void>();

/** A file tab's editor, in any mode. `null` removes it. */
export function setShownEditor(tabId: string, view: EditorView | null) {
  if (view) shown.set(tabId, view);
  else shown.delete(tabId);
  listeners.forEach((fn) => fn(tabId));
}

/** The tab's editor in any mode (source or Live), or undefined when it shows none. */
export const shownEditorOf = (tabId: string | undefined) => (tabId ? shown.get(tabId) : undefined);

/** The text selected in the tab's editor, or "" when nothing is. */
export function selectedText(tabId: string | undefined): string {
  const v = tabId ? shown.get(tabId) : undefined;
  if (!v) return "";
  const { state } = v;
  return state.selection.ranges.filter((r) => !r.empty).map((r) => state.sliceDoc(r.from, r.to)).join("\n");
}

/** Called when the tab's selection changes; returns the function that stops it. */
export function onSelection(fn: (tabId: string) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
export const notifySelection = (tabId: string) => listeners.forEach((fn) => fn(tabId));
