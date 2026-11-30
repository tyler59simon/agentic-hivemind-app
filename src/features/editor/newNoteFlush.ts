import { getDraft, primeDraft, type NoteDraft } from "../../lib/drafts";

// New notes keep their text as a draft a second after typing stops. A quit or a window close must not outrun that: each open new
// note registers a flusher here, and the flush also waits for the write a closing tab started.
const flushers = new Map<string, () => Promise<string | null>>();
const inflight = new Set<Promise<unknown>>();
// The state of each new note tab that is moving to another window, as its editor left it (DOCOS-1G).
const carried = new Map<string, NoteDraft>();
const moving = new Set<string>();

/** The tabs `tabIds` are frozen for a move: a new note's editor hands its whole state over when it flushes. */
export function startMoving(tabIds: string[]) {
  for (const id of tabIds) moving.add(id);
}
export const isNewNoteMoving = (tabId: string) => moving.has(tabId);

/** The draft key of a new note tab. */
export const newNoteDraftKey = (tabId: string) => `new-${tabId}`;

/** A new note tab is open: `flush` writes its draft now and returns a line when it could not be kept. */
export function registerNewNote(tabId: string, flush: () => Promise<string | null>): () => void {
  flushers.set(tabId, flush);
  return () => { flushers.delete(tabId); };
}

/** Wait for a write nobody else waits for (a new note draft written as its tab closes). */
export function trackDraftWrite(write: Promise<unknown>): void {
  inflight.add(write);
  void write.finally(() => inflight.delete(write));
}

export const newNoteDraftsPending = (): boolean => inflight.size > 0;

/** Write every new note draft and wait for the writes under way; returns the lines for the ones that could not be kept. */
export async function flushNewNotes(): Promise<string[]> {
  const lines = (await Promise.all([...flushers.values()].map((f) => f()))).filter((l): l is string => !!l);
  while (inflight.size) await Promise.all([...inflight]);
  return lines;
}

/** The editor of a new note tab that is moving hands over its whole state (title, text, domain, type, tags). It also goes into this
 *  window's draft cache, so the tab opens from it again if the move fails, also when nothing was typed and no draft was written. */
export function keepForMove(tabId: string, state: NoteDraft) {
  carried.set(tabId, state);
  primeDraft(state);
}

/** The state of the new note tab `tabId` for a move: waits for the editor's write, and returns what it handed over, else the draft on disk. */
export async function snapshotNewNote(tabId: string): Promise<NoteDraft | null> {
  await flushers.get(tabId)?.(); // an editor still mounted hands its state over now
  while (inflight.size) await Promise.all([...inflight]);
  return carried.get(tabId) ?? (await getDraft(newNoteDraftKey(tabId)).catch(() => null));
}

/** The moves of `tabIds` are over. */
export function doneMoving(tabIds: string[]) {
  for (const id of tabIds) { carried.delete(id); moving.delete(id); }
}
