import { autocompletion, type Completion, type CompletionContext } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { bracketMatching, foldGutter, foldKeymap, syntaxHighlighting, type LanguageSupport } from "@codemirror/language";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { diff } from "@codemirror/merge";
import { Annotation, Compartment, EditorState, Transaction, type Extension, type TransactionSpec } from "@codemirror/state";
import { drawSelection, EditorView, highlightActiveLine, highlightTrailingWhitespace, highlightWhitespace, keymap, lineNumbers, placeholder, ViewPlugin } from "@codemirror/view";
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { registerDropTarget } from "../notes/drops";
import { editorHighlight } from "./highlight";
import { livePreview } from "./livePreview";
import { noSpellInCode } from "./noSpellInCode";
import { documentIsDark, onDocumentLook } from "../../lib/paper";
import { linkClick } from "../../lib/platform";
import { spellcheck, subscribeSpellcheck } from "../../lib/spellcheck";
import { dropPictures, RICH_LIMIT, richDark, richEditing, richLanguage, richLook, richPreview, richRefresh, slashSource, type RichContext } from "./rich";
import { richContext as richContextFacet, type EmbedPage } from "./rich/context";
import { blockIds, headingList } from "./rich/parse";
import { Toolbar } from "./toolbar";
import { powerExtensions } from "../power/extensions";
import { isReplaying, replayDone } from "../power/macros";
import { describe, support } from "../power/language";
import { PowerBar } from "../power/PowerBar";
import { notifySelection, setEditor, setShownEditor } from "../power/registry";
import { useInsertIntent } from "../notes/insertTemplate";
import { isLoose } from "../../lib/opens";
import { useWorkspace } from "../../workspace/store";

export { editorHighlight };

