// The preview of a `[[link]]` (OBS-1 Stage A): after a short hover a card shows the page the link names, drawn as Reading
// draws it, cut to the heading or block the link names. The card is built on `HoverPreview.tsx` (its delay, placement and
// card look; a memory note shows as its own card) and `PageView` (Reading's renderer). It is never focused, and Escape
// closes it. The link is resolved by the one resolver, `resolveLink`.
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { readDoc } from "../../documents/io";
import type { FileRef } from "../../documents/keys";
import { keyOf, useDocuments } from "../../documents/store";
import { isMarkdown, pageTitle, treeQuery } from "../../lib/notebooks";
import { assetBase } from "../../lib/opens";
import { block, section } from "../editor/rich/parse";
import { loadEnv } from "../links/env";
import { pagePart, resolveLink } from "../links/resolve";
import { parsePdfPlace } from "../pdf/pdfAnchor";
import { PageView, type Follow, type Pictures } from "../notes/PageView";
import { cardAt, HOVER_DELAY, PreviewCard } from "./HoverPreview";

/** Text past this many characters is not drawn: a preview is a glance, not the page. */
const PREVIEW_CHARS = 20_000;
/** How long a card stays after the pointer leaves the link, so the pointer can cross into the card. */
const GRACE = 200;

/** What a link target names inside its page: a heading, or a block id (`#^id`). */
export function fragmentOf(target: string): { heading?: string; blockId?: string } {
  const bar = target.split("|")[0];
  const at = bar.indexOf("#");
  if (at < 0) return {};
  const rest = bar.slice(at + 1).trim();
  if (!rest || parsePdfPlace(rest)) return {};
  return rest.startsWith("^") ? { blockId: rest.slice(1) } : { heading: rest };
}

type Shown =
  | { kind: "loading" }
  | { kind: "page"; ref: FileRef; title: string; text: string; note?: string; pictures: Pictures }
  | { kind: "other"; ref: FileRef; title: string }
  | { kind: "note"; ref: string }
  | { kind: "message"; text: string }
  | { kind: "several"; labels: string[] };

/** The text of a page for the card: what is open in a tab (unsaved edits included), else the file. */
async function textOf(ref: FileRef): Promise<string> {
  const open = useDocuments.getState().docs[keyOf(ref)];
  if (open && open.status !== "loading" && open.status !== "error") return open.text;
  return (await readDoc(ref)).text;
}

/** Cut `text` to what the link names; `note` says when the page has no such heading or block, and the page is shown whole. */
export function cut(text: string, target: string): { text: string; note?: string } {
  const { heading, blockId } = fragmentOf(target);
  let shown = text;
  let note: string | undefined;
  if (blockId !== undefined) {
    const found = block(text, blockId);
    if (found === null) note = `No block ^${blockId} here; showing the start of the page.`; else shown = found;
  } else if (heading !== undefined) {
    const found = section(text, heading);
    if (found === null) note = `No heading ${heading} here; showing the start of the page.`; else shown = found;
  }
  return { text: shown.length > PREVIEW_CHARS ? `${shown.slice(0, PREVIEW_CHARS)}\n\n…` : shown, note };
}

