import { useCallback, useState } from "react";
import { Confirm } from "../ui/Modal";
import { flushWindowDrafts } from "./flush";

/** Before any quit or close: write every pending page draft and wait for it. Edits that cannot be kept are named, and the user
 *  decides (Codex review of 32fd236, D5). `flush` returns the lines naming what could not be kept (the main window also flushes
 *  its pop-outs, DOCOS-1G); `before` runs once the user has accepted, ahead of `quit`. */
export function useKeepDrafts(flush: () => Promise<string[]> = flushWindowDrafts, before?: () => Promise<void>) {
  const [lost, setLost] = useState<{ lines: string[]; quit: () => void; cancel?: () => void } | null>(null);
  /** `cancel` runs when the user keeps the window open, or when the flush itself fails. */
  const run = useCallback(async (quit: () => void, cancel?: () => void) => {
    const go = () => { void (before?.() ?? Promise.resolve()).catch(() => undefined).then(quit); };
    const failed = await flush().catch((e) => [String(e)]);
    if (failed.length) setLost({ lines: failed, quit: go, cancel });
    else go();
  }, [flush, before]);
  const dialog = lost && (
    <Confirm title="Some unsaved edits cannot be kept" danger action="Quit anyway"
      message={<><p>These pages have edits that are not saved and could not be kept as drafts:</p><ul>{lost.lines.map((l) => <li key={l}>{l}</li>)}</ul><p>Save them first to keep them.</p></>}
      onAnswer={(yes) => { setLost(null); if (yes) lost.quit(); else lost.cancel?.(); }} />
  );
  return [run, dialog] as const;
}
