// A `dataview` or `tasks` fence in Live (OBS-2 stages A and D): a block widget over the whole fence that draws the query's answer with the shared
// `DataviewBlock`, in a React root the page's context makes (`renderQuery`). The editor leaves every event inside it alone, so its
// checkboxes and links work; the block shows its source when the cursor enters its lines, or from the Source button.
import { EditorView, WidgetType } from "@codemirror/view";
import type { RichContext } from "./context";
import { sourceAt } from "./widgets";

const cleanups = new WeakMap<HTMLElement, () => void>();

export class DataviewWidget extends WidgetType {
  /** `source` is the page's text of the fence (marks included); `query` is the text between the fence lines; `lang` is the fence's
   *  word: `dataview` or `tasks` (OBS-2 stage D). */
  constructor(readonly query: string, readonly source: string, readonly ctx: RichContext, readonly lang: "dataview" | "tasks" = "dataview") { super(); }
  eq(o: DataviewWidget) { return o.query === this.query && o.source === this.source && o.lang === this.lang; }
  get estimatedHeight() { return 120; }

  toDOM(view: EditorView) {
    const box = document.createElement("div");
    box.className = "cm-rich-block cm-rich-dataview";
    const body = document.createElement("div");
    body.className = "hm-embed";
    const bar = document.createElement("div");
    bar.className = "md-embed-bar";
    const source = document.createElement("button");
    source.type = "button";
    source.className = "link";
    source.textContent = "Source";
    source.title = "Show the Markdown of this query";
    source.addEventListener("click", (e) => {
      e.preventDefault();
      const from = sourceAt(view, box, this.source);
      if (from === null) return;
      view.dispatch({ selection: { anchor: from } });
      view.focus();
    });
    bar.append(source);
    box.append(body, bar);
    cleanups.set(box, this.ctx.renderQuery?.(body, this.query, this.lang) ?? (() => undefined));
    return box;
  }
  destroy(dom: HTMLElement) { cleanups.get(dom)?.(); }
  ignoreEvent() { return true; }
}
