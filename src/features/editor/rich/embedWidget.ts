// The live embeds of a Markdown page in Live (MD-1 stage C): `![[x.pdf#page=3]]`, `![[x.excalidraw]]`, a `[!gallery]`
// callout and the `note`, `code` and `diagram` fences, each drawn by the shared views in `features/embeds`. The widget
// stands for the block's whole lines, container marks included, so a block inside a list item or quote writes back with
// the same marks (as a Stage B table does). The editor leaves every event inside it alone: its buttons are its own, and
// the block shows its source when the cursor enters its lines.
import { EditorView, WidgetType } from "@codemirror/view";
import { drawMarkdownEmbed, previewOf, rememberDrawing, resolveFile, type MdSpec, type Resolver } from "../../embeds/markdown";
import { fenceFor, fenceLines, galleryLines, pdfTarget, setKeys, wikiName, withMarks, type FenceKind } from "../../embeds/syntax";
import { linkedFile } from "../../notes/pictures";
import type { RichContext } from "./context";
import { richRefresh } from "./context";
import { openDrawingDialog, openEmbedDialog } from "./embedDialogs";
import { sourceAt } from "./widgets";

/** What a block's lines carry in front of them from the containers around it: `first` on its first line, `rest` on the others. */
export interface EmbedMarks { first: string; rest: string }

const cleanups = new WeakMap<HTMLElement, () => void>();

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};

/** How an embed finds the page's files, from what the page offers. */
export const resolverOf = (ctx: RichContext): Resolver => ({
  notebook: ctx.notebook, folder: ctx.folder ?? "", pictureUrl: (src, wiki) => ctx.pictureUrl(src, wiki),
});

/** The text of a block as the page has it: `lines` (without container marks) written back with `marks`. */
const written = (lines: readonly string[], marks: EmbedMarks) => withMarks(lines, marks.first, marks.rest);

export class MdEmbedWidget extends WidgetType {
  /** `source` is the page's text of the block (marks included); `lines` the same without the container marks; `body` the
   *  `key: value` lines of a fence. */
  constructor(readonly spec: MdSpec, readonly source: string, readonly lines: readonly string[], readonly body: readonly string[],
    readonly ctx: RichContext, readonly stamp: number, readonly marks: EmbedMarks) { super(); }
  eq(o: MdEmbedWidget) {
    return o.source === this.source && o.stamp === this.stamp && o.ctx.notebook?.files === this.ctx.notebook?.files && o.marks.first === this.marks.first && o.marks.rest === this.marks.rest;
  }
  get estimatedHeight() { return 180; }

  /** Where the block starts now, or null when the page no longer holds its source there. */
  private locate(view: EditorView, dom: HTMLElement): number | null {
    const at = sourceAt(view, dom, this.source);
    if (at !== null) return at;
    // The widget may have been redrawn while a dialog was open: the source is looked for, and only a single place counts.
    const text = view.state.doc.toString();
    const first = text.indexOf(this.source);
    return first >= 0 && text.indexOf(this.source, first + 1) < 0 ? first : null;
  }

  private write(view: EditorView, dom: HTMLElement, lines: readonly string[]) {
    const from = this.locate(view, dom);
    if (from === null) { this.ctx.fail("The page changed meanwhile, so the embed was not updated."); return; }
    view.dispatch({ changes: { from, to: from + this.source.length, insert: written(lines, this.marks) }, userEvent: "input.embed" });
  }

  /** The fence kind this block is, when it is one. */
  private fence(): FenceKind | null {
    const s = this.spec;
    return s.kind === "note" || s.kind === "code" || s.kind === "diagram" ? s.kind : s.kind === "error" ? s.fence : null;
  }

  private edit(view: EditorView, dom: HTMLElement) {
    const { spec, ctx } = this;
    const files = ctx.notebook?.files ?? [];
    const fence = this.fence();
    if (fence) {
      const initial = spec.kind === "note" ? { ref: spec.ref, title: spec.title }
        : spec.kind === "code" ? { file: resolveFile(spec.file, resolverOf(ctx)) ?? spec.file, from: spec.from, to: spec.to, title: spec.title }
          : spec.kind === "diagram" ? { system: spec.system, path: spec.view, title: spec.title } : null;
      const kind = fence === "note" ? "note" : fence === "code" ? "code" : "diagram";
      openEmbedDialog(view, ctx, kind, initial, (pick) => this.write(view, dom, fenceFor(fence, pick, this.body)));
    } else if (spec.kind === "pdf") {
      const file = resolveFile(spec.file, resolverOf(ctx)) ?? spec.file;
      openEmbedDialog(view, ctx, "pdf", { file, page: spec.page, title: "" }, (pick) => {
        const chosen = String(pick.file);
        this.write(view, dom, [`![[${pdfTarget(wikiName(chosen, files), Number(pick.page), chosen === file ? spec.rect : undefined)}]]`]);
      });
    } else if (spec.kind === "gallery") {
      const images = spec.pictures.map((p) => (p.wiki ? resolveFile(p.src, resolverOf(ctx)) : linkedFile(p.src, ctx.folder ?? "", files)) ?? p.src);
      openEmbedDialog(view, ctx, "gallery", { images, columns: 3, title: spec.title }, (pick) => {
        const chosen = (pick.images as string[]).map((p) => wikiName(p, files));
        this.write(view, dom, galleryLines(String(pick.title ?? ""), chosen));
      });
    } else if (spec.kind === "drawing") {
      const scene = resolveFile(spec.file, resolverOf(ctx));
      if (!scene) { ctx.fail(`No file is named ${spec.file}.`); return; }
      const preview = previewOf(ctx.notebook?.id, scene, files);
      openDrawingDialog(view, ctx, { scene, preview: preview ?? scene.replace(/\.excalidraw$/i, ".png") }, (next, replaces) => {
        rememberDrawing(ctx.notebook?.id, next.scene, next.preview);
        if (replaces !== null && next.scene !== replaces) this.write(view, dom, [`![[${wikiName(next.scene, files)}]]`]);
        else view.dispatch({ effects: richRefresh.of(null) });
        return true;
      });
    }
  }

  toDOM(view: EditorView) {
    const box = el("div", "cm-rich-block cm-rich-mdembed");
    const body = el("div", "hm-embed md-embed");
    const bar = el("div", "md-embed-bar");
    const editable = !view.state.readOnly;
    const spec = this.spec;
    const fence = this.fence();
    if (editable && spec.kind !== "drawing") {
      const edit = el("button", "link", "Edit");
      edit.type = "button";
      edit.title = "Choose what this embed shows";
      edit.addEventListener("click", (e) => { e.preventDefault(); this.edit(view, box); });
      bar.append(edit);
    }
    const source = el("button", "link", "Source");
    source.type = "button";
    source.title = "Show the Markdown of this embed";
    source.addEventListener("click", (e) => {
      e.preventDefault();
      const from = this.locate(view, box);
      if (from === null) return;
      view.dispatch({ selection: { anchor: from } });
      view.focus();
    });
    bar.append(source);
    box.append(body, bar);
    const stop = drawMarkdownEmbed(body, spec, resolverOf(this.ctx), {
      editable,
      editOnClick: true,
      edit: () => this.edit(view, box),
      update: (current) => {
        if (fence === "code") this.write(view, box, fenceLines("code", setKeys(this.body, { sha256: current.sha256 })));
      },
    });
    cleanups.set(box, () => stop?.());
    return box;
  }
  destroy(dom: HTMLElement) { cleanups.get(dom)?.(); }
  ignoreEvent() { return true; }
}
