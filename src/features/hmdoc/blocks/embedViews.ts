// How a rich page draws its embeds (NS-3D): DOM node views, like NS-3B's, never React inside the editor and never an
// iframe. The drawing itself is shared with Markdown pages (`features/embeds/views.ts`); this file only gives each draw
// the Tiptap node's attributes and the page's controls. A view reads what it shows and never writes the page by itself:
// only Update on a code range and the choices in the dialogs change attributes.
import type { AnyExtension } from "@tiptap/core";
import { updated } from "../../embeds/codeRange";
import {
  drawCodeRange, drawDiagram, drawDrawing, drawGallery, drawNoteCard, drawPdfPage, type CodeRangeAttrs, type Draw, type EmbedEnv,
} from "../../embeds/views";
import { atomView, type Make, type ViewEnv } from "../../rich/views";

export { cardLines, lightboxKey, openLightbox } from "../../embeds/views";

type AtomDraw = Parameters<typeof atomView>[0];
/** An embed's view: an atom box that starts clean each time it draws, so a placeholder's mark never outlives the redraw. */
const embedView = (draw: AtomDraw): Make => atomView((box, node, env, props) => {
  box.classList.remove("hm-embed-missing");
  return draw(box, node, env, props);
}, "div", "hm-embed");

/** A shared draw as a node view: the node's attributes in, the page's controls as the environment. */
const shared = <A>(draw: Draw<A>, controls: (e: Parameters<AtomDraw>[2], props: Parameters<AtomDraw>[3], attrs: A) => Partial<EmbedEnv> = () => ({})): Make =>
  embedView((box, node, env, props) => draw(box, node.attrs as A, {
    notebook: env.ctx().notebook,
    editable: props.editor.isEditable,
    ...controls(env, props, node.attrs as A),
  }));

const posOf = (props: Parameters<AtomDraw>[3]) => (typeof props.getPos === "function" ? props.getPos() : undefined);

const VIEWS: Record<string, Make> = {
  noteCard: shared(drawNoteCard),
  diagram: shared(drawDiagram),
  codeRange: shared<CodeRangeAttrs>(drawCodeRange, (_env, props, attrs) => ({
    update: (current) => {
      const pos = posOf(props);
      if (pos === undefined || !props.editor.isEditable) return;
      props.editor.view.dispatch(props.editor.state.tr.setNodeMarkup(pos, undefined, updated(attrs, current)));
    },
  })),
  pdfPage: shared(drawPdfPage),
  gallery: shared(drawGallery),
  excalidraw: shared(drawDrawing, (env, props) => ({ edit: () => { const pos = posOf(props); if (pos !== undefined) env.edit(pos); } })),
};

/** The schema's extensions with the embeds' views, after `withViews` has given NS-3B's nodes theirs. */
export function withEmbedViews(extensions: AnyExtension[], env: ViewEnv): AnyExtension[] {
  return extensions.map((ext) => {
    const make = VIEWS[ext.name];
    if (!make) return ext;
    return (ext as AnyExtension & { extend: (c: object) => AnyExtension }).extend({ addNodeView: () => (props: Parameters<Make>[0]) => make(props, env) });
  });
}
