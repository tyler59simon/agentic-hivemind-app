// HTML pasted into a Markdown page becomes Markdown (NS-9A): Word's list markup is turned into real lists, DOMPurify
// removes everything but a small set of tags, and turndown writes the Markdown. The libraries load on first paste, so
// they stay out of the main bundle. Pictures that came as data URLs are attached and linked, like pasted pictures.
import { EditorSelection } from "@codemirror/state";
import { keymap, type EditorView } from "@codemirror/view";
import { attachAt, beginPaste, endPaste, isClosed, pendingPastes, pictureExt } from "./attach";
import type { RichContext } from "./context";
import { pastedName } from "./parse";

type Libs = { purify: typeof import("dompurify").default; Turndown: typeof import("turndown"); gfm: typeof import("turndown-plugin-gfm") };
let loading: Promise<Libs> | null = null;

function loadLibs(): Promise<Libs> {
  loading ??= Promise.all([import("dompurify"), import("turndown"), import("turndown-plugin-gfm")])
    .then(([p, t, g]) => ({ purify: p.default, Turndown: t.default, gfm: g }))
    .catch((e) => { loading = null; throw e; });
  return loading;
}

/** Start loading the libraries when the browser is idle, so the first paste converts at once. */
export function preloadPasteLibs() {
  if (typeof window === "undefined") return;
  const later = window.requestIdleCallback ?? ((f: () => void) => window.setTimeout(f, 500));
  later(() => { loadLibs().catch(() => undefined); });
}

/** A picture whose bytes came with the clipboard. `token` stands for it in the Markdown until it is attached. */
export interface PastedImage { token: string; src: string; alt: string }

const TOKEN = /HIVEMINDIMAGE\d+X/g;
const TAGS = [
  "h1", "h2", "h3", "h4", "h5", "h6", "p", "div", "br", "hr", "strong", "b", "em", "i", "s", "del", "code", "pre", "blockquote",
  "ul", "ol", "li", "table", "thead", "tbody", "tr", "th", "td", "a", "img",
];

// Word and Outlook ----------------------------------------------------------------------------------------------------

/** The nesting level of a Word list paragraph (`mso-list: l0 level2 lfo1`), or 0 for any other paragraph. */
function listLevel(p: Element): number {
  const m = /mso-list:\s*(?!ignore)[^;]*?level(\d+)/i.exec(p.getAttribute("style") ?? "");
  return m ? Number(m[1]) : 0;
}

/** Word writes list items as indented paragraphs with the bullet or number as text. Turn each run of them into
 *  nested `ul` and `ol` lists, by the level in `mso-list`. */
function liftLists(root: Element) {
  const doc = root.ownerDocument;
  let stack: { level: number; ordered: boolean; list: Element; li: Element }[] = [];
  let top: Element | null = null;
  for (const p of [...root.querySelectorAll("p")]) {
    const level = listLevel(p);
    if (!level) continue;
    if (!top || p.previousElementSibling !== top) stack = [];
    const marker = [...p.querySelectorAll("span")].find((s) => /mso-list:\s*ignore/i.test(s.getAttribute("style") ?? ""));
    const ordered = /^\(?(\d+|[a-z]|[ivxlcdm]+)[.)]$/i.test(marker?.textContent?.trim() ?? "");
    marker?.remove();
    while (stack.length && stack[stack.length - 1].level > level) stack.pop();
    if (stack.length && stack[stack.length - 1].level === level && stack[stack.length - 1].ordered !== ordered) stack.pop();
    let cur = stack[stack.length - 1];
    if (!cur || cur.level < level) {
      const list = doc.createElement(ordered ? "ol" : "ul");
      if (cur) cur.li.append(list); else { p.before(list); top = list; }
      cur = { level, ordered, list, li: list };
      stack.push(cur);
    }
    const li = doc.createElement("li");
    li.append(...p.childNodes);
    cur.list.append(li);
    cur.li = li;
    p.remove();
  }
}

/** Drop what Word and Outlook add that is not content, then lift their lists. */
function normaliseOffice(root: Element) {
  root.querySelectorAll("style, meta, xml, link, title, script").forEach((e) => e.remove());
  [...root.querySelectorAll("*")].filter((e) => e.tagName.includes(":")).forEach((e) => e.remove());
  liftLists(root);
}

