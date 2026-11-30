// Up and Down through a list of rows that select an item, as the Inbox's list did (INBOX-U2): the selection moves, focus
// follows it, and the selected row takes focus when the list first shows one, unless the user is in a form field. Rows are
// buttons with `data-key`; other controls in the list keep their own arrow keys.
import { useEffect, useRef, type KeyboardEvent } from "react";

/** The key `delta` rows from `current`, held at the ends; from no selection Down picks the first and Up the last. */
export function step(keys: string[], current: string | undefined, delta: 1 | -1): string | undefined {
  if (!keys.length) return undefined;
  const at = current === undefined ? -1 : keys.indexOf(current);
  const from = at < 0 ? (delta > 0 ? -1 : keys.length) : at;
  return keys[Math.min(keys.length - 1, Math.max(0, from + delta))];
}

export function useListKeys<T extends HTMLElement>(keys: string[], selected: string | undefined, select: (key: string) => void) {
  const ref = useRef<T>(null);
  const focus = (key: string) => [...(ref.current?.querySelectorAll<HTMLButtonElement>("button[data-key]") ?? [])].find((b) => b.dataset.key === key)?.focus();
  const focused = useRef(false);
  useEffect(() => {
    if (focused.current || selected === undefined) return;
    focused.current = true;
    const at = document.activeElement;
    if (at instanceof HTMLElement && (at.matches("input, select, textarea") || at.isContentEditable)) return;
    focus(selected);
  }, [selected]);
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    if (!(e.target instanceof HTMLElement) || !e.target.matches("button[data-key]")) return;
    const key = step(keys, selected, e.key === "ArrowDown" ? 1 : -1);
    if (key === undefined) return;
    e.preventDefault();
    select(key);
    focus(key);
  };
  return { ref, onKeyDown };
}
