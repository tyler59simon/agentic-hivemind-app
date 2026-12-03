// The reading view's half of NS-3A: the same constructs the rich editor renders, for react-markdown. Math and comments
// are found with the editor's own parser (`richSyntax`), so both views agree on what is math, and the source is
// rewritten before Markdown parsing: math becomes code (which keeps its backslashes), comments go. Highlights and
// callouts are remark plugins over the parsed tree.
import { GFM, parser as baseParser } from "@lezer/markdown";
import { frontBlock } from "../../notes/frontmatter";
import { lineFields } from "../../notes/inlineFields";
import { cellsOfMdast, showCells, type MdTableLike } from "../../tables/sheet";
import { tagSpans } from "../../tags/tagRule";
import { blockMarker, columnCount, COLUMNS_MIN, parseCallout, parseEmbed } from "./parse";
import { richSyntax } from "./syntax";

/** Inline code that starts with this character is math. It is a private-use character, so no page has it by accident. */
export const MATH_MARK = "";

const parser = baseParser.configure([GFM, richSyntax]);

/** Stands in front of a table's block id (`^costs`) in the text Reading parses, so `remarkTables` can tell which table the id
 *  names. A private-use character, like `MATH_MARK`. */
export const TABLE_ID_MARK = String.fromCharCode(0xe001);

/** Start a code span that stands for an inline field (`key:: value`, OBS-2): the key, `FIELD_SEP`, then the value. Private-use
 *  characters, like `MATH_MARK`, so no page has them by accident. */
export const FIELD_MARK = String.fromCharCode(0xe002);
export const FIELD_SEP = String.fromCharCode(0xe003);

/** A code span holding `text` exactly: a backtick run longer than any inside it, and a space where it would touch one. */
function codeSpan(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** The text Reading mode parses, and the source line (from 0) of each of its lines (from 0), for heading anchors. */
export interface Prepared { text: string; sourceLine: (line: number) => number }

/** The inline fields of the text `text[from, to)` (a paragraph or task, so its lines may carry quote marks) as edits that turn each
 *  into a marked code span. `skipBox` drops a task's `[ ]` first. A field holding math or a comment is left as it is. */
function fieldEdits(text: string, from: number, to: number, skipBox: boolean, edits: { from: number; to: number; insert: string }[]) {
  const body = text.slice(from, to);
  if (!body.includes("::")) return;
  let at = from;
  let first = true;
  for (const raw of body.split("\n")) {
    let off = 0;
    if (first && skipBox) off = /^\[[^\]\n]\][ \t]+/.exec(raw)?.[0].length ?? 0;
    for (const f of lineFields(raw.slice(off)).fields) {
      if (/[$]|%%/.test(f.value)) continue;
      edits.push({ from: at + off + f.from, to: at + off + f.to, insert: codeSpan(FIELD_MARK + f.key + FIELD_SEP + f.value) });
    }
    at += raw.length + 1;
    first = false;
  }
}

/** The page text with `$math$` as marked code spans, `$$` blocks as ```math fences, and `%%comments%%` removed. A fence
 *  keeps the quote or list it is in; the lines it adds are mapped back to the source, so the Outline's line numbers
 *  still match (Codex review of 398b956 and its re-review). */
