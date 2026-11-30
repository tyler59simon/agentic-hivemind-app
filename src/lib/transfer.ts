// Moving tabs between windows (DOCOS-1G). A move is two steps so a tab is never in no window and never in two:
//
//   source: freeze the tabs (the editors unmount), snapshot their unsaved state, `transfer_put` the packed tabs for the target,
//           wait for `transfer-done`
//   target: `transfer_take`, forget stale drafts, take the moved state in (drafts into the cache, untitled text), insert the tabs
//           with the ids they had, `transfer_done`
//   source: forget the moved sessions without writing or deleting a draft, close the tabs quietly (or, on a failure or a
//           timeout, unfreeze them and say so)
//
// The bytes go through Rust (`src-tauri/src/windows.rs`); events carry only the transfer id.
import { invoke } from "@tauri-apps/api/core";
import { Window } from "@tauri-apps/api/window";
import { create } from "zustand";
import { draftKeyOf, docKey } from "../documents/keys";
import { afterTransferOut, connectedStore, keyOf, open, snapshotForTransfer } from "../documents/store";
import { captureRun, forgetForms, oweNewNote, snapshotNewNote } from "../features/editor/newNoteFlush";
import { currentStore, dropNoteSession, flushNote, getSession, markArrived, noteDraftKey, noteDraftUnkept, noteSaveRun, oweNoteDraft, sessionKey } from "../features/editor/noteSessions";
import { setUntitledText, untitledText } from "../features/notes/untitled";
import { toast } from "../ui/toast";
import { showTab, useWorkspace, type Tab } from "../workspace/store";
import { forgetDrafts, primeDraft, type FileDraft, type NoteDraft } from "./drafts";
import { isDocx, isPdf } from "./notebooks";
import { docKeysOfTab, listenHere, windowFocus, windowLabel, windowName, windowOpen, windowsList, MAIN_WINDOW, type Point } from "./windows";

// The envelope: "HMTX", u32 version, u32 JSON length, the JSON, then each blob as a u32 length and its bytes (little endian).
// The JSON names a blob as {"$blob": i}. Stage B puts its sessions in the JSON; Stage C puts session bytes in blobs.
const MAGIC = [0x48, 0x4d, 0x54, 0x58];
export const ENVELOPE_VERSION = 1;

/** Pack `value` for `transfer_put`. A `Uint8Array` anywhere inside it travels as a blob. */
export function pack(value: unknown): Uint8Array {
  const blobs: Uint8Array[] = [];
  const json = new TextEncoder().encode(JSON.stringify(value, (_key, v) => (v instanceof Uint8Array ? { $blob: blobs.push(v) - 1 } : v)));
  const out = new Uint8Array(12 + json.length + blobs.reduce((n, b) => n + 4 + b.length, 0));
  const view = new DataView(out.buffer);
  out.set(MAGIC, 0);
  view.setUint32(4, ENVELOPE_VERSION, true);
  view.setUint32(8, json.length, true);
  out.set(json, 12);
  let at = 12 + json.length;
  for (const blob of blobs) {
    view.setUint32(at, blob.length, true);
    out.set(blob, at + 4);
    at += 4 + blob.length;
  }
  return out;
}

/** The value `pack` made, with each blob a `Uint8Array` again (a view into `bytes`, not a copy). */
export function unpack<T = unknown>(bytes: Uint8Array): T {
  if (bytes.length < 12 || MAGIC.some((b, i) => bytes[i] !== b)) throw new Error("This is not a moved tab");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(4, true) !== ENVELOPE_VERSION) throw new Error("This tab was sent by another version of Hivemind");
  const jsonEnd = 12 + view.getUint32(8, true);
  if (jsonEnd > bytes.length) throw new Error("The moved tab is cut short");
  const blobs: Uint8Array[] = [];
  for (let at = jsonEnd; at < bytes.length;) {
    if (at + 4 > bytes.length) throw new Error("The moved tab is cut short");
    const size = view.getUint32(at, true);
    if (at + 4 + size > bytes.length) throw new Error("The moved tab is cut short");
    blobs.push(bytes.subarray(at + 4, at + 4 + size));
    at += 4 + size;
  }
  const isBlob = (v: unknown): v is { $blob: number } => !!v && typeof v === "object" && Object.keys(v).length === 1 && Number.isInteger((v as { $blob?: unknown }).$blob);
  return JSON.parse(new TextDecoder().decode(bytes.subarray(12, jsonEnd)), (_key, v) => {
    if (!isBlob(v)) return v;
    const blob = blobs[v.$blob];
    if (!blob) throw new Error("The moved tab refers to data that is not there");
    return blob;
  }) as T;
}

