// The pieces the rich page editor (NS-3A) draws in place of Markdown source: pictures, math, Mermaid diagrams,
// embedded pages, callout titles, footnote marks and the table grid. A widget that edits the page finds its source
// again at the time of the edit (`sourceAt`), so a widget kept across edits above it never writes at an old position.
import { StateEffect } from "@codemirror/state";
import { EditorView, WidgetType } from "@codemirror/view";
import { webImageNote } from "../../../lib/webImage";
import { renderMath } from "../../../ui/Math";
import { diagramClick, drawMermaid, skipReason } from "../../../ui/Mermaid";
import { cellsOfModel, showCells, type Shown } from "../../tables/sheet";
import { FILTER_OPS, idsOf, newId, viewRows, writeViews, type FilterOp, type View } from "../../tables/views";
import { richContext, type RichContext } from "./context";
import { block, section, withWidth, type Callout } from "./parse";
import * as T from "./tables";

/** Flip a foldable callout open or closed; the value is the start of its first line. */
export const toggleCallout = StateEffect.define<number>();

/** Where a widget's source starts now, or null when the page no longer holds that source there. */
export function sourceAt(view: EditorView, dom: HTMLElement, source: string): number | null {
  let from: number;
  try { from = view.posAtDOM(dom); } catch { return null; }
  return view.state.sliceDoc(from, from + source.length) === source ? from : null;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};

/** The narrowest and widest a picture may be made, and what one arrow key press changes the width by, in pixels. */
const MIN_PICTURE = 32, MAX_PICTURE = 2000, PICTURE_STEP = 16;

/** A picture: its source replaced by the picture, with a handle that writes the width (`|300`) back. */
export class PictureWidget extends WidgetType {
  /** `src` is the picture's own address, for the note that says a web picture is not shown (REG-30). */
  constructor(readonly source: string, readonly url: string | null, readonly alt: string, readonly width: number | undefined, readonly block: boolean, readonly src = "",
    /** The container prefix (`- `, `> `) in front of the picture on its line, when the widget stands for the whole line of a picture inside a list item or quote. */
    readonly lead = "") { super(); }
  eq(o: PictureWidget) { return o.source === this.source && o.url === this.url && o.block === this.block && o.lead === this.lead; }
  /** The source with its width set, the container prefix kept. */
  private written(width: number | null) { return this.lead + withWidth(this.source.slice(this.lead.length), width); }
  get estimatedHeight() { return this.block ? 200 : -1; }
  toDOM(view: EditorView) {
    const box = el(this.block ? "div" : "span", this.block ? "cm-rich-picture cm-rich-block" : "cm-rich-picture");
    const note = webImageNote(this.src);
    const missing = () => { box.replaceChildren(el("span", "cm-rich-missing", `[${this.alt || "picture"}]${note ? ` ${note}` : ""}`)); box.title = this.source; };
    if (!this.url) { missing(); return box; }
    const img = el("img");
    img.src = this.url;
    img.alt = this.alt;
    img.loading = "lazy";
    img.draggable = false;
    if (this.width) img.style.width = `${this.width}px`;
    img.addEventListener("error", missing);
    const handle = el("span", "cm-rich-resize");
    // Without a drag (WCAG 2.5.7): the handle takes focus, and the arrow keys change the width by 16 (as a slider does). The width
    // can also be typed in the source: ![alt|300](picture.png).
    handle.title = "Drag to resize, use the arrow keys when it has focus, or type the width in the source: ![alt|300](picture.png)";
    handle.tabIndex = 0;
    handle.setAttribute("role", "slider");
    handle.setAttribute("aria-label", "Picture width");
    handle.setAttribute("aria-valuemin", String(MIN_PICTURE));
    handle.setAttribute("aria-valuemax", String(MAX_PICTURE));
    handle.dataset.source = this.source;
    const shownWidth = () => Math.round(img.getBoundingClientRect().width || this.width || 0);
    handle.setAttribute("aria-valuenow", String(shownWidth()));
    img.addEventListener("load", () => handle.setAttribute("aria-valuenow", String(shownWidth())));
    handle.addEventListener("keydown", (e) => {
      const by = ({ ArrowRight: PICTURE_STEP, ArrowUp: PICTURE_STEP, ArrowLeft: -PICTURE_STEP, ArrowDown: -PICTURE_STEP } as Record<string, number>)[e.key];
      if (by === undefined || e.ctrlKey || e.metaKey || e.altKey || view.state.readOnly) return;
      e.preventDefault();
      e.stopPropagation();
      const from = sourceAt(view, box, this.source);
      if (from === null) return;
      const next = this.written(Math.min(MAX_PICTURE, Math.max(MIN_PICTURE, shownWidth() + by)));
      view.dispatch({ changes: { from, to: from + this.source.length, insert: next }, userEvent: "input.resize" });
      // The new source draws a new widget; the keyboard goes on to its handle.
      [...view.dom.querySelectorAll<HTMLElement>(".cm-rich-resize")].find((h) => h.dataset.source === next)?.focus({ preventScroll: true });
    });
    handle.addEventListener("pointerdown", (e) => {
      if (view.state.readOnly) return;
      e.preventDefault();
      const startX = e.clientX, startWidth = img.getBoundingClientRect().width;
      const widthAt = (x: number) => Math.max(MIN_PICTURE, Math.round(startWidth + x - startX));
      handle.setPointerCapture?.(e.pointerId);
      const move = (ev: PointerEvent) => { img.style.width = `${widthAt(ev.clientX)}px`; };
      const up = (ev: PointerEvent) => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", up);
        const from = sourceAt(view, box, this.source);
        if (from === null) return;
        view.dispatch({ changes: { from, to: from + this.source.length, insert: this.written(widthAt(ev.clientX)) }, userEvent: "input.resize" });
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", up);
    });
    box.append(img, handle);
    return box;
  }
  // A click on the picture puts the cursor there, which shows its source; the handle is the widget's own.
  ignoreEvent(e: Event) { return !!(e.target as Element).closest?.(".cm-rich-resize"); }
}

