// Zustand session store for open `.docx` documents: the read-only preview loads the file's stamp and read-only reason here,
// reloads when the file changes on disk, follows moves and is released when no tab shows it. Word documents are not edited.
import { create } from "zustand";
import { docKey, movedPath, type FileRef } from "../../documents/keys";
import { readDocx, restoreBinaryVersion, type DocxLoaded } from "../../lib/docx";
import type { Stamp } from "../../lib/notebooks";

export type DocxStatus = "loading" | "clean" | "readOnly" | "error";

export interface DocxSession {
  status: DocxStatus;
  stamp: Stamp | null;
  readOnly: string | null;
  /** Bumped on every load, so the layout preview draws again from disk. */
  version: number;
  error: string | null;
}

const initial: DocxSession = { status: "loading", stamp: null, readOnly: null, version: 0, error: null };

interface DocxStoreState {
  sessions: Record<string, DocxSession>;
  refs: Record<string, FileRef>;
}

export const useDocxStore = create<DocxStoreState>(() => ({ sessions: {}, refs: {} }));

export const docxKey = (ref: FileRef) => docKey({ kind: "file", file: ref });

function setSession(key: string, fn: (cur: DocxSession) => DocxSession) {
  useDocxStore.setState((s) => {
    const prev = s.sessions[key] ?? initial;
    return { sessions: { ...s.sessions, [key]: fn(prev) } };
  });
}

function applyLoaded(prev: DocxSession, loaded: DocxLoaded): DocxSession {
  return {
    status: loaded.readOnly ? "readOnly" : "clean",
    stamp: { sha256: loaded.sha256, size: loaded.size, mtimeMs: loaded.mtimeMs },
    readOnly: loaded.readOnly,
    version: prev.version + 1,
    error: null,
  };
}

export async function openDocx(ref: FileRef, force = false): Promise<void> {
  const key = docxKey(ref);
  useDocxStore.setState((s) => ({ refs: { ...s.refs, [key]: ref } }));
  const cur = useDocxStore.getState().sessions[key];
  if (!force && cur && cur.status !== "error") return;
  setSession(key, (p) => ({ ...p, status: "loading", error: null }));
  try {
    const loaded = await readDocx(ref.notebook, ref.path);
    if (!useDocxStore.getState().refs[key]) return;
    setSession(key, (p) => applyLoaded(p, loaded));
  } catch (e) {
    if (!useDocxStore.getState().refs[key]) return;
    setSession(key, (p) => ({ ...p, status: "error", error: e instanceof Error ? e.message : String(e) }));
  }
}

export async function restoreDocxSnapshot(key: string, id: number): Promise<boolean> {
  const state = useDocxStore.getState();
  const s = state.sessions[key];
  const ref = state.refs[key];
  if (!s || !ref || !s.stamp || s.status !== "clean") return false;
  const outcome = await restoreBinaryVersion(ref.notebook, ref.path, id, s.stamp);
  if (outcome.status !== "saved") return false;
  await openDocx(ref, true);
  return true;
}

export async function refreshDocxOnDisk(notebook: string, paths: string[]) {
  const wanted = new Set(paths.map((p) => docxKey({ notebook, path: p })));
  const state = useDocxStore.getState();
  for (const key of Object.keys(state.sessions)) {
    if (!wanted.has(key)) continue;
    const s = state.sessions[key];
    const ref = state.refs[key];
    if (!ref || !s) continue;
    if (s.status === "clean" || s.status === "readOnly") await openDocx(ref, true);
  }
}

/** Retarget open `.docx` sessions when a file or folder is renamed/moved in a notebook. */
export function retargetDocx(notebook: string, from: string, to: string) {
  useDocxStore.setState((s) => {
    const sessions = { ...s.sessions };
    const refs = { ...s.refs };
    let changed = false;
    for (const [key, ref] of Object.entries(s.refs)) {
      if (ref.notebook !== notebook) continue;
      const nextPath = movedPath(ref.path, from, to);
      if (nextPath === null) continue;
      const nextKey = docxKey({ notebook, path: nextPath });
      const sess = sessions[key];
      delete sessions[key];
      delete refs[key];
      if (sess) sessions[nextKey] = sess;
      refs[nextKey] = { notebook, path: nextPath };
      changed = true;
    }
    return changed ? { sessions, refs } : s;
  });
}

/** Release a `.docx` session once no tab shows it any more. */
export function releaseDocx(key: string) {
  const s = useDocxStore.getState().sessions[key];
  if (!s) return;
  useDocxStore.setState((st) => {
    const sessions = { ...st.sessions };
    const refs = { ...st.refs };
    delete sessions[key];
    delete refs[key];
    return { sessions, refs };
  });
}

/** Drop `.docx` sessions under a deleted path or folder. */
export function discardDocxUnder(notebook: string, path: string) {
  useDocxStore.setState((st) => {
    const sessions = { ...st.sessions };
    const refs = { ...st.refs };
    let changed = false;
    for (const [key, ref] of Object.entries(st.refs)) {
      if (ref.notebook === notebook && movedPath(ref.path, path, path) !== null) {
        delete sessions[key];
        delete refs[key];
        changed = true;
      }
    }
    return changed ? { sessions, refs } : st;
  });
}