// Sanitised tree ------------------------------------------------------------------------------------------------------

/** What turndown needs that clipboard HTML often lacks: a header row (Excel ranges have none, and the table plugin
 *  skips such tables), and `code` inside `pre` (GitHub and others omit it). */
function shape(root: Element) {
  for (const table of root.querySelectorAll("table")) {
    const row = table.rows[0];
    if (!row || row.parentElement?.tagName === "THEAD") continue;
    for (const td of [...row.cells].filter((c) => c.tagName === "TD")) {
      const th = root.ownerDocument.createElement("th");
      th.append(...td.childNodes);
      td.replaceWith(th);
    }
  }
  for (const pre of root.querySelectorAll("pre")) {
    if (pre.firstElementChild?.tagName === "CODE") continue;
    const code = root.ownerDocument.createElement("code");
    code.append(...pre.childNodes);
    pre.append(code);
  }
}

/** Replace each picture that carries its bytes (a `src` matching `pictures`) with a token, and list them. */
function takeImages(root: Element, pictures: RegExp): PastedImage[] {
  const images: PastedImage[] = [];
  for (const img of root.querySelectorAll("img")) {
    const src = img.getAttribute("src") ?? "";
    if (!pictures.test(src)) continue;
    const token = `HIVEMINDIMAGE${images.length}X`;
    images.push({ token, src, alt: (img.getAttribute("alt") ?? "").trim() });
    img.replaceWith(root.ownerDocument.createTextNode(token));
  }
  return images;
}

/** Clipboard HTML as Markdown, and the pictures in it that came as data URLs (their tokens stand in the Markdown).
 *  `pictures` says which `src` values are such pictures; an importer passes its own (DOCOS-1F). */
export async function htmlToMarkdown(html: string, opts: { pictures?: RegExp } = {}): Promise<{ markdown: string; images: PastedImage[] }> {
  const { purify, Turndown, gfm } = await loadLibs();
  const doc = new DOMParser().parseFromString(html, "text/html");
  normaliseOffice(doc.body);
  const clean = purify.sanitize(doc.body.innerHTML, { ALLOWED_TAGS: TAGS, ALLOWED_ATTR: ["href", "src", "alt", "start"], RETURN_DOM: true }) as HTMLElement;
  shape(clean);
  const images = takeImages(clean, opts.pictures ?? /^data:/i);
  const service = new Turndown({ headingStyle: "atx", bulletListMarker: "-", codeBlockStyle: "fenced", emDelimiter: "_", strongDelimiter: "**", hr: "---" });
  service.use([gfm.tables, gfm.strikethrough]);
  // One space after the marker, where turndown writes three.
  service.addRule("listItem", {
    filter: "li",
    replacement: (content, node) => {
      const parent = node.parentNode as HTMLElement;
      const start = parseInt(parent.getAttribute("start") ?? "", 10);
      const prefix = parent.nodeName === "OL" ? `${(start >= 0 ? start : 1) + Array.prototype.indexOf.call(parent.children, node)}. ` : "- ";
      const body = content.replace(/^\n+/, "").replace(/\n+$/, "\n").replace(/\n/g, `\n${" ".repeat(prefix.length)}`);
      return prefix + body + (node.nextSibling && !/\n$/.test(body) ? "\n" : "");
    },
  });
  // GFM strikethrough is two tildes; the plugin writes one.
  service.addRule("strikethrough", { filter: ["del", "s"], replacement: (content) => `~~${content}~~` });
  // A table cell is one line, and a pipe in it is text.
  service.addRule("cellText", {
    filter: ["th", "td"],
    replacement: (content, node) => {
      const first = Array.prototype.indexOf.call(node.parentNode!.childNodes, node) === 0;
      return `${first ? "| " : " "}${content.trim().replace(/\n+/g, " ").replace(/\|/g, "\\|")} |`;
    },
  });
  return { markdown: service.turndown(clean).trim(), images };
}

// In the editor -------------------------------------------------------------------------------------------------------

/** The Markdown with each attachable picture's token removed (its marker goes there) and the other pictures' tokens
 *  replaced by their alt text. `spots` are the offsets in the result, and the pictures to attach there. */
