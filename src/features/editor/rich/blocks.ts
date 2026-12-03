// The block half of the rich page editor (NS-3A): tables, Mermaid fences, `$$` math, callouts, and paragraphs that are
// only a picture or an `![[embed]]`. CodeMirror takes block widgets and replacements that cross lines only from a state
// field, so these live here; inline marks are in `inline.ts`. A block holding the cursor or a selection shows its
// source. Blocks inside a list item or quote draw too (MD-1 stage B): the widget stands for the block's whole lines,
// container marks included, and is drawn inside boxes that show the containers (`nested.ts`, `NestedWidget`); a callout
// inside a list item or another callout keeps its lines and draws over them.
//
// The field keeps the page's top-level blocks. An edit redraws only the blocks around it: it rescans the syntax tree
// from the edit until a block matches the old list again (an opened fence can swallow the blocks after it), and a
// cursor move redraws only the blocks it entered or left. A new syntax tree without an edit, a new configuration and a
// refresh redraw everything.
import { syntaxTree } from "@codemirror/language";
import { MapMode, StateField, type ChangeDesc, type EditorState, type Range, type Text, type Transaction } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet, type WidgetType } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { galleryPictures, type MdSpec } from "../../embeds/markdown";
import { continuation, fenceKind, GALLERY_TITLE, parseFence } from "../../embeds/syntax";
import { DataviewWidget } from "./dataviewWidget";
import { idAfter, readViews, viewsOf, type PageViews } from "../../tables/views";
import { richContext, richDark, richLook, richRefresh, type RichContext } from "./context";
import { ColumnsWidget } from "./columnsWidget";
import { MdEmbedWidget, type EmbedMarks } from "./embedWidget";
import { chainWidths, headOf, marksOf, nestedBlock, outerMarksOf, levelsOf } from "./nested";
import { parseCallout, parseColumns, parseEmbed, type Embed } from "./parse";
import { CalloutTitleWidget, EmbedWidget, MathWidget, MermaidWidget, NestedWidget, NestMarkWidget, PictureWidget, TableWidget, toggleCallout, type TableMeta } from "./widgets";

/** A paragraph longer than this is never a lone picture or embed, so it is not sliced to check. */
const LONE_MAX = 4096;
/** The top-level blocks that can draw something. */
const KINDS = new Set(["FrontMatter", "Table", "FencedCode", "BlockMath", "Blockquote", "Paragraph", "BulletList", "OrderedList"]);
/** The containers whose blocks draw too. */
const CONTAINERS = new Set(["Blockquote", "BulletList", "OrderedList"]);

/** A top-level block and its whole lines. */
interface Block { name: string; from: number; to: number }

interface Blocks {
  deco: DecorationSet;
  /** Every top-level block of the page, in order. */
  blocks: readonly Block[];
  /** Starts of callouts whose fold the user flipped. */
  toggled: readonly number[];
  /** Bumped by `richRefresh`, so embeds read their page again. */
  stamp: number;
  /** The drawable blocks the selection is in: they show their source. */
  active: readonly Block[];
}

/** The top-level blocks from the first one ending at or after `from`, until `until` says to stop. */
function scan(state: EditorState, from: number, until: (b: Block) => boolean): { node: SyntaxNode; block: Block }[] {
  const out: { node: SyntaxNode; block: Block }[] = [];
  const top = syntaxTree(state).topNode;
  for (let node = from > 0 ? top.childAfter(from - 1) : top.firstChild; node; node = node.nextSibling) {
    const block = { name: node.name, from: state.doc.lineAt(node.from).from, to: state.doc.lineAt(node.to).to };
    if (until(block)) break;
    out.push({ node, block });
  }
  return out;
}

