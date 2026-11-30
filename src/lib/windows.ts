// Pop-out windows (DOCOS-1G): which window this is, which documents the other windows hold, and how windows ask each other
// things. Every window is its own webview over the same bundle, so a window knows the others only through Rust (src-tauri/src/windows.rs).
//
// Events: Rust's `emit_to(label)` reaches a JS `listen()` that has the default target in every window (a listener with no
// target matches any emit), so a listener meant for one window passes a `WebviewWindow` target through `listenHere`. A
// listener that only the main window needs is not mounted in a pop-out at all.
import { invoke } from "@tauri-apps/api/core";
import { emitTo, listen, type EventCallback, type UnlistenFn } from "@tauri-apps/api/event";
import { create } from "zustand";
import { docKey, movedPath } from "../documents/keys";
import type { ConnectInfo } from "./lm";
import { fileName } from "./notebooks";
import type { Tab } from "../workspace/store";

export const MAIN_WINDOW = "main";

/** The label of this window: `main`, or `doc-N` for a pop-out. Read from the URL hash on every call (`#window=doc-N`). */
export function windowLabel(): string {
  const hit = /^#window=(doc-\d+)$/.exec(typeof window === "undefined" ? "" : window.location.hash);
  return hit ? hit[1] : MAIN_WINDOW;
}

/** Whether this window is a pop-out. */
export const isPopout = (): boolean => windowLabel() !== MAIN_WINDOW;

/** Listen for an event addressed to this window (`emit_to` its label) or to every window (`emit`), not one addressed to
 *  another window. */
export const listenHere = <T>(event: string, handler: EventCallback<T>): Promise<UnlistenFn> =>
  listen<T>(event, handler, { target: { kind: "WebviewWindow", label: windowLabel() } });

/** Listen from an effect: stops when the effect is cleaned up, also when that happens before the listener is set up. */
export function listenHereUntil<T>(event: string, handler: EventCallback<T>): () => void {
  let stopped = false;
  let stop: UnlistenFn | undefined;
  listenHere<T>(event, handler).then((un) => { if (stopped) un(); else stop = un; }).catch(() => undefined);
  return () => { stopped = true; stop?.(); };
}

export interface WindowInfo { label: string; title: string; main: boolean; focused: boolean }
/** The connection the main window made, which a pop-out uses instead of making its own. */
export interface Linked { version: ConnectInfo["version"]; root: string; generation: number }
export interface Boot { label: string; linked: Linked | null; pending: string[] }
export interface Point { x: number; y: number }
/** Where the cursor is, from the OS (`window_hit`): on the screen, and in the app window under it with the position from the top-left of
 *  that window's page, all in physical pixels. `window` is null over no app window. */
export interface Hit { screen: Point; window: (Point & { label: string }) | null }

export const windowOpen = (at?: Point) => invoke<string>("window_open", { at: at ?? null });
export const windowMove = (label: string, at: Point) => invoke<void>("window_move", { label, at });
export const windowHit = () => invoke<Hit>("window_hit");
export const windowsList = () => invoke<WindowInfo[]>("windows_list");
export const windowFocus = (label: string) => invoke<void>("window_focus", { label });
export const windowBoot = () => invoke<Boot>("window_boot");
export const windowDocsSet = (keys: string[]) => invoke<void>("window_docs_set", { keys });
export const windowDocsAll = () => invoke<Record<string, string[]>>("window_docs_all");

/** The document keys a tab holds in its window: the page or note it shows, and both files of a comparison. A new note or
 *  file and a search hold none (nothing else can open them). */
export function docKeysOfTab(tab: Pick<Tab, "kind" | "ref" | "file" | "compare">): string[] {
  if (tab.kind === "compare" && tab.compare) return [docKey({ kind: "file", file: tab.compare.left }), docKey({ kind: "file", file: tab.compare.right })];
  if ((tab.kind === "file" && tab.file) || (tab.kind === "note" && tab.ref)) return [docKey(tab)];
  return [];
}

// What the other windows hold, by window label. This window's own keys are not in it.
interface Others { docs: Record<string, string[]>; set: (label: string, keys: string[]) => void; replace: (docs: Record<string, string[]>) => void }
export const useOtherWindows = create<Others>()((set) => ({
  docs: {},
  set: (label, keys) => set((s) => {
    if (label === windowLabel()) return s;
    const docs = { ...s.docs };
    if (keys.length) docs[label] = keys; else delete docs[label];
    return { docs };
  }),
  replace: (docs) => set({ docs: Object.fromEntries(Object.entries(docs).filter(([label, keys]) => label !== windowLabel() && keys.length)) }),
}));

/** The window that holds the document `key`, or null when no other window does (this window's own documents are not asked). */
export function ownerOf(key: string): string | null {
  for (const [label, keys] of Object.entries(useOtherWindows.getState().docs)) if (keys.includes(key)) return label;
  return null;
}

