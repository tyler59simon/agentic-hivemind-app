// Bookmarks (DOCOS-1H B). A bookmark of something in a notebook lives in that notebook's sidecar under `bookmarks`, so it
// travels with the folder. Memory notes, memory searches and loose files live in the app's own list
// (`app_data/bookmarks.json`). The sidebar shows both as one list: the app's first, then each notebook's in the order
// the notebooks are listed.
import { useQueries, useQuery, type QueryClient } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { create } from "zustand";
import { movedPath } from "../documents/keys";
import { metaQuery, notebookMeta, notebooksQuery, setNotebookMeta } from "./notebooks";
import { isLoose } from "./opens";

export type BookmarkKind = "file" | "folder" | "heading" | "block" | "search" | "note";
const KINDS: readonly string[] = ["file", "folder", "heading", "block", "search", "note"];

/** `notebook` and `path` name a file, folder or the page of a heading or block; a loose file has the notebook `@<grant>` and
 *  its file name as the path. `sub` is the heading text or the block id, `query` a search and `ref` a memory note. */
export interface Bookmark {
  kind: BookmarkKind;
  title: string;
  notebook?: string;
  path?: string;
  sub?: string;
  query?: string;
  ref?: string;
}

/** The notebook whose sidecar holds `b`, or null for the app's list. */
export const storeOf = (b: Bookmark): string | null => (b.notebook && !isLoose({ notebook: b.notebook }) ? b.notebook : null);

const norm = (b: Bookmark) => [b.kind, b.notebook ?? "", b.path ?? "", b.sub ?? "", b.query ?? "", b.ref ?? ""].join("\n");
/** A key for a row that stays the same when the row moves or is renamed. */
export const bookmarkKey = (store: string | null, b: Bookmark) => `${store ?? "<app>"}
${norm(b)}`;
/** Whether two bookmarks name the same thing; the title does not count. */
export const sameBookmark = (a: Bookmark, b: Bookmark) => norm(a) === norm(b);

/** The bookmarks in stored JSON: whatever is not a bookmark of a known kind with a title is dropped. A notebook's list
 *  (`bind` is its id) carries no notebook of its own: a registration id does not travel with the folder, so every item takes
 *  the id of the notebook that holds the list, whatever the file says. */
export function clean(raw: unknown, bind?: string): Bookmark[] {
  if (!Array.isArray(raw)) return [];
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const out: Bookmark[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    if (typeof o.kind !== "string" || !KINDS.includes(o.kind) || !str(o.title)) continue;
    const b: Bookmark = { kind: o.kind as BookmarkKind, title: o.title as string };
    for (const k of ["notebook", "path", "sub", "query", "ref"] as const) { const v = str(o[k]); if (v !== undefined) b[k] = v; }
    if (bind) b.notebook = bind;
    out.push(b);
  }
  return out;
}

/** `list` with `b` added at the end; unchanged when it is there already. */
export const added = (list: Bookmark[], b: Bookmark) => (list.some((x) => sameBookmark(x, b)) ? list : [...list, b]);
/** `list` without `b`. */
export const removed = (list: Bookmark[], b: Bookmark) => list.filter((x) => !sameBookmark(x, b));
/** `list` with the title of the bookmark at `index` changed; a blank title changes nothing. */
export const retitled = (list: Bookmark[], index: number, title: string) =>
  title.trim() && list[index] ? list.map((x, i) => (i === index ? { ...x, title: title.trim() } : x)) : list;
/** `list` with the bookmark at `index` moved one place (`-1` up, `1` down); unchanged at either end. */
export function moved(list: Bookmark[], index: number, step: -1 | 1): Bookmark[] {
  const to = index + step;
  if (index < 0 || index >= list.length || to < 0 || to >= list.length) return list;
  const next = [...list];
  [next[index], next[to]] = [next[to], next[index]];
  return next;
}
/** `list` after `from` moved to `to` (a file, or a folder and what is in it): the paths of its bookmarks follow. Same list
 *  object when nothing was touched. */
export function retargeted(list: Bookmark[], from: string, to: string): Bookmark[] {
  let changed = false;
  const next = list.map((b) => {
    const path = b.path === undefined ? null : movedPath(b.path, from, to);
    if (path === null) return b;
    changed = true;
    return { ...b, path };
  });
  if (!changed) return list;
  // A rename onto a path another bookmark already had leaves two of one thing: the first stays.
  return next.filter((b, i) => next.findIndex((x) => sameBookmark(x, b)) === i);
}

/** One line of the sidebar list: where it is stored (null: the app) and its place in that store. */
export interface Row { bookmark: Bookmark; store: string | null; index: number; first: boolean; last: boolean }

/** The merged list: the app's bookmarks, then each notebook's in the order of `notebooks`. */
export function merge(app: Bookmark[], notebooks: { id: string; items: Bookmark[] }[]): Row[] {
  const rows: Row[] = [];
  const group = (store: string | null, items: Bookmark[]) =>
    items.forEach((bookmark, index) => rows.push({ bookmark, store, index, first: index === 0, last: index === items.length - 1 }));
  group(null, app);
  for (const nb of notebooks) group(nb.id, nb.items);
  return rows;
}

