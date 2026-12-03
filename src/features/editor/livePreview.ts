// Obsidian-style live preview for CodeMirror 6: Markdown markup is hidden except on the lines being edited,
// task boxes become clickable checkboxes, rules become lines, and [[links]] show as links (Ctrl+click opens).
import { syntaxTree } from "@codemirror/language";
import type { EditorState, Range } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, WidgetType } from "@codemirror/view";
import { clickTarget, previewTarget, wikilinks } from "../../lib/note";
import { lineFields } from "../notes/inlineFields";
import { isoDate, tickAnyLines } from "../notes/tasks";
import { modKey } from "../../lib/platform";
import { openTag } from "../tags/openTag";
import { tagSpans } from "../tags/tagRule";
import { richContext } from "./rich/context";
import { isPicture } from "./rich/parse";

const hide = Decoration.replace({});

/** The one change that turns `before` (a line starting at `from`) into `after`: what lies between their common start and end. */
function lineEdit(before: string, after: string, from: number): { from: number; to: number; insert: string }[] {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  return head === before.length && head === after.length ? [] : [{ from: from + head, to: from + before.length - tail, insert: after.slice(head, after.length - tail) }];
}

class CheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean, readonly pos: number) { super(); }
  eq(other: CheckboxWidget) { return other.checked === this.checked && other.pos === this.pos; }
  toDOM(view: EditorView) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = this.checked;
    box.className = "cm-task";
    box.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const line = view.state.doc.lineAt(this.pos);
      const next = tickAnyLines(line.text, !this.checked, isoDate(new Date()));
      if (next === null) {
        view.dispatch({ changes: { from: this.pos, to: this.pos + 3, insert: this.checked ? "[ ]" : "[x]" } });
        return;
      }
      // A recurring task becomes two lines (the next one above): insert that one and change the ticked line where it differs.
      const changes = [];
      if (next.length === 2) changes.push({ from: line.from, insert: next[0] + String.fromCharCode(10) });
      changes.push(...lineEdit(line.text, next[next.length - 1], line.from));
      view.dispatch({ changes });
    });
    return box;
  }
  ignoreEvent() { return true; }
}

class BulletWidget extends WidgetType {
  eq() { return true; }
  toDOM() { const el = document.createElement("span"); el.className = "cm-bullet"; el.textContent = "•"; return el; }
}

class RuleWidget extends WidgetType {
  eq() { return true; }
  toDOM() { const el = document.createElement("span"); el.className = "cm-rule"; return el; }
}

/** Line numbers that hold a cursor or selection; their markup stays visible for editing. */
function activeLines(state: EditorState): Set<number> {
  const lines = new Set<number>();
  for (const r of state.selection.ranges) {
    for (let l = state.doc.lineAt(r.from).number; l <= state.doc.lineAt(r.to).number; l++) lines.add(l);
  }
  return lines;
}

export const CODE = new Set(["FencedCode", "CodeBlock", "InlineCode", "CodeText"]);
/** Nodes whose text is not page text: code, and what the rich syntax reads as comments or math. */
const NOT_TEXT = new Set([...CODE, "CodeMark", "Comment", "InlineMath", "BlockMath", "HTMLBlock", "CommentBlock"]);

/** The first position after the front matter block (0 when the page has none): its lines are properties, not text. */
function frontEnd(state: EditorState): number {
  const doc = state.doc;
  if (doc.lines < 2 || !/^---\s*$/.test(doc.line(1).text)) return 0;
  for (let n = 2; n <= doc.lines; n++) if (/^(---|\.\.\.)\s*$/.test(doc.line(n).text)) return n < doc.lines ? doc.line(n + 1).from : doc.length + 1;
  return 0;
}

