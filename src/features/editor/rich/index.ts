// The rich page editor (NS-3A), assembled for `CodeEditor`: the Markdown language with the extra syntax and code-fence
// languages, the editing helpers that work in Live and Source (paste, Ctrl+click on links, bold and italic keys), and
// the preview that renders blocks and inline marks in Live.
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import { Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { linkClick } from "../../../lib/platform";
import { livePreview } from "../livePreview";
import { toolbarKeys } from "../toolbar";
import { attaching, pastePictures } from "./attach";
import { richBlocks } from "./blocks";
import { richColumns, richContext, type RichContext } from "./context";
import { richInline, richLinks } from "./inline";
import { pasteHtml, plainPasteKey, preloadPasteLibs } from "./pasteHtml";
import { richSyntax } from "./syntax";

export { RICH_LIMIT, richDark, richLook, richRefresh, type RichContext } from "./context";
export { dropPictures } from "./attach";
export { slashSource } from "./slash";

/** Markdown with highlights, comments and math, and code fences highlighted by their language (loaded on demand). */
export const richLanguage = () => markdown({ base: markdownLanguage, extensions: [richSyntax], codeLanguages: languages });

/** What a page gets in both Live and Source. */
export function richEditing(ctx: RichContext): Extension[] {
  preloadPasteLibs();
  return [
    richContext.of(ctx),
    attaching,
    richLinks,
    Prec.high(keymap.of(toolbarKeys)),
    Prec.high(plainPasteKey),
    // Low, so a macro replay's guard (power/extensions.ts) swallows the paste before this sees it.
    Prec.low(EditorView.domEventHandlers({
      paste: (e, view) => {
        if (pastePictures(view, ctx, e.clipboardData)) { e.preventDefault(); return true; }
        return pasteHtml(view, ctx, e);
      },
    })),
  ];
}

/** Ctrl+click (Cmd+click on macOS) on a rendered `[[link]]` opens the page; the main editor does this in `CodeEditor`. */
const wikiLinks = EditorView.domEventHandlers({
  mousedown: (e, view) => {
    const link = (e.target as HTMLElement).closest<HTMLElement>("[data-wikilink]");
    const ctx = view.state.facet(richContext);
    if (!link || !ctx || !linkClick(e)) return false;
    e.preventDefault();
    ctx.openPage(link.dataset.wikilink!, e.shiftKey);
    return true;
  },
});

/** What one column of a multi-column layout is made of: the same preview over its own text (MD-1 stage D). */
const columnExtensions = (): Extension[] => [richLanguage(), livePreview, richBlocks, richInline, richLinks, wikiLinks, richColumns.of(columnExtensions)];

/** What Live adds: rendered blocks and inline marks. */
export const richPreview: Extension = [richBlocks, richInline, richColumns.of(columnExtensions)];
