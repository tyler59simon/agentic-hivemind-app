// One editing session per Memory note and store, shared by every pane that shows the note in Edit, as file pages share
// theirs (Codex review of 7320d7f, DATA-2). The text, the banner, the merge and the draft live here, outside React, so two
// panes show the same text and one draft. A draft names its store, and a session saves only into the store (bridge
// generation) it was read in (LM-2).
import { create } from "zustand";
import { bridgeGeneration, type Note } from "../../lib/lm";
import { deleteDraft, getDraft, putDraft, type NoteDraft } from "../../lib/drafts";
import { connectedStore, storeId } from "../../documents/store";
import type { Problem } from "../../lib/errors";
import { useWorkspace } from "../../workspace/store";
import { fieldsOf, isDirty, type Fields } from "./save";

export interface EditState { base: Fields; rev: string; mine: Fields; version: number }
export type Banner =
  | { kind: "restored" | "draft-old"; at: string }
  | { kind: "outside" }
  | { kind: "problems"; problems: string[] }
  | { kind: "error"; problem: Problem };
export interface Merging { base: Fields; mine: Fields; theirs: Fields; rev: string }

export interface Session {
  ref: string;
  store: string;
  /** The bridge generation the note was read in. A save carries it, so one made after Hivemind switched stores is refused. */
  generation: number | undefined;
  /** Panes showing the note in Edit. The session ends with the last one. */
  holders: number;
  /** Null until the note and its draft are loaded. */
  st: EditState | null;
  banner: Banner | null;
  merging: Merging | null;
  saving: boolean;
  /** A draft from before drafts named their store, waiting for the user to keep it here or throw it away. */
  legacy: NoteDraft | null;
}

export const useNoteSessions = create<{ sessions: Record<string, Session> }>()(() => ({ sessions: {} }));

/** The store Hivemind is connected to, as a session names it; undefined while it may be changing. */
export const currentStore = () => {
  const root = connectedStore();
  return root === undefined ? undefined : storeId(root);
};

export const sessionKey = (store: string, ref: string) => `${store}\n${ref}`;
export const getSession = (key: string) => useNoteSessions.getState().sessions[key];

const fnv = (text: string, seed: number) => {
  let h = seed;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16).padStart(8, "0");
};
/** A note's draft key: the store and the note, so two stores that hold the same ref keep separate drafts. The store is
 *  hashed because a key becomes a file name; the draft also names its store in full, and a read checks it. */
export const noteDraftKey = (store: string, ref: string) => `note-${fnv(store, 0x811c9dc5)}${fnv(store, 0x9747b28c)}-${ref}`;

export const patchSession = (key: string, change: Partial<Session> | ((s: Session) => Partial<Session>)) =>
  useNoteSessions.setState((all) => {
    const s = all.sessions[key];
    return s ? { sessions: { ...all.sessions, [key]: { ...s, ...(typeof change === "function" ? change(s) : change) } } } : all;
  });
const patch = patchSession;

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const loading = new Set<string>();

// The last draft this window built for each note. When its write failed it is all that is left of the edits, and a tab that moves
// to another window carries it (DOCOS-1G).
const built = new Map<string, NoteDraft>();
// Notes that arrived from another window: their first load does not announce "restored from draft", the user did not leave.
const arrived = new Set<string>();

// Drafts that arrived with a note from another window after their write failed there: this window writes them until one write
// succeeds, so a quit does not report success for edits that are on no disk. Any write of this window's own supersedes one.
const owed = new Map<string, NoteDraft>();

/** The draft of a note that moved here could not be written by the window it came from: write it at the next flush. */
export function oweNoteDraft(draft: NoteDraft) {
  if (draft.store && draft.ref) owed.set(sessionKey(draft.store, draft.ref), draft);
}

// Memory note saves that have started and not finished, by session key. A move waits for them: a save that ends after the hand-off
// would delete the draft the other window now relies on.
const saveRuns = new Map<string, Promise<void>>();

/** A save of the note starts: returns what the save calls when it is over. */
export function trackNoteSave(store: string, ref: string): () => void {
  const key = sessionKey(store, ref);
  let end!: () => void;
  const run = new Promise<void>((resolve) => { end = resolve; });
  saveRuns.set(key, run);
  return () => { if (saveRuns.get(key) === run) saveRuns.delete(key); end(); };
}

/** The save of the note under way, or undefined. */
export const noteSaveRun = (store: string, ref: string): Promise<void> | undefined => saveRuns.get(sessionKey(store, ref));

/** Whether the last write of the note's draft failed. */
export const noteDraftUnkept = (store: string, ref: string): boolean => unkept.has(sessionKey(store, ref));