/** The unsaved state of a moved tab, one entry per document or per tab. Drafts are carried whole, never read back from the disk,
 *  which may not hold them. `unwritten`: the source could not write the draft, so the target writes it at its next flush until one
 *  write succeeds. */
export type Carried =
  | { kind: "file"; draft: FileDraft }                         // a page (also a file of a comparison): its draft record
  | { kind: "note"; draft: NoteDraft; unwritten?: boolean }                         // a Memory note's draft
  | { kind: "new-note"; tab: string; draft: NoteDraft; unwritten?: boolean }        // a new note: title, text, domain, type, tags
  | { kind: "untitled"; tab: string; text: string };           // a text file that was never saved

/** What a move carries. `sessions` and `dirty` came with Stage B and are optional, so a move of clean tabs is unchanged and the
 *  envelope version stays 1; a window that finds a newer `sessionsVersion` refuses the move. */
export interface TabsMove { kind: "tabs"; tabs: Tab[]; sessions?: Carried[]; dirty?: string[]; sessionsVersion?: number }
export const SESSIONS_VERSION = 1;

const KINDS: readonly string[] = ["note", "new-note", "file", "new-file", "compare", "find"];
const SESSION_KINDS: readonly string[] = ["file", "note", "new-note", "untitled"];

/** The unsaved state of a received move, or an error: only entries this version knows. */
export function acceptSessions(move: unknown): { sessions: Carried[]; dirty: string[] } {
  const m = move as Partial<TabsMove>;
  if ((m.sessionsVersion ?? SESSIONS_VERSION) > SESSIONS_VERSION) throw new Error("This tab was sent by another version of Hivemind");
  const sessions = m.sessions ?? [];
  const known = (x: Carried) => !!x && SESSION_KINDS.includes(x.kind) && (x.kind === "untitled" ? typeof x.tab === "string" && typeof x.text === "string" : typeof x.draft?.key === "string");
  if (!Array.isArray(sessions) || !sessions.every(known)) throw new Error("The move holds unsaved edits this version does not know");
  return { sessions, dirty: Array.isArray(m.dirty) ? m.dirty : [] };
}

/** The tabs of a received move, or an error: only tabs this version knows, each with an id. */
export function acceptTabs(move: unknown): Tab[] {
  const tabs = (move as Partial<TabsMove> | null)?.kind === "tabs" ? (move as TabsMove).tabs : null;
  if (!Array.isArray(tabs) || !tabs.length) throw new Error("The move holds no tabs");
  if (!tabs.every((t) => t && typeof t.id === "string" && KINDS.includes(t.kind))) throw new Error("The move holds a tab this version does not know");
  return tabs;
}

/** Tabs being moved: shown as a placeholder until the move settles. */
export const useMoving = create<{ ids: Record<string, true>; set: (ids: string[], on: boolean) => void }>()((set) => ({
  ids: {},
  set: (ids, on) => set((s) => {
    const next = { ...s.ids };
    for (const id of ids) { if (on) next[id] = true; else delete next[id]; }
    return { ids: next };
  }),
}));
export const isMoving = (tabId: string) => !!useMoving.getState().ids[tabId];

/** `ids` and every tab that holds a document one of them holds: a window owns a document, so its tabs move together. */
export function withTwins(all: Tab[], ids: string[]): Tab[] {
  const picked = new Set(ids);
  const keys = new Set<string>();
  for (let grew = true; grew;) {
    grew = false;
    for (const t of all) {
      if (picked.has(t.id)) {
        for (const k of docKeysOfTab(t)) if (!keys.has(k)) { keys.add(k); grew = true; }
      } else if (docKeysOfTab(t).some((k) => keys.has(k))) { picked.add(t.id); grew = true; }
    }
  }
  return all.filter((t) => picked.has(t.id));
}

/** The draft keys a tab's documents may have, in the forms drafts are stored under (`forgetDrafts`). */
export async function draftKeysOfTab(tab: Tab): Promise<string[]> {
  const files = tab.kind === "compare" && tab.compare ? [tab.compare.left, tab.compare.right] : tab.kind === "file" && tab.file ? [tab.file] : [];
  const keys = await Promise.all(files.map((f) => draftKeyOf(docKey({ kind: "file", file: f }))));
  if (tab.kind === "note" && tab.ref) { const store = connectedStore(); keys.push(tab.ref, ...(store ? [noteDraftKey(store, tab.ref)] : [])); }
  if (tab.kind === "new-note") keys.push(`new-${tab.id}`);
  return keys;
}