/** `$...$` or a `$$` block, drawn by KaTeX. */
export class MathWidget extends WidgetType {
  constructor(readonly tex: string, readonly display: boolean) { super(); }
  eq(o: MathWidget) { return o.tex === this.tex && o.display === this.display; }
  get estimatedHeight() { return this.display ? 48 : -1; }
  toDOM() {
    const box = el(this.display ? "div" : "span", this.display ? "cm-rich-math cm-rich-block" : "cm-rich-math");
    void renderMath(box, this.tex, this.display);
    return box;
  }
  ignoreEvent() { return false; }
}

/** A ```mermaid fence, drawn as a diagram; its source shows until it has drawn and when it cannot be drawn. */
export class MermaidWidget extends WidgetType {
  constructor(readonly source: string, readonly dark: boolean) { super(); }
  eq(o: MermaidWidget) { return o.source === this.source && o.dark === this.dark; }
  get estimatedHeight() { return 240; }
  toDOM() {
    const box = el("div", "cm-rich-mermaid cm-rich-block");
    box.append(el("pre", "cm-rich-mermaid-source", this.source));
    const note = (text: string) => box.append(el("p", "muted", text));
    const skip = skipReason(this.source);
    if (skip) note(skip);
    else {
      drawMermaid(this.source, this.dark).then(
        (svg) => { box.innerHTML = svg; },
        () => note("Diagram did not render."),
      );
    }
    box.addEventListener("click", diagramClick, true);
    return box;
  }
  ignoreEvent() { return false; }
}

const embedCleanup = new WeakMap<HTMLElement, () => void>();

/** `![[Page]]`, `![[Page#Heading]]` or `![[Page#^id]]`: the page drawn read-only, with a button that opens it. It draws
 *  its own body again when the page changes. */
export class EmbedWidget extends WidgetType {
  constructor(readonly target: string, readonly heading: string | undefined, readonly ctx: RichContext, readonly stamp: number, readonly blockId?: string) { super(); }
  eq(o: EmbedWidget) { return o.target === this.target && o.heading === this.heading && o.blockId === this.blockId && o.stamp === this.stamp; }
  get estimatedHeight() { return 160; }
  toDOM() {
    const box = el("div", "cm-rich-embed cm-rich-block");
    const head = el("div", "cm-rich-embed-head");
    const name = this.blockId ? `${this.target} › ^${this.blockId}` : this.heading ? `${this.target} › ${this.heading}` : this.target;
    const open = el("button", "link", "Open");
    open.type = "button";
    open.title = `Open ${this.target} (Ctrl+click: in a split)`;
    open.addEventListener("click", (e) => { e.preventDefault(); this.ctx.openPage(this.target, e.ctrlKey || e.metaKey); });
    head.append(el("span", "cm-rich-embed-title", name), open);
    const body = el("div", "cm-rich-embed-body", "Loading…");
    box.append(head, body);
    let gone = false;
    let remove: (() => void) | undefined;
    let token = 0;
    // Reads the page and draws it into the body; again when the page changes, with the old drawing kept until the new
    // text is there. Only the latest read may update the body.
    const load = (first: boolean) => {
      const mine = ++token;
      this.ctx.readEmbed(this.target).then((page) => {
        if (gone || mine !== token) return;
        const say = (message: string) => { remove?.(); remove = undefined; body.textContent = message; };
        if (!page) { say(`No page is named ${this.target}.`); return; }
        const text = this.blockId ? block(page.text, this.blockId) : section(page.text, this.heading);
        if (text === null) { say(`${page.title} has no ${this.blockId ? `block ^${this.blockId}` : `heading ${this.heading}`}.`); return; }
        remove?.();
        body.textContent = "";
        remove = this.ctx.renderEmbed(body, { ...page, text }, this.target);
      }, () => { if (!gone && mine === token && first) body.textContent = `${this.target} could not be read.`; });
    };
    load(true);
    const stop = this.ctx.watchEmbed?.(this.target, () => load(false));
    embedCleanup.set(box, () => { gone = true; stop?.(); remove?.(); });
    return box;
  }
  destroy(dom: HTMLElement) { embedCleanup.get(dom)?.(); }
  // The embed is read-only and its links work: the editor leaves every event inside it alone.
  ignoreEvent() { return true; }
}

