// Pure parsers for the rich page editor and the reading view (NS-3A): pictures and their width, embeds, callouts and
// footnotes. Everything here works on plain text, so Live and Reading agree.
import type { SyntaxNode } from "@lezer/common";
import { GFM, parser } from "@lezer/markdown";
import { isDrawing, isPdf, parsePdfFragment } from "../../embeds/syntax";
import type { PdfRect } from "../../embeds/pdf";

const headingParser = parser.configure([GFM]);

export const PICTURE = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i;
export const isPicture = (path: string) => PICTURE.test(path.replace(/[?#].*$/, ""));

export interface Size { width?: number; height?: number }

/** `alt|300` or `alt|300x200` (Obsidian's width syntax inside the alt text or after a wiki target). */
export function splitSize(text: string): { text: string } & Size {
  const m = /^(.*?)\|\s*(\d+)(?:\s*x\s*(\d+))?\s*$/.exec(text);
  if (!m) return { text };
  return { text: m[1].trim(), width: Number(m[2]), ...(m[3] ? { height: Number(m[3]) } : {}) };
}

export type Embed =
  | ({ kind: "picture"; src: string; alt: string; wiki: boolean } & Size)
  | { kind: "page"; target: string; heading?: string; block?: string; label?: string }
  /** `![[x.pdf#page=3&rect=x,y,w,h]]` (MD-1 stage C); `problem` says what of the fragment could not be read. */
  | { kind: "pdf"; file: string; page: number; rect?: PdfRect; problem?: string }
  /** `![[x.excalidraw]]`. */
  | { kind: "drawing"; file: string }
  /** `![[x.base]]` or `![[x.base#View]]` (OBS-2 stage I): `target` is the text between the brackets without a label. */
  | { kind: "base"; file: string; view?: string; target: string };

const isBaseName = (path: string) => /\.base$/i.test(path);

const MD_PICTURE = /^!\[((?:[^\]\\]|\\.)*)\]\(\s*(<[^>\n]*>|[^\s)]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)$/;
const WIKI_EMBED = /^!\[\[([^\]\n]+)\]\]$/;

/** What a `![...](...)` or `![[...]]` source shows, or null when it is neither. A wiki embed of a picture file is a
 *  picture; any other wiki embed is a page (with an optional `#heading` or `#^block`). */
export function parseEmbed(source: string): Embed | null {
  const text = source.trim();
  const md = MD_PICTURE.exec(text);
  if (md) {
    const { text: alt, ...size } = splitSize(md[1]);
    const src = md[2].startsWith("<") ? md[2].slice(1, -1) : md[2];
    return { kind: "picture", src, alt, wiki: false, ...size };
  }
  const wiki = WIKI_EMBED.exec(text);
  if (!wiki) return null;
  const pipe = wiki[1].indexOf("|");
  const target = (pipe >= 0 ? wiki[1].slice(0, pipe) : wiki[1]).trim();
  const after = pipe >= 0 ? wiki[1].slice(pipe + 1).trim() : "";
  if (isPicture(target)) {
    const size = /^\d+(?:x\d+)?$/.test(after) ? splitSize(`|${after}`) : { text: "" };
    return { kind: "picture", src: target, alt: after && !size.width ? after : "", wiki: true, ...(size.width ? { width: size.width } : {}), ...("height" in size && size.height ? { height: size.height } : {}) };
  }
  const hash = target.indexOf("#");
  const fragment = hash >= 0 ? target.slice(hash + 1).trim() : "";
  const file = (hash >= 0 ? target.slice(0, hash) : target).trim();
  if (isPdf(file)) return { kind: "pdf", file, ...parsePdfFragment(fragment) };
  if (isDrawing(file) && hash < 0) return { kind: "drawing", file };
  if (isBaseName(file)) return { kind: "base", file, ...(fragment ? { view: fragment } : {}), target: fragment ? `${file}#${fragment}` : file };
  return {
    kind: "page",
    target: (hash >= 0 ? target.slice(0, hash) : target).trim(),
    ...(fragment.startsWith("^") ? { block: fragment.slice(1) } : hash >= 0 ? { heading: fragment } : {}),
    ...(after ? { label: after } : {}),
  };
}

/** The same picture source with its width set (or removed with `null`), in whichever syntax it was written. */
export function withWidth(source: string, width: number | null): string {
  const text = source.trim();
  const md = MD_PICTURE.exec(text);
  const lead = source.slice(0, source.indexOf(text));
  const tail = source.slice(source.indexOf(text) + text.length);
  if (md) {
    const alt = splitSize(md[1]).text;
    const label = width === null ? alt : `${alt}|${Math.round(width)}`;
    // The source is `![` + raw alt + `]` + the destination; only the alt changes.
    return `${lead}![${label}]${text.slice(md[1].length + 3)}${tail}`;
  }
  const wiki = WIKI_EMBED.exec(text);
  if (!wiki) return source;
  const pipe = wiki[1].indexOf("|");
  const target = pipe >= 0 ? wiki[1].slice(0, pipe) : wiki[1];
  return `${lead}![[${target}${width === null ? "" : `|${Math.round(width)}`}]]${tail}`;
}

/** Obsidian's callout types, with their aliases folded onto one name each. */
const CALLOUT_ALIASES: Record<string, string> = {
  summary: "abstract", tldr: "abstract", hint: "tip", important: "tip", check: "success", done: "success",
  help: "question", faq: "question", caution: "warning", attention: "warning", fail: "failure", missing: "failure",
  error: "danger", cite: "quote",
};
export const CALLOUT_TYPES = ["note", "abstract", "info", "todo", "tip", "success", "question", "warning", "failure", "danger", "bug", "example", "quote"];

export interface Callout { type: string; label: string; fold: "" | "+" | "-"; title: string }

/** The callout a blockquote's first line opens (`> [!warning]- Title`), or null. Unknown types render as notes. */
export function parseCallout(firstLine: string): Callout | null {
  const m = /^\s*>\s*\[!([A-Za-z][\w-]*)\]([+-]?)[ \t]*(.*)$/.exec(firstLine);
  if (!m) return null;
  const label = m[1].toLowerCase();
  const type = CALLOUT_ALIASES[label] ?? (CALLOUT_TYPES.includes(label) ? label : "note");
  return { type, label, fold: m[2] as Callout["fold"], title: m[3].trim() || label.charAt(0).toUpperCase() + label.slice(1) };
}

/** The most columns a layout has in one row; more child callouts wrap onto the next row of the same grid. */
export const COLUMNS_PER_ROW = 4;
/** A `[!multi-column]` layout holds at least this many child callouts; fewer is an ordinary callout. */
export const COLUMNS_MIN = 2;

/** The grid's column count for `n` child callouts. */
export const columnCount = (n: number) => Math.min(n, COLUMNS_PER_ROW);

export interface ColumnLayout {
  /** The text after `[!multi-column]`, shown as a small caption; empty when there is none. */
  caption: string;
  /** Each column's lines (a child callout, `> [!type] Title` first) with the outer callout's quote mark removed, and the
   *  index of its first line among the `lines` given. */
  columns: { lines: string[]; at: number }[];
}

/** The multi-column layout of a callout's lines with the quote mark of the outer callout already removed (`[!multi-column]
 *  Caption` first), or null when it is not one: the child callouts are the columns, blank lines between them are layout,
 *  and anything else directly inside (text, a list, a table, a plain quote) or fewer than two columns makes it an
 *  ordinary callout. */
export function parseColumns(lines: readonly string[]): ColumnLayout | null {
  const head = /^\s*\[!multi-column\][+-]?[ \t]*(.*)$/i.exec(lines[0] ?? "");
  if (!head) return null;
  const columns: ColumnLayout["columns"] = [];
  let group: string[] | null = null;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "") { group = null; continue; }
    if (!/^ {0,3}>/.test(line)) return null;
    if (!group) {
      // A column opens with its own callout line; a plain quote is other content.
      if (!parseCallout(line)) return null;
      group = [];
      columns.push({ lines: group, at: i });
    }
    group.push(line);
  }
  if (columns.length < COLUMNS_MIN) return null;
  return { caption: head[1].trim(), columns };
}