function markersFor(markdown: string, images: PastedImage[], attachable: boolean[]): { text: string; spots: { at: number; i: number }[] } {
  let text = "";
  let last = 0;
  const spots: { at: number; i: number }[] = [];
  for (const m of markdown.matchAll(TOKEN)) {
    text += markdown.slice(last, m.index);
    last = m.index + m[0].length;
    const i = Number(/\d+/.exec(m[0])![0]);
    if (attachable[i]) spots.push({ at: text.length, i }); else text += images[i].alt;
  }
  return { text: text + markdown.slice(last), spots };
}

/** The picture's type and base64 when `src` is a data URL Hivemind attaches, else null. */
function decodable(src: string): { ext: string; base64: string } | null {
  const comma = src.indexOf(",");
  const [mime, encoding] = src.slice(5, comma).split(";");
  const ext = pictureExt(mime);
  return comma < 0 || encoding !== "base64" || !ext ? null : { ext, base64: src.slice(comma + 1) };
}

let counter = 0;
/** Editors where Ctrl+Shift+V was just pressed: the paste that follows is plain text. */
const plainNext = new WeakSet<EditorView>();

/** Ctrl+Shift+V pastes plain text. The key is not taken, so the browser still pastes; the flag tells the paste event. */
export const plainPasteKey = keymap.of([{
  key: "Mod-Shift-v",
  run: (view) => {
    plainNext.add(view);
    setTimeout(() => plainNext.delete(view), 1000);
    return false;
  },
}]);

/** Convert pasted HTML to Markdown and insert it in place of every selection range. Returns whether it took the paste;
 *  when it did not (plain paste, no HTML, a code editor's copy, a read-only page), the editor pastes the text as usual.
 *  Only the conversion is awaited: pictures become attachment markers, saved like pasted picture files. */
export function pasteHtml(view: EditorView, ctx: RichContext, e: ClipboardEvent): boolean {
  const data = e.clipboardData;
  const plain = plainNext.delete(view);
  const html = data?.getData("text/html");
  // VS Code puts styled HTML on the clipboard with its text; the text is what the user copied.
  if (plain || !data || !html || data.types.includes("vscode-editor-data") || view.state.readOnly) return false;
  e.preventDefault();
  const text = data.getData("text/plain");
  const id = ++counter;
  view.dispatch({ effects: beginPaste.of({ id, ranges: view.state.selection.ranges.map((r) => ({ from: r.from, to: r.to })) }) });
  void (async () => {
    let markdown = text;
    let images: PastedImage[] = [];
    try {
      const done = await htmlToMarkdown(html);
      if (done.markdown) ({ markdown, images } = done);
    } catch {
      // The text on the clipboard stands.
    }
    const at = view.state.field(pendingPastes, false)?.find((p) => p.id === id);
    if (!at || isClosed(view)) return;
    const decoded = images.map((img) => (ctx.attach ? decodable(img.src) : null));
    const { text: insert, spots } = markersFor(markdown.replace(/\r\n?/g, "\n"), images, decoded.map(Boolean));
    if (!insert) { view.dispatch({ effects: endPaste.of(id) }); return; }
    const changes = view.state.changes(at.ranges.map((r) => ({ from: r.from, to: r.to, insert })));
    const tr = view.state.update({
      changes,
      selection: EditorSelection.create(at.ranges.map((r) => EditorSelection.cursor(changes.mapPos(r.to, 1)))),
      effects: endPaste.of(id), scrollIntoView: true, userEvent: "input.paste",
    });
    view.dispatch(tr);
    // Each picture is saved once, however many ranges got it.
    const saves: Promise<string>[] = [];
    const now = Date.now();
    const save = (i: number) => (saves[i] ??= ctx.attach!(Uint8Array.from(atob(decoded[i]!.base64), (c) => c.charCodeAt(0)), pastedName(new Date(now + i * 1000), decoded[i]!.ext)));
    for (const r of at.ranges) {
      const start = changes.mapPos(r.from, -1);
      for (const { at: offset, i } of spots) void attachAt(view, ctx, start + offset, [pastedName(new Date(now + i * 1000), decoded[i]!.ext)], () => save(i));
    }
  })();
  return true;
}
