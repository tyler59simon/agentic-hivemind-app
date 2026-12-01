// Rules shared by the user's reach changes (reach.ts) and the background registry reconcile (reconcile.ts): what a notebook's
// sidecar restricts, one change at a time per folder, and Hivemind's copy of what Living Memory holds.
import { invoke } from "@tauri-apps/api/core";
import { levelsEnabled } from "../../lib/connection";
import type { Visibility } from "../../lib/lm";
import type { Notebook, SidecarReach } from "../../lib/notebooks";

/** What a notebook's sidecar requires of Living Memory's registry: `private` when it is private, `visibility: "hidden"` when it
 *  is hidden, holds a visibility Living Memory does not know, or cannot be read at all (Living Memory counted those as hidden
 *  while it read the sidecar). Never a looser value: a searchable or injectable sidecar restricts nothing. With one level per
 *  folder (`docs.folder_policy` 4) each of those, and a sidecar Hivemind wrote as `private`, is `visibility: "private"`. */
export function sidecarRestriction(sidecar: Partial<SidecarReach> | null | undefined, levels = levelsEnabled()): { visibility?: "hidden" | "private"; private?: true } {
  const out: { visibility?: "hidden" | "private"; private?: true } = {};
  const v = sidecar?.visibility;
  const shut = sidecar?.unreadable || (v !== undefined && v !== null && v !== "searchable" && v !== "injectable");
  if (levels) return shut || sidecar?.private ? { visibility: "private" } : out;
  if (shut) out.visibility = "hidden";
  if (sidecar?.private) out.private = true;
  return out;
}

const tails = new Map<string, Promise<unknown>>();
const folderKey = (path: string) => path.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();

/** Run `work` when no other reach change of the same folder is running: the sidecar read and the registry write of one change
 *  are never interleaved with another's, so a background reconcile cannot write what it read before the user's change. */
export function withFolderLock<T>(path: string, work: () => Promise<T>): Promise<T> {
  const key = folderKey(path);
  const run = (tails.get(key) ?? Promise.resolve()).then(work, work);
  const tail = run.then(() => {}, () => {});
  tails.set(key, tail);
  void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
  return run;
}

/** Record what Living Memory now holds for a notebook's folder in Hivemind's registry. */
export const recordReach = (id: string, policy: { domain: string; visibility: Visibility; private: boolean }) =>
  invoke<Notebook>("notebook_reach_record", { id, ...policy });