const CALLOUT_ICONS: Record<string, string> = {
  note: "✎", abstract: "≡", info: "i", todo: "☐", tip: "✦", success: "✓", question: "?", warning: "!",
  failure: "✕", danger: "‼", bug: "✱", example: "☰", quote: "❝",
};

/** A callout's first line (`> [!type]- Title`) shown as its title, with a fold button when it folds. */
export class CalloutTitleWidget extends WidgetType {
  constructor(readonly callout: Callout, readonly open: boolean) { super(); }
  eq(o: CalloutTitleWidget) {
    return o.callout.type === this.callout.type && o.callout.title === this.callout.title && o.callout.fold === this.callout.fold && o.open === this.open;
  }
  toDOM(view: EditorView) {
    const box = el("span", "cm-callout-title");
    box.append(el("span", "cm-callout-icon", CALLOUT_ICONS[this.callout.type] ?? CALLOUT_ICONS.note), el("span", "cm-callout-text", this.callout.title));
    if (this.callout.fold) {
      const fold = el("button", "cm-callout-fold", this.open ? "▾" : "▸");
      fold.type = "button";
      fold.setAttribute("aria-label", this.open ? "Fold" : "Unfold");
      fold.setAttribute("aria-expanded", String(this.open));
      // The callout's start is read when clicked: a widget kept across an edit above it has an old `at` (Codex review of
      // 398b956, P2).
      fold.addEventListener("mousedown", (e) => {
        e.preventDefault();
        let at: number;
        try { at = view.state.doc.lineAt(view.posAtDOM(box)).from; } catch { return; }
        view.dispatch({ effects: toggleCallout.of(at) });
      });
      box.append(fold);
    }
    return box;
  }
  ignoreEvent(e: Event) { return !!(e.target as Element).closest?.(".cm-callout-fold"); }
}

/** A footnote reference `[^id]` as a superscript; its definition is the tooltip. */
export class FootnoteWidget extends WidgetType {
  constructor(readonly id: string, readonly text: string | undefined) { super(); }
  eq(o: FootnoteWidget) { return o.id === this.id && o.text === this.text; }
  toDOM() {
    const sup = el("sup", "cm-footnote", this.id);
    sup.title = this.text ?? `No footnote [^${this.id}] is defined on this page.`;
    if (this.text === undefined) sup.classList.add("cm-footnote-missing");
    return sup;
  }
  ignoreEvent() { return false; }
}

// The table grid. Each cell is an input showing the cell's Markdown (`\|` shown as `|`); every edit writes the whole
// table back (`writeTable`), so the text is always the file. The grid's current source lives with its DOM, so a widget
// redrawn for the edit it just made keeps its inputs and the focus (`updateDOM`).
const gridSource = new WeakMap<HTMLElement, string>();

/** What a table inside a list item or quote carries in front of its lines: the length of the container prefix of each
 *  line as it is in the page, and the prefixes a rewritten table gets (`first` on its header row, `rest` on the others). */
export interface TablePrefix { lens: number[]; first: string; rest: string }
const gridPrefix = new WeakMap<HTMLElement, TablePrefix | undefined>();

/** The table's own text: each line of `source` without its container prefix. */
const stripPrefix = (source: string, pre?: TablePrefix) =>
  pre ? source.split("\n").map((l, i) => l.slice(pre.lens[i] ?? pre.lens[pre.lens.length - 1])).join("\n") : source;

