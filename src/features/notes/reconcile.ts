// Living Memory's registry as strict as each notebook's own settings (DOCF-1, ALM backlog DOCF1A-C1). Since `docs.folder_policy`
// 3 Living Memory no longer reads a notebook's `.hivemind/notebook.json`, so a private or hidden notebook it never registered
// (one inside a bound repo, say) would be reachable by agents. Hivemind copies each notebook's privacy into the registry in the
// background: on start, when a notebook is added or renamed, and when its sidecar changes on disk. It only ever makes the
// registry stricter; the user's own reach changes (reach.ts `setFolderReach`) are what loosen it.
import { registryOnlyPolicy } from "../../lib/connection";
import { docFolderSet, isUnboundFolder } from "../../lib/lm";
import { listNotebooks, notebookMeta, type Notebook } from "../../lib/notebooks";

/** Living Memory's longest folder title. */
const TITLE_MAX = 200;

/** The `doc folder set` call for one notebook. `domain` null lets Living Memory pick the bound domain that holds the folder. */
export interface ReconcileCall { domain: string | null; change: { visibility?: "hidden"; private?: true; title?: string } }

/** What Living Memory's registry must hold for a notebook, from the notebook's sidecar: `--private` only when it is private,
 *  `--visibility hidden` only when it is hidden (or holds a visibility Living Memory does not know, which it counted as hidden),
 *  and otherwise neither, so Living Memory keeps what it holds (a new entry is searchable). Never a looser flag. */
export function reconcileCall(nb: Pick<Notebook, "title" | "domain">, sidecar: Record<string, unknown>): ReconcileCall {
  const change: ReconcileCall["change"] = {};
  const visibility = sidecar.visibility;
  if (visibility !== undefined && visibility !== null && visibility !== "searchable" && visibility !== "injectable") change.visibility = "hidden";
  if (sidecar.private) change.private = true;
  const title = nb.title.trim();
  if (title && title.length <= TITLE_MAX) change.title = title;
  return { domain: nb.domain || null, change };
}

/** Bring Living Memory's registry in line with these notebooks (all when `ids` is left out). One that fails is logged and the
 *  rest go on; one in no bound folder is skipped, since no source indexes it. Does nothing below `docs.folder_policy` 3. */
export async function reconcileNotebooks(ids?: string[]): Promise<void> {
  if (!registryOnlyPolicy()) return;
  const notebooks = (await listNotebooks()).filter((nb) => !ids || ids.includes(nb.id));
  for (const nb of notebooks) {
    if (!registryOnlyPolicy()) return;   // reconnected to an older Living Memory meanwhile
    try {
      const { domain, change } = reconcileCall(nb, await notebookMeta(nb.id));
      await docFolderSet(nb.path, domain, change);
    } catch (e) {
      if (isUnboundFolder(e)) console.debug(`Notebook ${nb.id} is in no bound folder, so Living Memory has no domain for it; skipped`);
      else console.warn(`Could not bring Living Memory's folder registry in line with notebook ${nb.id}`, e);
    }
  }
}

/** Requests that arrive within this time are made in one run, and runs are at least this far apart. */
export const RECONCILE_DELAY_MS = 2000;
let pending: Set<string> | "all" | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let running = false;

/** Ask for a reconcile of these notebooks (all when `ids` is left out), soon and in the background. Requests are coalesced, one
 *  run at a time; a failure is logged, never thrown. */
export function scheduleReconcile(ids?: string[]) {
  pending = !ids || pending === "all" ? "all" : new Set([...(pending ?? []), ...ids]);
  if (!timer && !running) timer = setTimeout(() => void drain(), RECONCILE_DELAY_MS);
}

async function drain() {
  timer = null;
  const want = pending;
  pending = null;
  if (!want) return;
  running = true;
  try {
    await reconcileNotebooks(want === "all" ? undefined : [...want]);
  } catch (e) {
    console.warn("Could not bring Living Memory's folder registry in line with Hivemind's notebooks", e);
  } finally {
    running = false;
    if (pending && !timer) timer = setTimeout(() => void drain(), RECONCILE_DELAY_MS);
  }
}

/** Tests: forget anything scheduled. */
export function resetReconcile() {
  if (timer) clearTimeout(timer);
  pending = null;
  timer = null;
  running = false;
}
