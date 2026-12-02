// Dataview inline fields, `key:: value` (OBS-2). The twin of `fields` in `src-tauri/src/notes_index/props.rs`: both read the
// cases of `fixtures/inline_fields.json` the same. A line is a bare field when it is `key:: value` after its quote marks, list
// marker and task box (the value is the rest of the line); any other line gives its `[key:: value]` and `(key:: value)` fields.
// `item` says the line is a list item or task, so the field belongs to that item and not to the page. Live and Reading draw
// fields through `lineFields`, so they agree with the index.

/** How many fields a page keeps, and how long a value may be (the index's limits). */
export const MAX_FIELDS = 200;
export const FIELD_CHARS = 500;

/** One field in a line: `from` and `to` are UTF-16 offsets of the whole field (the bare form runs to the end of the line). */
export interface FieldSpan { key: string; value: string; from: number; to: number; bare: boolean }
export interface InlineField { line: number; item: boolean; key: string; value: string }

const BAD_KEY = /[[\]()`:|\n\t]/;

/** The key a field name is allowed to be, without the `**` or `__` of a bold key; null when it is not one. */
function fieldKey(raw: string): string | null {
  let key = raw.trim();
  for (const mark of ["**", "__"]) {
    if (key.length > 2 * mark.length && key.startsWith(mark) && key.endsWith(mark)) key = key.slice(mark.length, key.length - mark.length).trim();
  }
  return key && Array.from(key).length <= 64 && !BAD_KEY.test(key) ? key : null;
}

/** The value as written. The index cuts it at `FIELD_CHARS` (`inlineFields`); drawing shows all of it. */
const fieldValue = (raw: string): string | null => raw.trim() || null;

/** Whether the line starts a list item or task, and where its content starts (after quote marks, the marker and the box). */
function contentOf(line: string): { item: boolean; start: number } {
  let at = 0;
  const skipSpace = () => { while (at < line.length && (line[at] === " " || line[at] === "\t")) at++; };
  skipSpace();
  while (line[at] === ">") { at++; skipSpace(); }
  const here = at;
  let marker = 0;
  if (/[-*+]/.test(line[at] ?? "")) marker = 1;
  else {
    const m = /^\d+[.)]/.exec(line.slice(at));
    if (m) marker = m[0].length;
  }
  if (!marker || !/[ \t]/.test(line[at + marker] ?? "")) return { item: false, start: here };
  at += marker;
  skipSpace();
  const box = /^\[[^\]\n]\](?=[ \t])/u.exec(line.slice(at));
  if (box) { at += box[0].length; skipSpace(); }
  return { item: true, start: at };
}

/** The bracketed fields of `line` from offset `start`: not inside a code span or a `[[wikilink]]`. */
function bracketFields(line: string, start: number): FieldSpan[] {
  const out: FieldSpan[] = [];
  const n = line.length;
  let at = start;
  while (at < n) {
    const c = line[at];
    if (c === "`") {
      let run = 0;
      while (line[at + run] === "`") run++;
      let k = at + run;
      let close = -1;
      while (k < n) {
        if (line[k] === "`") {
          let r = 0;
          while (line[k + r] === "`") r++;
          if (r >= run) { close = k + r; break; }
          k += r;
        } else k++;
      }
      at = close < 0 ? n : close;
      continue;
    }
    if (c === "[" && line[at + 1] === "[") {
      const end = line.indexOf("]]", at + 2);
      at = end < 0 ? at + 2 : end + 2;
      continue;
    }
    if (c === "[" || c === "(") {
      const close = c === "[" ? "]" : ")";
      const sep = line.indexOf("::", at + 1);
      let depth = 0;
      let end = -1;
      for (let k = at; k < n; k++) {
        if (line[k] === c) depth++;
        else if (line[k] === close) depth--;
        if (depth === 0) { end = k; break; }
      }
      if (sep >= 0 && end >= 0 && sep < end) {
        // `[text](address)` is a link, and a field has no address.
        if (c === "[" && line[end + 1] === "(") { at++; continue; }
        const key = fieldKey(line.slice(at + 1, sep));
        const value = fieldValue(line.slice(sep + 2, end));
        if (key && value) {
          out.push({ key, value, from: at, to: end + 1, bare: false });
          at = end + 1;
          continue;
        }
      }
    }
    at++;
  }
  return out;
}

/** The fields of one line (no fence handling): whether it is an item, and its fields with their positions. */
export function lineFields(line: string): { item: boolean; fields: FieldSpan[] } {
  if (!line.includes("::")) return { item: false, fields: [] };
  const { item, start } = contentOf(line);
  const content = line.slice(start);
  const heading = !item && /^#+ /.test(content);
  const sep = content.indexOf("::");
  if (!heading && sep >= 0) {
    const key = fieldKey(content.slice(0, sep));
    const value = fieldValue(content.slice(sep + 2));
    if (key && value) return { item, fields: [{ key, value, from: start, to: line.replace(/\s+$/, "").length, bare: true }] };
  }
  // A line that starts `key::` with no value, or a heading, is not scanned further unless it holds brackets.
  if (sep >= 0 && fieldKey(content.slice(0, sep)) && !/[[(]/.test(content)) return { item, fields: [] };
  return { item, fields: bracketFields(line, start) };
}

/** A line's quote depth and its fence marker after the quote marks: the character, the run length and whether nothing follows it. */
function fenceLine(line: string): { depth: number; fence: { ch: string; run: number; bare: boolean } | null } {
  let s = line, depth = 0;
  for (;;) {
    const t = s.trimStart();
    if (!t.startsWith(">")) { s = t; break; }
    depth++;
    s = t.slice(1);
  }
  const m = /^(`{3,}|~{3,})/.exec(s);
  return { depth, fence: m ? { ch: m[1][0], run: m[1].length, bare: s.slice(m[1].length).trim() === "" } : null };
}

/** The inline fields of the lines of a page (LF line endings), the first `skip` lines (the front matter) left out, and fenced
 *  code too. */
export function inlineFields(lines: readonly string[], skip = 0): InlineField[] {
  const out: InlineField[] = [];
  // The open fence: its character, run length and how many `>` it sits inside.
  let fence: { ch: string; run: number; depth: number } | null = null;
  for (let at = skip; at < lines.length; at++) {
    const { depth, fence: marker } = fenceLine(lines[at]);
    if (fence) {
      if (depth >= fence.depth) {
        // A fence closes on its own character, at least as long, with nothing after it.
        if (marker && marker.ch === fence.ch && marker.run >= fence.run && marker.bare) fence = null;
        continue;
      }
      // The quote the fence was in has ended, and so has the fence.
      fence = null;
    }
    if (marker) { fence = { ch: marker.ch, run: marker.run, depth }; continue; }
    const { item, fields } = lineFields(lines[at]);
    for (const f of fields) {
      out.push({ line: at + 1, item, key: f.key, value: Array.from(f.value).slice(0, FIELD_CHARS).join("") });
      if (out.length >= MAX_FIELDS) return out;
    }
  }
  return out;
}

/** The name a query reads a field by (Dataview's): lower case, runs of spaces, tabs and underscores as one `-`. */
export const fieldName = (key: string) => key.trim().toLowerCase().replace(/[\s_]+/g, "-");
