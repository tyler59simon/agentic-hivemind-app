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
import { paneAtPoint } from "../workspace/dropSpot";
import { showTab, useWorkspace, type Tab } from "../workspace/store";
import { adoptDocxSession, docxKey, exportDocxSession, releaseDocx, useDocxStore, waitDocxSave, type DocxMoved } from "../features/docx/store";
import { adoptPdfSession, exportPdfSession, pdfKey, releasePdf, showPdfPage, usePdfStore, waitPdfSave, type PdfMoved } from "../features/pdf/store";
import { forgetDrafts, primeDraft, type FileDraft, type NoteDraft } from "./drafts";
import { fileName, isDocx, isPdf } from "./notebooks";
import { docKeysOfTab, listenHere, windowFocus, windowLabel, windowName, windowOpen, windowsList, MAIN_WINDOW, type Point } from "./windows";

// The envelope: "HMTX", u32 version, u32 JSON length, the JSON, then each blob as a u32 length and its bytes (little endian).
// The JSON is {"strs": [...], "value": ...}. Inside `value`, a blob is {"$blob": i} and a string of STR_MIN characters or more is
// {"$str": i}, an index into `strs`, so a long string that appears in many places (a PDF image annotation repeats its data URL in
// every undo step) travels once. A literal object whose only key is `$blob`, `$str` or `$lit` is written as {"$lit": object}, so
// data never reads as a reference. Version 2 added `strs`; a window running version 1 refuses the move.
const MAGIC = [0x48, 0x4d, 0x54, 0x58];
export const ENVELOPE_VERSION = 2;
/** Strings this long or longer go in the shared table. */
export const STR_MIN = 200;

const MARKERS = ["$blob", "$str", "$lit"];
/** A plain object whose only key is one the envelope uses for its own references. */
const isMarker = (v: unknown): boolean => {
  if (!v || typeof v !== "object" || Array.isArray(v) || v instanceof Uint8Array) return false;
  const keys = Object.keys(v);
  return keys.length === 1 && MARKERS.includes(keys[0]);
};

/** Pack `value` for `transfer_put`. A `Uint8Array` anywhere inside it travels as a blob, and a long string once. */
export function pack(value: unknown): Uint8Array {
  const blobs: Uint8Array[] = [];
  const strs: string[] = [];
  const seen = new Map<string, number>();
  const escapes = new WeakSet<object>();
  const wrapped = JSON.stringify({ value }, function (this: unknown, key, v) {
    // A literal that looks like a reference is wrapped; the wrapper's own content is then visited as it is.
    if (key === "$lit" && escapes.has(this as object)) return v;
    if (isMarker(v)) { const lit = { $lit: v }; escapes.add(lit); return lit; }
    if (v instanceof Uint8Array) return { $blob: blobs.push(v) - 1 };
    if (typeof v === "string" && v.length >= STR_MIN) {
      let at = seen.get(v);
      if (at === undefined) { at = strs.push(v) - 1; seen.set(v, at); }
      return { $str: at };
    }
    return v;
  });
  // The table is written first in the text, so it is built before `value`; JSON.stringify fills it while walking, so splice it in.
  const json = new TextEncoder().encode(`{"strs":${JSON.stringify(strs)},${wrapped.slice(1)}`);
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
  const { strs, value } = JSON.parse(new TextDecoder().decode(bytes.subarray(12, jsonEnd))) as { strs: string[]; value: unknown };
  const refIn = (v: unknown, name: "$blob" | "$str"): number | null =>
    v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 1 && Number.isInteger((v as Record<string, unknown>)[name]) ? (v as Record<string, number>)[name] : null;
  const reviveChildren = (o: Record<string, unknown>) => { for (const k of Object.keys(o)) o[k] = revive(o[k]); return o; };
  const revive = (v: unknown): unknown => {
    if (!v || typeof v !== "object") return v;
    if (isMarker(v) && "$lit" in v) {
      const lit = (v as { $lit: unknown }).$lit;
      if (!lit || typeof lit !== "object" || Array.isArray(lit)) throw new Error("The moved tab refers to data that is not there");
      return reviveChildren(lit as Record<string, unknown>);
    }
    const blob = refIn(v, "$blob");
    if (blob !== null) {
      if (!blobs[blob]) throw new Error("The moved tab refers to data that is not there");
      return blobs[blob];
    }
    const str = refIn(v, "$str");
    if (str !== null) {
      if (typeof strs?.[str] !== "string") throw new Error("The moved tab refers to data that is not there");
      return strs[str];
    }
    if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) v[i] = revive(v[i]); return v; }
    return reviveChildren(v as Record<string, unknown>);
  };
  return revive(value) as T;
}