/** Write the draft of a note's edits, or delete it when nothing is unsaved. */
function writeDraft(store: string, ref: string, st: EditState): Promise<void> {
  const key = noteDraftKey(store, ref);
  const id = sessionKey(store, ref);
  owed.delete(id);
  if (isDirty(st.base, st.mine)) {
    const draft: NoteDraft = { key, ref, store, baseRevision: st.rev, base: st.base, mine: st.mine, savedAt: new Date().toISOString() };
    built.set(id, draft);
    return putDraft(draft);
  }
  built.delete(id);
  return deleteDraft(key);
}

// Writes that have started and not finished, and the notes whose last write failed (with why): a quit or a window close
// waits for the first and reports the second.
const writing = new Set<Promise<void>>();
const unkept = new Map<string, string>();

/** Write the session's draft now. */
function persist(key: string) {
  clearTimeout(timers.get(key));
  timers.delete(key);
  const s = getSession(key);
  if (!s?.st) return;
  const name = s.st.mine.title || s.ref;
  const run: Promise<void> = writeDraft(s.store, s.ref, s.st).then(() => { unkept.delete(key); }, (e) => { unkept.set(key, `${name}: ${String(e)}`); });
  writing.add(run);
  void run.finally(() => writing.delete(run));
}

/** Whether a note edit waits for its draft to be written, or a write is running. */
export const noteDraftsPending = (): boolean => timers.size > 0 || writing.size > 0 || owed.size > 0;

/** Write every note draft that is waiting and wait for every write to finish, as `flushAllDrafts` does for pages. Returns a
 *  line for each note whose draft could not be kept. */
export async function flushNoteDrafts(): Promise<string[]> {
  // A note whose last write failed is written again: the disk may be fine now.
  for (const key of new Set([...timers.keys(), ...unkept.keys()])) persist(key);
  // Drafts that arrived unwritten: a live session writes its own; the others are written as they came.
  for (const [key, draft] of [...owed]) {
    owed.delete(key);
    if (getSession(key)?.st) { persist(key); continue; }
    const name = draft.mine.title || draft.ref || key;
    const run: Promise<void> = putDraft(draft).then(() => { unkept.delete(key); }, (e) => { owed.set(key, draft); unkept.set(key, `${name}: ${String(e)}`); });
    writing.add(run);
    void run.finally(() => writing.delete(run));
  }
  while (writing.size) await Promise.all([...writing]);
  return [...unkept.values()];
}

/** The note `ref` is about to move to another window (DOCOS-1G): write its draft now, wait for every write, and return the draft
 *  (null when the note has no unsaved edits). Refused while a merge is open: its three versions live in the session only. */
export async function flushNote(store: string, ref: string): Promise<NoteDraft | null> {
  const key = sessionKey(store, ref);
  if (getSession(key)?.merging) throw new Error("Finish or cancel the merge in this note first.");
  if (getSession(key)?.st) persist(key);
  while (writing.size) await Promise.all([...writing]);
  // A write that failed left nothing to read back: the draft built for it is the one that travels.
  return (unkept.has(key) ? built.get(key) : undefined) ?? (await getDraft(noteDraftKey(store, ref)).catch(() => null));
}

/** The note moved to another window, which owns its draft now: forget the session here without writing or deleting a draft. */
export function dropNoteSession(store: string, ref: string) {
  const key = sessionKey(store, ref);
  clearTimeout(timers.get(key));
  timers.delete(key);
  unkept.delete(key);
  built.delete(key);
  owed.delete(key);
  useNoteSessions.setState((all) => {
    if (!all.sessions[key]) return all;
    const rest = { ...all.sessions };
    delete rest[key];
    return { sessions: rest };
  });
}

/** The note arrived from another window with its draft: its first load shows no "restored" banner. */
export const markArrived = (store: string, ref: string) => { built.delete(sessionKey(store, ref)); arrived.add(sessionKey(store, ref)); };

/** The edits changed: keep a draft a little after typing stops. */
function setEdit(key: string, st: EditState) {
  patch(key, { st });
  clearTimeout(timers.get(key));
  timers.set(key, setTimeout(() => persist(key), 1000));
}

/** A pane shows the note in Edit. Returns what the pane calls when it stops: the last one writes the draft and ends the
 *  session, while a pane that closes with another still showing the note leaves everything as it is. */
export function acquire(store: string, ref: string): () => void {
  const key = sessionKey(store, ref);
  if (getSession(key)) patch(key, (s) => ({ holders: s.holders + 1 }));
  else {
    built.delete(key);
    useNoteSessions.setState((all) => ({ sessions: { ...all.sessions, [key]: { ref, store, generation: undefined, holders: 1, st: null, banner: null, merging: null, saving: false, legacy: null } } }));
  }
  return () => {
    const s = getSession(key);
    if (!s) return;
    if (s.holders > 1) { patch(key, { holders: s.holders - 1 }); return; }
    persist(key);
    loading.delete(key);
    useNoteSessions.setState((all) => {
      const rest = { ...all.sessions };
      delete rest[key];
      return { sessions: rest };
    });
  };
}

