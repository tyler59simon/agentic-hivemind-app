// What the user does with bookmarks (DOCOS-1H B): make one from a tab, a tree row or a search, and open one.
import type { QueryClient } from "@tanstack/react-query";
import { readDoc } from "../../documents/io";
import { keyOf, useDocuments } from "../../documents/store";
import type { FileRef } from "../../documents/keys";
import { addBookmark, removeBookmark, useTreeReveal, type Bookmark } from "../../lib/bookmarks";
import { classify } from "../../lib/errors";
import { domainOf } from "../../lib/lm";
import { fileName, isMarkdown, pageTitle } from "../../lib/notebooks";
import { useApp } from "../../store";
import { toast } from "../../ui/toast";
import { activeTab, useWorkspace, type Tab } from "../../workspace/store";
import { blockRanges, headingList } from "../editor/rich/parse";
import { NO_FILTERS, useNotesSearch } from "../search/store";
import { openPage } from "./actions";
import { placeCursor } from "./dailyActions";

/** The bookmark of what a tab shows: its file or its memory note; null for any other tab. */
export function bookmarkOfTab(tab: Tab | undefined): Bookmark | null {
  if (tab?.kind === "file" && tab.file) {
    const { notebook, path } = tab.file;
    return { kind: "file", title: tab.title || pageTitle(path) || fileName(path), notebook, path };
  }
  if (tab?.kind === "note" && tab.ref) return { kind: "note", title: tab.title || tab.ref, ref: tab.ref };
  return null;
}

/** The bookmark of a search the user typed. */
export const searchBookmark = (query: string): Bookmark => ({ kind: "search", title: `Search: ${query.trim()}`, query: query.trim() });

/** The block id at the cursor, else the heading it sits under, as a bookmark of `ref`'s page. A block is the innermost
 *  paragraph or list item with an id that holds the cursor, as the Markdown parser reads the page. Null when the page has
 *  neither. */
export function anchorAt(ref: FileRef, text: string, pos: number): Bookmark | null {
  const block = blockRanges(text).filter((r) => r.from <= pos && pos <= r.to).sort((x, y) => x.to - x.from - (y.to - y.from))[0];
  if (block) return { kind: "block", title: `${pageTitle(ref.path)} ^${block.id}`, notebook: ref.notebook, path: ref.path, sub: block.id };
  const heading = headingList(text).filter((h) => h.from <= pos).pop();
  if (!heading?.title) return null;
  return { kind: "heading", title: `${pageTitle(ref.path)} > ${heading.title}`, notebook: ref.notebook, path: ref.path, sub: heading.title };
}

/** Scroll a page to a bookmarked heading or block once it is open, in `tabId` when given; a heading or block that is gone
 *  leaves the page as it opens. A page open in a tab is read as it is there, unsaved edits included. */
async function revealIn(ref: FileRef, b: Bookmark, tabId?: string) {
  if (!b.sub || !isMarkdown(ref.path)) return;
  const open = useDocuments.getState().docs[keyOf(ref)];
  const text = open && open.status !== "loading" && open.status !== "error" ? open.text : (await readDoc(ref)).text;
  const want = b.sub.toLowerCase();
  const offset = b.kind === "heading"
    ? headingList(text).find((h) => h.title.toLowerCase() === want)?.from
    : blockRanges(text).find((r) => r.id.toLowerCase() === want)?.from;
  if (offset !== undefined) placeCursor(ref, text, offset, tabId);
}

/** The id of the active tab when it shows `ref`. */
function shownTab(ref: FileRef): string | undefined {
  const tab = activeTab(useWorkspace.getState());
  return tab?.kind === "file" && tab.file && keyOf(tab.file) === keyOf(ref) ? tab.id : undefined;
}

/** Open a page with the cursor at `offset` of `text` (the page's text as the caller read it): the quick switcher's heading and
 *  block jump. */
export function openAtOffset(ref: FileRef, text: string, offset: number, opts: { split?: boolean } = {}) {
  openPage(ref, opts);
  placeCursor(ref, text, offset, shownTab(ref));
}

/** Open what a bookmark names. The caller has checked that it is not missing. */
export function openBookmark(b: Bookmark, opts: { split?: boolean } = {}) {
  const ref = b.notebook && b.path ? { notebook: b.notebook, path: b.path } : null;
  switch (b.kind) {
    case "file":
      if (ref) openPage(ref, opts);
      return;
    case "heading":
    case "block":
      if (!ref) return;
      openPage(ref, opts);
      // The tab openPage showed, which is not the first tab with this page when it opened beside one.
      revealIn(ref, b, shownTab(ref)).catch(() => undefined);
      return;
    case "folder":
      if (ref) useTreeReveal.getState().show(ref.notebook, ref.path);
      return;
    case "search":
      useNotesSearch.setState({ query: b.query ?? "", filters: NO_FILTERS, open: true });
      useNotesSearch.getState().focus();
      return;
    case "note":
      if (!b.ref) return;
      useApp.getState().setDomain(domainOf(b.ref));
      useWorkspace.getState().openNote(b.ref, { ...opts, title: b.title });
  }
}

/** Remove the bookmark of `b` when `has` says there is one, else add it. Failures are shown as a toast. */
export async function toggleBookmark(client: QueryClient, b: Bookmark, has: boolean) {
  try {
    if (has) await removeBookmark(client, b);
    else await addBookmark(client, b);
  } catch (e) {
    toast(classify(e).message, "error");
  }
}
