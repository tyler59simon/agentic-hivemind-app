// Named workspaces (DOCOS-1H C): the main window's arrangement of tabs and panes, saved under a name in
// `app_data/workspaces.json`. Saving folds in the tabs that sit in pop-outs, as quitting does. Opening replaces the layout and
// never recreates a pop-out: a document a pop-out holds stays there and is left out.
import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { flushWindowDrafts } from "../documents/flush";
import { ownerOfTab } from "../lib/windows";
import { foldTabs, popoutTabs, reopenable } from "../popout/quit";
import { whenNothingMoves } from "../lib/transfer";
import { MAX_PANES, cleanedLayout, savedLayout, showTab, unsavedBinaryFiles, useWorkspace, withFreshIds, type Pane, type Tab } from "./store";

/** What a workspace keeps: the same as the layout kept over a restart. */
export type Saved = ReturnType<typeof savedLayout>;
export interface Workspace { name: string; saved: string; state: Saved }

const MAX_NAME = 80;
/** A name as kept: trimmed, and a run of spaces counts as one. */
export const cleanName = (name: string) => name.trim().replace(/\s+/g, " ");
/** Whether two names are the same workspace: case does not count. */
export const sameName = (a: string, b: string) => cleanName(a).toLowerCase() === cleanName(b).toLowerCase();

/** The workspaces in stored JSON: whatever has no name or no state is dropped. */
export function clean(raw: unknown): Workspace[] {
  if (!Array.isArray(raw)) return [];
  const out: Workspace[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    if (typeof o.name !== "string" || !cleanName(o.name) || !o.state || typeof o.state !== "object") continue;
    out.push({ name: o.name, saved: typeof o.saved === "string" ? o.saved : "", state: o.state as Saved });
  }
  return out;
}

export const getWorkspaces = async () => clean(await invoke<unknown>("workspaces_get"));
export const workspacesQuery = () => ({ queryKey: ["workspaces"], queryFn: getWorkspaces });

/** The main window's layout as a workspace keeps it, with the tabs of the pop-outs added behind the focused pane's tabs. */
export async function snapshot(): Promise<Saved> {
  await whenNothingMoves();
  const popped = await popoutTabs(); // read this window after the pop-outs answered, as the close guard does
  const s = useWorkspace.getState();
  const layout = savedLayout(s);
  return { ...layout, panes: foldTabs(layout.panes, layout.focused, popped) };
}

// Changes are made one after another, so each reads what the last one wrote.
let chain: Promise<unknown> = Promise.resolve();

/** Change the list from what it holds now, and tell every window. */
export function updateWorkspaces(change: (list: Workspace[]) => Workspace[]): Promise<void> {
  const run = chain.catch(() => undefined).then(async () => {
    const now = await getWorkspaces();
    const next = change(now);
    if (next !== now) await invoke<void>("workspaces_set", { items: next });
    await emit("workspaces-changed").catch(() => undefined);
  });
  chain = run;
  return run;
}

function checkedName(name: string): string {
  const n = cleanName(name);
  if (!n) throw new Error("Give the workspace a name.");
  if (n.length > MAX_NAME) throw new Error(`A workspace name has at most ${MAX_NAME} characters.`);
  return n;
}

/** A save found a workspace of that name and was not told to replace it. */
export class WorkspaceExistsError extends Error {
  constructor(public workspace: string) { super(`A workspace named ${workspace} exists already.`); }
}

/** Save the layout under `name`. A workspace of that name (case aside) is replaced, keeping its place in the list, only with
 *  `replace`; otherwise this throws `WorkspaceExistsError`. The check reads the list inside the serialized write. */
export async function saveWorkspace(name: string, opts: { replace?: boolean } = {}): Promise<void> {
  const n = checkedName(name);
  const state = await snapshot();
  const item: Workspace = { name: n, saved: new Date().toISOString(), state };
  await updateWorkspaces((list) => {
    if (!list.some((w) => sameName(w.name, n))) return [...list, item];
    if (!opts.replace) throw new WorkspaceExistsError(n);
    return list.map((w) => (sameName(w.name, n) ? item : w));
  });
}

export async function renameWorkspace(from: string, to: string): Promise<void> {
  const n = checkedName(to);
  await updateWorkspaces((list) => {
    if (!list.some((w) => sameName(w.name, from))) throw new Error(`There is no workspace named ${from}.`);
    if (list.some((w) => sameName(w.name, n) && !sameName(w.name, from))) throw new Error(`A workspace named ${n} exists already.`);
    return list.map((w) => (sameName(w.name, from) ? { ...w, name: n } : w));
  });
}

