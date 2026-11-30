// New notes keep their text as a draft a second after typing stops. A quit or a window close must not outrun that: each open new
// note registers a flusher here, and the flush also waits for the write a closing tab started.
const flushers = new Map<string, () => Promise<string | null>>();
const inflight = new Set<Promise<unknown>>();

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
