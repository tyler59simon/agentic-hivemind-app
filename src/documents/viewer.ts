// Which viewer a file tab shows (NS-6B): the editor or reading view, the large file viewer or the hex view. The tab's own mode
// says so when the user picked one of the viewers; otherwise the document does, since a file over 64 MB and a binary file open in
// a viewer by themselves, whatever mode the tab was opened in. The tab view, the pane (which zooms what is drawn) and the palette
// all ask here, so they agree with what is on screen.
import type { Mode, Tab } from "../workspace/store";
import type { DocState } from "./session";

export type FileViewer = "bigfile" | "hex";

export function viewerOf(tab: Pick<Tab, "mode">, doc: Pick<DocState, "status" | "error" | "base"> | undefined): FileViewer | null {
  if (tab.mode === "bigfile" || tab.mode === "hex") return tab.mode;
  if (doc?.status === "error" && /larger than 64 MB/.test(doc.error ?? "")) return "bigfile";
  if (doc?.status === "readOnly" && doc.base?.binary) return "hex";
  return null;
}

/** The tab as it is drawn: a file tab in a viewer has that viewer as its mode, which is what the zoom rules read. */
export function drawnTab<T extends Pick<Tab, "mode">>(tab: T, doc: Pick<DocState, "status" | "error" | "base"> | undefined): T {
  const viewer = viewerOf(tab, doc);
  return viewer && tab.mode !== viewer ? { ...tab, mode: viewer as Mode } : tab;
}