/** A written table with its container prefixes, and the prefix lengths of that text. */
function withPrefix(table: string, pre?: TablePrefix): { text: string; pre?: TablePrefix } {
  if (!pre) return { text: table };
  const lines = table.split("\n");
  return {
    text: lines.map((l, i) => (i === 0 ? pre.first : pre.rest) + l).join("\n"),
    pre: { ...pre, lens: lines.map((_, i) => (i === 0 ? pre.first : pre.rest).length) },
  };
}
const shown = (cell: string) => cell.replace(/\\\|/g, "|");

type Op = (m: T.TableModel, at: number) => T.TableModel;
const COLUMN_OPS: [string, string, Op, (at: number) => number][] = [
  ["left", "Insert column left", (m, at) => T.insertColumn(m, at), (at) => at],
  ["right", "Insert column right", (m, at) => T.insertColumn(m, at + 1), (at) => at + 1],
  ["move-left", "Move column left", (m, at) => T.moveColumn(m, at, -1), (at) => Math.max(0, at - 1)],
  ["move-right", "Move column right", (m, at) => T.moveColumn(m, at, 1), (at) => at + 1],
  ["align-left", "Align left", (m, at) => T.alignColumn(m, at, "left"), (at) => at],
  ["align-center", "Align center", (m, at) => T.alignColumn(m, at, "center"), (at) => at],
  ["align-right", "Align right", (m, at) => T.alignColumn(m, at, "right"), (at) => at],
  ["align-none", "Clear alignment", (m, at) => T.alignColumn(m, at, null), (at) => at],
  ["delete", "Delete column", (m, at) => T.deleteColumn(m, at), (at) => Math.max(0, at - 1)],
];
const ROW_OPS: [string, string, Op, (at: number) => number][] = [
  ["above", "Insert row above", (m, at) => T.insertRow(m, at), (at) => at],
  ["below", "Insert row below", (m, at) => T.insertRow(m, at + 1), (at) => at + 1],
  ["up", "Move row up", (m, at) => T.moveRow(m, at, -1), (at) => Math.max(0, at - 1)],
  ["down", "Move row down", (m, at) => T.moveRow(m, at, 1), (at) => at + 1],
  ["delete", "Delete row", (m, at) => T.deleteRow(m, at), (at) => Math.max(-1, at - 1)],
];

/** Focus a cell of the grid whose source starts at `from`, once the editor has drawn it. */
function focusCell(view: EditorView, from: number, row: number, col: number) {
  for (const grid of view.dom.querySelectorAll<HTMLElement>(".cm-rich-table")) {
    let at: number;
    try { at = view.posAtDOM(grid); } catch { continue; }
    if (at !== from) continue;
    const input = grid.querySelector<HTMLInputElement>(`input[data-row="${row}"][data-col="${col}"]`)
      ?? grid.querySelector<HTMLInputElement>(`input[data-row="${row}"]`) ?? grid.querySelector<HTMLInputElement>("input");
    input?.focus();
    return;
  }
}

/** What a top-level table knows of its saved views (MD-1 stage E): its block id, when the page has one, and the views the
 *  front matter holds under that id. A table inside a list or quote has none. */
export interface TableMeta { id: string | null; views: View[] }

/** The view each table of an editor shows, by block id: what the reader picked this session, not saved anywhere. */
const chosenViews = new WeakMap<EditorView, Map<string, string>>();
const chosenOf = (view: EditorView, id: string | null) => (id ? chosenViews.get(view)?.get(id) : undefined);
function choose(view: EditorView, id: string, name: string | undefined) {
  let map = chosenViews.get(view);
  if (!map) chosenViews.set(view, (map = new Map()));
  if (name === undefined) map.delete(id);
  else map.set(id, name);
}

/** The change that turns `a` into `b`: everything between their common start and common end. */
function diffChange(a: string, b: string): { from: number; to: number; insert: string } | null {
  if (a === b) return null;
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let q = 0;
  while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
  return { from: p, to: a.length - q, insert: b.slice(p, b.length - q) };
}

const OP_LABELS: Record<FilterOp, string> = { contains: "contains", equals: "equals", greater: "greater than", less: "less than", empty: "is empty", filled: "is not empty" };

/** A formula cell carries its formula as a tooltip, and an error result its mark. */
function markFormula(input: HTMLElement, cell: Shown | undefined) {
  if (cell?.formula) input.title = cell.formula;
  else input.removeAttribute("title");
  input.classList.toggle("cm-rich-formula-error", !!cell?.error);
}

