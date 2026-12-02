// The Link button on an unlinked mention (OBS-1 stage C): turn the one occurrence the index located into a `[[link]]`.
// The index gives the line and the UTF-16 span of the mention and the hash of the bytes it read; nothing here searches the text
// again. A page that is open is changed through its document session (so the editor follows); another page is written on disk
// only while it still has the bytes the index read.
import { keyOf, edit, refresh, useDocuments } from "../../documents/store";
import { pageTitle, readFile, saveFile } from "../../lib/notebooks";
import type { Mention } from "../../lib/noteindex";

/** What the occurrence becomes: `[[Page]]` when the page wrote the page's name exactly, else `[[Page|text as written]]`, which
 *  covers an alias and a name in another letter case. In a table row the bar is escaped. */
export function linkFor(m: Pick<Mention, "matched">, stem: string, inTable = false): string {
  const bar = inTable ? "\\|" : "|";
  return m.matched === stem ? `[[${stem}]]` : `[[${stem}${bar}${m.matched}]]`;
}

/** `text` with the mention's span replaced by its link; null when the span no longer holds what the index saw. */
export function linkAt(text: string, m: Mention, stem: string): string | null {
  const lines = text.split("\n");
  const line = lines[m.line];
  if (line === undefined || line.slice(m.start, m.end) !== m.matched) return null;
  lines[m.line] = line.slice(0, m.start) + linkFor(m, stem, line.trimStart().startsWith("|")) + line.slice(m.end);
  return lines.join("\n");
}

export type Linked = { ok: true; delta: number } | { ok: false; why: string };

/** Link one mention of the page `stem` names. `delta` is how many characters the line grew by, for the mentions after it on the
 *  same line, whose columns move until the index reads the page again. */
export async function linkMention(m: Mention, stem = pageTitle(m.path)): Promise<Linked> {
  const ref = { notebook: m.notebook, path: m.path };
  const stale = { ok: false, why: "The page changed since it was read. Its mentions will update in a moment." } as const;
  const doc = useDocuments.getState().docs[keyOf(ref)];
  if (doc) {
    if (doc.status !== "clean" && doc.status !== "dirty") return { ok: false, why: "The page is not ready to edit. Try again once it has loaded." };
    if (doc.base?.stamp.sha256 !== m.sha256) return stale;
    const next = linkAt(doc.text, m, stem);
    if (next === null) return stale;
    edit(keyOf(ref), next, true);
    return { ok: true, delta: next.length - doc.text.length };
  }
  const loaded = await readFile(m.notebook, m.path);
  if (loaded.binary || loaded.readOnly) return { ok: false, why: loaded.readOnly ?? "This is not a text file." };
  if (loaded.sha256 !== m.sha256) return stale;
  const next = linkAt(loaded.text, m, stem);
  if (next === null) return stale;
  const done = await saveFile(m.notebook, m.path, next, { sha256: loaded.sha256, size: loaded.size, mtimeMs: loaded.mtimeMs }, loaded.format, false, "links");
  if (done.status === "saved") { void refresh(m.notebook, [m.path]); return { ok: true, delta: next.length - loaded.text.length }; }
  return done.status === "stale" ? stale : { ok: false, why: "The page was deleted." };
}
