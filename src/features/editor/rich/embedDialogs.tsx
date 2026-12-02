// The dialogs of the embeds of a Markdown page in Live (MD-1 stage C). A widget in the editor is DOM, so each dialog is
// mounted in a root of its own on the page and taken away when it closes. They only read; what they hand back is
// written into the page by the caller.
import type { EditorView } from "@codemirror/view";
import { createRoot } from "react-dom/client";
import type { ReactNode } from "react";
import { DrawingDialog } from "../../embeds/DrawingDialog";
import type { Drawing } from "../../embeds/drawing";
import { CodeRangeDialog, DiagramDialog, GalleryDialog, NoteCardDialog, PdfDialog } from "../../embeds/EmbedDialogs";
import type { RichContext } from "./context";

export type DialogKind = "pdf" | "gallery" | "note" | "code" | "diagram";
type Attrs = Record<string, unknown>;

/** Mount `node` over the page; the returned function takes it away. */
function mount(view: EditorView, render: (close: () => void) => ReactNode): void {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const close = () => {
    // Unmounted after the update that asked for it, never in the middle of a render.
    queueMicrotask(() => { root.unmount(); host.remove(); view.focus(); });
  };
  root.render(render(close));
}

/** The picker of `kind`, starting from `initial`; `onPick` gets what it hands back. */
export function openEmbedDialog(view: EditorView, ctx: RichContext, kind: DialogKind, initial: Attrs | null, onPick: (attrs: Attrs) => void): void {
  mount(view, (close) => {
    const common = { initial, markdown: true, onPick: (a: Attrs) => { close(); onPick(a); }, onClose: close };
    switch (kind) {
      case "note": return <NoteCardDialog {...common} />;
      case "diagram": return <DiagramDialog {...common} />;
      case "code": return <CodeRangeDialog {...common} files={ctx.notebook} />;
      case "pdf": return <PdfDialog {...common} files={ctx.notebook} />;
      case "gallery": return <GalleryDialog {...common} files={ctx.notebook} attach={ctx.attachPath} fail={ctx.fail} />;
    }
  });
}

/** The drawing editor over the page. `apply` points the page at the files that were saved. */
export function openDrawingDialog(view: EditorView, ctx: RichContext, existing: Drawing | null, apply: (next: Drawing, replaces: string | null) => boolean): void {
  // The preview is saved beside the scene, whichever page edits it (so it is found again), and the preview it replaces
  // is never trashed: a page may show that PNG as a picture (it is a file of the notebook like any other).
  const near = existing && ctx.attachNear ? existing.scene : null;
  const drawn: RichContext = near ? { ...ctx, attachPath: (bytes, name) => ctx.attachNear!(near, bytes, name) } : ctx;
  mount(view, (close) => <DrawingDialog ctx={drawn} existing={existing} onClose={close} apply={apply} stillUsed={() => true} />);
}