export class TableWidget extends WidgetType {
  constructor(readonly source: string, readonly readOnly: boolean, readonly prefix?: TablePrefix, readonly meta?: TableMeta) { super(); }
  eq(o: TableWidget) {
    return o.source === this.source && o.readOnly === this.readOnly && o.prefix?.first === this.prefix?.first && o.prefix?.rest === this.prefix?.rest
      && o.prefix?.lens.join() === this.prefix?.lens.join() && JSON.stringify(o.meta) === JSON.stringify(this.meta);
  }
  get estimatedHeight() { return 32 * (this.source.split("\n").length - 1); }

  toDOM(view: EditorView) {
    const box = el("div", "cm-rich-table cm-rich-block");
    gridSource.set(box, this.source);
    gridPrefix.set(box, this.prefix);
    this.fill(box, view);
    return box;
  }

  updateDOM(dom: HTMLElement) {
    const model = T.parseTable(stripPrefix(this.source, this.prefix));
    // A table showing a view, or whose views changed, is drawn again.
    if (dom.dataset.view || dom.dataset.meta !== JSON.stringify(this.meta ?? null)) return false;
    const inputs = dom.querySelectorAll<HTMLInputElement>("input[data-row]");
    // Both dimensions must match: 2 columns by 2 rows and 1 column by 4 rows have as many cells (Codex review of 398b956).
    const same = model && dom.dataset.rows === String(model.rows.length) && dom.dataset.cols === String(model.header.length);
    if (!model || !same || dom.dataset.readOnly !== String(this.readOnly)) return false;
    gridSource.set(dom, this.source);
    gridPrefix.set(dom, this.prefix);
    const grid = showCells(cellsOfModel(model));
    for (const input of inputs) {
      const row = Number(input.dataset.row), col = Number(input.dataset.col);
      // The cell being edited shows its own text; the others show what they work out to.
      const raw = shown(row < 0 ? model.header[col] : model.rows[row][col]);
      const want = input === dom.ownerDocument.activeElement ? raw : grid[row + 1][col]?.text ?? raw;
      if (input.value !== want) input.value = want;
      markFormula(input, grid[row + 1][col]);
    }
    dom.querySelectorAll<HTMLTableCellElement>("[data-col]").forEach((c) => { c.style.textAlign = model.align[Number(c.dataset.col)] ?? ""; });
    return true;
  }

  /** Replace the table with `next`, then focus a cell. Returns false when the page no longer holds this table. */
  private write(view: EditorView, box: HTMLElement, next: T.TableModel, focus?: { row: number; col: number }): boolean {
    const source = gridSource.get(box)!;
    const from = sourceAt(view, box, source);
    if (from === null || view.state.readOnly) return false;
    const { text, pre } = withPrefix(T.writeTable(next), gridPrefix.get(box));
    gridSource.set(box, text);
    gridPrefix.set(box, pre);
    view.dispatch({ changes: { from, to: from + source.length, insert: text }, userEvent: "input.table" });
    if (focus) focusCell(view, from, focus.row, focus.col);
    return true;
  }

  private model(box: HTMLElement): T.TableModel | null {
    return T.parseTable(stripPrefix(gridSource.get(box) ?? "", gridPrefix.get(box)));
  }

