// CSS snippets (DOCOS-1H D): .css files in the app data `snippets` folder, switched on in Settings > Appearance. Each enabled
// file becomes one `<style data-snippet="name">` at the end of <head>, so it wins over the app's own styles. The CSP allows
// inline styles but not a <link> to the folder. Which files are on is the `css_snippets` appearance setting, so every window
// (the main window and pop-outs) follows it. There is no file watcher: Reload (Settings) and a window gaining focus read the
// files again.
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { useSyncExternalStore } from "react";
import { toast } from "../ui/toast";
import { followAppearance, saveAppearance } from "./appearance";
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
      const text = await invoke<string>("snippet_read", { name });
      reported.delete(name);
      return { name, text };
    } catch (e) {
      if (!reported.has(name)) { reported.add(name); toast(`Could not load the snippet ${name}: ${String(e)}`, "error"); }
      return null;
    }
  }));
  if (mine !== latest) return;   // a newer change started while this one was reading
  const loaded = read.filter((r): r is { name: string; text: string } => r !== null);
  for (const el of styles()) if (!loaded.some((r) => r.name === el.dataset.snippet)) el.remove();
  for (const { name, text } of loaded) {
    const el = styles().find((s) => s.dataset.snippet === name) ?? document.createElement("style");
    el.dataset.snippet = name;
    if (el.textContent !== text) el.textContent = text;
    document.head.append(el);   // appending moves an element already there, so order and last place hold
  }
  for (const name of [...reported]) if (!wanted.includes(name)) reported.delete(name);
}

const show = (names: string[]) => {
  enabled = names;
  listeners.forEach((l) => l());
  void applySnippets(names);
};

/** The enabled snippet file names in this window. */
export const useEnabledSnippets = (): string[] => useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l); }; }, () => enabled);

/** Switch one snippet on or off: shown at once, kept in the settings file, which tells the other windows. */
export function setSnippetEnabled(name: string, on: boolean): void {
  const next = enabled.filter((n) => n !== name);
  if (on) next.push(name);
  show(next);
  saveAppearance("css_snippets", next);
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
