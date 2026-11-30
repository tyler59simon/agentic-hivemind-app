// Where a dragged tab would land, read from the page (DOCOS-1G Stage D). The workspace marks each pane `data-ws-pane`, its tab strip
// `data-ws-strip` and each tab pill `data-tab-id`, so a point in the window says which pane it is over and between which tabs.

/** A pane and a slot among its tabs; `index` null is the pane's body (the tab goes last). */
export interface DropSpot { paneId: string; index: number | null }

/** The pane under a point (CSS pixels from the top-left of the window), or undefined over none. */
export function paneAtPoint(x: number, y: number): string | undefined {
  return document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-ws-pane]")?.dataset.wsPane;
}

/** Where a tab dragged from pane `from` lands when let go at (`x`, `y`): a slot in a tab strip (before the first tab whose middle
 *  is right of the point, else last), or the body of a pane other than `from`. Null over nothing a tab can go to. */
export function spotAt(x: number, y: number, from: string): DropSpot | null {
  const el = document.elementFromPoint(x, y);
  const pane = el?.closest<HTMLElement>("[data-ws-pane]");
  const paneId = pane?.dataset.wsPane;
  if (!el || !pane || !paneId) return null;
  if (el.closest("[data-ws-strip]")) {
    const pills = [...pane.querySelectorAll<HTMLElement>("[data-tab-id]")];
    const before = pills.findIndex((p) => { const r = p.getBoundingClientRect(); return x < r.left + r.width / 2; });
    return { paneId, index: before < 0 ? pills.length : before };
  }
  return paneId === from ? null : { paneId, index: null };
}