  private fill(box: HTMLElement, view: EditorView) {
    // The text the grid has now: it may have been edited since this widget was made.
    const model = T.parseTable(stripPrefix(gridSource.get(box) ?? this.source, gridPrefix.get(box) ?? this.prefix));
    box.dataset.readOnly = String(this.readOnly);
    if (!model) { box.textContent = this.source; return; }
    box.dataset.rows = String(model.rows.length);
    box.dataset.cols = String(model.header.length);
    box.dataset.meta = JSON.stringify(this.meta ?? null);
    const grid = showCells(cellsOfModel(model));
    const active = this.meta?.id ? this.meta.views.find((v) => v.name === chosenOf(view, this.meta!.id)) : undefined;
    box.dataset.view = active?.name ?? "";
    const bar = this.viewBar(box, view, model, active);
    if (active) { box.replaceChildren(...(bar ? [bar] : []), this.viewTable(model, grid, active)); return; }
    const table = el("table");
    const cols = model.header.length;
    const cell = (row: number, col: number, text: string) => {
      const input = el("input");
      input.value = grid[row + 1][col]?.text ?? shown(text);
      markFormula(input, grid[row + 1][col]);
      input.dataset.row = String(row);
      input.dataset.col = String(col);
      input.readOnly = this.readOnly;
      input.setAttribute("aria-label", row < 0 ? `Header, column ${col + 1}` : `Row ${row + 1}, column ${col + 1}`);
      input.addEventListener("input", () => {
        const m = this.model(box);
        if (m) this.write(view, box, T.setCell(m, row, col, input.value));
      });
      input.addEventListener("keydown", (e) => this.key(e, view, box, row, col));
      // The cell being edited shows its text, a formula included; a cell that is not shows what it works out to.
      input.addEventListener("focus", () => {
        const m = this.model(box);
        if (m) input.value = shown(row < 0 ? m.header[col] : m.rows[row][col]);
      });
      input.addEventListener("blur", () => {
        const m = this.model(box);
        if (!m) return;
        const g = showCells(cellsOfModel(m))[row + 1]?.[col];
        if (g) { input.value = g.text; markFormula(input, g); }
      });
      return input;
    };
    const menu = (label: string, ops: typeof COLUMN_OPS, at: number, focusOf: (n: number) => { row: number; col: number }) => {
      const select = el("select", "cm-rich-table-menu");
      select.setAttribute("aria-label", label);
      select.tabIndex = -1;
      select.disabled = this.readOnly;
      select.append(el("option", undefined, "⋯"));
      for (const [value, text] of ops) { const o = el("option", undefined, text); o.value = value; select.append(o); }
      select.addEventListener("change", () => {
        const op = ops.find(([value]) => value === select.value);
        select.selectedIndex = 0;
        const m = this.model(box);
        if (op && m) this.write(view, box, op[2](m, at), focusOf(op[3](at)));
      });
      return select;
    };
    const head = el("tr");
    head.append(el("th", "cm-rich-table-gutter"));
    model.header.forEach((text, col) => {
      const th = el("th");
      th.dataset.col = String(col);
      th.style.textAlign = model.align[col] ?? "";
      th.append(cell(-1, col, text), menu(`Column ${col + 1} actions`, COLUMN_OPS, col, (c) => ({ row: -1, col: Math.min(c, cols) })));
      head.append(th);
    });
    const body = el("tbody");
    model.rows.forEach((row, r) => {
      const tr = el("tr");
      const gutter = el("td", "cm-rich-table-gutter");
      gutter.append(menu(`Row ${r + 1} actions`, ROW_OPS, r, (n) => ({ row: n, col: 0 })));
      tr.append(gutter);
      row.forEach((text, col) => {
        const td = el("td");
        td.dataset.col = String(col);
        td.style.textAlign = model.align[col] ?? "";
        td.append(cell(r, col, text));
        tr.append(td);
      });
      body.append(tr);
    });
    const thead = el("thead");
    thead.append(head);
    table.append(thead, body);
    box.replaceChildren(...(bar ? [bar] : []), table);
  }

  /** The read-only copy a view draws: its rows sorted and filtered, the stored text untouched. */
  private viewTable(model: T.TableModel, grid: Shown[][], active: View): HTMLElement {
    const table = el("table", "cm-rich-table-view");
    const row = (cells: Shown[], tag: "th" | "td") => {
      const tr = el("tr");
      cells.forEach((cell, col) => {
        const c = el(tag, cell.error ? "cm-rich-formula-error" : undefined, cell.text);
        c.style.textAlign = model.align[col] ?? "";
        if (cell.formula) c.title = cell.formula;
        tr.append(c);
      });
      return tr;
    };
    const thead = el("thead");
    thead.append(row(grid[0], "th"));
    const body = el("tbody");
    for (const r of viewRows(grid, active)) body.append(row(grid[r], "td"));
    table.append(thead, body);
    return table;
  }

  /** The strip above a top-level table: the picker of its views, and a menu to save or delete one. */
  private viewBar(box: HTMLElement, view: EditorView, model: T.TableModel, active: View | undefined): HTMLElement | null {
    const meta = this.meta;
    if (!meta) return null;
    const bar = el("div", "cm-rich-table-bar");
    if (meta.id && meta.views.length) {
      const pick = el("select", "cm-rich-table-views");
      pick.setAttribute("aria-label", "Table view");
      // Its value is empty, which no view's name is, so a view named "All rows" is a different option.
      const all = el("option", undefined, "All rows");
      all.value = "";
      pick.append(all);
      for (const v of meta.views) { const o = el("option", undefined, v.name); o.value = v.name; pick.append(o); }
      pick.value = active?.name ?? "";
      pick.addEventListener("change", () => {
        choose(view, meta.id!, pick.value || undefined);
        this.fill(box, view);
      });
      bar.append(pick);
    }
    if (!this.readOnly) {
      const open = el("button", "cm-rich-table-viewbtn", "View…");
      open.type = "button";
      open.title = "Save a sort and filter of this table as a view, or delete the chosen view";
      open.addEventListener("click", () => {
        const form = bar.querySelector(".cm-rich-table-form");
        if (form) form.remove();
        else bar.append(this.viewForm(box, view, this.model(box) ?? model, active));
      });
      bar.append(open);
    }
    return bar.childElementCount ? bar : null;
  }

