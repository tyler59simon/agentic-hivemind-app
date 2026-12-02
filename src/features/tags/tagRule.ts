// What a `#tag` is in the text of a page (OBS-1 stage D). The rule is the index's (`tag_at` and `inline` in
// `src-tauri/src/notes_index/links.rs`): a `#` that starts the line or follows a space or one of `( [ { , ;`, then letters,
// digits, `_`, `-` and `/`, with a trailing `/` or `-` left off, and at least one character that is not a digit or a
// slash (`#123` is not a tag). Live, Reading and tag rename all read tags through `tagSpans`, so they agree with the index.
// It also leaves out what the index leaves out of a line: code spans, `[[wikilinks]]`, the destination of a Markdown link,
// HTML tags, a `\#` escape and a footnote mark. Added for drawing and rewriting, where a tag must not be taken from a URL
// or a block id either: a `scheme://` address and a ` ^block-id` token.

/** One tag in a line: `from` and `to` are UTF-16 offsets of the `#` and the end of the name; `tag` is lower case, without `#`. */
export interface TagSpan { from: number; to: number; tag: string }

const TAG_CHAR = /[\p{L}\p{N}_/-]/u;
const PUNCT = /^[!-/:-@[-`{-~]$/;
const BOUNDARY = new Set(["(", "[", "{", ",", ";"]);

/** The name a tag is filed under: no `#`, lower case. */
export const tagKey = (tag: string) => tag.trim().replace(/^#+/, "").toLowerCase();

/** Whether `tag` (as typed, with or without `#`) is exactly one tag by the rule: nothing else around it. */
export function isTagName(tag: string): boolean {
  const name = tag.trim().replace(/^#/, "");
  if (!name) return false;
  const found = tagSpans(`#${name}`);
  return found.length === 1 && found[0].from === 0 && found[0].to === name.length + 1 && !name.includes("//");
}

/** The characters of one line that are not text: code spans, wikilinks and embeds, link destinations, HTML tags, escapes,
 *  footnote marks, addresses and block ids. A tag does not start in one. */
function masked(c: string[]): boolean[] {
  const n = c.length;
  const m = new Array<boolean>(n).fill(false);
  const mask = (from: number, to: number) => { for (let k = from; k < Math.min(to, n); k++) m[k] = true; };
  const find = (from: number, pat: string) => { for (let k = from; k + pat.length <= n; k++) if (c.slice(k, k + pat.length).join("") === pat) return k; return -1; };
  const close = (open: number) => {
    let depth = 0;
    for (let k = open; k < n; k++) {
      if (c[k] === "[") depth++;
      else if (c[k] === "]" && --depth === 0) return k;
    }
    return -1;
  };
  let i = 0;
  while (i < n) {
    const ch = c[i];
    if (ch === "\\" && i + 1 < n && PUNCT.test(c[i + 1])) { mask(i, i + 2); i += 2; }
    else if (ch === "`") {
      let run = 0;
      while (c[i + run] === "`") run++;
      let j = i + run, end = -1;
      while (j < n) {
        if (c[j] === "`") { let r = 0; while (c[j + r] === "`") r++; if (r === run) { end = j + r; break; } j += r; } else j++;
      }
      if (end >= 0) { mask(i, end); i = end; } else i += run;
    } else if (ch === "[" || (ch === "!" && c[i + 1] === "[")) {
      const open = ch === "!" ? i + 1 : i;
      if (c[open + 1] === "[") {
        const e = find(open + 2, "]]");
        if (e >= 0) { mask(i, e + 2); i = e + 2; continue; }
      } else if (c[open + 1] === "^") {
        const e = close(open);
        if (e >= 0) { mask(i, e + 1); i = e + 1; continue; }
      } else {
        const e = close(open);
        if (e >= 0 && c[e + 1] === "(") {
          const stop = c.indexOf(")", e + 2);
          if (stop >= 0) { mask(e + 1, stop + 1); i = e + 1; continue; }
        }
      }
      i++;
    } else if (ch === "<" && i + 1 < n && (/[A-Za-z]/.test(c[i + 1]) || c[i + 1] === "/" || c[i + 1] === "!")) {
      const e = c.indexOf(">", i + 1);
      if (e >= 0) { mask(i, e + 1); i = e + 1; } else i++;
    } else if (ch === ":" && c[i + 1] === "/" && c[i + 2] === "/") {
      let from = i; while (from > 0 && /[A-Za-z0-9+.-]/.test(c[from - 1])) from--;
      let e = i; while (e < n && !/[\s)>]/.test(c[e])) e++;
      mask(from, e); i = e;
    } else if (ch === "^" && (i === 0 || /\s/.test(c[i - 1])) && i + 1 < n && /[A-Za-z0-9-]/.test(c[i + 1])) {
      let e = i + 1; while (e < n && /[A-Za-z0-9-]/.test(c[e])) e++;
      mask(i, e); i = e;
    } else i++;
  }
  return m;
}

/** The tags of one line of text, in order. `before` is the character in front of the line when it is not the start of a
 *  line (the text of a node that follows other text), so `a#b` stays plain. */
export function tagSpans(line: string, before = ""): TagSpan[] {
  if (!line.includes("#")) return [];
  const c = [...line];
  const at: number[] = [];
  let units = 0;
  for (const ch of c) { at.push(units); units += ch.length; }
  at.push(units);
  const m = masked(c);
  const out: TagSpan[] = [];
  let i = 0;
  while (i < c.length) {
    if (c[i] !== "#" || m[i]) { i++; continue; }
    const prev = i > 0 ? c[i - 1] : before;
    if (prev && !(/\s/.test(prev) || BOUNDARY.has(prev))) { i++; continue; }
    let j = i + 1;
    while (j < c.length && !m[j] && TAG_CHAR.test(c[j])) j++;
    let name = c.slice(i + 1, j);
    while (name.length && (name[name.length - 1] === "/" || name[name.length - 1] === "-")) name = name.slice(0, -1);
    if (!name.some((ch) => !/[0-9]/.test(ch) && ch !== "/")) { i++; continue; }
    out.push({ from: at[i], to: at[i + 1 + name.length], tag: name.join("").toLowerCase() });
    i += 1 + name.length;
  }
  return out;
}