const theme = EditorView.theme({
  "&": { backgroundColor: "transparent", color: "var(--fg)", height: "100%" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "inherit", lineHeight: "var(--doc-line-height)" },
  ".cm-content": { caretColor: "var(--fg)", padding: "8px 0 120px" },
  ".cm-cursor": { borderLeftColor: "var(--fg)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "var(--accent-soft) !important" },
  ".cm-tooltip": { background: "var(--bg)", border: "1px solid var(--border)", color: "var(--fg)" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { background: "var(--accent-soft)", color: "var(--fg)" },
  ".cm-panels": { background: "var(--bg-alt)", color: "var(--fg)" },
});

/** A page `[[` can complete to, with the whole link that replaces the typed `[[` (NS-9A). */
export interface PageLink { label: string; detail?: string; text: string }

/** A name a page's front matter gives it, with the page's own name: `[[` offers it and writes `[[Page|Alias]]` (OBS-1). */
export interface AliasName { alias: string; page: string }

/** `[[` completes note titles; picking one closes the link. A vault's link style (`pageLinks`) writes each link whole, as the
 *  vault does: `[[path]]`, or a Markdown link in place of the typed `[[`. */
export function wikilinkSource(titles: () => string[], pageLinks: () => PageLink[] | undefined, aliases: () => AliasName[] | undefined) {
  return (ctx: CompletionContext) => {
    const before = ctx.matchBefore(/\[\[[^\]|#\n]*$/);
    if (!before) return null;
    const from = before.from + 2;
    const styled = pageLinks();
    const options: Completion[] = styled
      ? styled.map(({ label, detail, text }) => ({
        label,
        detail,
        type: "text",
        apply: (view, _c, start, end) => {
          const closed = view.state.sliceDoc(end, end + 2) === "]]";
          view.dispatch({ changes: { from: start - 2, to: closed ? end + 2 : end, insert: text }, selection: { anchor: start - 2 + text.length } });
        },
      }))
      : titles().map((title) => ({
        label: title,
        type: "text",
        apply: (view, _c, start, end) => {
          const closed = view.state.sliceDoc(end, end + 2) === "]]";
          view.dispatch({ changes: { from: start, to: closed ? end + 2 : end, insert: `${title}]]` }, selection: { anchor: start + title.length + 2 } });
        },
      }));
    // An alias leads to its page, so the link keeps the name the writer meant as its shown text, as Obsidian writes it.
    // A vault's link style writes its own links, which have no alias form here.
    for (const { alias, page } of styled ? [] : aliases() ?? []) {
      options.push({
        label: alias,
        detail: `alias of ${page}`,
        type: "text",
        apply: (view, _c, start, end) => {
          // In a table row the separator is escaped, or the cell would split.
          const text = `${page}${/^\s*\|/.test(view.state.doc.lineAt(start).text) ? "\\|" : "|"}${alias}`;
          const closed = view.state.sliceDoc(end, end + 2) === "]]";
          view.dispatch({ changes: { from: start, to: closed ? end + 2 : end, insert: `${text}]]` }, selection: { anchor: start + text.length + 2 } });
        },
      });
    }
    return { from, options, validFor: /^[^\]|#\n]*$/ };
  };
}

/** After `[[Page#` it offers that page's headings, and after `[[Page#^` its block ids. The page is read as an embed of it is. */
export function fragmentSource(read: (target: string) => Promise<EmbedPage | null>) {
  return async (ctx: CompletionContext) => {
    const before = ctx.matchBefore(/\[\[[^\]|#\n]+#\^?[^\]|#\n]*$/);
    if (!before) return null;
    const m = /^\[\[([^\]|#\n]+)#(\^?)/.exec(before.text)!;
    const page = await read(m[1].trim()).catch(() => null);
    if (!page) return null;
    const from = before.from + m[0].length;
    const close = (view: EditorView, text: string, start: number, end: number) => {
      const closed = view.state.sliceDoc(end, end + 2) === "]]";
      view.dispatch({ changes: { from: start, to: closed ? end + 2 : end, insert: `${text}]]` }, selection: { anchor: start + text.length + 2 } });
    };
    const options: Completion[] = m[2]
      ? blockIds(page.text).map(({ id, line }) => ({ label: id, detail: line.slice(0, 40), type: "text", apply: (view, _c, start, end) => close(view, id, start, end) }))
      // A heading with `|`, `[`, `]` or `#` in it, or one that starts with `^`, cannot be written inside `[[Page#...]]`.
      : headingList(page.text).filter(({ title }) => !/[|[\]#]|^\^/.test(title)).map(({ title }) => ({ label: title, type: "text", apply: (view, _c, start, end) => close(view, title, start, end) }));
    // In heading mode a typed `^` must ask again, for block ids.
    return { from, options, validFor: m[2] ? /^[^\]|#\n]*$/ : /^(?!\^)[^\]|#\n]*$/ };
  };
}

export interface CodeEditorProps {
  doc: string;
  docVersion: number;               // bump to replace the document (after save, merge or an outside change)
  /** Take every change of `doc` made elsewhere, not only version bumps: another pane editing the same page. */
  follow?: boolean;
  language: "markdown" | "text";
  live: boolean;
  readOnly: boolean;
  lineNumbers: boolean;
  onChange: (text: string) => void;
  onSave: () => void;
  titles: () => string[];
  /** A vault notebook's page links for `[[` completion, in the vault's link style (NS-9A). Without it completion writes `[[title]]`. */
  pageLinks?: () => PageLink[];
  /** The names pages give themselves in front matter, offered by `[[` completion after the titles (OBS-1). */
  aliases?: () => AliasName[];
  /** Ctrl+hover (Cmd on macOS) over a rendered `[[link]]` asks for a preview of its page: `target` is the link as written
   *  without its alias, `rect` where it is, and null when the pointer leaves it (OBS-1). */
  onPreviewLink?: (target: string, rect: DOMRect | null) => void;
  onOpenLink: (target: string, split: boolean) => void;
  reveal?: { line: number; col?: number; at: number } | null;
  placeholder?: string;
  /** A notebook page's rich editing (NS-3A): toolbar, slash menu, pasted and dropped pictures, and in Live the
   *  rendered blocks. Read through `latest`, so the page may pass a new object on every render. Memory notes pass none. */
  rich?: RichContext;
  /** Changes when what the rich view shows from outside changed (the picture grant, the page list): it redraws. */
  richStamp?: unknown;
  /** A file tab's power editing (NS-6A): several cursors, rectangular selection, macros, line tools, and for a text file
   *  the language of its file name. Memory notes pass none and keep the editor they have always had. */
  power?: PowerProps;
}

/** `id`: the tab, for the palette to find its editor. `on`: false in modes that draw the page instead of its source.
 *  `language`: a name chosen in the status line to use instead of the one the file name gives. */
export interface PowerProps { id: string; fileName: string; language?: string; on: boolean }

/** The pieces a caller can switch after the editor exists. `power`, `language`, `wrap`, `whitespace` and `fold` are optional. */
export interface Switches {
  preview: Compartment;
  readOnly: Compartment;
  gutter: Compartment;
  rich: Compartment;
  spell?: Compartment;
  power?: Compartment;
  language?: Compartment;
  wrap?: Compartment;
  whitespace?: Compartment;
  fold?: Compartment;
}

/** Marks a change that came from the document store (another pane), so it is not reported back as an edit. */
const fromStore = Annotation.define<boolean>();

/** The one change that turns `a` into `b`: what is left between their common start and common end. `at` is where `a`
 *  starts in the document. */
function trimmed(a: string, b: string, at = 0): { from: number; to: number; insert: string } {
  let from = 0;
  const max = Math.min(a.length, b.length);
  while (from < max && a.charCodeAt(from) === b.charCodeAt(from)) from++;
  let x = a.length, y = b.length;
  while (x > from && y > from && a.charCodeAt(x - 1) === b.charCodeAt(y - 1)) { x--; y--; }
  return { from: at + from, to: at + x, insert: b.slice(from, y) };
}

/** The change that turns the editor's `current` text into `next`, the text another pane of the same document typed.
 *  Only the part that differs is replaced, so this editor's cursor and its own undo history stay where they were (Codex
 *  review of 32fd236, D1). */
export function followSpec(current: string, next: string): TransactionSpec | null {
  if (current === next) return null;
  return { changes: trimmed(current, next), annotations: [fromStore.of(true), Transaction.addToHistory.of(false)] };
}

/** The most a piece of text can be and still be compared character by character. The library's substring search is
 *  not bounded by `scanLimit`; above this a piece is replaced whole (between its common start and end) instead. */
const CHAR_DIFF_LIMIT = 10_000;

/** The changes inside one stretch of text, found character by character, or as one change when it is too large. */
function innerChanges(a: string, b: string, at: number): { from: number; to: number; insert: string }[] {
  if (a === b) return [];
  if (a.length > CHAR_DIFF_LIMIT || b.length > CHAR_DIFF_LIMIT) return [trimmed(a, b, at)];
  return diff(a, b, { scanLimit: 500 }).map((c) => ({ from: at + c.fromA, to: at + c.toA, insert: b.slice(c.fromB, c.toB) }));
}

/** A text's lines, each with its line break, and where each starts (one more start than lines: the text's end). */
function linesOf(text: string): { lines: string[]; starts: number[] } {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [], starts = [0];
  for (const l of lines) starts.push(starts[starts.length - 1] + l.length);
  return { lines, starts };
}

/** The change that turns the editor's `current` text into `next`, a version of the page replaced from outside (a rename
 *  rewrote its links). The lines that differ are found first, then the characters in them, so each rewritten link is its
 *  own small change. No selection is set, so the caret and any selection are mapped through the changes and stay on the
 *  text they were on. */
export function replaceSpec(current: string, next: string): TransactionSpec | null {
  next = next.replace(/\r\n?/g, "\n"); // the editor's document has only "\n"
  if (current === next) return null;
  const A = linesOf(current), B = linesOf(next);
  // Every distinct line becomes one character, so the diff compares whole lines.
  const codes = new Map<string, string>();
  const encode = (lines: string[]): string | null => {
    let out = "";
    for (const line of lines) {
      let c = codes.get(line);
      if (c === undefined) {
        if (codes.size >= 0xd800 - 0x100) return null;
        c = String.fromCharCode(0x100 + codes.size);
        codes.set(line, c);
      }
      out += c;
    }
    return out;
  };
  const ea = encode(A.lines), eb = encode(B.lines);
  if (ea === null || eb === null) return { changes: trimmed(current, next) };
  const changes: { from: number; to: number; insert: string }[] = [];
  for (const c of diff(ea, eb)) {
    if (c.toA - c.fromA === c.toB - c.fromB) {
      // Same number of lines (a link rewrite never changes it): compare them one by one.
      for (let i = 0; i < c.toA - c.fromA; i++) {
        changes.push(...innerChanges(A.lines[c.fromA + i], B.lines[c.fromB + i], A.starts[c.fromA + i]));
      }
    } else {
      const from = A.starts[c.fromA];
      changes.push(...innerChanges(current.slice(from, A.starts[c.toA]), next.slice(B.starts[c.fromB], B.starts[c.toB]), from));
    }
  }
  return { changes };
}

/** Whether a transaction is the user's own edit, to report through `onChange`. */
export const isOwnEdit = (tr: Transaction) => tr.docChanged && !tr.annotation(fromStore);

const readOnlyExt = (on: boolean): Extension => (on ? [EditorState.readOnly.of(true)] : []);
/** Live rendering of rich blocks: a page in Live under the size limit. */
const richOn = (p: CodeEditorProps) => !!p.rich && p.live && p.language === "markdown" && p.doc.length <= RICH_LIMIT;

/** The page's rich context, read from the latest props at the time of each call. */
export function latestRich(latest: MutableRefObject<CodeEditorProps>): RichContext {
  const rich = () => latest.current.rich;
  return {
    pictureUrl: (src, wiki) => rich()?.pictureUrl(src, wiki) ?? null,
    readEmbed: (target) => rich()?.readEmbed(target) ?? Promise.resolve(null),
    renderEmbed: (el, page, target) => rich()?.renderEmbed(el, page, target) ?? (() => {}),
    watchEmbed: (target, onChange) => rich()?.watchEmbed?.(target, onChange) ?? (() => {}),
    openPage: (target, split) => rich()?.openPage(target, split),
    openHref: (href, split) => rich()?.openHref(href, split),
    // Absent when the page does not run `dataview` and `tasks` blocks, so the fence stays code (OBS-2).
    get renderQuery(): RichContext["renderQuery"] { const render = rich()?.renderQuery; return render ? (...args) => render(...args) : undefined; },
    get attach() { return rich()?.attach; },
    get attachDropped() { return rich()?.attachDropped; },
    get attachPath() { return rich()?.attachPath; },
    get attachNear() { return rich()?.attachNear; },
    get attachDroppedPath() { return rich()?.attachDroppedPath; },
    // The files of the page's notebook, read each time: the tree arrives after the editor is made (MD-1 stage C).
    get notebook() { return rich()?.notebook; },
    get folder() { return rich()?.folder; },
    fail: (message) => rich()?.fail(message),
  };
}
/** Spell checking (DESK-8): on for the prose of a Markdown editor, off in code and in text files, which have none. */
const spellExt = (language: CodeEditorProps["language"], on: boolean): Extension => (on && language === "markdown"
  ? [EditorView.contentAttributes.of({ spellcheck: "true", autocorrect: "off", autocapitalize: "off" }), noSpellInCode]
  : EditorView.contentAttributes.of({ spellcheck: "false" }));
const gutterExt = (on: boolean): Extension => (on ? [lineNumbers(), highlightActiveLine()] : []);
let powerExt: Extension | null = null;
const powerOn = (on: boolean): Extension => (on ? (powerExt ??= powerExtensions()) : []);
/** A text file's language: its colours, bracket matching and folding. */
const languageExt = (lang: LanguageSupport | null): Extension => (lang ? [lang, syntaxHighlighting(editorHighlight), bracketMatching(), foldGutter(), keymap.of(foldKeymap)] : []);

const wrapExt = (on: boolean): Extension => (on ? EditorView.lineWrapping : []);
const whitespaceExt = (on: boolean): Extension => (on ? [highlightWhitespace(), highlightTrailingWhitespace()] : []);

/** Everything the editor is made of. For a note (markdown, not read-only, no line numbers) this is the same list, in
 * the same order, as the note editor has always had. */
export function editorExtensions(
  props: CodeEditorProps,
  latest: MutableRefObject<CodeEditorProps>,
  sw: Switches,
  dark?: () => boolean,
  onToggleWrap?: () => void,
): Extension[] {
  const rich = props.rich && props.language === "markdown" ? latestRich(latest) : null;
  const isFileTab = !!props.power || !!props.rich;
  const markdownOnly: Extension[] = props.language === "markdown"
    ? [
      isFileTab
        ? [
          (sw.wrap ??= new Compartment()).of(wrapExt(true)),
          (sw.whitespace ??= new Compartment()).of([]),
          (sw.fold ??= new Compartment()).of([foldGutter(), keymap.of(foldKeymap)]),
        ]
        : EditorView.lineWrapping,
      rich ? richLanguage() : markdown({ base: markdownLanguage }),
      syntaxHighlighting(editorHighlight),
      highlightSelectionMatches(),
      autocompletion({ override: [wikilinkSource(() => latest.current.titles(), () => latest.current.pageLinks?.(), () => latest.current.aliases?.()), ...(rich ? [fragmentSource((target) => rich.readEmbed(target)), slashSource] : [])], icons: false }),
    ]
    : [
      isFileTab
        ? [
          highlightSelectionMatches(),
          (sw.wrap ??= new Compartment()).of(wrapExt(false)),
          (sw.whitespace ??= new Compartment()).of([]),
        ]
        : highlightSelectionMatches(),
    ];
  return [
    history(),
    drawSelection(),
    ...markdownOnly,
    keymap.of([
      { key: "Mod-s", preventDefault: true, run: () => { latest.current.onSave(); return true; } },
      { key: "Mod-Alt-t", run: (v: EditorView) => { const id = latest.current.power?.id; if (!id || v.state.readOnly || latest.current.language !== "markdown") return false;
        // Only a page of a notebook has templates; a loose file opened from disk has none.
        const file = useWorkspace.getState().panes.flatMap((p) => p.tabs).find((t) => t.id === id)?.file;
        if (!file || isLoose(file)) return false; useInsertIntent.getState().open(id); return true; } },
      ...(onToggleWrap ? [{ key: "Alt-z", preventDefault: true, run: () => { onToggleWrap(); return true; } }] : []),
      ...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab,
    ]),
    sw.preview.of(props.live && props.language === "markdown" ? livePreview : []),
    ...(rich && dark ? [richDark.of(dark)] : []),
    ...(rich ? [...richEditing(rich), sw.rich.of(richOn(props) ? richPreview : [])] : []),
    ...(props.power ? [(sw.power ??= new Compartment()).of(powerOn(props.power.on))] : []),
    ...(props.power && props.language === "text" ? [(sw.language ??= new Compartment()).of([])] : []),
    ...(props.placeholder ? [placeholder(props.placeholder)] : []),
    theme,
    (sw.spell ??= new Compartment()).of(spellExt(props.language, spellcheck())),
    sw.readOnly.of(readOnlyExt(props.readOnly)),
    sw.gutter.of(gutterExt(props.lineNumbers)),
    EditorView.updateListener.of((u) => {
      // The status line recounts the selection.
      if ((u.selectionSet || u.docChanged) && latest.current.power?.id) notifySelection(latest.current.power.id);
      // A macro replay reports once, when it ends (NS-6A); every other edit is reported as it is made.
      if (u.transactions.some((tr) => tr.annotation(replayDone))) latest.current.onChange(u.state.doc.toString());
      else if (u.transactions.some(isOwnEdit) && !isReplaying(u.view)) latest.current.onChange(u.state.doc.toString());
    }),
    // The link handler and the link preview share one entry, which keeps the list a note has.
    [EditorView.domEventHandlers({
      mousedown: (e) => {
        const el = (e.target as HTMLElement).closest<HTMLElement>("[data-wikilink]");
        // Cmd+click on macOS, where Ctrl+click is a right click.
        if (!el || !linkClick(e)) return false;
        e.preventDefault();
        latest.current.onOpenLink(el.dataset.wikilink!, e.shiftKey);
        return true;
      },
    }), previewHover(() => latest.current.onPreviewLink)],
  ];
}

/** Like Obsidian's Live Preview, a page preview shows when the link modifier is held over a link (OBS-1). The link under the
 *  pointer is tracked on its own, so pressing the modifier over a still pointer asks, and letting it go (or leaving the link)
 *  withdraws the ask, even before the preview showed. */
function previewHover(ask: () => CodeEditorProps["onPreviewLink"]) {
  let over: HTMLElement | null = null;
  let asked: { el: HTMLElement; target: string } | null = null;
  const sync = (down: boolean) => {
    const send = ask();
    if (asked && (!down || asked.el !== over)) { const gone = asked; asked = null; send?.(gone.target, null); }
    if (!asked && down && over && send) {
      asked = { el: over, target: over.dataset.preview ?? over.dataset.wikilink! };
      send(asked.target, over.getBoundingClientRect());
    }
  };
  const held = (e: { ctrlKey: boolean; metaKey: boolean }) => linkClick({ ctrlKey: e.ctrlKey, metaKey: e.metaKey, button: 0 });
  const pointer = (e: MouseEvent, leaving = false) => {
    over = leaving ? null : (e.target as HTMLElement).closest<HTMLElement>("[data-wikilink]");
    sync(held(e));
  };
  const key = (e: KeyboardEvent) => { if (e.key === "Control" || e.key === "Meta") sync(held(e)); };
  return ViewPlugin.define(() => {
    window.addEventListener("keydown", key);
    window.addEventListener("keyup", key);
    return { destroy() { window.removeEventListener("keydown", key); window.removeEventListener("keyup", key); sync(false); } };
  }, {
    eventHandlers: {
      mouseover: (e) => { pointer(e); return false; },
      mousemove: (e) => { pointer(e); return false; },
      mouseout: (e) => { pointer(e, true); return false; },
    },
  });
}

/** A CodeMirror editor for a note, a Markdown page or a plain text file. */
export function CodeEditor(props: CodeEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const sw = useRef<Switches>({ preview: new Compartment(), readOnly: new Compartment(), gutter: new Compartment(), rich: new Compartment() });
  const latest = useRef(props);
  latest.current = props;
  const [wrap, setWrap] = useState(props.language === "markdown");
  const [showWhitespace, setShowWhitespace] = useState(false);
  const toggleWrap = useCallback(() => setWrap((w) => !w), []);

  useEffect(() => {
    const v = new EditorView({
      parent: host.current!,
      state: EditorState.create({ doc: props.doc, extensions: editorExtensions(props, latest, sw.current, () => documentIsDark(host.current), toggleWrap) }),
    });
    view.current = v;
    // Diagrams draw in the colours of the document, so a change of theme or of the pane's background draws them again.
    let dark = documentIsDark(host.current);
    const stopLook = onDocumentLook(() => {
      // The pane's zoom changes the text size (DOC-ZOOM), which the editor must measure again to place the caret and clicks.
      v.requestMeasure();
      const now = documentIsDark(host.current);
      if (now === dark || !latest.current.rich) return;
      dark = now;
      v.dispatch({ effects: richLook.of(null) });
    });
    // Pictures dropped on a page are attached where they land (NS-3A).
    const ctx = v.state.facet(richContextFacet);
    const unregister = ctx ? registerDropTarget(v.dom, async (drop) => dropPictures(v, ctx, drop)) : () => {};
    return () => { stopLook(); unregister(); v.destroy(); view.current = null; };
    // The editor is created once; later prop changes flow through the effects below.
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    view.current?.dispatch({ effects: sw.current.preview.reconfigure(props.live && props.language === "markdown" ? livePreview : []) });
  }, [props.live, props.language]);

  // The Settings choice applies to open editors at once.
  useEffect(() => {
    const apply = () => view.current?.dispatch({ effects: sw.current.spell?.reconfigure(spellExt(props.language, spellcheck())) });
    apply();
    return subscribeSpellcheck(apply);
  }, [props.language]);

  useEffect(() => {
    view.current?.dispatch({ effects: sw.current.readOnly.reconfigure(readOnlyExt(props.readOnly)) });
  }, [props.readOnly]);

  // The status line reads the selection of the editor in any mode.
  useEffect(() => {
    const v = view.current, id = props.power?.id;
    if (!v || !id) return;
    setShownEditor(id, v);
    return () => setShownEditor(id, null);
  }, [props.power?.id]);

  // Power editing follows the mode: on for source, off where the page is drawn (NS-6A).
  const powered = !!props.power?.on;
  useEffect(() => {
    const v = view.current, id = props.power?.id;
    if (!v || !id) return;
    v.dispatch({ effects: sw.current.power?.reconfigure(powerOn(powered)) });
    setEditor(id, powered ? v : null);
    return () => setEditor(id, null);
  }, [powered, props.power?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // A text file's language comes in once its grammar has loaded; a stale answer is dropped.
  const languageName = props.power?.language, fileName = props.power?.fileName;
  useEffect(() => {
    if (!fileName || props.language !== "text") return;
    let stale = false;
    void describe(fileName, languageName)
      .then((d) => (d ? support(d) : null))
      .catch(() => null)
      .then((lang) => { if (!stale) view.current?.dispatch({ effects: sw.current.language?.reconfigure(languageExt(lang)) }); });
    return () => { stale = true; };
  }, [fileName, languageName, props.language]); // eslint-disable-line react-hooks/exhaustive-deps

  // The rich view is set up only for a page that has it from the start; past the size limit Live falls back to the
  // plain preview, and comes back when the page is short enough again.
  const rendered = richOn(props);
  useEffect(() => {
    if (props.rich) view.current?.dispatch({ effects: sw.current.rich.reconfigure(rendered ? richPreview : []) });
  }, [rendered]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (props.rich) view.current?.dispatch({ effects: richRefresh.of(null) });
  }, [props.richStamp]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    view.current?.dispatch({ effects: sw.current.gutter.reconfigure(gutterExt(props.lineNumbers)) });
  }, [props.lineNumbers]);

  useEffect(() => {
    view.current?.dispatch({ effects: sw.current.wrap?.reconfigure(wrapExt(wrap)) });
  }, [wrap]);

  useEffect(() => {
    view.current?.dispatch({ effects: sw.current.whitespace?.reconfigure(whitespaceExt(showWhitespace)) });
  }, [showWhitespace]);

  const shownVersion = useRef(props.docVersion);
  useEffect(() => {
    const v = view.current;
    const replace = shownVersion.current !== props.docVersion;
    shownVersion.current = props.docVersion;
    if (!v || v.state.doc.toString() === props.doc) return;
    if (replace) {
      const spec = replaceSpec(v.state.doc.toString(), props.doc);
      if (spec) v.dispatch(spec);
    } else if (props.follow) {
      const spec = followSpec(v.state.doc.toString(), props.doc);
      if (spec) v.dispatch(spec);
    }
  }, [props.docVersion, props.follow ? props.doc : null]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const v = view.current;
    if (!v || !props.reveal) return;
    const line = v.state.doc.line(Math.min(props.reveal.line + 1, v.state.doc.lines));
    const at = Math.min(line.from + (props.reveal.col ?? 0), line.to);
    v.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: "start", yMargin: 24 }) });
    v.focus();
  }, [props.reveal]);

  const toolbarRich = useMemo(() => latestRich(latest), []);
  const editor = <div className={props.language === "markdown" ? "md-editor" : "md-editor text-editor"} ref={host} />;
  const bar = powered ? (
    <PowerBar
      view={() => view.current}
      readOnly={props.readOnly}
      wrap={wrap}
      onToggleWrap={toggleWrap}
      whitespace={showWhitespace}
      onToggleWhitespace={() => setShowWhitespace((w) => !w)}
    />
  ) : null;
  // The editor keeps its place whether or not the power bar shows: the view is made once in its host, and a host React
  // unmounted and made again would be left empty (a canvas that opens as Source turns the bar on after the first render).
  if (!props.rich || props.language !== "markdown") return <>{bar}{editor}</>;
  return (
    <>
      <Toolbar view={() => view.current} rich={toolbarRich} readOnly={props.readOnly} />
      {bar}
      {editor}
    </>
  );
}
