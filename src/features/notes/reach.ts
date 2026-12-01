// Agent reach and Private for folder notebooks (NS-2C): Living Memory's policy registry decides what agents find, the
// sidecar travels with the folder, and Hivemind's registry keeps a copy for its own AI features (NS-8). A change goes
// to Living Memory first, then to the sidecar when it can be written, then to the copy.
import type { QueryClient } from "@tanstack/react-query";
import { folderPolicyEnabled, levelsEnabled } from "../../lib/connection";
import { classify } from "../../lib/errors";
import { docFolderSet, docFolderUnset, domains, type DocProposalRow, type DomainInfo, type Visibility } from "../../lib/lm";
import { metaQuery, setNotebookMeta, sidecarReach, type Notebook } from "../../lib/notebooks";
import { recordReach, sidecarRestriction, withFolderLock } from "./reachRules";
import { scheduleReconcile } from "./reconcile";
import { useApp } from "../../store";
import { toast } from "../../ui/toast";

/** What Living Memory keeps for a folder notebook (`doc folder set` replies with it). With `docs.folder_policy` 4 `visibility` is
 *  the folder's one level (private, searchable or injectable) and `private` says whether it is private. */
export interface FolderPolicy { domain: string; visibility: Visibility; private: boolean }

const norm = (p: string) => p.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();

/** The memory domain a folder notebook belongs to: the bound domain whose folder holds it (the longest such folder),
 *  else `fallback`. */
export function domainForFolder(path: string, known: DomainInfo[], fallback: string | null): string | null {
  const folder = norm(path);
  let best: { name: string; length: number } | null = null;
  for (const d of known) {
    for (const prefix of d.prefixes) {
      const p = norm(prefix);
      if ((folder === p || folder.startsWith(`${p}\\`)) && (!best || p.length > best.length)) best = { name: d.name, length: p.length };
    }
  }
  return best?.name ?? fallback;
}

/** Hivemind's notebook for the folder a Living Memory folder proposal names (its canonical path, with `/` between parts): the
 *  registered one whose folder is the same, ignoring case and the kind of slash. Null when Hivemind does not have that folder. */
export function notebookForFolder<T extends { path: string }>(notebooks: T[], folder: string | null | undefined): T | null {
  return folder ? notebooks.find((nb) => norm(nb.path) === norm(folder)) ?? null : null;
}

/** How many pending page edits agents proposed to this folder notebook's pages (CON-9). */
export const agentEdits = (rows: DocProposalRow[], notebook: { path: string }) =>
  rows.filter((r) => r.status === "pending" && !r.orphaned && notebookForFolder([notebook], r.folder)).length;

/** What the user changed in a folder notebook's reach; a field left out keeps what Living Memory holds. With
 *  `docs.folder_policy` 4 the user picks one level, which goes in `visibility`. */
export interface ReachChange { visibility?: Visibility; private?: boolean }

/** Set how far agents reach into a folder notebook: only the fields in `change` (Codex review of 32fee20, P3), so a
 *  dialog opened before a newer privacy decision cannot undo it. Returns the policy Living Memory now holds. */
export function setFolderReach(nb: Notebook, domain: string, change: ReachChange = {}): Promise<FolderPolicy> {
  return withFolderLock(nb.path, () => applyReach(nb, domain, change));
}

/** `setFolderReach` inside the folder's lock. `restrict` is sent to Living Memory too, but only `change` (what the user changed)
 *  is written to the sidecar, and a field of `change` wins over `restrict`. */
async function applyReach(nb: Notebook, domain: string, change: ReachChange, restrict: ReachChange = {}): Promise<FolderPolicy> {
  const levels = levelsEnabled();
  const reply = await docFolderSet(nb.path, domain, { ...restrict, ...change });
  const held = {
    visibility: reply.folder?.visibility ?? change.visibility ?? restrict.visibility ?? "searchable",
    private: reply.folder?.private ?? !!(change.private ?? restrict.private),
  };
  const policy: FolderPolicy = { domain: reply.folder?.domain ?? domain, ...(levels ? stricter(held, {}, true) : held) };
  // The sidecar is a second opinion (Living Memory before docs.folder_policy 3 reads it; from 3, reconcile.ts copies it into
  // the registry), so it gets only what the user changed: a stricter value it holds is never written over with a looser one
  // (P1). With one level (docs.folder_policy 4) a change of level writes both fields, so a private flag left from before
  // cannot keep an opened folder private, and an older Hivemind reads `private` as the private flag. A folder Hivemind cannot
  // write keeps it in app data.
  const sidecar: { visibility?: Visibility; private?: boolean } = {};
  if (change.visibility !== undefined) sidecar.visibility = policy.visibility;
  if (change.private !== undefined || (levels && change.visibility !== undefined)) sidecar.private = policy.private;
  if (Object.keys(sidecar).length) await setNotebookMeta(nb.id, sidecar).catch(() => {});
  await recordReach(nb.id, policy);
  return policy;
}