export function prepare(source: string): Prepared {
  // Front matter is shown by the Properties panel, not drawn as a rule and a heading; its lines go empty, so the others
  // keep their line numbers.
  const front = frontBlock(source);
  let text = source;
  if (front) {
    const at = source.indexOf("\n", front.close);
    const end = at < 0 ? source.length : at;
    text = source.slice(0, end).replace(/[^\n]/g, "") + source.slice(end);
  }
  if (!text.includes("$") && !text.includes("%%") && !text.includes("^") && !text.includes("::")) return { text, sourceLine: (n) => n };
  const edits: { from: number; to: number; insert: string }[] = [];
  const lineStart = (pos: number) => text.lastIndexOf("\n", pos - 1) + 1;
  const lineEnd = (pos: number) => { const n = text.indexOf("\n", pos); return n < 0 ? text.length : n; };
  parser.parse(text).iterate({
    enter: (node) => {
      if (node.name === "InlineMath") {
        const marks = node.node.getChildren("InlineMathMark");
        if (marks.length === 2) edits.push({ from: node.from, to: node.to, insert: codeSpan(MATH_MARK + text.slice(marks[0].to, marks[1].from)) });
        return false;
      }
      if (node.name === "BlockMath") {
        const marks = node.node.getChildren("BlockMathMark");
        const inner = marks.length === 2 ? text.slice(marks[0].to, marks[1].from) : text.slice(node.from + 2, node.to);
        const longest = Math.max(2, ...[...inner.matchAll(/`+/g)].map((m) => m[0].length));
        const fence = "`".repeat(longest + 1);
        // A fence whose every line carries the container's markers (a list marker becomes spaces), whatever the source
        // lines had, so a quote or list goes on around it even when a math line was under-indented (Codex re-review of
        // fd7109e).
        const pre = text.slice(lineStart(node.from), node.from).replace(/[-*+]|\d+[.)]/g, (m) => " ".repeat(m.length));
        const lines = inner.split("\n").map((l, i) => (i === 0 ? l : l.replace(/^[ \t>]*/, "")).trimEnd());
        while (lines.length && !lines[0].trim()) lines.shift();
        while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
        const body = lines.map((l) => `\n${pre}${l.trimStart()}`).join("");
        edits.push({ from: node.from, to: node.to, insert: `${fence}math${body}\n${pre}${fence}` });
        return false;
      }
      if (node.name === "Paragraph") {
        // A trailing ` ^id` names the block for `![[Page#^id]]`; reading hides it (a paragraph of only the id goes).
        const mark = blockMarker(text.slice(node.from, node.to));
        // The id of a table stays, marked, until the table's plugin has read it.
        if (mark) edits.push({ from: node.from + mark.index, to: node.to, insert: mark.alone && node.node.prevSibling?.name === "Table" ? TABLE_ID_MARK + mark.id : "" });
        fieldEdits(text, node.from, mark ? node.from + mark.index : node.to, false, edits);
        return;
      }
      if (node.name === "Task") {
        fieldEdits(text, node.from, node.to, true, edits);
        return;
      }
      if (node.name === "Comment") {
        // A comment over several lines leaves one line break (with the last line's container markers), so a callout
        // title or paragraph keeps its first line; text after it is escaped where it would start a new block (Codex
        // re-reviews of 87a0a1f and fd7109e).
        const source = text.slice(node.from, node.to);
        const after = text.slice(node.to, lineEnd(node.to));
        const lead = /^[ \t]*/.exec(after)![0].length;
        const rest = after.slice(lead);
        if (!source.includes("\n") || !rest) { edits.push({ from: node.from, to: node.to, insert: "" }); return false; }
        const prefix = /^[ \t>]*/.exec(source.slice(source.lastIndexOf("\n") + 1))![0];
        edits.push({ from: node.from, to: node.to, insert: `\n${prefix}` });
        const numbered = /^\d+(?=[.)])/.exec(rest);
        if (numbered) edits.push({ from: node.to + lead + numbered[0].length, to: node.to + lead + numbered[0].length, insert: "\\" });
        else if (/^[#>\-+*=`~|_]/.test(rest)) edits.push({ from: node.to + lead, to: node.to + lead, insert: "\\" });
        return false;
      }
    },
  });
  edits.sort((a, b) => a.from - b.from);
  // map[k] is the source line of output line k: lines of unchanged text count one for one, lines added by an edit
  // stay on the line where it started.
  const map: number[] = [0];
  let out = "";
  let at = 0;
  let line = 0;
  const count = (s: string) => s.split("\n").length - 1;
  for (const e of edits) {
    const kept = text.slice(at, e.from);
    for (let k = 1; k <= count(kept); k++) map.push(line + k);
    line += count(kept);
    const end = line + count(text.slice(e.from, e.to));
    for (let k = 1; k <= count(e.insert); k++) map.push(Math.min(line + k, end));
    line = end;
    out += kept + e.insert;
    at = e.to;
  }
  const tail = text.slice(at);
  for (let k = 1; k <= count(tail); k++) map.push(line + k);
  return { text: out + tail, sourceLine: (n) => map[n] ?? n };
}

/** The page text Reading mode parses; see `prepare`. */
export const prepareForReading = (text: string) => prepare(text).text;

interface MdNode {
  type: string; value?: string; url?: string; alt?: string; children?: MdNode[]; data?: Record<string, unknown>;
  position?: { start: { line: number; offset?: number }; end: { line: number; offset?: number } };
}

/** `==text==` inside a text node becomes `<mark>`. */
function splitHighlights(node: MdNode): MdNode[] {
  const text = node.value ?? "";
  const out: MdNode[] = [];
  let at = 0;
  for (const m of text.matchAll(/==(?=\S)([^=\n]*?\S)==/g)) {
    if (m.index! > at) out.push({ type: "text", value: text.slice(at, m.index) });
    out.push({ type: "highlight", data: { hName: "mark" }, children: [{ type: "text", value: m[1] }] });
    at = m.index! + m[0].length;
  }
  if (!out.length) return [node];
  if (at < text.length) out.push({ type: "text", value: text.slice(at) });
  return out;
}

function walkHighlights(node: MdNode) {
  if (!node.children) return;
  node.children = node.children.flatMap((child) => {
    if (child.type === "text" && child.value?.includes("==")) return splitHighlights(child);
    walkHighlights(child);
    return [child];
  });
}

export function remarkHighlights() {
  return (tree: MdNode) => walkHighlights(tree);
}

/** Whether a callout's body is only pictures (at least one) and the line breaks between them: what Live draws as a gallery. */
function pictureOnly(body: MdNode[]): boolean {
  let pictures = 0;
  for (const node of body) {
    if (node.type !== "paragraph") return false;
    for (const k of node.children ?? []) {
      if (k.type === "image") pictures++;
      else if (k.type === "text" && !(k.value ?? "").trim()) continue;
      else if (k.type !== "break") return false;
    }
  }
  return pictures > 0;
}

/** Whether a converted node is a callout box (a child callout that `walkCallouts` already rewrote). */
const isCallout = (node: MdNode) => node.type === "blockquote" && ((node.data?.hProperties as { className?: string[] } | undefined)?.className ?? []).includes("callout");

/** A blockquote whose first line is `[!type] Title` becomes a callout box; a foldable one (`-` or `+`) a `<details>`. */
function walkCallouts(node: MdNode) {
  for (const child of node.children ?? []) {
    walkCallouts(child);
    if (child.type !== "blockquote") continue;
    const para = child.children?.[0];
    const kids = para?.type === "paragraph" ? para.children ?? [] : [];
    const first = kids[0];
    if (!para || first?.type !== "text") continue;
    const value = first.value ?? "";
    const end = value.indexOf("\n");
    const callout = parseCallout(`> ${end < 0 ? value : value.slice(0, end)}`);
    if (!callout) continue;
    // The title is the whole first line, formatting included: the text after the marker and every inline node before
    // the line ends; the rest of the paragraph stays as the body (Codex review of 398b956, P3).
    const marker = /^\s*\[![^\]]+\][+-]?[ \t]*/.exec(value)?.[0] ?? "";
    const titled: MdNode[] = [];
    let rest: MdNode[] = [];
    const line = end < 0 ? value.slice(marker.length) : value.slice(marker.length, end);
    if (line) titled.push({ type: "text", value: line });
    if (end >= 0) {
      const tail = value.slice(end + 1);
      rest = [...(tail ? [{ type: "text", value: tail }] : []), ...kids.slice(1)];
    } else {
      let i = 1;
      for (; i < kids.length; i++) {
        const k = kids[i];
        if (k.type === "break") { i++; break; }
        const nl = k.type === "text" ? (k.value ?? "").indexOf("\n") : -1;
        if (nl >= 0) {
          if (nl > 0) titled.push({ type: "text", value: k.value!.slice(0, nl) });
          const tail = k.value!.slice(nl + 1);
          if (tail) rest.push({ type: "text", value: tail });
          i++;
          break;
        }
        // A node that goes on past the title line (bold over two lines) stays in the body (Codex re-review of 87a0a1f).
        if (k.position && first.position && k.position.end.line > first.position.start.line) break;
        titled.push(k);
      }
      rest = [...rest, ...kids.slice(i)];
    }
    const last = titled[titled.length - 1];
    if (last?.type === "text") last.value = (last.value ?? "").replace(/\s+$/, "");
    const shown = titled.some((n) => n.type !== "text" || n.value) ? titled : [{ type: "text", value: callout.title }];
    para.children = rest;
    const body = rest.length ? child.children! : child.children!.slice(1);
    // `[!multi-column]` whose body is only child callouts (at least two): a grid of them, the title a small caption
    // (MD-1 stage D). The child callouts were converted before this one, so they are told apart by their class.
    if (callout.label === "multi-column" && !rest.length && body.length >= COLUMNS_MIN && body.every(isCallout)) {
      const grid: MdNode = {
        type: "columnsGrid",
        data: { hName: "div", hProperties: { className: ["callout-columns-grid"], "data-columns": String(columnCount(body.length)) } },
        children: body,
      };
      const caption: MdNode[] = titled.some((n) => n.type !== "text" || n.value)
        ? [{ type: "columnsCaption", data: { hName: "div", hProperties: { className: ["callout-columns-caption"] } }, children: titled }]
        : [];
      child.data = { hName: "div", hProperties: { className: ["callout-columns"] } };
      child.children = [...caption, grid];
      continue;
    }
    const fold = callout.fold;
    child.data = {
      hName: fold ? "details" : "div",
      hProperties: {
        className: ["callout", `callout-${callout.type}`, ...(callout.label === "gallery" && pictureOnly(body) ? ["callout-gallery"] : [])],
        "data-callout": callout.type, ...(fold === "+" ? { open: true } : {}),
      },
    };
    const title: MdNode = {
      type: "calloutTitle",
      data: { hName: fold ? "summary" : "div", hProperties: { className: ["callout-title"] } },
      children: shown,
    };
    child.children = [title, ...body];
  }
}

export function remarkCallouts() {
  return (tree: MdNode) => walkCallouts(tree);
}

/** The URL prefix of a `![[picture.png]]`: the reading view finds the file in the notebook. */
export const WIKI_PICTURE = "wikipicture:";

/** `![[picture.png]]` becomes a picture; a paragraph that is only `![[Page]]` becomes an embed (`div[data-embed]`).
 *  An embed of a page inside other text stays text, and `remarkWikilinks` then makes it a link. */
function walkEmbeds(node: MdNode, source: string) {
  if (!node.children) return;
  node.children = node.children.flatMap((child): MdNode[] => {
    // A base's name or view can hold `_x_`, which Markdown has already made emphasis: its source span is read instead.
    const span = child.type === "paragraph" && child.children && !(child.children.length === 1 && child.children[0].type === "text")
      && child.position?.start.offset !== undefined && child.position.end.offset !== undefined ? source.slice(child.position.start.offset, child.position.end.offset).trim() : null;
    const spanned = span !== null && /^!\[\[[^\]\n]+\]\]$/.test(span) ? parseEmbed(span) : null;
    if (child.type === "paragraph" && spanned?.kind === "base") {
      return [{ type: "baseEmbed", data: { hName: "div", hProperties: { className: ["base-embed"], "data-base-embed": spanned.target } } }];
    }
    if (child.type === "paragraph" && child.children?.length === 1 && child.children[0].type === "text") {
      const embed = parseEmbed(child.children[0].value ?? "");
      if (embed?.kind === "page") {
        return [{ type: "pageEmbed", data: { hName: "div", hProperties: { className: ["page-embed"], "data-embed": embed.target, "data-heading": embed.heading ?? "", "data-block": embed.block ?? "" } } }];
      }
      // A base (OBS-2 stage I): a box the reading view fills with the view.
      if (embed?.kind === "base") {
        return [{ type: "baseEmbed", data: { hName: "div", hProperties: { className: ["base-embed"], "data-base-embed": embed.target } } }];
      }
      // A PDF page or a drawing (MD-1 stage C): a box the reading view fills with the embed's drawing.
      if (embed?.kind === "pdf" || embed?.kind === "drawing") {
        const rect = embed.kind === "pdf" && embed.rect ? [embed.rect.x, embed.rect.y, embed.rect.w, embed.rect.h].join(",") : "";
        return [{
          type: "mdEmbed",
          data: {
            hName: "div",
            hProperties: {
              className: ["md-embed"], "data-md-embed": embed.kind, "data-file": embed.file,
              ...(embed.kind === "pdf" ? { "data-page": String(embed.page), "data-rect": rect, "data-problem": embed.problem ?? "" } : {}),
            },
          },
        }];
      }
    }
    if (child.type === "text" && child.value?.includes("![[")) {
      const text = child.value;
      const out: MdNode[] = [];
      let at = 0;
      for (const m of text.matchAll(/!\[\[([^\]\n]+)\]\]/g)) {
        const embed = parseEmbed(m[0]);
        if (embed?.kind !== "picture") continue;
        if (m.index! > at) out.push({ type: "text", value: text.slice(at, m.index) });
        const alt = embed.width ? `${embed.alt}|${embed.width}${embed.height ? `x${embed.height}` : ""}` : embed.alt;
        out.push({ type: "image", url: WIKI_PICTURE + encodeURIComponent(embed.src), alt });
        at = m.index! + m[0].length;
      }
      if (!out.length) return [child];
      if (at < text.length) out.push({ type: "text", value: text.slice(at) });
      return out;
    }
    walkEmbeds(child, source);
    return [child];
  });
}