/** The unsaved state of a moved tab, one entry per document or per tab. Drafts are carried whole, never read back from the disk,
 *  which may not hold them. `unwritten`: the source could not write the draft, so the target writes it at its next flush until one
 *  write succeeds. */
export type Carried =
  | { kind: "file"; draft: FileDraft }                         // a page (also a file of a comparison): its draft record
  | { kind: "note"; draft: NoteDraft; unwritten?: boolean }                         // a Memory note's draft
  | { kind: "new-note"; tab: string; draft: NoteDraft; unwritten?: boolean }        // a new note: title, text, domain, type, tags
  | { kind: "untitled"; tab: string; text: string }            // a text file that was never saved
  | { kind: "docx"; session: DocxMoved }                       // a Word document with unsaved edits (Stage C)
  | { kind: "pdf"; session: PdfMoved };                        // a PDF with unsaved edits, undo history included (Stage C)

/** What a move carries. `sessions` and `dirty` are optional, so a move of clean tabs has neither. `drop` is where a drag let go,
 *  in physical pixels from the top-left of the target's page: the target puts the tabs in the pane under it. A window that finds a newer
 *  `sessionsVersion` refuses the move. Stage C added the "docx" and "pdf" kinds without raising it: a window that does not know
 *  them refuses the entry (and its envelope version, 2, was new in Stage C too). */
export interface TabsMove { kind: "tabs"; tabs: Tab[]; sessions?: Carried[]; dirty?: string[]; sessionsVersion?: number; drop?: Point }
export const SESSIONS_VERSION = 1;

const KINDS: readonly string[] = ["note", "new-note", "file", "new-file", "compare", "find"];
const SESSION_KINDS: readonly string[] = ["file", "note", "new-note", "untitled", "docx", "pdf"];

