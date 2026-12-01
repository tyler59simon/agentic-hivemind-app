// The Bookmarks section of the Notes sidebar (DOCOS-1H B): bookmarks of notebook items (kept in each notebook's sidecar) and
// of memory notes, searches and loose files (kept by the app) as one list. Hidden when there are none.
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bookmark as BookmarkIcon, ChevronDown, ChevronRight, Ellipsis, File, FileText, Folder, Hash, Search, StickyNote, TextQuote } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { treeQuery } from "../../documents/io";
import { bookmarkKey, moved, removeBookmark, retitled, sameBookmark, updateBookmarks, useBookmarkRows, isMissing, type Bookmark, type BookmarkKind, type Existence, type Row } from "../../lib/bookmarks";
import { classify } from "../../lib/errors";
import { isMarkdown, isRichDoc } from "../../lib/notebooks";
import { recentQuery } from "../../lib/opens";
import { Menu } from "../../ui/Menu";
import { toast } from "../../ui/toast";
import { openBookmark } from "./bookmarkActions";

const ICONS: Record<BookmarkKind, typeof File> = { file: FileText, folder: Folder, heading: Hash, block: TextQuote, search: Search, note: StickyNote };

/** What is known about the files the bookmarks name, from the notebook trees and the recent files list the sidebar loads anyway. */
function useExistence(rows: Row[]): Existence {
  const ids = [...new Set(rows.flatMap((r) => (r.bookmark.notebook && r.store && r.bookmark.path ? [r.store] : [])))];
  const trees = useQueries({ queries: ids.map((id) => treeQuery(id)) });
  const anyLoose = rows.some((r) => r.bookmark.notebook && r.store === null && r.bookmark.path);
  const recent = useQuery({ ...recentQuery(), enabled: anyLoose });
  return useMemo(() => {
    const paths = new Map<string, Set<string> | null>();
    ids.forEach((id, i) => {
      const data = trees[i]?.data;
      paths.set(id, data && !data.truncated ? new Set(data.entries.map((e) => e.path.toLowerCase())) : null);
    });
    const loose = new Map((recent.data ?? []).map((r) => [r.id, r.exists]));
    // A loose file that is not in the recent list any more cannot be opened either.
    if (recent.data) for (const r of rows) if (r.bookmark.notebook?.startsWith("@") && !loose.has(r.bookmark.notebook.slice(1))) loose.set(r.bookmark.notebook.slice(1), false);
    return { paths, loose };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids.join("\n"), trees.map((t) => t.dataUpdatedAt).join(), recent.data, rows]);
}

/** Where a bookmark of a page opens beside the current one; a folder and a search have no page. */
const hasPage = (b: Bookmark) => b.kind !== "folder" && b.kind !== "search";

export function BookmarksSection() {
  const client = useQueryClient();
  const { rows } = useBookmarkRows();
  const known = useExistence(rows);
  const [collapsed, setCollapsed] = useState(false);
  const [renaming, setRenaming] = useState<{ row: Row; value: string } | null>(null);
  const fail = (e: unknown) => toast(classify(e).message, "error");
  const box = useRef<HTMLElement>(null);
  // The row whose open button takes the focus once the list is drawn again (after a rename or a removal).
  const focusKey = useRef<string | undefined>(undefined);
  const [, redraw] = useState(0);
  const focusRowKey = (key: string) => {
    const el = [...(box.current?.querySelectorAll<HTMLElement>("[data-bookmark]") ?? [])].find((r) => r.dataset.bookmark === key);
    (el?.querySelector<HTMLElement>(".bookmark-open") ?? box.current?.querySelector<HTMLElement>(".notebook-toggle") ?? document.querySelector<HTMLElement>("#notes-tree .notes-views button"))?.focus();
  };
  useEffect(() => { if (focusKey.current !== undefined) { focusRowKey(focusKey.current); focusKey.current = undefined; } });
  const change = (row: Row, fn: (list: Bookmark[], at: number) => Bookmark[]) =>
    updateBookmarks(client, row.store, (l) => fn(l, l.findIndex((x) => sameBookmark(x, row.bookmark)))).catch(fail);
  if (!rows.length) return null;
  const commit = (refocus = false) => {
    const r = renaming;
    setRenaming(null);
    if (r && refocus) focusKey.current = bookmarkKey(r.row.store, r.row.bookmark);
    if (r) void change(r.row, (l, at) => retitled(l, at, r.value));
  };
  return (
    <section className="notebook bookmarks" ref={box}>
      <div className="notebook-head">
        <button className="notebook-toggle" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>
          {collapsed ? <ChevronRight size="1.1em" aria-hidden /> : <ChevronDown size="1.1em" aria-hidden />}
          <BookmarkIcon size="1em" aria-hidden />
          <span className="grow">Bookmarks</span>
        </button>
      </div>
      {!collapsed && (
        <ul className="bookmark-list" aria-label="Bookmarks">
          {rows.map((row) => {
            const b = row.bookmark;
            const missing = isMissing(b, known);
            const Icon = b.kind === "file" && b.path && !isMarkdown(b.path) && !isRichDoc(b.path) ? File : ICONS[b.kind];
            return (
              <li key={bookmarkKey(row.store, b)} data-bookmark={bookmarkKey(row.store, b)} className={`tree-row bookmark-row${missing ? " missing" : ""}`}>
                {renaming && renaming.row.store === row.store && sameBookmark(renaming.row.bookmark, b)
                  ? <input className="tree-input" autoFocus value={renaming.value} aria-label="Bookmark name"
                    onChange={(e) => setRenaming({ row, value: e.target.value })} onBlur={() => commit()}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") commit(true);
                      else if (e.key === "Escape") { focusKey.current = bookmarkKey(row.store, b); setRenaming(null); }
                    }} />
                  : (
                    <button className="bookmark-open" title={b.path ?? b.query ?? b.ref ?? b.title}
                      onClick={(e) => { if (missing) toast(`${b.title} is missing. Remove the bookmark from its menu.`, "warn"); else openBookmark(b, { split: e.ctrlKey || e.metaKey }); }}>
                      <Icon size="1.05em" aria-hidden className="tree-icon" />
                      <span className="tree-label">{b.title}</span>
                      {missing && <span className="badge">missing</span>}
                    </button>
                  )}
                <Menu label={`${b.title} bookmark actions`} align="right" button={<Ellipsis size="1.1em" aria-hidden />} className="icon-menu">
                  {(close) => {
                    const item = (text: string, act: () => void, opts: { disabled?: boolean; danger?: boolean } = {}) => (
                      <li role="none"><button role="menuitem" disabled={opts.disabled} className={opts.danger ? "danger-text" : ""} onClick={() => { close(); act(); }}>{text}</button></li>
                    );
                    return (
                      <>
                        {!missing && hasPage(b) && item("Open in split", () => openBookmark(b, { split: true }))}
                        {item("Rename bookmark", () => setRenaming({ row, value: b.title }))}
                        {item("Move up", () => void change(row, (l, at) => moved(l, at, -1)), { disabled: row.first })}
                        {item("Move down", () => void change(row, (l, at) => moved(l, at, 1)), { disabled: row.last })}
                        {item("Remove bookmark", () => {
                          // Focus goes to the next row, else the one before it, else the section's toggle.
                          const at = rows.indexOf(row);
                          const near = rows[at + 1] ?? rows[at - 1];
                          removeBookmark(client, b).then(() => { focusKey.current = near ? bookmarkKey(near.store, near.bookmark) : ""; redraw((n) => n + 1); }, fail);
                        }, { danger: true })}
                      </>
                    );
                  }}
                </Menu>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
