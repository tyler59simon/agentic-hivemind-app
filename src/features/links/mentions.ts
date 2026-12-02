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

const tagChar = (c: string) => /[\p{L}\p{N}_/-]/u.test(c);

/** Which characters of one line a link must not be written into: code spans, links and embeds, HTML, URLs, `#tags` and `^ids`.
 *  The same rules as `blocked` in `src-tauri/src/notes_index/mentions.rs`. */
function blockedChars(line: string): boolean[] {
  const c = [...line];
  const n = c.length;
  const b = new Array<boolean>(n).fill(false);
  const mask = (from: number, to: number) => { for (let k = from; k < Math.min(to, n); k++) b[k] = true; };
  const find = (from: number, pat: string) => { for (let k = from; k + pat.length <= n; k++) if (c.slice(k, k + pat.length).join("") === pat) return k; return -1; };
  const word = /[A-Za-z0-9-]/;
  let i = 0;
  while (i < n) {
    const ch = c[i];
    if (ch === "`") {
      let run = 0;
      while (c[i + run] === "`") run++;
      let j = i + run, end = -1;
      while (j < n) {
        if (c[j] === "`") { let r = 0; while (c[j + r] === "`") r++; if (r === run) { end = j + r; break; } j += r; } else j++;
      }
      if (end >= 0) { mask(i, end); i = end; } else i += run;
    } else if (ch === "[") {
      if (c[i + 1] === "[") {
        const e = find(i + 2, "]]");
        if (e >= 0) { mask(i > 0 && c[i - 1] === "!" ? i - 1 : i, e + 2); i = e + 2; continue; }
      } else {
        const close = c.indexOf("]", i + 1);
        if (close >= 0) {
          const after = c[close + 1];
          const stop = after === "(" ? c.indexOf(")", close + 2) : after === "[" ? c.indexOf("]", close + 2) : -1;
          if (stop >= 0) { mask(i > 0 && c[i - 1] === "!" ? i - 1 : i, stop + 1); i = stop + 1; continue; }
        }
      }
      i++;
    } else if (ch === "<" && i + 1 < n && (/\p{L}/u.test(c[i + 1]) || c[i + 1] === "/" || c[i + 1] === "!")) {
      const e = c.indexOf(">", i + 1);
      if (e >= 0) { mask(i, e + 1); i = e + 1; } else i++;
    } else if (ch === "^" && (i === 0 || /\s/.test(c[i - 1])) && i + 1 < n && word.test(c[i + 1])) {
      let e = i + 1; while (e < n && word.test(c[e])) e++;
      mask(i, e); i = e;
    } else if (ch === "#" && (i === 0 || /\s/.test(c[i - 1])) && i + 1 < n && tagChar(c[i + 1])) {
      let e = i + 1; while (e < n && tagChar(c[e])) e++;
      mask(i, e); i = e;
    } else if (ch === ":" && c[i + 1] === "/" && c[i + 2] === "/") {
      let from = i; while (from > 0 && /[A-Za-z0-9+.-]/.test(c[from - 1])) from--;
      let e = i; while (e < n && !/[\s)>]/.test(c[e])) e++;
      mask(from, e); i = e;
    } else i++;
  }
  return b;
}

/** Whether the span of `text` (a 0-based line, UTF-16 columns) is plain text a link may go into: not in front matter, fenced or
 *  indented code, or any of what `blockedChars` lists, and not touching a letter, a `^` or a `#`. Used on a draft with unsaved
 *  edits, whose text may no longer mean what the index read. */
export function inPlainText(text: string, line: number, start: number, end: number): boolean {
  const lines = text.split("\n");
  let from = 0;
  if (/^---[ \t]*$/.test(lines[0] ?? "")) {
    const close = lines.findIndex((l, i) => i > 0 && /^(---|\.\.\.)[ \t]*$/.test(l));
    if (close > 0) from = close + 1;
  }
  if (line < from || line >= lines.length) return false;
  let fence: { ch: string; size: number } | null = null;
  let inList = false, prevBlank = true, codeRun: boolean = false;
  for (let i = from; i <= line; i++) {
    const l = lines[i].replace(/\r$/, "");
    const f = /^(`{3,}|~{3,})(.*)$/.exec(l.trimStart());
    if (f) {
      const [ch, size] = [f[1][0], f[1].length];
      if (!fence) { fence = { ch, size }; prevBlank = false; if (i === line) return false; continue; }
      if (fence.ch === ch && size >= fence.size && !f[2].trim()) { fence = null; prevBlank = false; if (i === line) return false; continue; }
    }
    if (fence) { if (i === line) return false; continue; }
    if (!l.trim()) { prevBlank = true; codeRun = false; if (i === line) return false; continue; }
    const indented = l.startsWith("\t") || l.startsWith("    ");
    const code: boolean = indented && !inList && (prevBlank || codeRun);
    if (!indented) inList = /^\s*([-*+]|\d+[.)])[ \t]/.test(l);
    codeRun = code;
    prevBlank = false;
    if (i === line && code) return false;
  }
  const chars = [...lines[line].replace(/\r$/, "")];
  // The span is in UTF-16 units; walk to the character index.
  let a = 0, units = 0;
  while (a < chars.length && units < start) { units += chars[a].length; a++; }
  let z = a, span = 0;
  while (z < chars.length && span < end - start) { span += chars[z].length; z++; }
  if (a >= z || z > chars.length) return false;
  if (blockedChars(lines[line].replace(/\r$/, "")).slice(a, z).some(Boolean)) return false;
  const before = chars[a - 1], after = chars[z];
  return !(before && (/[\p{L}\p{N}]/u.test(before) || before === "^" || before === "#")) && !(after && /[\p{L}\p{N}]/u.test(after));
}

export type Linked ={ ok: true; delta: number } | { ok: false; why: string };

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
    // Unsaved edits may have changed what the span means (the word now in a code span, say): check the draft by the index's rules.
    if (doc.base.text !== doc.text && !inPlainText(doc.text, m.line, m.start, m.end)) return stale;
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