const asBytes = (res: ArrayBuffer | Uint8Array | number[]) => (res instanceof Uint8Array ? res : new Uint8Array(res));
const putBytes = (to: string, bytes: Uint8Array) => invoke<string>("transfer_put", bytes, { headers: { to } });
const takeBytes = async (id: string) => asBytes(await invoke<ArrayBuffer | Uint8Array | number[]>("transfer_take", { id }));
const finish = (id: string, ok: boolean, error?: string) => invoke<void>("transfer_done", { id, ok, error: error ?? null });
const cancel = (id: string) => invoke<boolean>("transfer_cancel", { id });

/** How long the source waits for the target to confirm before it takes the move back. */
export const MOVE_TIMEOUT_MS = 10_000;
/** After a move the target already took, how long the source waits for the confirmation it is owed. */
const LATE_MS = 60_000;

interface Done { id: string; ok: boolean; error?: string | null }

/** Close a window this one opened for a move that failed. */
async function closeWindow(label: string) {
  try { await Window.getByLabel(label).then((w) => w?.destroy()); } catch { /* it is gone already */ }
}

/** A Word or PDF tab: its edits have no draft, so they cannot move yet (Stage C). */
export const isBinaryTab = (t: Tab) => t.kind === "file" && !!t.file && (isDocx(t.file.path) || isPdf(t.file.path));

/** Why a set of tabs cannot move now, or null. */
export function refusal(tabs: Tab[], dirty: Record<string, boolean>): string | null {
  if (!tabs.length) return "That tab is already gone.";
  if (tabs.some((t) => isMoving(t.id))) return "That tab is already moving.";
  if (tabs.some((t) => isBinaryTab(t) && dirty[t.id])) return "Save this tab first: Word and PDF tabs with unsaved edits cannot move yet.";
  const store = currentStore();
  if (store !== undefined && tabs.some((t) => t.kind === "note" && t.ref && getSession(sessionKey(store, t.ref))?.merging)) return "Finish or cancel the merge in this note first.";
  return null;
}

/** The files of a tab that are pages in the documents store (Word and PDF files have stores of their own). */
const pagesOf = (t: Tab) => (t.kind === "compare" && t.compare ? [t.compare.left, t.compare.right] : t.kind === "file" && t.file && !isBinaryTab(t) ? [t.file] : []);

/** The unsaved state of `tabs`, read once their editors are gone. A page held by a move or a note being merged throws. */
async function snapshotTabs(tabs: Tab[]): Promise<Carried[]> {
  const out: Carried[] = [];
  const seen = new Set<string>();
  const store = currentStore();
  for (const t of tabs) {
    if (t.kind === "new-file") {
      const text = untitledText(t.id);
      if (text) out.push({ kind: "untitled", tab: t.id, text });
    } else if (t.kind === "new-note") {
      const form = await snapshotNewNote(t.id);
      if (form) out.push({ kind: "new-note", tab: t.id, draft: form.draft, ...(form.unwritten ? { unwritten: true } : {}) });
    } else if (t.kind === "note" && t.ref && store !== undefined && !seen.has(t.ref)) {
      seen.add(t.ref);
      const draft = await flushNote(store, t.ref);
      if (draft) out.push({ kind: "note", draft, ...(noteDraftUnkept(store, t.ref) ? { unwritten: true } : {}) });
    }
    for (const file of pagesOf(t)) {
      const key = keyOf(file);
      if (seen.has(key)) continue;
      seen.add(key);
      const draft = await snapshotForTransfer(key);
      if (draft) out.push({ kind: "file", draft });
    }
  }
  return out;
}

/** `tabs` are in another window, which owns their documents and drafts now: drop the page and note sessions here without a draft
 *  written or deleted (closing the tabs would write one). The caller removes the tabs. */
function dropSessions(tabs: Tab[]) {
  const store = currentStore();
  for (const t of tabs) {
    for (const file of pagesOf(t)) afterTransferOut(keyOf(file));
    if (t.kind === "note" && t.ref && store !== undefined) dropNoteSession(store, t.ref);
  }
}

/** How long a move waits for a save or a capture that was under way when it started. */
export const SAVE_WAIT_MS = 15_000;

/** Wait for the saves of Memory notes and the captures of new notes among `tabs`: one that ends after the hand-off would delete the
 *  draft the other window opens from, and a capture would turn the tab into a note only here. Throws when one does not end. */
