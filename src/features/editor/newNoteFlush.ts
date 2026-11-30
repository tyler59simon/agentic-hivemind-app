import { getDraft, putDraft, type NoteDraft } from "../../lib/drafts";

// New notes keep their text as a draft a second after typing stops. A quit or a window close must not outrun that: each open new
// note registers a flusher here, and the flush also waits for every write a tab started (the debounced one and the one as it closes).
const flushers = new Map<string, () => Promise<string | null>>();
const inflight = new Set<Promise<unknown>>();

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

// The whole form of each new note tab as its editor last left it (title, text, domain, type, tags), also when nothing was typed
// and no draft file is written: a tab switch unmounts the editor, and a move to another window needs the form (DOCOS-1G).
interface Form { draft: NoteDraft; unwritten: boolean }
const forms = new Map<string, Form>();
const FORMS_KEPT = 50;

/** The editor of the new note tab `tabId` leaves its form. `unwritten`: it needs a draft file and the write failed. */
export function rememberForm(tabId: string, draft: NoteDraft, unwritten: boolean) {
  forms.delete(tabId);
  forms.set(tabId, { draft, unwritten });
  for (const old of [...forms.keys()].slice(0, Math.max(0, forms.size - FORMS_KEPT))) forms.delete(old);
}

/** The form the tab's editor last left, for an editor that opens again. */
export const formOf = (tabId: string): NoteDraft | undefined => forms.get(tabId)?.draft;

/** The new notes `tabIds` were saved or moved away: forget their forms. */
export function forgetForms(tabIds: string[]) {
  for (const id of tabIds) forms.delete(id);
}

// New note drafts that arrived from another window after their write failed there: written at the next flush until a write succeeds.
const owed = new Map<string, NoteDraft>();

/** The draft of the new note tab `tabId` could not be written by the window it came from. */
export function oweNewNote(tabId: string, draft: NoteDraft) {
  owed.set(tabId, draft);
}

// Captures (saves of a new note into Living Memory) that have started and not finished. A move waits for them: a capture that ends
// after the hand-off would delete the draft the other window opens from and turn the tab into a note here only.
const captures = new Map<string, Promise<void>>();

/** A capture of the new note tab `tabId` starts: returns what it calls when it is over. */
export function trackCapture(tabId: string): () => void {
  let end!: () => void;
  const run = new Promise<void>((resolve) => { end = resolve; });
  captures.set(tabId, run);
  return () => { if (captures.get(tabId) === run) captures.delete(tabId); end(); };
}

/** The capture under way for the tab, or undefined. */
export const captureRun = (tabId: string): Promise<void> | undefined => captures.get(tabId);

export const newNoteDraftsPending = (): boolean => inflight.size > 0 || owed.size > 0;

/** Write every new note draft and wait for the writes under way; returns the lines for the ones that could not be kept. */
export async function flushNewNotes(): Promise<string[]> {
  const lines = (await Promise.all([...flushers.values()].map((f) => f()))).filter((l): l is string => !!l);
  // A draft that arrived unwritten and has no open editor to write it.
  for (const [tabId, draft] of [...owed]) {
    owed.delete(tabId);
    if (flushers.has(tabId)) continue;
    try { await putDraft(draft); } catch (e) { owed.set(tabId, draft); lines.push(`${draft.mine.title || "New note"}: ${String(e)}`); }
  }
  while (inflight.size) await Promise.all([...inflight]);
  return lines;
}

/** The state of the new note tab `tabId` for a move: waits for the writes, and returns the form its editor left (an editor still
 *  mounted leaves it now), else the draft on disk. */
export async function snapshotNewNote(tabId: string): Promise<{ draft: NoteDraft; unwritten: boolean } | null> {
  await flushers.get(tabId)?.();
  while (inflight.size) await Promise.all([...inflight]);
  const form = forms.get(tabId);
  if (form) return form;
  const draft = await getDraft(newNoteDraftKey(tabId)).catch(() => null);
  return draft ? { draft, unwritten: false } : null;
}
