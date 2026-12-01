// Tells an embed that the page it shows changed: its unsaved text in the documents store, or the file on disk (the
// watcher's `files-changed`). One call per embed; calls inside `delay` ms of each other make one.
import type { FilesChanged } from "../lib/notebooks";
import type { FileRef } from "./keys";
import { keyOf, useDocuments } from "./store";

const listeners = new Set<(change: FilesChanged) => void>();

/** `sync.ts` passes on every `files-changed` event. */
export function notifyFilesChanged(change: FilesChanged) {
  listeners.forEach((fn) => fn(change));
}

/** Call `onChange` after the page at `ref` changes; returns the function that stops it. */
export function watchPage(ref: FileRef, onChange: () => void, delay = 300): () => void {
  const key = keyOf(ref);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const fire = () => {
    clearTimeout(timer);
    timer = setTimeout(onChange, delay);
  };
  let text = useDocuments.getState().docs[key]?.text;
  const stopStore = useDocuments.subscribe((s) => {
    const next = s.docs[key]?.text;
    if (next === text) return;
    text = next;
    fire();
  });
  const path = ref.path.toLowerCase();
  const onFiles = ({ notebook, paths }: FilesChanged) => {
    if (notebook !== ref.notebook) return;
    // A changed folder (moved or deleted) counts for the pages in it.
    if (paths.some((p) => { const q = p.toLowerCase(); return q === path || path.startsWith(`${q}/`); })) fire();
  };
  listeners.add(onFiles);
  return () => { clearTimeout(timer); stopStore(); listeners.delete(onFiles); };
}
