import { keyOf, useDocuments } from "../../documents/store";
import type { FileRef } from "../../documents/keys";
import { useWorkspace } from "../../workspace/store";
import { lineAndColumn } from "./daily";

/** Put the cursor at `cursor` (an offset in the page's text) once the page has loaded in its tab. The editor takes the line
 *  and column from the tab's reveal request. `tabId` names the tab to reveal in, when the page is open in more than one. */
export function placeCursor(ref: FileRef, text: string, cursor: number, tabId?: string) {
  const key = keyOf(ref);
  const { line, col } = lineAndColumn(text, cursor);
  const ready = () => { const s = useDocuments.getState().docs[key]?.status; return !!s && s !== "loading"; };
  const go = () => {
    const tab = useWorkspace.getState().panes.flatMap((p) => p.tabs).find((t) => (tabId ? t.id === tabId : t.kind === "file" && t.file && keyOf(t.file) === key));
    if (tab) useWorkspace.getState().revealLine(tab.id, line, col);
  };
  if (ready()) { go(); return; }
  const stop = useDocuments.subscribe(() => { if (ready()) { stop(); go(); } });
  setTimeout(stop, 5000);
}