async function settleSaves(tabs: Tab[]) {
  const store = currentStore();
  const runs = tabs.map((t) => (t.kind === "new-note" ? captureRun(t.id) : t.kind === "note" && t.ref && store !== undefined ? noteSaveRun(store, t.ref) : undefined)).filter((r): r is Promise<void> => !!r);
  if (!runs.length) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<true>((resolve) => { timer = setTimeout(() => resolve(true), SAVE_WAIT_MS); });
  const slow = await Promise.race([Promise.all(runs).then(() => false as const), late]);
  clearTimeout(timer);
  if (slow) throw new Error("A save is still running in this tab, so it stays here. Try again when it is done.");
}

/** Resolves after the frozen tabs' views have unmounted, so nothing is typed between the snapshot and the move. */
const unmounted = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export interface Sent { ok: boolean; error?: string; label?: string }

/** Move the tabs `tabIds` (with their twins) to the window `to`, or to a new window (`"new"`, at `opts.at` on the screen).
 *  The tabs show a "Moving" placeholder meanwhile, close here when the target has them, and stay here with a toast when it
 *  does not. */
export async function sendTabs(tabIds: string[], to: string, opts: { at?: Point; focus?: boolean; quiet?: boolean } = {}): Promise<Sent> {
  const ws = useWorkspace.getState();
  let tabs = withTwins(ws.panes.flatMap((p) => p.tabs), tabIds);
  const why = refusal(tabs, ws.dirty);
  const fail = (error: string): Sent => { if (!opts.quiet) toast(error, "error"); return { ok: false, error }; };
  if (why) return fail(why);
  let ids = tabs.map((t) => t.id);
  // Freeze first: the placeholder replaces the editors, and only then is the state read, so no keystroke lands in between.
  useMoving.getState().set(ids, true);
  let label = to;
  let opened = false;
  const arrived = new Map<string, Done>();
  let want: string | null = null;
  let wake: (d: Done) => void = () => {};
  let stop = () => {};
  try {
    await unmounted();
    await settleSaves(tabs);
    // A save that just ended changed the tabs (a captured new note is a note tab now, a tab may have closed): read them again.
    const now = useWorkspace.getState();
    tabs = withTwins(now.panes.flatMap((p) => p.tabs), ids);
    if (!tabs.length) throw new Error("That tab is already gone.");
    const joined = tabs.map((t) => t.id).filter((id) => !ids.includes(id));
    if (joined.length) { ids = [...ids, ...joined]; useMoving.getState().set(joined, true); await unmounted(); }
    const wasDirty = tabs.map((t) => t.id).filter((id) => now.dirty[id]);
    const sessions = await snapshotTabs(tabs);
    // Listening first: the target may confirm before `transfer_put` has returned.
    stop = await listenHere<Done>("transfer-done", (e) => { arrived.set(e.payload.id, e.payload); if (e.payload.id === want) wake(e.payload); });
    if (to === "new") { label = await windowOpen(opts.at); opened = true; }
    const id = await putBytes(label, pack({ kind: "tabs", tabs, sessions, dirty: wasDirty, sessionsVersion: SESSIONS_VERSION } satisfies TabsMove));
    want = id;
    const wait = (ms: number) => new Promise<Done | null>((resolve) => {
      const known = arrived.get(id);
      if (known) { resolve(known); return; }
      const timer = setTimeout(() => resolve(null), ms);
      wake = (d) => { clearTimeout(timer); resolve(d); };
    });
    let done = await wait(MOVE_TIMEOUT_MS);
    // No answer: take the move back if the target has not taken it; if it has, the answer is still owed.
    if (!done && !(await cancel(id).catch(() => false))) done = await wait(LATE_MS);
    if (!done) throw new Error("The other window did not take the tab in time, so it stays here.");
    if (!done.ok) throw new Error(done.error || "The other window could not open the tab.");
    // The target owns the documents and their drafts now: drop the sessions without a write, forget what this window's cache held
    // for them, then remove the tabs (no prompt, no draft).
    const stale = (await Promise.all(tabs.map(draftKeysOfTab))).flat();
    dropSessions(tabs);
    forgetDrafts(stale);
    forgetForms(ids);
    for (const t of tabs) useWorkspace.getState().takeTab(t.id);
    if (opts.focus !== false) void windowFocus(label).catch(() => undefined);
    return { ok: true, label };
  } catch (e) {
    if (opened) void closeWindow(label);
    return fail(e instanceof Error ? e.message : String(e));
  } finally {
    stop();
    useMoving.getState().set(ids, false);
  }
}

