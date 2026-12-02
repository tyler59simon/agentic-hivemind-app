// The Live drawing of a `[!multi-column]` layout (MD-1 stage D): one block widget for the whole outer callout, a grid of
// its columns. Each column is a small read-only editor over the column's own callout (`> [!note] Title` and its body, the
// outer callout's quote mark removed), so a column is drawn by the same code as any callout in Live, and a table, a
// picture or an embed in it draws as it does anywhere. Nothing in a column is edited there: a click puts the cursor in
// the layout's source, which draws as ordinary nested callouts (`blocks.ts`).
import { EditorState } from "@codemirror/state";
import { EditorView, WidgetType } from "@codemirror/view";
import { columnCount } from "./parse";
import { richColumns, richContext, richDark, type RichContext } from "./context";

/** What a column is: its callout's text, and where its first line ends in the layout's source. */
export interface ColumnSource { text: string; cursor: number }

/** What a click on these puts to its own use instead of opening the source. */
const OWN_CLICK = ".cm-callout-fold, a, button, input, textarea, select";
/** Links follow on Ctrl+click (Cmd on macOS) as in Live; a plain click on one opens the source, as on any other text. */
const LINK = "[data-href], [data-wikilink]";

const views = new WeakMap<HTMLElement, { views: EditorView[]; watch: ResizeObserver | null }>();

export class ColumnsWidget extends WidgetType {
  /** `source` is the layout's text as the page has it (marks included): two layouts with the same source and look draw the same. */
  constructor(readonly caption: string, readonly columns: readonly ColumnSource[], readonly source: string,
    readonly ctx: RichContext, readonly dark: boolean, readonly stamp: number) { super(); }
  eq(o: ColumnsWidget) {
    return o.source === this.source && o.caption === this.caption && o.dark === this.dark && o.stamp === this.stamp
      && o.ctx.notebook?.files === this.ctx.notebook?.files && o.columns.every((c, i) => c.cursor === this.columns[i]?.cursor);
  }
  get estimatedHeight() { return 120; }

  toDOM(view: EditorView) {
    const box = document.createElement("div");
    box.className = "cm-rich-block cm-columns";
    if (this.caption) {
      const caption = document.createElement("div");
      caption.className = "cm-columns-caption";
      caption.textContent = this.caption;
      box.append(caption);
    }
    const grid = document.createElement("div");
    grid.className = "cm-columns-grid";
    grid.dataset.columns = String(columnCount(this.columns.length));
    box.append(grid);
    const made: EditorView[] = [];
    const extensions = view.state.facet(richColumns)?.() ?? [];
    this.columns.forEach((column, i) => {
      const cell = document.createElement("div");
      cell.className = "cm-columns-col";
      cell.dataset.col = String(i);
      grid.append(cell);
      // The cursor sits after the callout, so the callout is drawn and not shown as source.
      const doc = `${column.text}\n\n`;
      made.push(new EditorView({
        parent: cell,
        state: EditorState.create({
          doc, selection: { anchor: doc.length },
          extensions: [
            ...extensions, richContext.of(this.ctx), richDark.of(view.state.facet(richDark)),
            EditorState.readOnly.of(true), EditorView.editable.of(false), EditorView.lineWrapping,
          ],
        }),
      }));
    });
    box.addEventListener("mousedown", (e) => {
      const target = e.target as Element;
      if (target.closest(OWN_CLICK)) return;
      if ((e.ctrlKey || e.metaKey) && target.closest(LINK)) return;
      let from: number;
      try { from = view.posAtDOM(box); } catch { return; }
      const col = Number((target.closest(".cm-columns-col") as HTMLElement | null)?.dataset.col ?? 0);
      e.preventDefault();
      view.dispatch({ selection: { anchor: from + (this.columns[col]?.cursor ?? 0) } });
      view.focus();
    });
    // Pictures and diagrams in a column change its height after it is drawn.
    const watch = typeof ResizeObserver === "function" ? new ResizeObserver(() => view.requestMeasure()) : null;
    watch?.observe(box);
    views.set(box, { views: made, watch });
    return box;
  }

  destroy(dom: HTMLElement) {
    const kept = views.get(dom);
    kept?.watch?.disconnect();
    for (const v of kept?.views ?? []) v.destroy();
    views.delete(dom);
  }
  ignoreEvent() { return true; }
}
