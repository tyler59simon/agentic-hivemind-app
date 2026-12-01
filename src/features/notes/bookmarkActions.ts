// What the user does with bookmarks (DOCOS-1H B): make one from a tab, a tree row or a search, and open one.
import type { QueryClient } from "@tanstack/react-query";
import { readDoc } from "../../documents/io";
import type { FileRef } from "../../documents/keys";
import { addBookmark, removeBookmark, useTreeReveal, type Bookmark } from "../../lib/bookmarks";
import { classify } from "../../lib/errors";
import { domainOf } from "../../lib/lm";
import { fileName, isMarkdown, pageTitle } from "../../lib/notebooks";
import { useApp } from "../../store";
import { toast } from "../../ui/toast";
import { useWorkspace, type Tab } from "../../workspace/store";
import { headingList } from "../editor/rich/parse";
import { NO_FILTERS, useNotesSearch } from "../search/store";
import { openPage } from "./actions";
import { placeCursor } from "./dailyActions";
import { lineAndColumn } from "./daily";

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

const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;
const ID_AT_END = /(?:^|\s)\^([A-Za-z0-9-]+)[ \t]*$/;

/** The block id at the cursor, else the heading it sits under, as a bookmark of `ref`'s page. A block is the paragraph or
 *  list item the cursor is in, found by the `^id` ending its last line. Null when the page has neither. */
export function anchorAt(ref: FileRef, text: string, pos: number): Bookmark | null {
  const lines = text.split("\n");
  const at = lineAndColumn(text, pos).line;
  let last = at;
  while (last + 1 < lines.length && lines[last + 1].trim() && lines[last].trim() && !LIST_ITEM.test(lines[last + 1])) last += 1;
  const id = ID_AT_END.exec(lines[last].replace(/\r$/, ""))?.[1];
  if (id) return { kind: "block", title: `${pageTitle(ref.path)} ^${id}`, notebook: ref.notebook, path: ref.path, sub: id };
  const heading = headingList(text).filter((h) => h.from <= pos).pop();
  if (!heading?.title) return null;
  return { kind: "heading", title: `${pageTitle(ref.path)} > ${heading.title}`, notebook: ref.notebook, path: ref.path, sub: heading.title };
}

/** Scroll a page to a bookmarked heading or block once it is open; a heading or block that is gone leaves the page as it opens. */
async function revealIn(ref: FileRef, b: Bookmark) {
  if (!b.sub || !isMarkdown(ref.path)) return;
  const { text } = await readDoc(ref);
  let offset: number | undefined;
  if (b.kind === "heading") {
    const want = b.sub.toLowerCase();
    offset = headingList(text).find((h) => h.title.toLowerCase() === want)?.from;
  } else if (/^[A-Za-z0-9-]+$/.test(b.sub)) {
    const m = new RegExp(`(^|\\s)\\^${b.sub}[ \\t]*$`, "im").exec(text);
    if (m) offset = m.index + m[1].length;
  }
  if (offset !== undefined) placeCursor(ref, text, offset);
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
      revealIn(ref, b).catch(() => undefined);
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
