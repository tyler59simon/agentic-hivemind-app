// Keeps the documents store, the note sessions and the workspace in step: a tab showing an unsaved page or note gets the unsaved dot, and a page
// no tab shows any more is let go (its draft stays). Also routes the notebook watcher's events.
import type { QueryClient } from "@tanstack/react-query";
import { movedPath } from "./keys";
import { isDocx, isPdf, type FilesChanged } from "../lib/notebooks";
import { docxKey, isDocxDirty, refreshDocxOnDisk, releaseDocx, retargetDocx, useDocxStore } from "../features/docx/store";
import { isPdfDirty, pdfKey, refreshPdfOnDisk, releasePdf, retargetPdf, usePdfStore } from "../features/pdf/store";
import { docZoomMoved } from "../lib/docZoom";
import { docKeysOfTab, windowDocsSet } from "../lib/windows";
import { useWorkspace } from "../workspace/store";
import { toast } from "../ui/toast";
import { anyFilePagesEnabled } from "../lib/connection";
import { scheduleReconcile } from "../features/notes/reconcile";
import { keyOf, onReleaseRefused, refresh, release, retarget, useDocuments } from "./store";
import { isUnsaved } from "./session";
import { notifyFilesChanged } from "./watch";
import { currentStore, sessionKey, useNoteSessions } from "../features/editor/noteSessions";
import { isDirty } from "../features/editor/save";

let paused = false;

function apply() {
  if (paused) return;
  const ws = useWorkspace.getState();
  const { docs, refs, held } = useDocuments.getState();
  const isHeldRef = (ref: { notebook: string; path: string } | undefined) =>
    !!ref && held.some((h) => h.notebook === ref.notebook && movedPath(ref.path, h.from, h.from) !== null);
  const docxSessions = useDocxStore.getState().sessions;
  const pdfSessions = usePdfStore.getState().sessions;
  const { sessions } = useNoteSessions.getState();
  const store = currentStore();
  const shown = new Set<string>();
  const shownDocx = new Set<string>();
  const shownPdf = new Set<string>();
  for (const pane of ws.panes) {
    for (const tab of pane.tabs) {
      // A comparison holds both of its files, and is unsaved when either is (NS-6A).
      if (tab.kind === "compare" && tab.compare) {
        const keys = [keyOf(tab.compare.left), keyOf(tab.compare.right)];
        keys.forEach((k) => shown.add(k));
        const dirty = keys.some((k) => isUnsaved(docs[k]));
        if (!!ws.dirty[tab.id] !== dirty) ws.setDirty(tab.id, dirty);
        continue;
      }
      // A note tab follows the note's shared editing session while one is open, so a twin in Reading or History, or an
      // inactive one, loses its dot when the other pane saves (CONR-16). With no session the dot stays as it was: it then
      // marks edits kept as a draft.
      if (tab.kind === "note" && tab.ref) {
        const session = store === undefined ? undefined : sessions[sessionKey(store, tab.ref)];
        if (session?.st) {
          const dirty = isDirty(session.st.base, session.st.mine);
          if (!!ws.dirty[tab.id] !== dirty) ws.setDirty(tab.id, dirty);
        }
        continue;
      }
      if (tab.kind !== "file" || !tab.file) continue;
      if (isDocx(tab.file.path)) {
        const key = docxKey(tab.file);
        shownDocx.add(key);
        const dirty = isDocxDirty(docxSessions[key]);
        if (!!ws.dirty[tab.id] !== dirty) ws.setDirty(tab.id, dirty);
        continue;
      }
      if (isPdf(tab.file.path)) {
        const key = pdfKey(tab.file);
        shownPdf.add(key);
        const dirty = isPdfDirty(pdfSessions[key]);
        if (!!ws.dirty[tab.id] !== dirty) ws.setDirty(tab.id, dirty);
        continue;
      }
      const key = keyOf(tab.file);
      shown.add(key);
      const dirty = isUnsaved(docs[key]);
      if (!!ws.dirty[tab.id] !== dirty) ws.setDirty(tab.id, dirty);
    }
  }
  for (const key of Object.keys(refs)) if (!shown.has(key)) release(key);
  const docxRefs = useDocxStore.getState().refs;
  for (const key of Object.keys(docxRefs)) if (!shownDocx.has(key) && !isHeldRef(docxRefs[key])) releaseDocx(key);
  const pdfRefs = usePdfStore.getState().refs;
  for (const key of Object.keys(pdfRefs)) if (!shownPdf.has(key) && !isHeldRef(pdfRefs[key])) releasePdf(key);
}

/** The document keys this window's tabs hold, sorted and without repeats. */
export function openDocKeys(panes: { tabs: Parameters<typeof docKeysOfTab>[0][] }[]): string[] {
  return [...new Set(panes.flatMap((p) => p.tabs.flatMap(docKeysOfTab)))].sort();
}