export function remarkEmbeds() {
  return (tree: MdNode, file?: { value?: unknown }) => walkEmbeds(tree, typeof file?.value === "string" ? file.value : "");
}

/** The table's formulas become their results (the cell's own text is the title), and a table named by a block id after it
 *  gets `data-table-id`, which the view picker reads (MD-1 stage E). The cells are read from the text by position, so a
 *  formula is not taken apart by Markdown (`=A1*B1*2` has two asterisks). */
function walkTables(node: MdNode, source: string) {
  if (!node.children) return;
  const kept: MdNode[] = [];
  for (const [i, child] of node.children.entries()) {
    if (child.type === "paragraph" && child.children?.length === 1 && child.children[0].type === "text" && child.children[0].value?.startsWith(TABLE_ID_MARK)) continue;
    kept.push(child);
    if (child.type !== "table") { walkTables(child, source); continue; }
    const cells = cellsOfMdast(child as unknown as MdTableLike, source);
    if (cells) {
      const shown = showCells(cells);
      child.children?.forEach((row, r) => row.children?.forEach((cell, c) => {
        const result = shown[r]?.[c];
        if (!result?.formula) return;
        cell.children = [{ type: "text", value: result.text }];
        cell.data = { ...cell.data, hProperties: { title: result.formula, ...(result.error ? { className: ["formula-error"] } : {}) } };
      }));
    }
    const next = node.children[i + 1];
    const id = next?.type === "paragraph" && next.children?.length === 1 && next.children[0].type === "text" ? next.children[0].value : undefined;
    if (id?.startsWith(TABLE_ID_MARK)) child.data = { ...child.data, hProperties: { "data-table-id": id.slice(TABLE_ID_MARK.length) } };
  }
  node.children = kept;
}