export interface FootnoteRef { id: string; from: number; to: number }

/** `[^id]` references in a line of text (not definitions). */
export function footnoteRefs(text: string): FootnoteRef[] {
  const out: FootnoteRef[] = [];
  for (const m of text.matchAll(/\[\^([^\]\s]+)\](?!:)/g)) out.push({ id: m[1], from: m.index!, to: m.index! + m[0].length });
  return out;
}

const DEFINITION = /^\[\^([^\]\s]+)\]:[ \t]?(.*)$/;

/** Every `[^id]: text` definition of a document, given as lines; a definition's indented lines continue it. */
export function footnoteDefs(lines: Iterable<string>): Map<string, string> {
  const defs = new Map<string, string>();
  let current: string | null = null;
  for (const line of lines) {
    const m = DEFINITION.exec(line);
    if (m) { current = m[1]; defs.set(current, m[2]); continue; }
    if (current && /^( {2,}|\t)\S/.test(line)) { defs.set(current, `${defs.get(current)} ${line.trim()}`); continue; }
    current = null;
  }
  return defs;
}

/** The section of `text` under the heading named `heading` (to the next heading of the same or a higher level), for
 *  `![[Page#Heading]]`; the whole text when there is no heading; null when it is not found. */
export function section(text: string, heading?: string): string | null {
  if (!heading) return text;
  const headings = headingList(text);
  // The exact title first, then one with its spaces collapsed (Codex re-review of fd7109e).
  const squash = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  const exact = heading.trim().toLowerCase();
  let start = headings.findIndex((h) => h.title.toLowerCase() === exact);
  if (start < 0) start = headings.findIndex((h) => squash(h.title) === squash(heading));
  if (start < 0) return null;
  const next = headings.slice(start + 1).find((h) => h.level <= headings[start].level);
  return text.slice(headings[start].from, next ? next.from : text.length).replace(/\s+$/, "");
}