/** The edits a draft holds on top of `note`, and the banner that says where they come from. */
function fromDraft(d: NoteDraft, note: Note): { st: EditState; banner: Banner } {
  const current = d.baseRevision === note.revision;
  return { st: { base: current ? fieldsOf(note) : d.base!, rev: d.baseRevision!, mine: d.mine, version: 1 }, banner: { kind: current ? "restored" : "draft-old", at: d.savedAt } };
}
const usable = (d: NoteDraft | null): d is NoteDraft => !!d?.base && !!d.baseRevision && isDirty(d.base, d.mine);

/** Load the session once, from the note and this store's draft: the draft wins over the saved note (it may be based on an
 *  older revision). A draft from before drafts named their store is held back for the user to decide. */
export async function loadSession(key: string, note: Note) {
  const s = getSession(key);
  if (!s || s.st || s.legacy || loading.has(key)) return;
  loading.add(key);
  try {
    let d = await getDraft(noteDraftKey(s.store, s.ref)).catch(() => null);
    if (d && d.store !== s.store) d = null;
    const old = d ? null : await getDraft(s.ref).catch(() => null);
    const now = getSession(key);
    if (!now || now.st) return;
    const generation = bridgeGeneration();
    if (usable(d)) {
      const from = fromDraft(d, note);
      // A note that moved here keeps its edits without the "restored" banner; one changed by someone else still warns.
      patch(key, { ...from, banner: arrived.has(key) && from.banner.kind === "restored" ? null : from.banner, generation });
    }
    else if (usable(old) && old.store === undefined) patch(key, { legacy: old, generation });
    else { const fresh = fieldsOf(note); patch(key, { st: { base: fresh, rev: note.revision, mine: fresh, version: 1 }, generation }); }
  } finally { loading.delete(key); arrived.delete(key); }
}

/** The user chose what happens to a draft from before drafts named their store: it becomes this store's draft, or goes. */
export function resolveLegacy(key: string, keep: boolean, note: Note) {
  const s = getSession(key);
  const old = s?.legacy;
  if (!s || !old) return;
  patch(key, { legacy: null });
  if (!keep) { deleteDraft(old.key).catch(() => {}); void loadSession(key, note); return; }
  const adopted = fromDraft(old, note);
  patch(key, { ...adopted, generation: bridgeGeneration() });
  // The old file goes once the draft is kept under this store's name.
  writeDraft(s.store, s.ref, adopted.st).then(() => deleteDraft(old.key)).catch(() => {});
}

/** Someone else saved the note: follow along if there are no local edits, else warn. */
export function followNote(key: string, note: Note) {
  const s = getSession(key);
  if (!s?.st || s.saving || note.revision === s.st.rev) return;
  if (!isDirty(s.st.base, s.st.mine)) {
    const f = fieldsOf(note);
    setEdit(key, { base: f, rev: note.revision, mine: f, version: s.st.version + 1 });
  } else patch(key, (x) => ({ banner: x.banner?.kind === "draft-old" ? x.banner : { kind: "outside" } }));
}

export function editSession(key: string, change: Partial<Fields>) {
  const s = getSession(key);
  if (s?.st) setEdit(key, { ...s.st, mine: { ...s.st.mine, ...change } });
}
/** Replace the whole edit state (discard, merge). */
export const replaceEdit = setEdit;

/** The save of `sent` reached Living Memory and `fresh` is the note now. Anything typed meanwhile, in any pane, stays as
 *  the unsaved text. The draft is deleted only when the saved note covers it. A session that ended while the save ran
 *  leaves its draft unless the draft holds exactly what was saved. */
export function savedNote(store: string, ref: string, sent: EditState, fresh: Note): Promise<void> | void {
  const key = sessionKey(store, ref);
  owed.delete(key);
  const s = getSession(key);
  if (!s?.st) {
    const dk = noteDraftKey(store, ref);
    return getDraft(dk).then((d) => {
      if (d && isDirty(sent.mine, d.mine)) return; // newer edits are kept as a draft, and their tabs keep the dot
      // No editor is left to tell the tabs, so they lose the dot here, unless an editor opened on the note meanwhile
      // (Codex review of 9dfa56d, C3).
      if (!getSession(key)) {
        const ws = useWorkspace.getState();
        for (const pane of ws.panes) for (const tab of pane.tabs) if (tab.kind === "note" && tab.ref === ref && ws.dirty[tab.id]) ws.setDirty(tab.id, false);
      }
      if (d) return deleteDraft(dk);
    }).catch(() => {});
  }
  const f = fieldsOf(fresh);
  const typed = s.st.mine !== sent.mine;
  patch(key, { st: { base: f, rev: fresh.revision, mine: typed ? s.st.mine : f, version: s.st.version + (typed ? 0 : 1) }, banner: null });
  persist(key);
}
