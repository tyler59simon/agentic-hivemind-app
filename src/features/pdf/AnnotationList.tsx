// The annotation sidebar of the PDF tab (PDF-1 Stage D): every annotation of the document by page, with filters and a search box.
// Acrobat's Comments pane and Obsidian's PDF++ are the references.
import { Circle, Highlighter, Link2, MessageSquare, NotebookPen, PenTool, RefreshCw, Slash, Square, StickyNote, Strikethrough, Type, Underline } from "lucide-react";
import { useMemo, useState, type KeyboardEvent } from "react";
import { step } from "../../ui/listKeys";
import { filterEntries, groupByPage, NO_FILTER, type ListEntry, type ListFilter } from "./annotationEntries";

const ICONS: Record<string, typeof Square> = {
  Highlight: Highlighter, Underline, Squiggly: Underline, StrikeOut: Strikethrough, Text: StickyNote, FreeText: Type, Ink: PenTool, Square, Circle, Line: Slash,
};

const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n)}...` : t);
const dateText = (d: Date) => d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

export function AnnotationList({ entries, loading, selected, onPick, onCopyLink, onExtract, onRefresh }: {
  entries: readonly ListEntry[];
  /** The text of the pages is still being read. */
  loading: boolean;
  selected: string | null;
  onPick: (e: ListEntry) => void;
  /** Copy a wiki link to the annotation; offered for annotations that are in the file. */
  onCopyLink?: (e: ListEntry) => void;
  /** Write the saved annotations into a note beside the PDF (PDF-2 Stage E). */
  onExtract?: () => void;
  /** Refresh the extract note from the saved annotations (PDF-2 Stage F). */
  onRefresh?: () => void;
}) {
  const [filter, setFilter] = useState<ListFilter>(NO_FILTER);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const shown = useMemo(() => filterEntries(entries, filter), [entries, filter]);
  const groups = useMemo(() => groupByPage(shown), [shown]);
  const types = useMemo(() => [...new Map(entries.map((e) => [e.subtype, e.kind])).entries()], [entries]);
  const authors = useMemo(() => [...new Set(entries.map((e) => e.author))].sort(), [entries]);
  const keys = shown.map((e) => e.key);
  // One tab stop for the list: the entry that has it, else the selected one, else the first.
  const stop = focusKey && keys.includes(focusKey) ? focusKey : selected && keys.includes(selected) ? selected : keys[0];

  const onKeyDown = (e: KeyboardEvent) => {
    const target = e.target as HTMLElement;
    if (!target.matches("button[data-key]")) return;
    // Copy link from the focused row: Ctrl or Cmd+C, so the list stays one tab stop.
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "c" && onCopyLink) {
      const entry = shown.find((x) => x.key === target.dataset.key);
      if (entry && !entry.pending && !entry.deleted) { e.preventDefault(); onCopyLink(entry); }
      return;
    }
    let next: string | undefined;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") next = step(keys, target.dataset.key, e.key === "ArrowDown" ? 1 : -1);
    else if (e.key === "Home") next = keys[0];
    else if (e.key === "End") next = keys[keys.length - 1];
    if (next === undefined) return;
    e.preventDefault();
    setFocusKey(next);
    [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-key]")].find((b) => b.dataset.key === next)?.focus();
  };

  return (
    <div className="pdf-annots">
      <input type="search" className="pdf-annots-search" aria-label="Search annotations" placeholder="Search comments and marked text"
        value={filter.query} onChange={(e) => setFilter({ ...filter, query: e.target.value })} />
      <div className="pdf-annots-filters">
        <select aria-label="Filter by type" value={filter.type} onChange={(e) => setFilter({ ...filter, type: e.target.value })}>
          <option value="">All types</option>
          {types.map(([subtype, kind]) => <option key={subtype} value={subtype}>{kind}</option>)}
        </select>
        <select aria-label="Filter by author" value={filter.author} onChange={(e) => setFilter({ ...filter, author: e.target.value })}>
          <option value="">All authors</option>
          {authors.map((a) => <option key={a} value={a}>{a}</option>)}
        </select>
      </div>
      <div className="small muted" role="status">
        {loading ? "Reading annotations..." : entries.length === 0 ? "This PDF has no annotations." : `${shown.length} of ${entries.length} ${entries.length === 1 ? "annotation" : "annotations"}`}
      </div>
      {onExtract && (
        <button type="button" className="pdf-annots-extract" onClick={onExtract} title="Write the highlights, underlines, strikeouts and notes of the saved PDF into a note beside it">
          <NotebookPen size="0.9em" aria-hidden /> Extract to a note
        </button>
      )}
      {onRefresh && (
        <button type="button" className="pdf-annots-extract" onClick={onRefresh} title="Bring the extract note up to date with the saved PDF: quotes are rewritten, new annotations added, gone ones tagged. Your own lines stay as they are">
          <RefreshCw size="0.9em" aria-hidden /> Refresh the note
        </button>
      )}
      <div onKeyDown={onKeyDown}>
        {groups.map((g) => (
          <section key={g.pageId} aria-label={`Page ${g.pageIndex + 1}`}>
            <h3 className="pdf-annots-page">Page {g.pageIndex + 1}</h3>
            <ul className="pdf-annots-list">
              {g.entries.map((e) => {
                const Icon = ICONS[e.subtype] ?? MessageSquare;
                const state = e.deleted ? "Will be deleted" : e.pending ? "Unsaved" : e.changed ? "Edited, unsaved" : "";
                return (
                  <li key={e.key}>
                    <button
                      type="button" data-key={e.key} data-kind={e.subtype}
                      className={`pdf-annots-entry${selected === e.key ? " on" : ""}${e.pending ? " pending" : ""}${e.deleted ? " deleted" : ""}`}
                      aria-current={selected === e.key ? "true" : undefined}
                      aria-keyshortcuts={onCopyLink && !e.pending && !e.deleted ? "Control+C" : undefined}
                      tabIndex={stop === e.key ? 0 : -1}
                      onFocus={() => setFocusKey(e.key)}
                      onClick={() => onPick(e)}
                    >
                      <span className="pdf-annots-head">
                        <span className="pdf-annots-swatch" style={{ background: e.color ?? "transparent" }} title={e.color ?? undefined} aria-hidden />
                        <Icon size="1em" aria-hidden />
                        <span className="pdf-annots-kind">{e.kind}</span>
                        {state && <span className="pdf-annots-badge">{state}</span>}
                      </span>
                      <span className="pdf-annots-meta small muted">
                        {e.author}{e.date && <> &middot; <time dateTime={e.date.toISOString()}>{dateText(e.date)}</time></>}
                      </span>
                      {e.marked && <span className="pdf-annots-marked">{`"${clip(e.marked, 160)}"`}</span>}
                      {e.text && <span className="pdf-annots-text">{clip(e.text, 240)}</span>}
                    </button>
                    {onCopyLink && !e.pending && !e.deleted && (
                      <button type="button" className="pdf-annots-copy" tabIndex={-1} aria-label={`Copy link to ${e.kind} on page ${g.pageIndex + 1}`} title="Copy a link to this annotation (Ctrl+C on the row)"
                        onClick={() => onCopyLink(e)}>
                        <Link2 size="0.9em" aria-hidden />
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
