// The plan that follows a rename or a move (NS-4A): which links in which pages reach what is about to move, worked out from
// the index and the resolver before the files move, and shown to the user afterwards.
import type { QueryClient } from "@tanstack/react-query";
import { create } from "zustand";
import { movedPath } from "../../documents/keys";
import { refresh, unsavedUnder } from "../../documents/store";
import { INDEX_KEY, indexIncoming } from "../../lib/noteindex";
import { notebookVaultInfo, readFile, saveFile } from "../../lib/notebooks";
import { toast } from "../../ui/toast";
import { loadEnv } from "./env";
import { applyPlan, planRewrite, type Applied, type Plan } from "./rewrite";

/** The plan waiting for the user's answer, if any. */
export const useRewritePlan = create<{ plan: Plan | null }>(() => ({ plan: null }));

/** The links in the notebook's pages (and in other notebooks') that reach the page or folder `from`, and what each says once
 *  it is `to`. Null when nothing needs writing, and when the index cannot say: a move never waits for it. */
export async function planFor(client: QueryClient, notebook: string, from: string, to: string): Promise<Plan | null> {
  try {
    const env = await loadEnv(client, 0);
    const moved = (env.pagesOf(notebook) ?? []).filter((p) => movedPath(p, from, to) !== null);
    if (!moved.length) return null;
    const incoming = await indexIncoming(moved);
    const plan = planRewrite({ notebook, from, to, moved, incoming, env });
    return plan.pages.length || plan.stuck.length ? plan : null;
  } catch {
    return null;
  }
}

/** Write the plan's links, page by page, each only while it still has the bytes the index read. */
export async function applyNow(client: QueryClient, plan: Plan): Promise<Applied> {
  const result = await applyPlan(plan, {
    // The history keeps the page as it was before the links changed (NS-5).
    read: readFile, save: (notebook, path, text, pre, format) => saveFile(notebook, path, text, pre, format, false, "links"),
    unsaved: (notebook, path) => unsavedUnder(notebook, path).length > 0,
    written: (notebook, path) => { void refresh(notebook, [path]); },
  });
  client.invalidateQueries({ queryKey: [INDEX_KEY] });
  return result;
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** A vault whose Obsidian setting "Automatically update internal links" is on takes the plan without asking (NS-9A): the links
 *  are written, and a toast says how many. True when it did; false leaves the plan for the dialog. */
export async function updateAutomatically(client: QueryClient, plan: Plan): Promise<boolean> {
  try {
    const vault = await notebookVaultInfo(plan.notebook);
    if (!vault.vault || !vault.alwaysUpdateLinks || !plan.pages.length) return false;
    const done = await applyNow(client, plan);
    const links = done.updated.reduce((n, p) => n + p.links, 0);
    const parts = [done.updated.length ? `Updated ${plural(links, "link", "links")} in ${plural(done.updated.length, "page", "pages")}` : "No links were updated"];
    if (done.skipped.length) parts.push(`${plural(done.skipped.length, "page", "pages")} left as ${done.skipped.length === 1 ? "it was" : "they were"}`);
    if (plan.stuck.length) parts.push(`${plural(plan.stuck.length, "link", "links")} Hivemind cannot rewrite`);
    toast(`${parts.join(". ")}.`, parts.length > 1 ? "warn" : "info");
    return true;
  } catch {
    return false;
  }
}