/** The index of the first block ending at or after `pos`. */
function firstEnding(blocks: readonly Block[], pos: number): number {
  let lo = 0, hi = blocks.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (blocks[mid].to < pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The drawable blocks the selection is in. */
function activeBlocks(state: EditorState, blocks: readonly Block[]): Block[] {
  const out: Block[] = [];
  const add = (b: Block) => { if (!out.some((o) => o.from === b.from && o.to === b.to && o.name === b.name)) out.push(b); };
  for (const r of state.selection.ranges) {
    for (let i = firstEnding(blocks, r.from); i < blocks.length && blocks[i].from <= r.to; i++) {
      const b = blocks[i];
      if (!KINDS.has(b.name)) continue;
      if (!out.includes(b)) out.push(b);
      if (CONTAINERS.has(b.name)) nestedActive(state, b, r.from, r.to, add);
    }
  }
  return out;
}

/** The blocks inside the container `b` that the selection `from` to `to` touches, and that draw something: they show
 *  their source while it is there, so a cursor moving between them redraws the container. */
function nestedActive(state: EditorState, b: Block, from: number, to: number, add: (b: Block) => void) {
  const { doc } = state;
  const lo = doc.lineAt(Math.max(from, b.from)).from, hi = doc.lineAt(Math.min(to, b.to)).to;
  syntaxTree(state).iterate({
    from: lo, to: hi,
    enter: (n) => {
      if (n.from < b.from || n.to > b.to) return;
      const kind = n.name;
      if (n.node.parent?.name === "Document") return;
      if (kind !== "Table" && kind !== "BlockMath" && kind !== "FencedCode" && kind !== "Blockquote" && kind !== "Paragraph") return;
      if (kind === "Blockquote" && !parseCallout(headOf(state, n.node))) return;
      if (kind === "Paragraph" && state.sliceDoc(n.from, n.from + 2) !== "![") return;
      const f = doc.lineAt(n.from).from, t = doc.lineAt(n.to).to;
      if (f <= hi && t >= lo) add({ name: `in:${kind}`, from: f, to: t });
    },
  });
}

const sameBlocks = (a: readonly Block[], b: readonly Block[]) =>
  a.length === b.length && a.every((x, i) => x.from === b[i].from && x.to === b[i].to && x.name === b[i].name);

const replaceBlock = (widget: WidgetType) => Decoration.replace({ widget, block: true });
const hide = Decoration.replace({});

/** A callout (a quote whose first line is `> [!type] Title`) at top level, inside a list item or quote, or inside
 *  another callout. `chain` is the containers around it; `outer` is the callout it sits in, when one is drawn around it. */
function callout(d: Draw, node: SyntaxNode, chain: readonly SyntaxNode[], outer: { active: boolean } | null, out: Range<Decoration>[]) {
  const { state } = d;
  const first = state.doc.lineAt(node.from);
  const c = parseCallout(headOf(state, node));
  if (!c) return;
  const last = state.doc.lineAt(node.to);
  const nested = chain.length > 0;
  // A list item's indent (and its marker) is not part of the callout: it is drawn as a margin.
  const levels = nested ? levelsOf(state, chain, node.from) : [];
  const widths = chainWidths(state, [...chain, node]);
  if (!levels) return;
  const own = [...chain, node];
  const active = !!outer?.active || state.selection.ranges.some((r) => r.from <= last.to && r.to >= first.from);
  const open = c.fold ? (c.fold === "+") !== d.toggled.includes(first.from) : true;
  const margin = outer ? 0 : levels.reduce((n, l) => n + (l.kind === "list" ? l.width : 0), 0);
  for (let n = first.number; n <= last.number; n++) {
    const line = state.doc.line(n);
    const edge = `${n === first.number ? "-first" : ""}${n === last.number || (!open && !active) ? "-last" : ""}`;
    const cls = outer
      ? `cm-callout-nest cm-callout-nest-${c.type}${edge.replace("-first", " cm-callout-nest-first").replace("-last", " cm-callout-nest-last")}`
      : `cm-callout cm-callout-${c.type}${n === first.number ? " cm-callout-first" : ""}${n === last.number || (!open && !active) ? " cm-callout-last" : ""}`;
    out.push(Decoration.line(margin ? { class: cls, attributes: { style: `margin-left:${margin}ch` } } : { class: cls }).range(line.from));
  }
  // The blocks in the body draw over their own lines; a hidden quote mark inside one would overlap its widget.
  const body: Range<Decoration>[] = [];
  if (open || active) walk(d, node, own, { active }, body);
  if (!active) {
    const titleFrom = nested ? node.from : first.from;
    if (nested && !outer && node.from > first.from) {
      const marker = [...levels].reverse().find((l) => l.kind === "list" && l.marker);
      out.push((marker && marker.kind === "list" ? Decoration.replace({ widget: new NestMarkWidget(marker.marker) }) : hide).range(first.from, node.from));
    }
    out.push(Decoration.replace({ widget: new CalloutTitleWidget(c, open) }).range(titleFrom, first.to));
    if (!open) {
      if (last.number > first.number) out.push(hide.range(first.to, last.to));
      return;
    }
    const covered = body.filter((r) => r.value.spec.block);
    for (let n = first.number + 1; n <= last.number; n++) {
      const line = state.doc.line(n);
      if (covered.some((r) => r.from <= line.from && r.to >= line.to)) continue;
      const end = marksOf(state, own, line, widths);
      const base = outer ? outerMarksOf(state, own, line, widths) : 0;
      if (end !== null && base !== null && end > base) out.push(hide.range(line.from + base, line.from + end));
    }
  }
  out.push(...body);
}

/** The drawable blocks among the children of the container `node` (a list, list item or quote). `chain` is the
 *  containers from the top-level block down to `node`, itself included when it is an item or quote. */
function walk(d: Draw, node: SyntaxNode, chain: readonly SyntaxNode[], outer: { active: boolean } | null, out: Range<Decoration>[]) {
  for (let c = node.firstChild; c; c = c.nextSibling) {
    switch (c.name) {
      case "BulletList": case "OrderedList": walk(d, c, chain, outer, out); break;
      case "ListItem": walk(d, c, [...chain, c], outer, out); break;
      case "Blockquote": quote(d, c, chain, outer, out); break;
      case "Table": case "BlockMath": case "FencedCode": case "Paragraph": leaf(d, c, chain, out); break;
    }
  }
}

/** A quote: a callout when it opens like one, else only the blocks inside it. */
function quote(d: Draw, node: SyntaxNode, chain: readonly SyntaxNode[], outer: { active: boolean } | null, out: Range<Decoration>[]) {
  const head = parseCallout(headOf(d.state, node));
  if (!head) { walk(d, node, [...chain, node], outer, out); return; }
  // A gallery of pictures is a widget; with the cursor in it, or when it is not only pictures, it is an ordinary callout.
  if (head.label === "gallery" && gallery(d, node, chain, head.title, out)) return;
  // A `[!multi-column]` callout of child callouts is a grid widget; with the cursor in it, or when it is not a layout, an ordinary callout.
  if (head.label === "multi-column" && columns(d, node, chain, out)) return;
  callout(d, node, chain, outer, out);
}

/** The marks the lines of a block carry from the containers around it. */
function marksFor(source: string, lens: readonly number[]): EmbedMarks {
  const lines = source.split("\n");
  const first = lines[0].slice(0, lens[0]);
  // The marks of a line with text on it: a blank line right after the opener may carry none (a list item's blank line).
  const at = lines.findIndex((l, i) => i > 0 && l.slice(lens[i]).trim() !== "");
  return { first, rest: at > 0 ? lines[at].slice(0, lens[at]) : continuation(first) };
}

/** What a lone `![[x.pdf#page=3]]` or `![[x.excalidraw]]` asks to have drawn, or null for another embed. */
const embedSpec = (embed: Embed | null): MdSpec | null => (embed?.kind === "pdf" || embed?.kind === "drawing" ? embed : null);

/** A `> [!gallery]` callout whose lines are all pictures, as a gallery widget; false when it is not drawn as one. */
function gallery(d: Draw, node: SyntaxNode, chain: readonly SyntaxNode[], title: string, out: Range<Decoration>[]): boolean {
  const { state, ctx } = d;
  if (!ctx) return false;
  const at = nestedBlock(state, chain, node);
  if (!at) return false;
  const { from, to, lens, levels } = at;
  if (state.selection.ranges.some((r) => r.from <= to && r.to >= from)) return false;
  const source = state.sliceDoc(from, to);
  const lines = source.split("\n").map((l, i) => l.slice(lens[i]));
  // Each line without its own quote mark; the first is the callout's title line.
  const inner = lines.map((l) => l.replace(/^ {0,3}> ?/, ""));
  const body = inner.slice(1).filter((l) => l.trim());
  const pictures = galleryPictures(body, parseEmbed);
  if (!pictures.length || pictures.length !== body.length) return false;
  const spec: MdSpec = { kind: "gallery", pictures, title: title === GALLERY_TITLE ? "" : title };
  out.push(replaceBlock(new NestedWidget(new MdEmbedWidget(spec, source, lines, [], ctx, d.stamp, marksFor(source, lens)), levels)).range(from, to));
  return true;
}

/** A `> [!multi-column]` callout whose child callouts are its columns (MD-1 stage D), as a grid widget; false when it is
 *  not drawn as one. */
function columns(d: Draw, node: SyntaxNode, chain: readonly SyntaxNode[], out: Range<Decoration>[]): boolean {
  const { state, ctx } = d;
  if (!ctx) return false;
  const at = nestedBlock(state, chain, node);
  if (!at) return false;
  const { from, to, lens, levels } = at;
  if (state.selection.ranges.some((r) => r.from <= to && r.to >= from)) return false;
  const source = state.sliceDoc(from, to);
  const own = source.split("\n");
  // Each line without the marks of its containers and of the outer callout.
  const layout = parseColumns(own.map((l, i) => l.slice(lens[i]).replace(/^ {0,3}> ?/, "")));
  if (!layout) return false;
  const starts: number[] = [];
  own.reduce((n, l) => { starts.push(n); return n + l.length + 1; }, 0);
  const cols = layout.columns.map((c) => ({ text: c.lines.join("\n"), cursor: starts[c.at] + own[c.at].length }));
  out.push(replaceBlock(new NestedWidget(new ColumnsWidget(layout.caption, cols, source, ctx, d.dark, d.stamp), levels)).range(from, to));
  return true;
}

/** A table, `$$` block, Mermaid fence, or lone picture or embed inside a list item or quote: a widget over the block's
 *  whole lines (the container marks are part of them) drawn inside boxes for the containers, unless the selection is in it. */
function leaf(d: Draw, node: SyntaxNode, chain: readonly SyntaxNode[], out: Range<Decoration>[]) {
  const { state, ctx } = d;
  const name = node.name;
  if (name === "Paragraph" && (!ctx || state.sliceDoc(node.from, node.from + 2) !== "![" || node.to - node.from > LONE_MAX)) return;
  if (name === "FencedCode") {
    const info = node.getChild("CodeInfo");
    const word = info ? state.sliceDoc(info.from, info.to).trim().toLowerCase() : "";
    if (word !== "mermaid" && !(ctx && fenceKind(word)) && !(ctx?.renderQuery && (word === "dataview" || word === "tasks" || word === "base"))) return;
  }
  const at = nestedBlock(state, chain, node);
  if (!at) return;
  const { from, to, lens, levels } = at;
  if (state.selection.ranges.some((r) => r.from <= to && r.to >= from)) return;
  const source = state.sliceDoc(from, to);
  const lines = source.split("\n").map((l, i) => l.slice(lens[i]));
  const lead = source.slice(0, lens[0]);
  const draw = (widget: WidgetType) => out.push(replaceBlock(new NestedWidget(widget, levels)).range(from, to));
  switch (name) {
    case "Table": {
      const rest = lines.length > 1 ? source.split("\n")[1].slice(0, lens[1]) : lead;
      draw(new TableWidget(source, state.readOnly, { lens, first: lead, rest }));
      return;
    }
    case "FencedCode": {
      const closed = node.getChildren("CodeMark").length >= 2;
      const body = lines.slice(1, closed ? -1 : undefined);
      const info = node.getChild("CodeInfo");
      const kind = ctx && info ? fenceKind(state.sliceDoc(info.from, info.to)) : null;
      if (kind && ctx) {
        // A fence of a kind of embed with no key line is an ordinary code block: nothing is drawn over it.
        const spec = parseFence(kind, body);
        if (spec) draw(new MdEmbedWidget(spec, source, lines, body, ctx, d.stamp, marksFor(source, lens)));
        return;
      }
      const queryWord = ctx?.renderQuery && info ? state.sliceDoc(info.from, info.to).trim().toLowerCase() : "";
      if (ctx?.renderQuery && (queryWord === "dataview" || queryWord === "tasks" || queryWord === "base")) {
        draw(new DataviewWidget(body.join("\n"), source, ctx, queryWord));
        return;
      }
      draw(new MermaidWidget(body.join("\n"), d.dark));
      return;
    }
    case "BlockMath": {
      const m = /^\s*\$\$([\s\S]*?)\$\$\s*$/.exec(lines.join("\n")) ?? /^\s*\$\$([\s\S]*)$/.exec(lines.join("\n"));
      draw(new MathWidget((m?.[1] ?? "").trim(), true));
      return;
    }
    case "Paragraph": {
      if (lines.length !== 1) return;
      const embed = parseEmbed(lines[0]);
      if (!embed || !ctx) return;
      const spec = embedSpec(embed);
      if (spec) { draw(new MdEmbedWidget(spec, source, lines, [], ctx, d.stamp, marksFor(source, lens))); return; }
      if (embed.kind === "pdf" || embed.kind === "drawing") return;
      if (embed.kind === "base") { if (ctx.renderQuery) draw(new DataviewWidget(embed.target, source, ctx, "baseEmbed", d.stamp)); return; }
      draw(embed.kind === "picture"
        ? new PictureWidget(source, ctx.pictureUrl(embed.src, embed.wiki), embed.alt, embed.width, true, embed.src, lead)
        : new EmbedWidget(embed.target, embed.heading, ctx, d.stamp, embed.block));
    }
  }
}

interface Draw { state: EditorState; ctx: RichContext | null; dark: boolean; toggled: readonly number[]; stamp: number; views?: PageViews }

/** Where the page's front matter ends (the end of its closing line), or -1 when it has none. */
export function frontEnd(doc: Text): number {
  if (doc.line(1).text.replace(/^\ufeff/, "").trimEnd() !== "---") return -1;
  for (let n = 2; n <= Math.min(doc.lines, 2000); n++) {
    const line = doc.line(n);
    const t = line.text.trimEnd();
    if (t === "---" || t === "...") return line.to;
  }
  return -1;
}

/** The block id of the top-level table that ends at `to`, with the views the front matter holds for it. */
function tableMeta(d: Draw, to: number): TableMeta {
  const { doc } = d.state;
  const after: string[] = [];
  for (let n = doc.lineAt(to).number + 1; n <= Math.min(doc.lines, doc.lineAt(to).number + 3); n++) after.push(doc.line(n).text);
  const id = idAfter(after);
  if (!id) return { id: null, views: [] };
  const end = frontEnd(doc);
  d.views ??= end < 0 ? readViews("") : readViews(doc.sliceString(0, end));
  return { id, views: viewsOf(d.views, id) };
}

/** The decorations of one top-level block. */
function draw(d: Draw, node: SyntaxNode, { from, to }: Block, out: Range<Decoration>[]) {
  const { state, ctx } = d;
  const active = state.selection.ranges.some((r) => r.from <= to && r.to >= from);
  switch (node.name) {
    case "FrontMatter":
      // YAML, drawn as plain source: nothing in it is Markdown.
      for (let n = state.doc.lineAt(from).number; n <= state.doc.lineAt(to).number; n++) out.push(Decoration.line({ class: "cm-rich-front" }).range(state.doc.line(n).from));
      return;
    case "Table":
      if (!active) out.push(replaceBlock(new TableWidget(state.sliceDoc(from, to), state.readOnly, undefined, tableMeta(d, to))).range(from, to));
      return;
    case "FencedCode": {
      const info = node.getChild("CodeInfo");
      const lang = info ? state.sliceDoc(info.from, info.to).trim().toLowerCase() : "";
      const kind = ctx && info ? fenceKind(lang) : null;
      const fenceText = node.getChild("CodeText");
      const fenceBody = fenceText ? state.sliceDoc(fenceText.from, fenceText.to).split("\n") : [];
      const spec = kind && ctx && !active ? parseFence(kind, fenceBody) : null;
      if (spec && ctx) {
        const source = state.sliceDoc(from, to);
        out.push(replaceBlock(new MdEmbedWidget(spec, source, source.split("\n"), fenceBody, ctx, d.stamp, { first: "", rest: "" })).range(from, to));
        return;
      }
      if ((lang === "dataview" || lang === "tasks" || lang === "base") && ctx?.renderQuery && !active) {
        const source = state.sliceDoc(from, to);
        out.push(replaceBlock(new DataviewWidget(fenceBody.join("\n"), source, ctx, lang)).range(from, to));
        return;
      }
      if (lang === "mermaid" && !active) {
        const text = node.getChild("CodeText");
        out.push(replaceBlock(new MermaidWidget(text ? state.sliceDoc(text.from, text.to) : "", d.dark)).range(from, to));
        return;
      }
      const firstLine = state.doc.lineAt(from).number, lastLine = state.doc.lineAt(to).number;
      for (let n = firstLine; n <= lastLine; n++) {
        const cls = `cm-rich-fence${n === firstLine ? " cm-rich-fence-first" : ""}${n === lastLine ? " cm-rich-fence-last" : ""}`;
        out.push(Decoration.line({ class: cls, attributes: n === firstLine && lang ? { "data-lang": lang } : {} }).range(state.doc.line(n).from));
      }
      return;
    }
    case "BlockMath":
      if (!active) {
        const marks = node.getChildren("BlockMathMark");
        const inner = marks.length === 2 ? state.sliceDoc(marks[0].to, marks[1].from) : state.sliceDoc(node.from + 2, node.to);
        out.push(replaceBlock(new MathWidget(inner.trim(), true)).range(from, to));
      }
      return;
    case "Blockquote":
      quote(d, node, [], null, out);
      return;
    case "BulletList": case "OrderedList":
      walk(d, node, [], null, out);
      return;
    case "Paragraph": {
      if (active || !ctx || to - from > LONE_MAX || state.sliceDoc(node.from, node.from + 2) !== "![") return;
      const source = state.sliceDoc(from, to);
      const embed = parseEmbed(source);
      if (!embed) return;
      const spec = embedSpec(embed);
      if (spec) { out.push(replaceBlock(new MdEmbedWidget(spec, source, [source], [], ctx, d.stamp, { first: "", rest: "" })).range(from, to)); return; }
      if (embed.kind === "pdf" || embed.kind === "drawing") return;
      if (embed.kind === "base") {
        if (ctx.renderQuery) out.push(replaceBlock(new DataviewWidget(embed.target, source, ctx, "baseEmbed", d.stamp)).range(from, to));
        return;
      }
      out.push(replaceBlock(embed.kind === "picture"
        ? new PictureWidget(source, ctx.pictureUrl(embed.src, embed.wiki), embed.alt, embed.width, true, embed.src)
        : new EmbedWidget(embed.target, embed.heading, ctx, d.stamp, embed.block)).range(from, to));
    }
  }
}

const drawing = (state: EditorState, toggled: readonly number[], stamp: number): Draw =>
  ({ state, ctx: state.facet(richContext), dark: state.facet(richDark)(), toggled, stamp });

/** Every block decoration of the page. */
function full(state: EditorState, toggled: readonly number[], stamp: number): Blocks {
  const d = drawing(state, toggled, stamp);
  const out: Range<Decoration>[] = [];
  const found = scan(state, 0, () => false);
  for (const { node, block } of found) if (KINDS.has(node.name)) draw(d, node, block, out);
  const blocks = found.map((f) => f.block);
  return { deco: Decoration.set(out, true), blocks, toggled, stamp, active: activeBlocks(state, blocks) };
}

/** Redraw the blocks in the ranges `dirty` (positions in the new page); `blocks` and `deco` are already mapped to it. */
function redraw(d: Draw, blocks: readonly Block[], deco: DecorationSet, dirty: [number, number][]): { blocks: readonly Block[]; deco: DecorationSet } {
  // Merged, then done from the last range back, so the indexes of earlier ranges stay valid.
  // Each range first grows to the whole top-level blocks it touches, so many edits inside one list (Replace All) are one
  // range and the list is walked, and decorated, once.
  dirty = dirty.map(([lo, hi]): [number, number] => {
    // A paragraph right after a table may be its block id (`^costs`): the table is drawn again with it.
    // An edit on the line after the id can join it to a longer paragraph, so the paragraph before the edit counts too.
    const next = firstEnding(blocks, lo);
    for (const p of [next, next - 1]) {
      const b = blocks[p];
      if (p > 0 && b?.name === "Paragraph" && blocks[p - 1].name === "Table" && (p === next ? b.from <= hi : lo - b.to <= 3)) lo = Math.min(lo, blocks[p - 1].from);
    }
    for (let i = firstEnding(blocks, lo); i < blocks.length && blocks[i].from <= hi; i++) {
      lo = Math.min(lo, blocks[i].from);
      hi = Math.max(hi, blocks[i].to);
    }
    return [lo, hi];
  });
  dirty.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const r of dirty) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  let list = blocks;
  const add: Range<Decoration>[] = [];
  const cleared: [number, number][] = [];
  for (const [lo, hi] of merged.reverse()) {
    const i0 = firstEnding(list, lo);
    const start = Math.min(lo, list[i0]?.from ?? lo);
    let j = i0;
    // Rescan until a block past the range is one the page already had, at the same place.
    const fresh = scan(d.state, start, (b) => {
      if (b.from <= hi) return false;
      while (j < list.length && list[j].from < b.from) j++;
      const old = list[j];
      return !!old && old.from === b.from && old.to === b.to && old.name === b.name;
    });
    const end = Math.max(hi, fresh.length ? fresh[fresh.length - 1].block.to : hi);
    let k = i0;
    while (k < list.length && list[k].from <= end) k++;
    // An old block may reach past the rescanned ones (into lines that are blank now): its marks go too.
    const clearTo = Math.max(end, k > i0 ? list[k - 1].to : end);
    for (const { node, block } of fresh) if (KINDS.has(node.name)) draw(d, node, block, add);
    list = [...list.slice(0, i0), ...fresh.map((f) => f.block), ...list.slice(k)];
    cleared.push([Math.min(start, fresh[0]?.block.from ?? start), clearTo]);
  }
  for (const [from, to] of cleared) deco = deco.update({ filterFrom: from, filterTo: to, filter: (f) => f < from || f > to });
  return { blocks: list, deco: deco.update({ add, sort: true }) };
}

const mapBlock = (b: Block, changes: ChangeDesc): Block => ({ name: b.name, from: changes.mapPos(b.from, 1), to: Math.max(changes.mapPos(b.from, 1), changes.mapPos(b.to, -1)) });

function update(value: Blocks, tr: Transaction): Blocks {
  let { toggled, stamp } = value;
  let everything = tr.reconfigured || (!tr.docChanged && syntaxTree(tr.startState) !== syntaxTree(tr.state));
  const dirty: [number, number][] = [];
  if (tr.docChanged && toggled.length) {
    toggled = toggled.map((p) => tr.changes.mapPos(p, 1, MapMode.TrackDel)).filter((p): p is number => p !== null);
  }
  for (const e of tr.effects) {
    if (e.is(toggleCallout)) {
      toggled = toggled.includes(e.value) ? toggled.filter((p) => p !== e.value) : [...toggled, e.value];
      dirty.push([e.value, e.value]);
    } else if (e.is(richRefresh)) { stamp++; everything = true; }
    else if (e.is(richLook)) everything = true; // embeds keep their stamp, so only the diagrams are new widgets
  }
  // The views of a table are in the front matter, so a change there redraws every table.
  if (!everything && tr.docChanged) {
    const before = frontEnd(tr.startState.doc), after = frontEnd(tr.state.doc);
    if (before >= 0 || after >= 0) tr.changes.iterChangedRanges((fa, _ta, fb) => { if (fa <= before || fb <= after) everything = true; });
  }
  if (everything) return full(tr.state, toggled, stamp);
  if (!tr.docChanged && !dirty.length) {
    if (!tr.selection) return value;
    const active = activeBlocks(tr.state, value.blocks);
    if (sameBlocks(active, value.active)) return value;
  }
  const blocks = tr.docChanged ? value.blocks.map((b) => mapBlock(b, tr.changes)) : value.blocks;
  const deco = tr.docChanged ? value.deco.map(tr.changes) : value.deco;
  if (tr.docChanged) tr.changes.iterChangedRanges((_fa, _ta, from, to) => { dirty.push([from, to]); });
  // Blocks the cursor left show their widgets again; blocks it entered show their source.
  for (const b of value.active) {
    const m = tr.docChanged ? mapBlock(b, tr.changes) : b;
    dirty.push([m.from, m.to]);
  }
  for (const r of tr.state.selection.ranges) dirty.push([r.from, r.to]);
  const done = redraw(drawing(tr.state, toggled, stamp), blocks, deco, dirty);
  return { ...done, toggled, stamp, active: activeBlocks(tr.state, done.blocks) };
}

export const richBlocks = StateField.define<Blocks>({
  create: (state) => full(state, [], 0),
  update,
  provide: (field) => EditorView.decorations.from(field, (v) => v.deco),
});

/** Every block decoration of the page drawn from scratch, for tests. */
export const buildBlocks = (state: EditorState, toggled: readonly number[] = [], stamp = 0) => full(state, toggled, stamp).deco;

/** The ranges the block field replaced, so the inline half leaves them alone. */
export function replacedBlocks(state: EditorState): DecorationSet {
  return state.field(richBlocks, false)?.deco ?? Decoration.none;
}