/** Move the tabs `ids` (every tab of this window by default) to the main window: a pop-out closing. A failure is told with
 *  a toast, and the caller keeps the window open. */
export const foldBack = (ids?: string[]): Promise<Sent> =>
  sendTabs(ids ?? useWorkspace.getState().panes.flatMap((p) => p.tabs.map((t) => t.id)), MAIN_WINDOW);

/** Resolves once no tab of this window is moving. */
export function whenNothingMoves(): Promise<void> {
  if (!Object.keys(useMoving.getState().ids).length) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = useMoving.subscribe((s) => { if (!Object.keys(s.ids).length) { stop(); resolve(); } });
  });
}

const received = new Set<string>();

/** Take a move addressed to this window: its tabs open here with the ids they had. */
export async function receiveTransfer(id: string): Promise<void> {
  if (received.has(id)) return; // the event and the window's boot list can both name it
  received.add(id);
  try {
    const move = unpack(await takeBytes(id));
    const tabs = acceptTabs(move);
    const { sessions, dirty } = acceptSessions(move);
    forgetDrafts((await Promise.all(tabs.map(draftKeysOfTab))).flat());
    // The moved state goes in before the tabs, so each opens from it: drafts replace what the cache held, untitled text is set.
    for (const x of sessions) {
      if (x.kind === "untitled") { setUntitledText(x.tab, x.text); continue; }
      primeDraft(x.draft);
      if (x.kind === "note" && x.draft.ref) markArrived(x.draft.store ?? currentStore() ?? "", x.draft.ref);
      // A draft the source could not write is this window's to write now: a flush at quit writes it, or says it cannot.
      if (x.kind === "note" && x.unwritten) oweNoteDraft(x.draft);
      if (x.kind === "new-note" && x.unwritten) oweNewNote(x.tab, x.draft);
    }
    useWorkspace.getState().insertTabs(tabs);
    const here = useWorkspace.getState();
    for (const tab of tabs) if (dirty.includes(tab.id)) here.setDirty(tab.id, true);
    // A page opens now, so its unsaved dot shows also on a tab that is not in front.
    for (const x of sessions) if (x.kind === "file") void open(x.draft.target);
  } catch (e) {
    await finish(id, false, e instanceof Error ? e.message : String(e)).catch(() => undefined);
    return;
  }
  await finish(id, true).catch(() => undefined);
}

/** Show the tab in this window that holds one of `keys`. */
export function focusTab(keys: string[]): void {
  const ws = useWorkspace.getState();
  for (const pane of ws.panes) {
    const tab = pane.tabs.find((t) => docKeysOfTab(t).some((k) => keys.includes(k)));
    if (tab) { ws.activate(pane.id, tab.id); showTab(); return; } // the main window may be on another page
  }
}

/** Listen for the moves sent to this window and the tab another window asks for; resolves once both listeners are in place,
 *  with the stop function. A new window registers these before it asks Rust what is waiting, so a move put in between is
 *  heard (`receiveTransfer` takes each id once). */
export async function listenTransfers(): Promise<() => void> {
  const stops = await Promise.all([
    listenHere<{ id: string }>("tab-transfer", (e) => void receiveTransfer(e.payload.id)),
    listenHere<{ keys: string[] }>("focus-tab", (e) => focusTab(e.payload.keys ?? [])),
  ]);
  return () => stops.forEach((stop) => stop());
}

/** Take the moves sent to this window (`pending`: the ones that were waiting when it started) and show the tab another window
 *  asked for. Returns the stop function. */
export function startTransferListeners(pending: string[] = []): () => void {
  pending.forEach((id) => void receiveTransfer(id));
  let stopped = false;
  let stop: (() => void) | undefined;
  listenTransfers().then((un) => { if (stopped) un(); else stop = un; }).catch(() => undefined);
  return () => { stopped = true; stop?.(); };
}

/** A window other than this one, for a menu: "Move to" names it by its title. */
export interface Destination { label: string; name: string }

/** The other windows a tab can move to, by their titles (a repeated title gets its label). */
export async function destinations(): Promise<Destination[]> {
  const others = ((await windowsList().catch(() => [])) ?? []).filter((w) => w.label !== windowLabel());
  return others.map((w) => ({ label: w.label, name: others.filter((o) => windowName(o) === windowName(w)).length > 1 ? `${windowName(w)} (${w.label})` : windowName(w) }));
}
