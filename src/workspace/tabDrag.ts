// Dragging a tab with the pointer (DOCOS-1G Stage D). Pointer events, not HTML5 drag and drop: Tauri's file-drop handling swallows
// `dragover` and `drop` in WebView2. The tab takes pointer capture, so `pointermove` and `pointerup` keep coming when the cursor
// leaves the window; their coordinates are trusted only inside this window. At the end Rust says where the cursor really is
// (`window_hit`):
//   over this window       reorder in the strip, or move to another pane
//   over another window    send the tab there with the drop point (it picks the pane under it)
//   over no window         open a new window at the cursor, or, for the last tab of a pop-out, move the pop-out there
import type { PointerEvent as ReactPointerEvent } from "react";
import { create } from "zustand";
import { isMoving, sendTabs, withTwins } from "../lib/transfer";
import { isPopout, windowHit, windowLabel, windowMove, type Hit, type Point } from "../lib/windows";
import { toast } from "../ui/toast";
import { spotAt, type DropSpot } from "./dropSpot";
import { tabLabel, useWorkspace, type Tab } from "./store";

/** How far the pointer moves (CSS pixels) before a press on a tab is a drag and not a click. */
export const DRAG_PX = 6;

/** The drag on screen: the tab's name following the pointer and the slot it would land in (null when it would go nowhere here). */
export interface Drag { id: string; label: string; x: number; y: number; spot: DropSpot | null }
export const useTabDrag = create<{ drag: Drag | null }>()(() => ({ drag: null }));

// The click that ends a drag lands on the tab and must not pick it.
let swallow = false;
export const dragClickSwallowed = () => swallow;
const swallowClick = () => { swallow = true; window.setTimeout(() => { swallow = false; }, 0); };

/** The drag in progress: the tab it holds and how to end it without a drop. */
let active: { tab: string; end: () => void } | null = null;

/** End the drag of `tabId` if there is one (its tab left the page mid-drag): nothing is dropped. */
export function cancelTabDrag(tabId: string): void {
  if (active?.tab === tabId) active.end();
}

/** Start tracking a press on `tab` (in pane `paneId`). Nothing happens, and nothing is shown, until the pointer moves `DRAG_PX`. */
export function startTabDrag(e: ReactPointerEvent<HTMLElement>, tab: Tab, paneId: string): void {
  if (e.button !== 0 || active || isMoving(tab.id) || (e.target as Element).closest(".tab-close")) return;
  // The capture goes to the tab itself, not the pill around it: the click that follows a press is sent to the element that holds
  // the pointer, and the tab is what listens for it.
  const el = (e.target as Element).closest<HTMLElement>(".tab-main") ?? e.currentTarget;
  const id = e.pointerId, x0 = e.clientX, y0 = e.clientY;
  let moving = false, cancelled = false, done = false;
  try { el.setPointerCapture?.(id); } catch { /* the pointer is already gone */ }
  const clear = () => { document.body.classList.remove("tab-dragging"); useTabDrag.setState({ drag: null }); };
  // Ends the drag once, whoever asks first (a release, a cancel, a lost capture, the tab leaving the page).
  const finish = () => {
    if (done) return;
    done = true;
    active = null;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", cancel);
    window.removeEventListener("keydown", key, true);
    document.removeEventListener("lostpointercapture", cancel);
    try { if (el.hasPointerCapture?.(id)) el.releasePointerCapture(id); } catch { /* released already */ }
    clear();
  };
  const cancel = (ev: PointerEvent) => { if (ev.pointerId === id) finish(); };
  const move = (ev: PointerEvent) => {
    if (ev.pointerId !== id || cancelled) return;
    if (!moving && Math.hypot(ev.clientX - x0, ev.clientY - y0) < DRAG_PX) return;
    if (!moving) document.body.classList.add("tab-dragging");
    moving = true;
    useTabDrag.setState({ drag: { id: tab.id, label: tabLabel(tab), x: ev.clientX, y: ev.clientY, spot: spotAt(ev.clientX, ev.clientY, paneId) } });
  };
  const up = (ev: PointerEvent) => {
    if (ev.pointerId !== id) return;
    finish();
    if (!moving) return; // a click
    swallowClick();
    if (!cancelled) void dropTab(tab, paneId, ev.clientX, ev.clientY);
  };
  // Escape cancels at once; the button is still down, so the drag ends at its pointerup, which drops nothing.
  const key = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape" || cancelled) return;
    ev.preventDefault();
    ev.stopPropagation();
    cancelled = true;
    clear();
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", cancel); // the system took the pointer
  window.addEventListener("keydown", key, true);
  // At the document: the event goes there when the tab that held the capture has left the page.
  document.addEventListener("lostpointercapture", cancel);
  active = { tab: tab.id, end: finish };
}

/** The pointer was let go at (`x`, `y`) in this window, after a drag of `tab` out of pane `paneId`. */
async function dropTab(tab: Tab, startPane: string, x: number, y: number) {
  // The tab held the keyboard focus (a press on it gives it), and a move rebuilds it in its new place.
  const focused = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>("[data-tab-id]")?.dataset.tabId === tab.id;
  let hit: Hit | null = null;
  try { hit = await windowHit(); } catch { /* no cursor from the system */ }
  // Time passed: the tab may have closed, moved or begun moving to another window (the menu), and its pane may be another.
  const ws = useWorkspace.getState();
  const paneId = ws.panes.find((p) => p.tabs.some((t) => t.id === tab.id))?.id ?? startPane;
  const all = ws.panes.flatMap((p) => p.tabs);
  if (!all.some((t) => t.id === tab.id) || withTwins(all, [tab.id]).some((t) => isMoving(t.id))) return;
  const inView = x >= 0 && y >= 0 && x < window.innerWidth && y < window.innerHeight;
  // Without an answer the pointer's own report is trusted inside this window and nothing happens outside it.
  if (hit ? hit.window?.label === windowLabel() : inView) {
    const spot = spotAt(x, y, paneId);
    if (spot) {
      ws.moveTabTo(tab.id, spot.paneId, spot.index ?? Number.MAX_SAFE_INTEGER);
      if (focused) requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-tab-id="${tab.id}"] .tab-main`)?.focus());
    }
  } else if (hit?.window) {
    await sendTabs([tab.id], hit.window.label, { at: { x: hit.window.x, y: hit.window.y } });
  } else if (hit) {
    await dropOutside(tab, hit.screen);
  }
}

/** The tab was let go over no window of the app: a new window opens at the cursor, or, when it is the whole of a pop-out, that
 *  pop-out moves there (as a browser does). */
async function dropOutside(tab: Tab, at: Point) {
  const all = useWorkspace.getState().panes.flatMap((p) => p.tabs);
  if (isPopout() && withTwins(all, [tab.id]).length === all.length) {
    try { await windowMove(windowLabel(), at); } catch (e) { toast(e instanceof Error ? e.message : String(e), "error"); }
    return;
  }
  await sendTabs([tab.id], "new", { at });
}
