// Everything this window keeps as a draft, written and waited for: pages, Memory notes and new notes. A quit, a window close and an
// emptied pop-out all go through this, so none of them outruns a draft's debounce (DOCOS-1G).
import { flushNewNotes } from "../features/editor/newNoteFlush";
import { flushNoteDrafts } from "../features/editor/noteSessions";
import { flushPdfDrafts } from "../features/pdf/store";
import { flushAllDrafts } from "./store";

/** Returns a line for each draft that could not be kept. */
export async function flushWindowDrafts(): Promise<string[]> {
  const [pages, notes, fresh, pdfs] = await Promise.all([flushAllDrafts(), flushNoteDrafts(), flushNewNotes(), flushPdfDrafts()]);
  return [...pages, ...notes, ...fresh, ...pdfs];
}