export function remarkTables() {
  return (tree: MdNode, file: { value: unknown }) => walkTables(tree, String(file.value));
}

/** Nodes whose text is not page text for a tag: code, raw HTML, and links (a pill inside a link would be a link in a link). */
const NO_TAGS = new Set(["code", "inlineCode", "html", "link", "linkReference", "definition", "yaml", "math", "inlineMath"]);

/** `#tag` in a text node becomes a pill (`span.tag-pill`, `data-tag` the name without `#`); the view makes it clickable. The rule
 *  is the index's (`tagSpans`). A text node that follows other inline text knows the character before it, so `a#b` stays text. */
function walkTags(node: MdNode, source: string) {
  if (!node.children || NO_TAGS.has(node.type)) return;
  const out: MdNode[] = [];
  node.children.forEach((child, i) => {
    const text = child.value ?? "";
    const raw = child.position ? source.slice(child.position.start.offset ?? 0, child.position.end.offset ?? 0) : "";
    if (child.type !== "text" || !text.includes("#") || raw.includes("\\#")) {
      walkTags(child, source);
      out.push(child);
      return;
    }
    const prev = node.children![i - 1];
    const before = !prev || prev.type === "break" ? "" : prev.type === "text" ? (prev.value ?? "").slice(-1) : "x";
    const spans = tagSpans(text, before);
    if (!spans.length) { out.push(child); return; }
    let at = 0;
    for (const span of spans) {
      if (span.from > at) out.push({ type: "text", value: text.slice(at, span.from) });
      out.push({
        type: "tag", data: { hName: "span", hProperties: { className: ["tag-pill"], "data-tag": span.tag } },
        children: [{ type: "text", value: text.slice(span.from, span.to) }],
      });
      at = span.to;
    }
    if (at < text.length) out.push({ type: "text", value: text.slice(at) });
  });
  node.children = out;
}

export function remarkTags() {
  return (tree: MdNode, file: { value: unknown }) => walkTags(tree, String(file.value));
}