/** The unsaved state of a received move, or an error: only entries this version knows. */
export function acceptSessions(move: unknown): { sessions: Carried[]; dirty: string[] } {
  const m = move as Partial<TabsMove>;
  if ((m.sessionsVersion ?? SESSIONS_VERSION) > SESSIONS_VERSION) throw new Error("This tab was sent by another version of Hivemind");
  const sessions = m.sessions ?? [];
  const known = (x: Carried) => {
    if (!x || !SESSION_KINDS.includes(x.kind)) return false;
    if (x.kind === "untitled") return typeof x.tab === "string" && typeof x.text === "string";
    if (x.kind === "docx" || x.kind === "pdf") return typeof x.session?.ref?.path === "string" && typeof x.session.ref.notebook === "string" && !!x.session.session;
    return typeof x.draft?.key === "string";
  };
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

/** A Word or PDF tab: its edits have no draft, so they travel as a session of their own (Stage C). */
export const isBinaryTab = (t: Tab) => t.kind === "file" && !!t.file && (isDocx(t.file.path) || isPdf(t.file.path));

/** Why a set of tabs cannot move now, or null. */
export function refusal(tabs: Tab[]): string | null {
  if (!tabs.length) return "That tab is already gone.";
  if (tabs.some((t) => isMoving(t.id))) return "That tab is already moving.";
  const opening = tabs.find((t) => isBinaryTab(t) && t.file && (isDocx(t.file.path) ? useDocxStore.getState().sessions[docxKey(t.file)] : usePdfStore.getState().sessions[pdfKey(t.file)])?.status === "loading");
  if (opening) return `Wait for ${fileName(opening.file!.path)} to finish opening, then move it.`;
  const store = currentStore();
  if (store !== undefined && tabs.some((t) => t.kind === "note" && t.ref && getSession(sessionKey(store, t.ref))?.merging)) return "Finish or cancel the merge in this note first.";
  return null;
}

/** The files of a tab that are pages in the documents store (Word and PDF files have stores of their own). */
const pagesOf = (t: Tab) => (t.kind === "compare" && t.compare ? [t.compare.left, t.compare.right] : t.kind === "file" && t.file && !isBinaryTab(t) ? [t.file] : []);

/** The unsaved session of a Word or PDF file, or null when it has none (the other window reads the file). */
function binaryCarried(file: NonNullable<Tab["file"]>): Carried | null {
  if (isDocx(file.path)) {
    const session = exportDocxSession(docxKey(file));
    return session && { kind: "docx", session };
  }
  const session = exportPdfSession(pdfKey(file));
  return session && { kind: "pdf", session };
}

/** The unsaved state of `tabs`, read once their editors are gone. A page held by a move or a note being merged throws, and so
 *  does a Word or PDF file still opening or saving. */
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
    if (isBinaryTab(t) && !seen.has(docxKey(t.file!))) {
      seen.add(docxKey(t.file!)); // the Word and PDF keys are the same function of the file
      const carried = binaryCarried(t.file!);
      if (carried) out.push(carried);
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
 *  written or deleted (closing the tabs would write one), and let go of Word and PDF sessions (a release writes nothing). The
 *  caller removes the tabs. */
function dropSessions(tabs: Tab[]) {
  const store = currentStore();
  for (const t of tabs) {
    if (isBinaryTab(t)) (isDocx(t.file!.path) ? releaseDocx : releasePdf)(docxKey(t.file!));
    for (const file of pagesOf(t)) afterTransferOut(keyOf(file));
    if (t.kind === "note" && t.ref && store !== undefined) dropNoteSession(store, t.ref);
  }
}

/** How long a move waits for a save or a capture that was under way when it started. */
export const SAVE_WAIT_MS = 15_000;

/** Wait for the saves of Memory notes, Word and PDF files, and the captures of new notes among `tabs`: one that ends after the
 *  hand-off would delete the draft the other window opens from (or write a file the other window then finds changed), and a
 *  capture would turn the tab into a note only here. Throws when one does not end. */
async function settleSaves(tabs: Tab[]) {
  const store = currentStore();
  const run = (t: Tab) => {
    if (t.kind === "new-note") return captureRun(t.id);
    if (t.kind === "note" && t.ref && store !== undefined) return noteSaveRun(store, t.ref);
    if (isBinaryTab(t)) return (isDocx(t.file!.path) ? waitDocxSave : waitPdfSave)(docxKey(t.file!));
    return undefined;
  };
  const runs = tabs.map(run).filter((r): r is Promise<void> => !!r);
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

/** What Rust's stash holds at most (`STASH_CAP` in windows.rs). */
export const TRANSFER_CAP = 256 * 1024 * 1024;

/** The refusal for a move that carries Word or PDF edits and does not fit the stash, or null when it carries none. */
function tooLargeToMove(sessions: Carried[]): string | null {
  const names = sessions.flatMap((x) => (x.kind === "docx" || x.kind === "pdf" ? [fileName(x.session.ref.path)] : []));
  return names.length ? `Save ${names.join(", ")} first: it is too large to move unsaved.` : null;
}

/** Move the tabs `tabIds` (with their twins) to the window `to`, or to a new window (`"new"`, its top-left at `opts.at` on the
 *  screen). For an existing window `opts.at` is the drop point in that window (physical pixels from the top-left of its page).
 *  The tabs show a "Moving" placeholder meanwhile, close here when the target has them, and stay here with a toast when it
 *  does not. */
export async function sendTabs(tabIds: string[], to: string, opts: { at?: Point; focus?: boolean; quiet?: boolean } = {}): Promise<Sent> {
  const ws = useWorkspace.getState();
  let tabs = withTwins(ws.panes.flatMap((p) => p.tabs), tabIds);
  const why = refusal(tabs);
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
    // The envelope is made before a window is opened for it and dropped as soon as Rust has it: a PDF of 64 MB is in this
    // window's store, in the envelope, in Rust and in the target, and only the store's copy is kept here.
    let bytes: Uint8Array | null = pack({ kind: "tabs", tabs, sessions, dirty: wasDirty, sessionsVersion: SESSIONS_VERSION, ...(to !== "new" && opts.at ? { drop: opts.at } : {}) } satisfies TabsMove);
    const large = tooLargeToMove(sessions);
    if (large && bytes.length > TRANSFER_CAP) throw new Error(large);
    // Listening first: the target may confirm before `transfer_put` has returned.
    stop = await listenHere<Done>("transfer-done", (e) => { arrived.set(e.payload.id, e.payload); if (e.payload.id === want) wake(e.payload); });
    if (to === "new") { label = await windowOpen(opts.at); opened = true; }
    const putting = putBytes(label, bytes);
    bytes = null;
    // The stash may hold other moves already and refuse this one although it is under the cap by itself.
    const id = await putting.catch((e: unknown) => { throw large && /too large to move/.test(String(e)) ? new Error(large) : e; });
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
    await takeMove(id);
  } catch (e) {
    await finish(id, false, e instanceof Error ? e.message : String(e)).catch(() => undefined);
    return;
  }
  await finish(id, true).catch(() => undefined);
}

/** The work of `receiveTransfer`, in a function of its own so the envelope (the size of a PDF) is unreachable once the move is
 *  in and before the source is told. */
async function takeMove(id: string): Promise<void> {
  const move = unpack(await takeBytes(id));
  const tabs = acceptTabs(move);
  const { sessions, dirty } = acceptSessions(move);
  forgetDrafts((await Promise.all(tabs.map(draftKeysOfTab))).flat());
  // The moved state goes in before the tabs, so each opens from it: drafts replace what the cache held, untitled text is set.
  for (const x of sessions) {
    if (x.kind === "docx" || x.kind === "pdf") continue;
    if (x.kind === "untitled") { setUntitledText(x.tab, x.text); continue; }
    primeDraft(x.draft);
    if (x.kind === "note" && x.draft.ref) markArrived(x.draft.store ?? currentStore() ?? "", x.draft.ref);
    // A draft the source could not write is this window's to write now: a flush at quit writes it, or says it cannot.
    if (x.kind === "note" && x.unwritten) oweNoteDraft(x.draft);
    if (x.kind === "new-note" && x.unwritten) oweNewNote(x.tab, x.draft);
  }
  // A drag that let go over a pane puts the tabs there, else they go to the pane in front.
  const drop = (move as Partial<TabsMove>).drop;
  const ratio = window.devicePixelRatio || 1;
  const pane = drop && Number.isFinite(drop.x) && Number.isFinite(drop.y) ? paneAtPoint(drop.x / ratio, drop.y / ratio) : undefined;
  useWorkspace.getState().insertTabs(tabs, pane);
  // A Word or PDF session goes in right after its tab and before anything awaits: the document sync lets go of a session no
  // tab shows, and a tab that opens finds the session and does not read the file.
  for (const x of sessions) {
    if (x.kind === "docx") adoptDocxSession(x.session);
    else if (x.kind === "pdf") adoptPdfSession(x.session);
  }
  const here = useWorkspace.getState();
  for (const tab of tabs) if (dirty.includes(tab.id)) here.setDirty(tab.id, true);
  // A page opens now, so its unsaved dot shows also on a tab that is not in front.
  for (const x of sessions) if (x.kind === "file") void open(x.draft.target);
}

/** Show the tab in this window that holds one of `keys`. */
export function focusTab(keys: string[], page?: number): void {
  const ws = useWorkspace.getState();
  for (const pane of ws.panes) {
    const tab = pane.tabs.find((t) => docKeysOfTab(t).some((k) => keys.includes(k)));
    if (tab) {
      ws.activate(pane.id, tab.id);
      showTab();
      if (page && tab.file && isPdf(tab.file.path)) showPdfPage(tab, page); // a PDF link followed in another window
      return;
    } // the main window may be on another page
  }
}

/** Listen for the moves sent to this window and the tab another window asks for; resolves once both listeners are in place,
 *  with the stop function. A new window registers these before it asks Rust what is waiting, so a move put in between is
 *  heard (`receiveTransfer` takes each id once). */
export async function listenTransfers(): Promise<() => void> {
  const stops = await Promise.all([
    listenHere<{ id: string }>("tab-transfer", (e) => void receiveTransfer(e.payload.id)),
    listenHere<{ keys: string[]; page?: number }>("focus-tab", (e) => focusTab(e.payload.keys ?? [], e.payload.page)),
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