function build(view: EditorView): DecorationSet {
  const { state } = view;
  const active = activeLines(state);
  const touches = (from: number, to: number) => {
    for (let l = state.doc.lineAt(from).number; l <= state.doc.lineAt(to).number; l++) if (active.has(l)) return true;
    return false;
  };
  const deco: Range<Decoration>[] = [];
  const tree = syntaxTree(state);
  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from, to,
      enter: (node) => {
        const name = node.name;
        const heading = /^ATXHeading(\d)$/.exec(name);
        if (heading) {
          deco.push(Decoration.line({ class: `cm-h cm-h${heading[1]}` }).range(state.doc.lineAt(node.from).from));
        } else if (name === "HeaderMark") {
          if (!touches(node.from, node.to)) deco.push(hide.range(node.from, Math.min(node.to + 1, state.doc.lineAt(node.from).to)));
        } else if (name === "EmphasisMark" || name === "CodeMark" || name === "StrikethroughMark") {
          const parent = node.node.parent;
          if (parent && parent.name !== "FencedCode" && !touches(parent.from, parent.to)) deco.push(hide.range(node.from, node.to));
        } else if (name === "Link" && !touches(node.from, node.to) && !(node.node.getChild("URL") === null && state.sliceDoc(node.from, node.to).includes("::"))) {
          // (A `[key:: value]` with no address is an inline field, drawn by `addFields`, not a link.)
          // [label](url "title") shows just the label: hide "[" and everything from "]" on.
          const marks = node.node.getChildren("LinkMark");
          if (marks.length >= 2 && marks[0].to < marks[1].from) {
            deco.push(hide.range(marks[0].from, marks[0].to));
            deco.push(Decoration.mark({ class: "cm-link" }).range(marks[0].to, marks[1].from));
            deco.push(hide.range(marks[1].from, node.to));
          }
        } else if (name === "TaskMarker") {
          if (!touches(node.from, node.to)) {
            const checked = state.sliceDoc(node.from + 1, node.from + 2) !== " ";
            deco.push(Decoration.replace({ widget: new CheckboxWidget(checked, node.from) }).range(node.from, node.to));
          }
        } else if (name === "ListMark") {
          const task = node.node.parent?.getChild("Task");
          if (touches(node.from, node.to)) { /* keep the marker editable */ }
          else if (task) deco.push(hide.range(node.from, Math.min(node.to + 1, task.from)));
          else if (node.node.parent?.parent?.name === "BulletList") {
            deco.push(Decoration.replace({ widget: new BulletWidget() }).range(node.from, node.to));
          }
        } else if (name === "HorizontalRule") {
          if (!touches(node.from, node.to)) deco.push(Decoration.replace({ widget: new RuleWidget() }).range(node.from, node.to));
        } else if (name === "Blockquote") {
          for (let pos = node.from; pos <= node.to;) {
            const line = state.doc.lineAt(pos);
            deco.push(Decoration.line({ class: "cm-quote" }).range(line.from));
            pos = line.to + 1;
          }
        }
      },
    });
    // [[links]] are not Markdown syntax, so they are found by the same pattern LM uses.
    const text = state.sliceDoc(from, to);
    // The rich page editor draws `![[picture.png]]` itself (NS-3A).
    const rich = state.facet(richContext) !== null;
    for (const link of wikilinks(text)) {
      const a = from + link.from, b = from + link.to;
      if (CODE.has(tree.resolveInner(a, 1).name)) continue;
      if (rich && text[link.from - 1] === "!" && isPicture(link.target)) continue;
      if (touches(a, b)) { deco.push(Decoration.mark({ class: "cm-wikilink-source" }).range(a, b)); continue; }
      const inner = text.slice(link.from + 2, link.to - 2);
      const pipe = inner.indexOf("|");
      const shown = pipe >= 0 ? a + 2 + pipe + 1 : a + 2;
      if (shown >= b - 2) continue;
      deco.push(hide.range(a, shown));
      deco.push(Decoration.mark({
        class: "cm-wikilink", attributes: { "data-wikilink": clickTarget(link), "data-preview": previewTarget(link), title: `${modKey()}+click to open, ${modKey()}+hover to preview` },
      }).range(shown, b - 2));
      deco.push(hide.range(b - 2, b));
    }
    addTags(state, tree, from, to, deco);
    addFields(state, tree, from, to, deco);
  }
  return Decoration.set(deco, true);
}

/** `#tag`s outside code, links, addresses and the front matter, as pills; a tag the cursor is in shows as typed. */
function addTags(state: EditorState, tree: ReturnType<typeof syntaxTree>, from: number, to: number, deco: Range<Decoration>[]) {
  const skip = frontEnd(state);
  for (let pos = from; pos <= to;) {
    const line = state.doc.lineAt(pos);
    pos = line.to + 1;
    if (line.from < skip || !line.text.includes("#") || NOT_TEXT.has(tree.resolveInner(line.from, 1).name)) continue;
    for (const span of tagSpans(line.text)) {
      const a = line.from + span.from, b = line.from + span.to;
      if (NOT_TEXT.has(tree.resolveInner(a, 1).name)) continue;
      if (state.selection.ranges.some((r) => r.from <= b && r.to >= a)) continue;
      deco.push(Decoration.mark({ class: "cm-tag", attributes: { "data-tag": span.tag, title: `Search for #${span.tag}` } }).range(a, b));
    }
  }
}

/** Inline fields (`key:: value`, `[key:: value]`, `(key:: value)`) outside code and the front matter, drawn as a pill; a field the
 *  cursor is in shows as typed (OBS-2). The rule is `lineFields`, the index's. */
function addFields(state: EditorState, tree: ReturnType<typeof syntaxTree>, from: number, to: number, deco: Range<Decoration>[]) {
  const skip = frontEnd(state);
  for (let pos = from; pos <= to;) {
    const line = state.doc.lineAt(pos);
    pos = line.to + 1;
    if (line.from < skip || !line.text.includes("::") || NOT_TEXT.has(tree.resolveInner(line.from, 1).name)) continue;
    for (const span of lineFields(line.text).fields) {
      const a = line.from + span.from, b = line.from + span.to;
      if (NOT_TEXT.has(tree.resolveInner(a, 1).name)) continue;
      if (state.selection.ranges.some((r) => r.from <= b && r.to >= a)) continue;
      deco.push(Decoration.mark({ class: "cm-dv-field", attributes: { title: `${span.key}: ${span.value}` } }).range(a, b));
    }
  }
}

const livePreviewPlugin = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) { this.decorations = build(view); }
  update(u: ViewUpdate) {
    if (u.docChanged || u.viewportChanged || u.selectionSet || syntaxTree(u.startState) !== syntaxTree(u.state)) this.decorations = build(u.view);
  }
}, { decorations: (v) => v.decorations });

/** A click on a drawn tag opens notebook search for it (a click with Shift, Alt or the link key places the cursor instead). */
const tagClicks = EditorView.domEventHandlers({
  mousedown: (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-tag]");
    if (!el || e.button !== 0 || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return false;
    e.preventDefault();
    // The search panel closes on a mousedown outside it; this one opens it.
    e.stopPropagation();
    openTag(el.dataset.tag!);
    return true;
  },
});

export const livePreview = [livePreviewPlugin, tagClicks];