/** A page of `notebook` at `path`, or under it when it is a folder, that another window holds open. */
export function ownerUnder(notebook: string, path: string): { label: string; path: string } | null {
  const prefix = `file:${notebook}:`;
  for (const [label, keys] of Object.entries(useOtherWindows.getState().docs)) {
    for (const key of keys) {
      if (key.startsWith(prefix) && movedPath(key.slice(prefix.length), path, path) !== null) return { label, path: key.slice(prefix.length) };
    }
  }
  return null;
}

/** Refuse (by throwing a message that names the window) an action on `paths` of `notebook` while another window holds one of
 *  them or a page under it: that window's copy would be left pointing at a file that moved or is gone. `action` finishes
 *  "Close it there before you ...". */
export async function refuseWhenOpenElsewhere(notebook: string, paths: string[], action: string): Promise<void> {
  for (const path of paths) {
    const hit = ownerUnder(notebook, path);
    if (!hit) continue;
    const window = ((await windowsList().catch(() => [])) ?? []).find((w) => w.label === hit.label);
    throw new Error(`${fileName(hit.path)} is open in ${windowName(window ?? { label: hit.label, title: "" })}. Close it there before you ${action}.`);
  }
}

/** The first window that holds a document of `tab`, with the key. */
export function ownerOfTab(tab: Pick<Tab, "kind" | "ref" | "file" | "compare">): { label: string; key: string } | null {
  for (const key of docKeysOfTab(tab)) {
    const label = ownerOf(key);
    if (label) return { label, key };
  }
  return null;
}

/** Keep `useOtherWindows` current: read what the windows hold now, then follow `window-docs`. Returns the stop function. */
export function startWindowMirror(): () => void {
  let stopped = false;
  let stop: UnlistenFn | undefined;
  // The listener first, so a change between the listing and the listener is not missed; a change newer than the listing
  // wins because the listing is applied only to labels the events have not named.
  const heard = new Set<string>();
  listen<{ label: string; keys: string[] }>("window-docs", (e) => { heard.add(e.payload.label); useOtherWindows.getState().set(e.payload.label, e.payload.keys); })
    .then((un) => { if (stopped) un(); else stop = un; }).catch(() => undefined);
  windowDocsAll().then((all) => {
    if (stopped || !all) return;
    useOtherWindows.getState().replace({ ...all, ...Object.fromEntries([...heard].map((l) => [l, useOtherWindows.getState().docs[l] ?? []])) });
  }).catch(() => undefined);
  return () => { stopped = true; stop?.(); useOtherWindows.setState({ docs: {} }); };
}

/** Why a question to the other windows got no answer from one: it did not reply within the time. */
export interface WindowAnswer<R> { label: string; title: string; answered: boolean; reply: R | null }

let requests = 0;
const requestId = () => `${windowLabel()}-${Date.now().toString(36)}-${(requests++).toString(36)}`;

/** Ask every other window `event` with `payload` and collect the replies of the ones that answer within `ms` (windows answer with
 *  `answerWindows`). A window that is slow or gone is in the result with `answered: false`, so the caller can name it. Windows
 *  named in `except` are not asked. */
export async function askWindows<R, P = unknown>(event: string, payload?: P, ms = 2000, except: string[] = []): Promise<WindowAnswer<R>[]> {
  const me = windowLabel();
  const others = ((await windowsList().catch(() => [])) ?? []).filter((w) => w.label !== me && !except.includes(w.label));
  if (!others.length) return [];
  const request = requestId();
  const replies = new Map<string, R>();
  let wake = () => {};
  const everyone = new Promise<void>((resolve) => { wake = resolve; });
  const stop = await listenHere<{ request: string; from: string; reply: R }>("window-reply", (e) => {
    if (e.payload.request !== request) return;
    replies.set(e.payload.from, e.payload.reply);
    if (others.every((w) => replies.has(w.label))) wake();
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.all(others.map((w) => emitTo(w.label, event, { request, from: me, payload }).catch(() => undefined)));
    await Promise.race([everyone, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]);
  } finally {
    clearTimeout(timer);
    stop();
  }
  return others.map((w) => ({ label: w.label, title: w.title, answered: replies.has(w.label), reply: replies.has(w.label) ? replies.get(w.label)! : null }));
}

/** Answer `askWindows(event)` from this window. Returns the stop function. */
export function answerWindows<R, P = unknown>(event: string, answer: (payload: P) => R | Promise<R>): () => void {
  return listenHereUntil<{ request: string; from: string; payload: P }>(event, async (e) => {
    const { request, from, payload } = e.payload;
    let reply: R;
    try { reply = await answer(payload); } catch { return; }
    await emitTo(from, "window-reply", { request, from: windowLabel(), reply }).catch(() => undefined);
  });
}

/** Name a window for the user: its title, or its label when it has none. */
export const windowName = (w: { label: string; title: string }): string => w.title.trim() || w.label;
