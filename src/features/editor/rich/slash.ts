// The slash menu of the page editor (NS-3A): `/` at the start of a line lists blocks to insert, filtered as the user
// types. Picking one removes the `/word` and inserts the block's Markdown.
import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import type { EditorState, TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { rememberDrawing } from "../../embeds/markdown";
import { fenceFor, galleryLines, pdfTarget, wikiName, type FenceKind } from "../../embeds/syntax";
import * as C from "./commands";
import { richContext } from "./context";
import { openDrawingDialog, openEmbedDialog, type DialogKind } from "./embedDialogs";

/** A slash menu entry: it changes the page itself (`run`), or opens a dialog first and inserts what it hands back (`open`). */
export interface SlashItem { label: string; detail: string; run?: (state: EditorState) => TransactionSpec; open?: (view: EditorView) => void }

/** An embed's entry: the dialog `kind` picks what to show, `text` is the Markdown that stands for the pick. */
const embedItem = (label: string, detail: string, kind: DialogKind, text: (pick: Record<string, unknown>, files: readonly string[]) => string): SlashItem => ({
  label, detail,
  open: (view) => {
    const ctx = view.state.facet(richContext);
    if (!ctx) return;
    openEmbedDialog(view, ctx, kind, null, (pick) => view.dispatch(C.insertBlock(view.state, text(pick, ctx.notebook?.files ?? []))));
  },
});
const fenceItem = (label: string, kind: FenceKind): SlashItem =>
  embedItem(label, `\`\`\`${kind}`, kind, (pick) => fenceFor(kind, pick).join("\n"));

export const SLASH_ITEMS: SlashItem[] = [
  { label: "Heading 1", detail: "#", run: (s) => C.setHeading(s, 1) },
  { label: "Heading 2", detail: "##", run: (s) => C.setHeading(s, 2) },
  { label: "Heading 3", detail: "###", run: (s) => C.setHeading(s, 3) },
  { label: "Bulleted list", detail: "-", run: (s) => C.toggleLinePrefix(s, "bullet") },
  { label: "Numbered list", detail: "1.", run: (s) => C.toggleLinePrefix(s, "number") },
  { label: "Task", detail: "- [ ]", run: (s) => C.toggleLinePrefix(s, "task") },
  { label: "Quote", detail: ">", run: (s) => C.toggleLinePrefix(s, "quote") },
  { label: "Callout", detail: "> [!note]", run: (s) => C.insertCallout(s) },
  { label: "Columns", detail: "> [!multi-column]", run: C.insertColumns },
  { label: "Table", detail: "| |", run: C.insertTable },
  { label: "Code block", detail: "```", run: (s) => C.insertBlock(s, "```\n\n```", 4) },
  { label: "Math block", detail: "$$", run: (s) => C.insertBlock(s, "$$\n\n$$", 3) },
  { label: "Mermaid diagram", detail: "```mermaid", run: C.insertMermaid },
  { label: "Divider", detail: "---", run: C.insertRule },
  // The embeds of MD-1 stage C: each opens its dialog, then inserts the syntax.
  embedItem("PDF page", "![[x.pdf#page=3]]", "pdf", (p, files) => `![[${pdfTarget(wikiName(String(p.file), files), Number(p.page))}]]`),
  {
    label: "Drawing", detail: "![[x.excalidraw]]",
    open: (view) => {
      const ctx = view.state.facet(richContext);
      if (!ctx) return;
      openDrawingDialog(view, ctx, null, (next) => {
        rememberDrawing(ctx.notebook?.id, next.scene, next.preview);
        view.dispatch(C.insertBlock(view.state, `![[${wikiName(next.scene, ctx.notebook?.files ?? [])}]]`));
        return true;
      });
    },
  },
  embedItem("Gallery", "> [!gallery]", "gallery", (p, files) => galleryLines(String(p.title ?? ""), (p.images as string[]).map((f) => wikiName(f, files))).join("\n")),
  fenceItem("Note card", "note"),
  fenceItem("Code range", "code"),
  fenceItem("Diagram", "diagram"),
];

/** The menu opens on a `/` that is the first thing on its line. */
export function slashSource(ctx: CompletionContext): CompletionResult | null {
  const line = ctx.state.doc.lineAt(ctx.pos);
  const before = ctx.state.sliceDoc(line.from, ctx.pos);
  const m = /^(\s*)\/([\w ]*)$/.exec(before);
  if (!m) return null;
  const slash = line.from + m[1].length;
  const options: Completion[] = SLASH_ITEMS.map((item) => ({
    label: item.label,
    detail: item.detail,
    type: "keyword",
    apply: (view: EditorView, _c: Completion, _from: number, to: number) => {
      view.dispatch({ changes: { from: slash, to }, selection: { anchor: slash } });
      if (item.open) item.open(view);
      else if (item.run) view.dispatch(item.run(view.state));
    },
  }));
  return { from: slash + 1, options, validFor: /^[\w ]*$/ };
}
