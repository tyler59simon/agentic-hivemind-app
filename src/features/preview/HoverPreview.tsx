import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { read } from "../../lib/lm";
import { sections } from "../../lib/note";
import { typeClass } from "../../lib/noteTypes";
import type { UnifiedPageNode } from "../graph/graphData";

/** How long a pointer rests on a name before its card shows. */
export const HOVER_DELAY = 400;
const DELAY = HOVER_DELAY;

/** Where a card of about `height` px goes beside the element at `r`: below it, or above when there is no room, kept on screen. */
export function cardAt(r: { left: number; top: number; bottom: number }, height = 260, width = 380): { x: number; y: number } {
  const x = Math.min(r.left, window.innerWidth - width);
  const y = r.bottom + height > window.innerHeight ? Math.max(8, r.top - height) : r.bottom + 6;
  return { x: Math.max(8, x), y };
}

/** Compact preview card for a folder notebook page hovered on the graph. */
export function PagePreviewCard({ node, x, y }: { node: UnifiedPageNode; x: number; y: number }) {
  return createPortal(
    <div className="hover-card" style={{ left: x, top: y }}>
      <strong className="hover-title">{node.title}</strong>
      <div className="result-meta">
        <span className="badge">{node.pageKind}</span>
        <span className="muted small">{node.notebookTitle}</span>
      </div>
      <p className="muted small">{node.file.path}</p>
      {!!node.tags.length && <div className="tags">{node.tags.map((t) => <span key={t} className="tag">#{t}</span>)}</div>}
    </div>,
    document.body,
  );
}

/** The preview card itself, at a screen position (used by HoverPreview and the graph). */
export function PreviewCard({ refId, x, y }: { refId: string; x: number; y: number }) {
  const note = useQuery({ queryKey: ["preview", refId], queryFn: () => read(refId, { maxChars: 2000 }), staleTime: 60_000 });
  const n = note.data;
  return createPortal(
    <div className="hover-card" style={{ left: x, top: y }}>
      {note.isLoading && <p className="muted">Loading…</p>}
      {note.error && <p className="error">{String(note.error)}</p>}
      {n && (
        <>
          <strong className="hover-title">{n.title}</strong>
          <div className="result-meta">
            <span className={`badge ${typeClass(n.type)}`}>{n.type}</span>
            {n.status !== "active" && <span className={`badge status-${n.status}`}>{n.status}</span>}
            <span className="muted small">{n.domain}</span>
          </div>
          <div className="markdown small"><Markdown remarkPlugins={[remarkGfm]}>{sections(n.body).summary ?? ""}</Markdown></div>
          {!!n.tags.length && <div className="tags">{n.tags.map((t) => <span key={t} className="tag">{t}</span>)}</div>}
        </>
      )}
    </div>,
    document.body,
  );
}

/** Wrap anything that names a note; after a short hover, a card shows its type, tags and summary. */
export function HoverPreview({ refId, children }: { refId: string | null | undefined; children: ReactNode }) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const span = useRef<HTMLSpanElement>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  if (!refId) return <>{children}</>;
  const show = () => {
    timer.current = setTimeout(() => {
      const r = span.current?.getBoundingClientRect();
      if (!r) return;
      setAt(cardAt(r));
    }, DELAY);
  };
  const hide = () => { if (timer.current) clearTimeout(timer.current); setAt(null); };
  return (
    <span ref={span} className="hover-anchor" onMouseEnter={show} onMouseLeave={hide} onMouseDown={hide}>
      {children}
      {at && <PreviewCard refId={refId} x={at.x} y={at.y} />}
    </span>
  );
}