/** A folder just added as a notebook: Living Memory registers it from its domain, keeping the visibility and private
 *  flag it kept for the folder (a tombstone of one removed before) and making a new one searchable. Its sidecar is left
 *  as it is (Codex review of 32fee20, P1), but what it restricts (private, hidden, unreadable) goes with the registration,
 *  so a private notebook is never searchable for a moment: a Living Memory with `docs.folder_policy` 3 does not read the
 *  sidecar (Codex review of f63129e, P1). */
export async function registerFolder(nb: Notebook, fallback: string | null): Promise<FolderPolicy> {
  const known = await domains();
  const domain = domainForFolder(nb.path, known.domains, fallback);
  if (!domain) throw new Error("Pick a memory domain for this notebook in its settings, so agents can search it.");
  return withFolderLock(nb.path, async () => applyReach(nb, domain, {}, sidecarRestriction(await sidecarReach(nb.id).catch(() => null))));
}

/** A folder notebook was just added (dialog or drop): Living Memory registers it so agents can search it. A failure
 *  leaves it out of agents' reach, which is said, not hidden. */
export async function announceAdded(client: QueryClient, nb: Notebook) {
  client.invalidateQueries({ queryKey: ["notebooks"] });
  if (!folderPolicyEnabled()) { toast(`Added ${nb.title}.`); return; }
  try {
    const policy = await registerFolder(nb, useApp.getState().domain).finally(() => scheduleReconcile([nb.id], client));
    client.invalidateQueries({ queryKey: ["notebooks"] });
    // Said as Living Memory judges it: the stricter of what it holds and the folder's own sidecar.
    const sidecar = await client.fetchQuery(metaQuery(nb.id)).catch(() => ({}));
    const reach = stricter(policy, sidecar as { visibility?: Visibility; private?: boolean });
    toast(reach.private || reach.visibility === "hidden"
      ? `Added ${nb.title}. Agents cannot reach it, as before; change that in its settings.`
      : `Added ${nb.title}. Agents can search it from ${policy.domain}; change that in its settings.`);
  } catch (e) {
    toast(`Added ${nb.title}, but Living Memory did not register it, so agents cannot search it yet: ${classify(e).message}`, "warn");
  }
}

/** Living Memory forgets a folder notebook that was removed from Hivemind; a hidden or private one stays out of reach. */
export const forgetFolder = (nb: Notebook) => withFolderLock(nb.path, () => docFolderUnset(nb.path));

/** The stricter of two policies: private, then hidden, then searchable, then injectable (Living Memory's order). With one level
 *  per folder (`levels`, `docs.folder_policy` 4) hidden and the private flag are both the level private, so the result is
 *  `private` with `private: true`, or searchable or injectable with `private: false`. */
export function stricter(a: { visibility?: Visibility; private?: boolean }, b: { visibility?: Visibility; private?: boolean }, levels = levelsEnabled()) {
  const rank: Partial<Record<Visibility, number>> = { hidden: 0, searchable: 1, injectable: 2 };
  // A side without a value has no say (searchable when neither has one); a value Living Memory does not know counts
  // as hidden, as an unreadable sidecar does, and so does `private` written at docs.folder_policy 4.
  const known = (v: Visibility): Visibility => (v in rank ? v : "hidden");
  const pick = (x?: Visibility, y?: Visibility): Visibility => {
    if (x === undefined || y === undefined) return known(x ?? y ?? "searchable");
    const xs = known(x), ys = known(y);
    return rank[xs]! <= rank[ys]! ? xs : ys;
  };
  const visibility = pick(a.visibility, b.visibility), priv = !!a.private || !!b.private;
  if (!levels) return { visibility, private: priv };
  return visibility === "hidden" || priv ? { visibility: "private" as Visibility, private: true } : { visibility, private: false };
}

export const REACH_TEXT: Record<Visibility, { label: string; text: string }> = {
  private: { label: "Private", text: "Agents cannot read, search or receive the folder's files (best effort). Example: a journal you keep for yourself." },
  hidden: { label: "Hidden", text: "Agents never find these pages. Example: a journal you keep for yourself." },
  searchable: { label: "Searchable", text: "Agents find these pages when they search memory (alm search, ask). Example: design notes they may look up." },
  injectable: { label: "Injectable", text: "Living Memory also offers short labelled excerpts to agents' prompts. Example: team conventions they should always follow." },
};
