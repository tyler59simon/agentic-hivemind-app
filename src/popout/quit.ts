// What the main window asks the pop-outs before it quits or closes (DOCOS-1G): whether they hold edits that would be lost,
// to write their drafts, and which tabs to reopen next time. A pop-out answers in `PopoutApp`.
import { answerWindows, askWindows, windowName, type WindowAnswer } from "../lib/windows";
import { unsavedBinaryFiles, unsavedUntitled, useWorkspace, type Tab } from "../workspace/store";
import { flushWindowDrafts } from "../documents/flush";
import { whenNothingMoves } from "../lib/transfer";

/** What a pop-out says to `window-quit-probe`. */
export interface Probe { untitled: boolean; binary: boolean; dirty: boolean; tabs: Tab[] }

/** A tab that comes back after a restart: the kinds the workspace saves (see `partialize` in workspace/store.ts). */
export const reopenable = (t: Tab) => t.kind === "note" || t.kind === "file";

/** The probe this window gives: its own state, once the moves under way here have settled. A tab folding into the main window
 *  is in this window's workspace until the main window has it, so an answer given mid-move could miss it on both sides. */
export async function probeSelf(): Promise<Probe> {
  await whenNothingMoves();
  const ws = useWorkspace.getState();
  return {
    untitled: unsavedUntitled(ws), binary: unsavedBinaryFiles(ws), dirty: Object.values(ws.dirty).some(Boolean),
    tabs: ws.panes.flatMap((p) => p.tabs).filter(reopenable),
  };
}

/** Start answering the main window's questions from this pop-out. Returns the stop function. */
export function answerProbes(): () => void {
  const stops = [
    answerWindows<Probe>("window-quit-probe", probeSelf),
    answerWindows<string[]>("window-flush", flushWindowDrafts),
  ];
  return () => stops.forEach((stop) => stop());
}

/** What the pop-outs hold, for the quit and close dialogs. */
export interface Popouts { untitled: boolean; binary: boolean; dirty: boolean; windows: number; silent: string[] }

// The windows the last probe got no answer from. The user was told, so the questions that follow do not wait for them again.
let silentLabels: string[] = [];

/** Ask every pop-out whether it holds edits that would be lost. A window that does not answer is named in `silent`. */
export async function probePopouts(): Promise<Popouts> {
  const answers = await askWindows<Probe>("window-quit-probe", undefined, 2000);
  silentLabels = answers.filter((a) => !a.answered).map((a) => a.label);
  const heard = answers.filter((a) => a.answered && a.reply).map((a) => a.reply!);
  return {
    untitled: heard.some((p) => p.untitled), binary: heard.some((p) => p.binary), dirty: heard.some((p) => p.dirty),
    windows: answers.length, silent: answers.filter((a) => !a.answered).map((a) => windowName(a)),
  };
}

/** Make every pop-out write its drafts now. Returns what could not be kept, with the window's name, and names a window that
 *  did not answer: its drafts are not known to be written. */
export async function flushPopouts(): Promise<string[]> {
  const answers: WindowAnswer<string[]>[] = await askWindows<string[]>("window-flush", undefined, 5000, silentLabels);
  return answers.flatMap((a) => (a.answered ? (a.reply ?? []).map((line) => `${line} (in ${windowName(a)})`) : [`${windowName(a)} did not answer, so its unsaved edits may not be kept as drafts`]));
}

/** The tabs the pop-outs would reopen (pages and notes), in window order. A window that does not answer adds none. `except` names
 *  windows not to ask: the quit path passes the ones that were silent, so a save asks every pop-out there is. */
export async function popoutTabs(except: string[] = []): Promise<Tab[]> {
  const answers = await askWindows<Probe>("window-quit-probe", undefined, 1500, except);
  return answers.flatMap((a) => a.reply?.tabs ?? []);
}

/** `panes` with `tabs` added to the focused pane (else the first), behind the tabs already there. A tab whose id is in `panes` is
 *  skipped. Same array when nothing is added. */
export function foldTabs<P extends { id: string; tabs: Tab[] }>(panes: P[], focused: string, tabs: Tab[]): P[] {
  const have = new Set(panes.flatMap((p) => p.tabs.map((t) => t.id)));
  const fresh = tabs.filter((t) => !have.has(t.id));
  const into = panes.find((p) => p.id === focused) ?? panes[0];
  return fresh.length ? panes.map((p) => (p.id === into.id ? { ...p, tabs: [...p.tabs, ...fresh] } : p)) : panes;
}

/** Add the pages and notes the pop-outs show to this window's saved layout, behind the tabs already there, so they open again
 *  next time (a pop-out's own layout is not restored). Called as the app quits. */
export async function appendPopoutTabs(): Promise<void> {
  const tabs = await popoutTabs(silentLabels);
  if (!tabs.length) return;
  useWorkspace.setState((s) => {
    const panes = foldTabs(s.panes, s.focused, tabs);
    return panes === s.panes ? s : { panes };
  });
}

/** The words that name the windows that did not answer, for a dialog. */
export const silentNote = (silent: string[]): string =>
  silent.length ? `Hivemind could not reach ${silent.join(", ")} to check for unsaved edits there.` : "";