export const deleteWorkspace = (name: string) => updateWorkspaces((list) => (list.some((w) => sameName(w.name, name)) ? list.filter((w) => !sameName(w.name, name)) : list));

/** What replacing the layout would lose for good: new notes and new files with text that are not saved in a workspace, and Word
 *  and PDF edits, which are not kept as drafts. Empty when nothing is lost. */
export function lostOnOpen(s: { panes: Pane[]; dirty: Record<string, boolean> }): string[] {
  const lost: string[] = [];
  const tabs = s.panes.flatMap((p) => p.tabs);
  if (tabs.some((t) => (t.kind === "new-note" || t.kind === "new-file") && s.dirty[t.id])) lost.push("New notes and new text files with text in them are not kept in a workspace and will be closed.");
  if (unsavedBinaryFiles(s)) lost.push("Unsaved Word (.docx) and PDF edits are not kept as drafts and will be lost.");
  return lost;
}

/** Opening needs the user to approve more than they did: something that would be lost appeared since they were asked. */
export class NeedsApproval extends Error {
  constructor(public lost: string[]) { super("Opening this workspace would lose more than you were told."); }
}

let opening = false;

/** Replace the layout with the workspace `name`. `approved` is what the user agreed to lose (lines of `lostOnOpen`); what would be
 *  lost is read again after the drafts are written, and anything not approved throws `NeedsApproval` with the new list. One
 *  open runs at a time. Returns how many tabs were left out because another window holds their document. */
export async function openWorkspace(name: string, approved: string[] = []): Promise<{ skipped: number }> {
  if (opening) throw new Error("A workspace is being opened already.");
  opening = true;
  try { return await open(name, approved); } finally { opening = false; }
}

/** Whether a stored tab has what its kind needs to be drawn: a page has a notebook and a path, a note has a ref. */
const usable = (t: unknown): t is Tab => {
  if (!t || typeof t !== "object") return false;
  const o = t as Partial<Tab>;
  if (typeof o.id !== "string" || !reopenable(o as Tab)) return false;
  if (o.kind === "note") return typeof o.ref === "string" && !!o.ref;
  return !!o.file && typeof o.file.notebook === "string" && typeof o.file.path === "string";
};

async function open(name: string, approved: string[]): Promise<{ skipped: number }> {
  const found = (await getWorkspaces()).find((w) => sameName(w.name, name));
  if (!found) throw new Error(`There is no workspace named ${name}.`);
  // Unsaved text goes to drafts first (pages, Memory notes and new notes): the documents the new layout does not show are released.
  const unkept = await flushWindowDrafts();
  if (unkept.length) throw new Error(`Hivemind did not switch, because these edits could not be kept as drafts: ${unkept.join("; ")}`);
  // A pop-out may have sent a tab here while the user was asked.
  const lost = lostOnOpen(useWorkspace.getState());
  if (lost.some((l) => !approved.includes(l))) throw new NeedsApproval(lost);
  const state = found.state as Partial<Saved>;
  const sane = (Array.isArray(state.panes) ? state.panes : [])
    .filter((p): p is Pane => !!p && typeof p === "object" && typeof p.id === "string" && Array.isArray(p.tabs))
    .map((p) => ({ ...p, tabs: p.tabs.filter(usable) }));
  const cleaned = cleanedLayout({ ...state, panes: sane });
  let skipped = 0;
  const kept = (cleaned.panes ?? []).map((p) => {
    const tabs = p.tabs.filter((t) => { if (ownerOfTab(t)) { skipped++; return false; } return true; });
    return { pane: { ...p, tabs, active: tabs.some((t) => t.id === p.active) ? p.active : tabs[0]?.id ?? null }, emptied: tabs.length < p.tabs.length && !tabs.length };
  });
  // A pane the skipped tabs emptied goes, as when its last tab closes; one pane always remains.
  const panes = kept.filter((k) => !k.emptied).map((k) => k.pane).slice(0, MAX_PANES);
  const fresh = withFreshIds(panes.length ? panes : [kept[0]?.pane ?? { id: "pane", tabs: [], active: null, size: 1 }], cleaned.focused ?? "");
  useWorkspace.setState({ panes: fresh.panes, focused: fresh.focused, rail: typeof state.rail === "boolean" ? state.rail : true, railSplit: state.railSplit === true, dirty: {}, reveal: null });
  showTab();
  return { skipped };
}