/** Tell the other windows which documents this one holds (`window_docs_set`), a moment after the tabs settle and only when
 *  the keys changed. Returns the stop function. */
function publishDocs(): () => void {
  let last = "[]"; // Rust holds nothing for a window that has told it nothing
  let timer: ReturnType<typeof setTimeout> | undefined;
  const send = () => {
    const keys = openDocKeys(useWorkspace.getState().panes);
    const text = JSON.stringify(keys);
    if (text === last) return;
    last = text;
    windowDocsSet(keys).catch(() => { last = ""; });
  };
  const stop = useWorkspace.subscribe(() => { clearTimeout(timer); timer = setTimeout(send, 150); });
  send();
  return () => { clearTimeout(timer); stop(); };
}

/** Start keeping both stores in step; returns the stop function. */
export function startDocumentSync() {
  const stops = [
    publishDocs(),
    useWorkspace.subscribe(apply),
    useDocuments.subscribe(apply),
    useNoteSessions.subscribe(apply),
    useDocxStore.subscribe(apply),
    usePdfStore.subscribe(apply),
  ];
  // The last tab of a page was closed but its unsaved edits cannot be kept as a draft: the page comes back in a tab, which
  // says so and offers to save it, save a copy or discard the edits (Codex review of 7320d7f, DATA-5).
  onReleaseRefused((_key, file, reason) => {
    if (file) useWorkspace.getState().openTab({ kind: "file", file });
    toast(`${file?.path ?? "A page"} has unsaved edits that could not be kept as a draft (${reason}), so it stays open. Save it, save a copy or discard the edits.`, "error");
  });
  apply();
  return () => { stops.forEach((stop) => stop()); onReleaseRefused(() => {}); };
}

/** A page or folder moved: documents and tabs follow together (one at a time would let `apply` drop the document
 *  while its tab still has the old path, or the other way round). */
export function retargetAll(notebook: string, from: string, to: string) {
  paused = true;
  try {
    retarget(notebook, from, to);
    retargetDocx(notebook, from, to);
    retargetPdf(notebook, from, to);
    useWorkspace.getState().retargetFile(notebook, from, to);
    docZoomMoved(notebook, from, to);   // also for files no tab shows: they keep their zoom for when they are opened again
  } finally {
    paused = false;
  }
  apply();
}

/** The `docs-changed` event: staged edits of folder notebook pages changed in the store (a proposal was written, accepted or rejected). */
export interface DocsChanged { domain: string; notebook: string; paths: string[] }

/** Living Memory staged, settled or removed a folder page proposal: Agent edits' list and the open proposal read again. */
export function onDocsChanged(client: QueryClient, { paths }: DocsChanged) {
  if (!paths.some((p) => p.startsWith(".folder-proposals/"))) return;
  client.invalidateQueries({ queryKey: ["lm-proposals", "*"] });
  client.invalidateQueries({ queryKey: ["lm-proposal"] });
}

/** A file agents can propose edits to, so an open proposal reads it again when it changes: with `docs.files` 1 any file
 *  outside dot-folders (Living Memory's rule for document folder pages), before it only Markdown pages. */
export const isProposalPage = (path: string) =>
  anyFilePagesEnabled() ? !path.split("/").some((part) => part.startsWith(".")) : /\.(md|markdown)$/i.test(path);

/** Another program (or Hivemind's own tree actions) changed files in a notebook. */
export function onFilesChanged(client: QueryClient, { notebook, paths }: FilesChanged) {
  notifyFilesChanged({ notebook, paths });
  client.invalidateQueries({ queryKey: ["notebook-tree", notebook] });
  if (paths.some((p) => p.toLowerCase() === ".hivemind/notebook.json")) {
    client.invalidateQueries({ queryKey: ["notebook-meta", notebook] });
    client.invalidateQueries({ queryKey: ["daily-settings", notebook] });
    // Its privacy may have changed (a git pull, another machine): Living Memory's registry follows, never looser.
    scheduleReconcile([notebook], client);
  }
  if (paths.some(isProposalPage)) client.invalidateQueries({ queryKey: ["lm-proposal"] });
  void refresh(notebook, paths);
  void refreshDocxOnDisk(notebook, paths);
  void refreshPdfOnDisk(notebook, paths);
}

/** The Quick capture window added a line to a page (NS-7A). Rust's own writes are not reported by the watcher, so the window
 *  says so: the tree follows, and an open copy of the page follows the file or, when it has unsaved edits, keeps them and
 *  warns (it merges the new line in when it is saved). */
export function onPageAppended(client: QueryClient, { notebook, path }: { notebook: string; path: string }) {
  client.invalidateQueries({ queryKey: ["notebook-tree", notebook] });
  void refresh(notebook, [path]);
}