/** What the sidebar knows about the files: a notebook's paths in lower case (null while unknown or when the listing was
 *  cut short), and the loose files that are still there. */
export interface Existence { paths: Map<string, Set<string> | null>; loose: Map<string, boolean> }
/** Whether what `b` names is gone. Unknown is not missing; a heading or block counts as present while its page is. */
export function isMissing(b: Bookmark, known: Existence): boolean {
  if (b.kind === "search" || b.kind === "note" || !b.notebook || !b.path) return false;
  if (isLoose({ notebook: b.notebook })) return known.loose.get(b.notebook.slice(1)) === false;
  const paths = known.paths.get(b.notebook);
  return !!paths && !paths.has(b.path.toLowerCase());
}

// The app's list.
export const getAppBookmarks = async () => clean(await invoke<unknown>("bookmarks_get"));
const setAppBookmarks = (items: Bookmark[]) => invoke<void>("bookmarks_set", { items });
export const appBookmarksQuery = () => ({ queryKey: ["bookmarks"], queryFn: getAppBookmarks });

/** What to send with `bookmarks-changed`: the notebook whose sidecar changed, or null for the app list. */
export interface BookmarksChanged { store: string | null }
/** Another window (or this one) changed a list: read it again. */
export function onBookmarksChanged(client: QueryClient, { store }: BookmarksChanged) {
  client.invalidateQueries({ queryKey: store === null ? ["bookmarks"] : ["notebook-meta", store] });
}

async function write(client: QueryClient, store: string | null, change: (list: Bookmark[]) => Bookmark[]) {
  if (store === null) {
    const now = await getAppBookmarks();
    const next = change(now);
    if (next !== now) await setAppBookmarks(next);
  } else {
    const now = clean((await notebookMeta(store)).bookmarks, store);
    const next = change(now);
    // The sidecar keeps no notebook id (it travels with the folder), and an empty list removes the key.
    if (next !== now) await setNotebookMeta(store, { bookmarks: next.length ? next.map(({ notebook: _id, ...rest }) => rest) : null });
  }
  await client.invalidateQueries({ queryKey: store === null ? ["bookmarks"] : ["notebook-meta", store] });
  // Pop-outs and the main window each have their own query client.
  await emit("bookmarks-changed", { store } satisfies BookmarksChanged).catch(() => undefined);
}

/** The change in flight for each store (null: the app list), so the next one reads what the last one wrote. */
const chains = new Map<string, Promise<unknown>>();

/** Change one store's list from what it holds now, and tell every window. Changes to one store run one after another. */
export function updateBookmarks(client: QueryClient, store: string | null, change: (list: Bookmark[]) => Bookmark[]): Promise<void> {
  const key = store ?? "<app>";
  const run = (chains.get(key) ?? Promise.resolve()).catch(() => undefined).then(() => write(client, store, change));
  chains.set(key, run);
  return run;
}

export const addBookmark = (client: QueryClient, b: Bookmark) => updateBookmarks(client, storeOf(b), (l) => added(l, b));
export const removeBookmark = (client: QueryClient, b: Bookmark) => updateBookmarks(client, storeOf(b), (l) => removed(l, b));

/** A page or folder of a notebook was renamed or moved: its bookmarks in that notebook follow. Never throws; the worst
 *  case is a bookmark that shows as missing. */
export async function retargetBookmarks(client: QueryClient, notebook: string, from: string, to: string) {
  try { await updateBookmarks(client, notebook, (l) => retargeted(l, from, to)); } catch { /* the row shows as missing */ }
}

/** Every bookmark, merged, with the store each row came from. */
export function useBookmarkRows(): { rows: Row[]; loading: boolean } {
  const app = useQuery(appBookmarksQuery());
  const notebooks = useQuery(notebooksQuery());
  const metas = useQueries({ queries: (notebooks.data ?? []).map((nb) => metaQuery(nb.id)) });
  const lists = (notebooks.data ?? []).map((nb, i) => ({ id: nb.id, items: clean(metas[i]?.data?.bookmarks, nb.id) }));
  return { rows: merge(app.data ?? [], lists), loading: app.isLoading || notebooks.isLoading };
}

/** Whether `b` is bookmarked now; reads only the list that would hold it. */
export function useBookmarked(b: Bookmark | null): boolean {
  const store = b ? storeOf(b) : null;
  const app = useQuery({ ...appBookmarksQuery(), enabled: !!b && store === null });
  const meta = useQuery({ ...metaQuery(store ?? ""), enabled: !!b && store !== null });
  if (!b) return false;
  return (store === null ? app.data ?? [] : clean(meta.data?.bookmarks, store)).some((x) => sameBookmark(x, b));
}

/** The row, if any, that is the bookmark of this thing. */
export const findRow = (rows: Row[], b: Bookmark) => rows.find((r) => sameBookmark(r.bookmark, b));

/** A request from the list to the notebook tree: show this folder or file. */
export const useTreeReveal = create<{
  target: { notebook: string; path: string; at: number } | null;
  show: (notebook: string, path: string) => void;
}>((set) => ({
  target: null,
  show: (notebook, path) => set({ target: { notebook, path, at: Date.now() } }),
}));