  /** The form that saves a view of this table: a name, a sort and a filter, by column name. Saving writes the page's front
   *  matter (and a block id after the table when it has none). */
  private viewForm(box: HTMLElement, view: EditorView, model: T.TableModel, active: View | undefined): HTMLElement {
    const form = el("div", "cm-rich-table-form");
    form.setAttribute("role", "group");
    form.setAttribute("aria-label", "Save a view of this table");
    const field = (label: string, control: HTMLElement) => { const l = el("label", undefined, label); l.append(control); form.append(l); return control; };
    const select = (label: string, options: [string, string][], value: string) => {
      const s = field(label, el("select")) as HTMLSelectElement;
      for (const [v, text] of options) { const o = el("option", undefined, text); o.value = v; s.append(o); }
      s.value = value;
      return s;
    };
    const name = field("Name", el("input")) as HTMLInputElement;
    name.value = active?.name ?? "";
    const columns: [string, string][] = [["", "None"], ...model.header.map((h, i): [string, string] => [h, h || `Column ${i + 1}`])];
    const sort = active?.sort[0], filter = active?.filter[0];
    const sortCol = select("Sort by", columns, sort?.column ?? "");
    const dir = select("Direction", [["asc", "Ascending"], ["desc", "Descending"]], sort?.dir ?? "asc");
    const filterCol = select("Filter column", columns, filter?.column ?? "");
    const op = select("Filter", FILTER_OPS.map((o): [string, string] => [o, OP_LABELS[o]]), filter?.op ?? "contains");
    const value = field("Value", el("input")) as HTMLInputElement;
    value.value = filter?.value ?? "";
    const save = el("button", undefined, "Save view");
    save.type = "button";
    save.addEventListener("click", () => {
      const label = name.value.trim();
      if (!label) { name.focus(); return; }
      const next: View = {
        name: label,
        sort: sortCol.value ? [{ column: sortCol.value, dir: dir.value as "asc" | "desc" }] : [],
        filter: filterCol.value ? [{ column: filterCol.value, op: op.value as FilterOp, value: value.value }] : [],
      };
      const views = this.meta!.views;
      const at = views.findIndex((v) => v.name === label);
      this.saveViews(box, view, model, at >= 0 ? views.map((v, i) => (i === at ? next : v)) : [...views, next], label);
    });
    form.append(save);
    if (active) {
      const del = el("button", undefined, "Delete view");
      del.type = "button";
      del.addEventListener("click", () => this.saveViews(box, view, model, this.meta!.views.filter((v) => v.name !== active.name), undefined));
      form.append(del);
    }
    return form;
  }

