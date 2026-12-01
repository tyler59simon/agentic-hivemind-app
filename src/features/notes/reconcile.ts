// Living Memory's registry as strict as each notebook's own settings (DOCF-1, ALM backlog DOCF1A-C1). Since `docs.folder_policy`
// 3 Living Memory no longer reads a notebook's `.hivemind/notebook.json`, so a private or hidden notebook it never registered
// (one inside a bound repo, say) would be reachable by agents. Hivemind copies each notebook's restrictions into the registry in
// the background: on start, when a notebook is added or renamed, and when its sidecar changes on disk. It only ever tightens:
// it never sends a looser flag, and it never registers a notebook that restricts nothing (Codex review of f63129e, P1-b and
// P2-e), so a bound source's own include and exclude rules keep deciding about that folder. The user's own reach changes
// (reach.ts) are what loosen it.
import type { QueryClient } from "@tanstack/react-query";
import { registryOnlyPolicy } from "../../lib/connection";
import { bridgeGeneration, docFolderSet, isUnboundFolder } from "../../lib/lm";
import { listNotebooks, sidecarReach, type Notebook, type SidecarReach } from "../../lib/notebooks";
import { recordReach, sidecarRestriction, withFolderLock } from "./reachRules";

/** Living Memory's longest folder title. */
const TITLE_MAX = 200;

/** The `doc folder set` call for one notebook. `domain` null lets Living Memory pick the bound domain that holds the folder. */
export interface ReconcileCall { domain: string | null; change: { visibility?: "hidden" | "private"; private?: true; title?: string } }

/** What Living Memory's registry must hold for a notebook, or null when the reconcile leaves it alone. `--private` only when
 *  the sidecar is private, `--visibility hidden` only when it is hidden, holds a visibility Living Memory does not know, or
 *  cannot be read; never a looser flag. With one level per folder (`docs.folder_policy` 4) any of those is `--visibility
 *  private`. A notebook Hivemind has not registered (no recorded domain) is reconciled only when its sidecar restricts
 *  something; a registered one also gets its title. */
export function reconcileCall(nb: Pick<Notebook, "title" | "domain">, sidecar: Partial<SidecarReach> | null): ReconcileCall | null {
  const change: ReconcileCall["change"] = sidecarRestriction(sidecar);
  if (!nb.domain && !change.visibility && !change.private) return null;
  const title = nb.title.trim();
  if (title && title.length <= TITLE_MAX) change.title = title;
  return { domain: nb.domain || null, change };
}

/** Bring Living Memory's registry in line with these notebooks (all when `ids` is left out), in the bridge generation the run
 *  began in: when the bridge reconnects (another store, another Living Memory) the run stops, and Rust refuses a write sent
 *  after the switch. Each notebook's sidecar read, registry write and record happen in its folder's lock, so they never
 *  interleave with the user's reach change. One that fails is logged and the rest go on; one in no bound folder is skipped,
 *  since no source indexes it. Does nothing below `docs.folder_policy` 3. Returns whether Hivemind's registry changed. */
export async function reconcileNotebooks(ids?: string[]): Promise<boolean> {
  if (!registryOnlyPolicy()) return false;
  const at = bridgeGeneration();
  const notebooks = (await listNotebooks()).filter((nb) => !ids || ids.includes(nb.id));
  let recorded = false;
  for (const nb of notebooks) {
    if (bridgeGeneration() !== at || !registryOnlyPolicy()) return recorded;   // reconnected meanwhile
    try {
      recorded = (await withFolderLock(nb.path, () => reconcileOne(nb, at))) || recorded;
    } catch (e) {
      if (isUnboundFolder(e)) console.debug(`Notebook ${nb.id} is in no bound folder, so Living Memory has no domain for it; skipped`);
      else console.warn(`Could not bring Living Memory's folder registry in line with notebook ${nb.id}`, e);
    }
  }
  return recorded;
}

async function reconcileOne(nb: Notebook, at: number | undefined): Promise<boolean> {
  const call = reconcileCall(nb, await sidecarReach(nb.id));
  if (!call) return false;
  const reply = await docFolderSet(nb.path, call.domain, call.change, at);
  const held = reply?.folder;
  if (!held?.domain) return false;
  // What Living Memory now holds, as registerFolder records it: Notebook settings then treat the notebook as registered, and
  // removing it forgets the folder in Living Memory too (Codex review of f63129e, P2).
  const visibility = held.visibility ?? call.change.visibility ?? "searchable";
  await recordReach(nb.id, { domain: held.domain, visibility, private: !!(held.private ?? (call.change.private || visibility === "private")) });
  return true;
}

/** Requests that arrive within this time are made in one run, and runs are at least this far apart. */
export const RECONCILE_DELAY_MS = 2000;
let pending: Set<string> | "all" | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let running = false;
let client: QueryClient | null = null;

/** Ask for a reconcile of these notebooks (all when `ids` is left out), soon and in the background. Requests are coalesced, one
 *  run at a time; a failure is logged, never thrown. `queries`: asked to read the notebook list again when a run records what
 *  Living Memory holds. */
export function scheduleReconcile(ids?: string[], queries?: QueryClient) {
  if (queries) client = queries;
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
    if (await reconcileNotebooks(want === "all" ? undefined : [...want])) client?.invalidateQueries({ queryKey: ["notebooks"] });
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
  client = null;
}