/** Where the page's front matter block ends (the offset after its closing line), or 0 when the page has none. */
function frontMatterEnd(text: string): number {
  if (!/^---[ \t]*\r?\n/.test(text)) return 0;
  const close = /^(---|\.\.\.)[ \t]*$/gm;
  close.lastIndex = text.indexOf("\n") + 1;
  const end = close.exec(text);
  if (!end) return 0;
  const after = end.index + end[0].length;
  return text[after] === "\r" && text[after + 1] === "\n" ? after + 2 : text[after] === "\n" ? after + 1 : after;
}

/** The headings of `text`, in order, with the position each starts at. */
export function headingList(text: string): { level: number; from: number; title: string }[] {
  // Headings as Markdown parses them: a `# line` inside a code fence is not one, and Setext headings are (Codex review
  // of 398b956, P3).
  // The front matter is not Markdown: its closing `---` would read as a Setext underline (OBS-1 stage C).
  const skip = frontMatterEnd(text);
  const body = text.slice(skip);
  const headings: { level: number; from: number; title: string }[] = [];
  const top = headingParser.parse(body).topNode;
  for (let node = top.firstChild; node; node = node.nextSibling) {
    const m = /^(ATXHeading|SetextHeading)(\d)$/.exec(node.name);
    if (!m) continue;
    const raw = body.slice(node.from, node.to);
    const title = m[1] === "ATXHeading"
      ? raw.replace(/^#{1,6}[ \t]*/, "").replace(/([ \t]+#+)?[ \t]*$/, "")
      : raw.split(/\r?\n/).slice(0, -1).join(" "); // every line before the underline (Codex re-review of 87a0a1f)
    headings.push({ level: Number(m[2]), from: node.from + skip, title: title.trim() });
  }
  return headings;
}

/** A trailing block id: whitespace (a line break too) or the start of the text, then `^id`, at the end of a paragraph. */
const BLOCK_ID = /(^|\s)\^([A-Za-z0-9-]+)[ \t]*$/;

/** The part of a paragraph's text that is its trailing block id, or null. `alone` is a paragraph that is only the id. */
export function blockMarker(paragraph: string): { index: number; id: string; alone: boolean } | null {
  const m = BLOCK_ID.exec(paragraph);
  return m ? { index: m.index, id: m[2], alone: m.index === 0 && m[1] === "" } : null;
}

/** A list item's text with its first line's column removed from the lines after it, so it parses on its own. */
function dedent(text: string, column: number): string {
  const strip = new RegExp(`^[ \t]{0,${column}}`);
  return text.split("\n").map((l, i) => (i === 0 ? l : l.replace(strip, ""))).join("\n");
}

/** Every block of `parent` (and the lists and quotes in it) that carries an id, in order, with its text. */
function collectBlocks(parent: SyntaxNode, text: string, out: { id: string; body: string; from: number; to: number }[]) {
  let prev: SyntaxNode | null = null; // the block before this node, not counting marks such as `>` and `-`
  let last: SyntaxNode | null = null;
  for (let node = parent.firstChild; node; last = node, node = node.nextSibling) {
    if (node.name === "Paragraph") {
      const mark = blockMarker(text.slice(node.from, node.to));
      if (mark) {
        const cut = node.from + mark.index;
        if (mark.alone) {
          // `^id` alone on its line names the block before it (a table, quote or code block).
          if (prev) out.push({ id: mark.id, body: text.slice(prev.from, prev.to), from: prev.from, to: node.to });
        } else if (parent.name === "ListItem" && last?.name === "ListMark") {
          // The first paragraph of a list item names the whole item, children included.
          const lineFrom = text.lastIndexOf("\n", parent.from - 1) + 1;
          out.push({ id: mark.id, body: dedent(text.slice(parent.from, cut) + text.slice(node.to, parent.to), parent.from - lineFrom).trimEnd(), from: parent.from, to: parent.to });
        } else out.push({ id: mark.id, body: text.slice(node.from, cut).trimEnd(), from: node.from, to: node.to });
      }
    }
    if (node.firstChild && /^(BulletList|OrderedList|ListItem|Blockquote)$/.test(node.name)) collectBlocks(node, text, out);
    if (!/Mark$/.test(node.name)) prev = node;
  }
}

/** The blocks of `text` that have an id, as `block()` finds them. */
function blocksOf(text: string) {
  const out: { id: string; body: string; from: number; to: number }[] = [];
  const skip = frontMatterEnd(text);
  const body = text.slice(skip);
  collectBlocks(headingParser.parse(body).topNode, body, out);
  return skip ? out.map((b) => ({ ...b, from: b.from + skip, to: b.to + skip })) : out;
}

/** Every block `block()` can resolve, with its id and the range it covers in `text`: the paragraph or list item (children
 *  included), or the block before an id that stands alone together with that id. */
export function blockRanges(text: string): { id: string; from: number; to: number }[] {
  return blocksOf(text).map(({ id, from, to }) => ({ id, from, to }));
}

/** Every block id `block()` can resolve, with the first line of its block; not ids in code or headings. */
export function blockIds(text: string): { id: string; line: string }[] {
  return blocksOf(text).map(({ id, body }) => ({ id, line: body.split("\n")[0].trim() }));
}

/** The paragraph or list item that ends with ` ^id`, for `![[Page#^id]]`, without the id; null when it is not found.
 *  A paragraph that is only `^id` names the block before it. */
export function block(text: string, id: string): string | null {
  const want = id.toLowerCase();
  return blocksOf(text).find((b) => b.id.toLowerCase() === want)?.body ?? null;
}

/** A name for a pasted picture: `Pasted image 20261121135501.png`, from the local time. */
export function pastedName(now: Date, ext = "png"): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `Pasted image ${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}.${ext}`;
}

/** `path` (from the notebook's root) as seen from `folder` (also from the root): `../` for each folder to climb. */
export function relativePath(folder: string, path: string): string {
  const from = folder ? folder.split("/") : [];
  const to = path.split("/");
  let same = 0;
  while (same < from.length && same < to.length - 1 && from[same] === to[same]) same++;
  return [...from.slice(same).map(() => ".."), ...to.slice(same)].join("/");
}

/** The Markdown that links an attachment at `path` (relative to the page's folder) under `name`. */
export function attachmentLink(path: string, name: string): string {
  // Parentheses too: Markdown ends a link's destination at the first `)` (Codex review of 398b956, P2).
  const url = path.split("/").map((p) => encodeURIComponent(p).replace(/\(/g, "%28").replace(/\)/g, "%29")).join("/");
  return `${isPicture(url) ? "!" : ""}[${name.replace(/[[\]]/g, "")}](${url})`;
}