  /** Write `views` as this table's views: the front matter changes, and a table with no block id gets one after it. `pick` is
   *  the view to show afterwards. */
  private saveViews(box: HTMLElement, view: EditorView, model: T.TableModel, views: View[], pick: string | undefined) {
    const source = gridSource.get(box)!;
    const from = sourceAt(view, box, source);
    if (from === null || view.state.readOnly) return;
    const doc = view.state.doc;
    const text = doc.toString();
    const id = this.meta!.id ?? newId(model.header[0] ?? "", idsOf(text));
    let next: string;
    try { next = writeViews(text, id, views); } catch (e) {
      view.state.facet(richContext)?.fail(`The views were not saved: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    const changes: { from: number; to?: number; insert: string }[] = [];
    const front = diffChange(text, next);
    if (front) changes.push(front);
    if (!this.meta!.id) {
      // The id is its own paragraph after the table (a line touching the table would be one of its rows), with a blank line after
      // it when text follows.
      const end = from + source.length;
      const follows = end < doc.length && doc.lineAt(end + 1).text.trim() !== "";
      changes.push({ from: end, insert: `\n\n^${id}${follows ? "\n" : ""}` });
    }
    choose(view, id, pick);
    view.dispatch({ changes, userEvent: "input.table" });
  }

  /** Tab and Shift+Tab move between cells (Tab in the last cell adds a row), Enter adds a row below, the arrows move
   *  up and down and leave the grid at its edges, and Escape leaves it with the cursor on its source. */
  private key(e: KeyboardEvent, view: EditorView, box: HTMLElement, row: number, col: number) {
    const m = this.model(box);
    if (!m) return;
    const cols = m.header.length, last = m.rows.length - 1;
    const leave = (where: "start" | "before" | "after") => {
      const source = gridSource.get(box)!;
      const from = sourceAt(view, box, source);
      if (from === null) return;
      const to = from + source.length;
      const anchor = where === "start" ? from : where === "before" ? Math.max(0, from - 1) : Math.min(view.state.doc.length, to + 1);
      view.dispatch({ selection: { anchor }, scrollIntoView: true });
      view.focus();
    };
    const go = (r: number, c: number) => { e.preventDefault(); box.querySelector<HTMLInputElement>(`input[data-row="${r}"][data-col="${c}"]`)?.focus(); };
    if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      const index = (row + 1) * cols + col + (e.shiftKey ? -1 : 1);
      if (index < 0) return;
      if (index >= (last + 2) * cols) { this.write(view, box, T.insertRow(m, last + 1), { row: last + 1, col: 0 }); return; }
      go(Math.floor(index / cols) - 1, index % cols);
    } else if (e.key === "Enter" && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      this.write(view, box, T.insertRow(m, row + 1), { row: row + 1, col });
    } else if (e.key === "ArrowUp") {
      if (row < 0) { e.preventDefault(); leave("before"); } else go(row - 1, col);
    } else if (e.key === "ArrowDown") {
      if (row >= last) { e.preventDefault(); leave("after"); } else go(row + 1, col);
    } else if (e.key === "Escape") {
      e.preventDefault();
      leave("start");
    }
  }

  // Inside the grid the editor only takes its own shortcuts: save, undo and redo.
  ignoreEvent(e: Event) {
    if (e instanceof KeyboardEvent && (e.ctrlKey || e.metaKey) && /^[szy]$/i.test(e.key)) return false;
    return true;
  }
}

/** One container a nested block sits in, outermost first: a quote (a callout when it names a type) or a list item with
 *  the width of its marker and indent, and the marker when the block starts on the item's first line. */
export type Level = { kind: "quote"; callout: string | null } | { kind: "list"; width: number; marker: string };

/** A widget drawn for a block inside a list item or quote: it stands for the block's whole lines (the container marks
 *  are part of them), and is drawn inside boxes that show the containers: the quote's bar, the callout's colour and
 *  the list item's indent and marker. Everything else is the inner widget's. */
export class NestedWidget extends WidgetType {
  constructor(readonly inner: WidgetType, readonly levels: readonly Level[]) { super(); }
  private get key() { return JSON.stringify(this.levels); }
  eq(o: NestedWidget) { return o.inner.constructor === this.inner.constructor && o.key === this.key && o.inner.eq(this.inner); }
  get estimatedHeight() { return this.inner.estimatedHeight; }
  toDOM(view: EditorView) {
    let node: HTMLElement = this.inner.toDOM(view);
    for (let i = this.levels.length - 1; i >= 0; i--) {
      const level = this.levels[i];
      const box = el("div", level.kind === "quote" ? `cm-rich-nest cm-rich-nest-quote${level.callout ? ` cm-callout cm-callout-${level.callout}` : ""}` : "cm-rich-nest cm-rich-nest-list");
      if (level.kind === "list") {
        box.style.paddingLeft = `${level.width}ch`;
        if (level.marker) box.dataset.marker = level.marker;
      }
      box.append(node);
      node = box;
    }
    node.dataset.nest = this.key;
    return node;
  }
  /** The inner widget's own box, under the wrappers. */
  private innerDom(dom: HTMLElement) {
    let node = dom;
    for (let i = 0; i < this.levels.length && node.firstElementChild; i++) node = node.firstElementChild as HTMLElement;
    return node;
  }
  updateDOM(dom: HTMLElement, view: EditorView, from: NestedWidget) {
    return dom.dataset.nest === this.key && from.inner.constructor === this.inner.constructor
      && this.inner.updateDOM(this.innerDom(dom), view, from.inner);
  }
  destroy(dom: HTMLElement) { this.inner.destroy(this.innerDom(dom)); }
  ignoreEvent(e: Event) { return this.inner.ignoreEvent(e); }
}

/** A list marker standing in for the prefix of a callout's first line inside a list item. */
export class NestMarkWidget extends WidgetType {
  constructor(readonly marker: string) { super(); }
  eq(o: NestMarkWidget) { return o.marker === this.marker; }
  toDOM() { return el("span", "cm-bullet", this.marker); }
}