function Card({ target, from, own, at, follow, onEnter, onLeave }: {
  target: string; from: FileRef; own: string[]; at: { x: number; y: number }; follow: Follow; onEnter: () => void; onLeave: () => void;
}) {
  const client = useQueryClient();
  const [shown, setShown] = useState<Shown>({ kind: "loading" });
  // The page and its file list change identity as the page re-renders; the card follows the target only.
  const where = useRef({ from, own });
  where.current = { from, own };
  useEffect(() => {
    let live = true;
    const set = (next: Shown) => { if (live) setShown(next); };
    (async () => {
      const env = await loadEnv(client);
      const hit = resolveLink(target, where.current.from, env, where.current.own);
      const name = pagePart(target) || target;
      if ("missing" in hit) return set({ kind: "message", text: `No page named ${name}` });
      if ("absent" in hit) return set({ kind: "message", text: hit.absent });
      if ("note" in hit) return set({ kind: "note", ref: hit.note.ref });
      if ("ambiguous" in hit) return set({ kind: "several", labels: hit.ambiguous.map((c) => c.label) });
      const title = pageTitle(hit.ref.path);
      if (!isMarkdown(hit.ref.path)) return set({ kind: "other", ref: hit.ref, title });
      const [text, base, tree] = await Promise.all([
        textOf(hit.ref),
        assetBase(hit.ref.notebook, hit.ref.path).catch(() => undefined),
        client.fetchQuery({ ...treeQuery(hit.ref.notebook), staleTime: 5_000 }).catch(() => null),
      ]);
      const files = tree?.entries.filter((e) => e.kind !== "dir").map((e) => e.path);
      const slice = cut(text, target);
      const folder = hit.ref.path.includes("/") ? hit.ref.path.slice(0, hit.ref.path.lastIndexOf("/")) : "";
      set({ kind: "page", ref: hit.ref, title, ...slice, pictures: { base, folder, files, notebook: hit.ref.notebook } });
    })().catch((e) => set({ kind: "message", text: `Could not read the page: ${e instanceof Error ? e.message : String(e)}` }));
    return () => { live = false; };
  }, [client, target]);

  if (shown.kind === "note") return <PreviewCard refId={shown.ref} x={at.x} y={at.y} />;
  return createPortal(
    <div className="hover-card page-preview" role="tooltip" aria-label="Page preview" style={{ left: at.x, top: at.y }} onMouseEnter={onEnter} onMouseLeave={onLeave}>
      {shown.kind === "loading" && <p className="muted">Loading…</p>}
      {shown.kind === "message" && <p className="muted">{shown.text}</p>}
      {shown.kind === "several" && <><p className="muted">Several pages have this name:</p><ul className="plain-list">{shown.labels.map((l) => <li key={l}>{l}</li>)}</ul></>}
      {shown.kind === "other" && <><strong className="hover-title">{shown.title}</strong><p className="muted small">{shown.ref.path}: no preview for this kind of file.</p></>}
      {shown.kind === "page" && (
        <>
          <strong className="hover-title">{shown.title}</strong>
          {shown.note && <p className="muted small">{shown.note}</p>}
          <div className="page-preview-body">
            <PageView text={shown.text} tabId={`preview-${keyOf(shown.ref)}`} nested pictures={shown.pictures}
              onLink={(t, split) => follow(t, split, shown.ref.path, shown.ref.notebook)} />
          </div>
        </>
      )}
    </div>,
    document.body,
  );
}

/** The hover preview of `[[links]]` for the page `from`. `request(target, rect)` asks for a preview of a link (it shows after the
 *  hover delay), and `request(target, null)` withdraws the ask, which closes the card after a moment. `node` is the card, to be
 *  rendered anywhere. `own` is the page's own notebook's file list, as the resolver takes it. */
export function useLinkPreview(from: FileRef, own: string[], follow: Follow): { request: (target: string, rect: DOMRect | null) => void; node: ReactNode } {
  const [open, setOpen] = useState<{ target: string; at: { x: number; y: number } } | null>(null);
  const current = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = () => { if (timer.current) clearTimeout(timer.current); timer.current = null; };
  const close = useCallback(() => { clear(); current.current = null; setOpen(null); }, []);
  const later = useCallback((ms: number, run: () => void) => { clear(); timer.current = setTimeout(run, ms); }, []);
  useEffect(() => clear, []);
  // Escape closes the card, and a press anywhere outside it. Neither takes the focus or the key from the page.
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    const press = (e: MouseEvent) => { if (!(e.target as HTMLElement).closest?.(".page-preview")) close(); };
    window.addEventListener("keydown", key, true);
    window.addEventListener("mousedown", press, true);
    return () => { window.removeEventListener("keydown", key, true); window.removeEventListener("mousedown", press, true); };
  }, [open, close]);
  const request = useCallback((target: string, rect: DOMRect | null) => {
    if (!rect) {
      // The pointer left: a card that is up closes after the grace, one still waiting to show is dropped.
      if (current.current === target && open) later(GRACE, close); else if (current.current === target) close();
      return;
    }
    if (current.current === target && open) { clear(); return; }
    current.current = target;
    later(HOVER_DELAY, () => setOpen({ target, at: cardAt(rect, 320, 460) }));
  }, [open, later, close]);
  const node = open ? (
    <Card key={`${open.target}`} target={open.target} from={from} own={own} at={open.at} follow={(t, s, at, nb) => { close(); follow(t, s, at, nb); }}
      onEnter={clear} onLeave={() => later(GRACE, close)} />
  ) : null;
  return { request, node };
}
