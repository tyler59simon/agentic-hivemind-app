// HTML pasted into a Markdown page becomes Markdown (NS-9A): Word's list markup is turned into real lists, DOMPurify
// removes everything but a small set of tags, and turndown writes the Markdown. The libraries load on first paste, so
// they stay out of the main bundle. Pictures that came as data URLs are attached and linked, like pasted pictures.
import { StateEffect, StateField } from "@codemirror/state";
import { keymap, type EditorView } from "@codemirror/view";
import { pictureExt } from "./attach";
import type { RichContext } from "./context";
import { pastedName } from "./parse";

type Libs = { purify: typeof import("dompurify").default; Turndown: typeof import("turndown"); gfm: typeof import("turndown-plugin-gfm") };
let loading: Promise<Libs> | null = null;

function loadLibs(): Promise<Libs> {
  loading ??= Promise.all([import("dompurify"), import("turndown"), import("turndown-plugin-gfm")])
    .then(([p, t, g]) => ({ purify: p.default, Turndown: t.default, gfm: g }));
  return loading;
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

/** Replace each picture that carries its bytes with a token, and list them. */
function takeImages(root: Element): PastedImage[] {
  const images: PastedImage[] = [];
  for (const img of root.querySelectorAll("img")) {
    const src = img.getAttribute("src") ?? "";
    if (!/^data:/i.test(src)) continue;
    const token = `HIVEMINDIMAGE${images.length}X`;
    images.push({ token, src, alt: (img.getAttribute("alt") ?? "").trim() });
    img.replaceWith(root.ownerDocument.createTextNode(token));
  }
  return images;
}

/** Clipboard HTML as Markdown, and the pictures in it that came as data URLs (their tokens stand in the Markdown). */
export async function htmlToMarkdown(html: string): Promise<{ markdown: string; images: PastedImage[] }> {
  const { purify, Turndown, gfm } = await loadLibs();
  const doc = new DOMParser().parseFromString(html, "text/html");
  normaliseOffice(doc.body);
  const clean = purify.sanitize(doc.body.innerHTML, { ALLOWED_TAGS: TAGS, ALLOWED_ATTR: ["href", "src", "alt"], RETURN_DOM: true }) as HTMLElement;
  shape(clean);
  const images = takeImages(clean);
  const service = new Turndown({ headingStyle: "atx", bulletListMarker: "-", codeBlockStyle: "fenced", emDelimiter: "_", strongDelimiter: "**", hr: "---" });
  service.use([gfm.tables, gfm.strikethrough]);
  // One space after the marker, where turndown writes three.
  service.addRule("listItem", {
    filter: "li",
    replacement: (content, node) => {
      const parent = node.parentNode as HTMLElement;
      const prefix = parent.nodeName === "OL" ? `${Array.prototype.indexOf.call(parent.children, node) + 1}. ` : "- ";
      const body = content.replace(/^\n+/, "").replace(/\n+$/, "\n").replace(/\n/g, `\n${" ".repeat(prefix.length)}`);
      return prefix + body + (node.nextSibling && !/\n$/.test(body) ? "\n" : "");
    },
  });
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

/** Attach each picture and put its link (or, when it cannot be attached, its alt text) where its token is. */
async function placeImages(markdown: string, images: PastedImage[], ctx: RichContext): Promise<string> {
  const placed = new Map<string, string>();
  const now = Date.now();
  for (const [i, img] of images.entries()) {
    placed.set(img.token, img.alt);
    const comma = img.src.indexOf(",");
    const [mime, base64] = img.src.slice(5, comma).split(";");
    const ext = pictureExt(mime);
    if (!ctx.attach || comma < 0 || base64 !== "base64" || !ext) continue;
    try {
      const bytes = Uint8Array.from(atob(img.src.slice(comma + 1)), (c) => c.charCodeAt(0));
      placed.set(img.token, await ctx.attach(bytes, pastedName(new Date(now + i * 1000), ext)));
    } catch (e) {
      ctx.fail(`${img.alt || "A pasted picture"} was not attached: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return markdown.replace(TOKEN, (t) => placed.get(t) ?? "");
}

// The range a paste replaces is kept while the conversion runs, and follows any edit made meanwhile.
interface Pending { id: number; from: number; to: number }
const begin = StateEffect.define<Pending>();
const end = StateEffect.define<number>();
export const pendingPastes = StateField.define<Pending[]>({
  create: () => [],
  update(pending, tr) {
    let next = tr.docChanged ? pending.map((p) => { const from = tr.changes.mapPos(p.from, 1); return { ...p, from, to: Math.max(from, tr.changes.mapPos(p.to, 1)) }; }) : pending;
    for (const e of tr.effects) {
      if (e.is(begin)) next = [...next, e.value];
      else if (e.is(end)) next = next.filter((p) => p.id !== e.value);
    }
    return next;
  },
});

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

/** Convert pasted HTML to Markdown and insert it in place of the selection. Returns whether it took the paste; when it
 *  did not (plain paste, no HTML, a code editor's copy, a read-only page), the editor pastes the text as usual. */
export function pasteHtml(view: EditorView, ctx: RichContext, e: ClipboardEvent): boolean {
  const data = e.clipboardData;
  const plain = plainNext.delete(view);
  const html = data?.getData("text/html");
  // VS Code puts styled HTML on the clipboard with its text; the text is what the user copied.
  if (plain || !data || !html || data.types.includes("vscode-editor-data") || view.state.readOnly) return false;
  e.preventDefault();
  const text = data.getData("text/plain");
  const { from, to } = view.state.selection.main;
  const id = ++counter;
  view.dispatch({ effects: begin.of({ id, from, to }) });
  void (async () => {
    let insert = text;
    try {
      const { markdown, images } = await htmlToMarkdown(html);
      if (markdown) insert = await placeImages(markdown, images, ctx);
    } catch {
      // The text on the clipboard stands.
    }
    if (!view.dom.isConnected) return;
    const at = view.state.field(pendingPastes).find((p) => p.id === id);
    if (!at) return;
    view.dispatch({
      changes: insert ? { from: at.from, to: at.to, insert } : undefined,
      selection: insert ? { anchor: at.from + insert.length } : undefined,
      effects: end.of(id), scrollIntoView: true, userEvent: "input.paste",
    });
  })();
  return true;
}
