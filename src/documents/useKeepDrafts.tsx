import { useCallback, useState } from "react";
import { Confirm } from "../ui/Modal";
import { flushAllDrafts } from "./store";

/** Before any quit or close: write every pending page draft and wait for it. Edits that cannot be kept are named, and the user
 *  decides (Codex review of 32fd236, D5). `flush` returns the lines naming what could not be kept (the main window also flushes
 *  its pop-outs, DOCOS-1G); `before` runs once the user has accepted, ahead of `quit`. */
export function useKeepDrafts(flush: () => Promise<string[]> = flushAllDrafts, before?: () => Promise<void>) {
  const [lost, setLost] = useState<{ lines: string[]; quit: () => void } | null>(null);
  const run = useCallback(async (quit: () => void) => {
    const go = () => { void (before?.() ?? Promise.resolve()).catch(() => undefined).then(quit); };
    const failed = await flush();
    if (failed.length) setLost({ lines: failed, quit: go });
    else go();
  }, [flush, before]);
  const dialog = lost && (
    <Confirm title="Some unsaved edits cannot be kept" danger action="Quit anyway"
      message={<><p>These pages have edits that are not saved and could not be kept as drafts:</p><ul>{lost.lines.map((l) => <li key={l}>{l}</li>)}</ul><p>Save them first to keep them.</p></>}
      onAnswer={(yes) => { setLost(null); if (yes) lost.quit(); }} />
  );
  return [run, dialog] as const;
}
