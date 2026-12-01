// CSS snippets (DOCOS-1H D): .css files in the app data `snippets` folder, switched on in Settings > Appearance. Each enabled
// file becomes one `<style data-snippet="name">` at the end of <head>, so it wins over the app's own styles. The CSP allows
// inline styles but not a <link> to the folder. Which files are on is the `css_snippets` appearance setting, so every window
// (the main window and pop-outs) follows it. There is no file watcher: Reload (Settings) and a window gaining focus read the
// files again. Styles that load later (KaTeX, Excalidraw) are added after the snippets, so an observer on <head> moves the
// snippets back to the end.
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { useSyncExternalStore } from "react";
import { toast } from "../ui/toast";
import { followAppearance } from "./appearance";
import { inTauri } from "./native";

export interface Snippet { name: string; size: number; modified: number }

const RELOAD = "snippets-reload";

let enabled: string[] = [];
const listeners = new Set<() => void>();
// Names whose read failed and was already reported, so a file that stays broken is reported once.
const reported = new Set<string>();
let latest = 0;

const styles = (): HTMLStyleElement[] => [...document.head.querySelectorAll<HTMLStyleElement>("style[data-snippet]")];

/** Show exactly the enabled snippets: one style element per file, in name order, at the end of <head>. A file that cannot
 *  be read is skipped (and its old style removed); the first failure of each file is reported with a toast. */
export async function applySnippets(names: string[]): Promise<void> {
  const mine = ++latest;
  const wanted = [...new Set(names)].sort((a, b) => a.localeCompare(b));
  const read = await Promise.all(wanted.map(async (name) => {
    try {
      return { name, text: await invoke<string>("snippet_read", { name }), error: null };
    } catch (e) {
      return { name, text: "", error: String(e) };
    }
  }));
  if (mine !== latest) return;   // a newer change started while this one was reading; it reports
  const loaded: { name: string; text: string }[] = [];
  for (const r of read) {
    if (r.error === null) { reported.delete(r.name); loaded.push(r); }
    else if (!reported.has(r.name)) { reported.add(r.name); toast(`Could not load the snippet ${r.name}: ${r.error}`, "error"); }
  }
  for (const el of styles()) if (!loaded.some((r) => r.name === el.dataset.snippet)) el.remove();
  for (const { name, text } of loaded) {
    const el = styles().find((s) => s.dataset.snippet === name) ?? document.createElement("style");
    el.dataset.snippet = name;
    if (el.textContent !== text) el.textContent = text;
    document.head.append(el);   // appending moves an element already there, so order and last place hold
  }
  for (const name of [...reported]) if (!wanted.includes(name)) reported.delete(name);
  if (loaded.length) keepLast();
}

let observer: MutationObserver | null = null;
/** Move the snippets back to the end of <head> when an app style or stylesheet link is added after them. Moving a snippet adds
 *  a snippet node, which is ignored here, so this does not loop. */
function keepLast(): void {
  if (observer || typeof MutationObserver === "undefined") return;
  const foreign = (n: Node) => n instanceof Element && !n.hasAttribute("data-snippet") && (n.tagName === "STYLE" || (n.tagName === "LINK" && /stylesheet/i.test(n.getAttribute("rel") ?? "")));
  observer = new MutationObserver((records) => {
    if (records.some((r) => [...r.addedNodes].some(foreign))) for (const el of styles()) document.head.append(el);
  });
  observer.observe(document.head, { childList: true });
}

const show = (names: string[]) => {
  enabled = names;
  listeners.forEach((l) => l());
  void applySnippets(names);
};

/** The enabled snippet file names in this window. */
export const useEnabledSnippets = (): string[] => useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l); }; }, () => enabled);

/** Switch one snippet on or off. Rust changes that one name in the settings file and tells every window, this one too, so the
 *  list shown here is what the file holds, and two quick changes do not undo each other. */
export function setSnippetEnabled(name: string, on: boolean): void {
  invoke("snippet_set_enabled", { name, on }).catch((e) => toast(`Could not change the snippet ${name}: ${String(e)}`, "error"));
}

/** Switch every snippet off, in every window: the way out of one that hides the app (the palette command; the tray has one too). */
export function turnOffSnippets(): void {
  invoke("snippets_turn_off").catch((e) => toast(`Could not turn off the CSS snippets: ${String(e)}`, "error"));
}

/** Read the enabled files again in every window. */
export function reloadSnippets(): void {
  if (inTauri()) emit(RELOAD).catch(() => void applySnippets(enabled));
  else void applySnippets(enabled);
}

/** The files in the snippets folder, which is made when it is missing. */
export const listSnippets = (): Promise<Snippet[]> => invoke<Snippet[]>("snippets_list");

/** Follow the settings file for the enabled snippets, and read them again on Reload and when this window gains focus.
 *  Called once at start by every window. */
export function initSnippets(): void {
  if (!inTauri()) return;
  followAppearance("css_snippets", () => null, show);
  void listen(RELOAD, () => void applySnippets(enabled));
  window.addEventListener("focus", () => { if (enabled.length) void applySnippets(enabled); });
}
