// @vitest-environment jsdom
// NS-9A: HTML pasted into a Markdown page becomes Markdown. The fixtures are clipboard HTML from a browser, Word and
// Excel, and a snippet with script; the editor tests paste into a real CodeMirror view.
import { history, undo } from "@codemirror/commands";
import { ensureSyntaxTree } from "@codemirror/language";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { playMacro, type Target } from "../../power/macros";
import { editorExtensions, type CodeEditorProps } from "../CodeEditor";
import { type RichContext } from "./context";
import { richEditing, richLanguage, richPreview } from "./index";
import { htmlToMarkdown } from "./pasteHtml";

Range.prototype.getClientRects = function () { return [] as unknown as DOMRectList; };
Range.prototype.getBoundingClientRect = function () { return new DOMRect(); };

// Line endings are normalised, since a Windows checkout may turn the fixtures' LF into CRLF.
const raw = (glob: Record<string, string>) => Object.fromEntries(Object.entries(glob).map(([k, v]) => [k.replace(/^.*\/(.*)\.\w+$/, "$1"), v.replace(/\r\n/g, "\n")]));
const html = raw(import.meta.glob("./fixtures/paste/*.html", { query: "?raw", import: "default", eager: true }) as Record<string, string>);
const expected = raw(import.meta.glob("./fixtures/paste/*.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>);

describe("htmlToMarkdown", () => {
  it.each(["article", "word-list", "excel", "script"])("the %s fixture gives its expected Markdown", async (name) => {
    expect((await htmlToMarkdown(html[name])).markdown + "\n").toBe(expected[name]);
  });

  it("turns Word list paragraphs into nested bulleted and numbered lists", async () => {
    const { markdown } = await htmlToMarkdown(html["word-list"]);
    expect(markdown).toContain("- Fruit\n  - Apples\n- Bread");
    expect(markdown).toContain("1. Mix\n   1. Dry first\n2. Bake");
    expect(markdown).not.toMatch(/Symbol|mso-|·/);
  });

  it("makes the first row of an Excel range the header", async () => {
    const { markdown } = await htmlToMarkdown("<table><tr><td>a</td><td>b</td></tr><tr><td>1</td><td>2</td></tr></table>");
    expect(markdown).toBe("| a | b |\n| --- | --- |\n| 1 | 2 |");
  });

  it("strips scripts, handlers, styles, and script links", async () => {
    const { markdown } = await htmlToMarkdown(html["script"]);
    expect(markdown).not.toMatch(/alert|onclick|onerror|javascript|display/i);
    expect(markdown).toContain("[good link](https://example.com/ok)");
  });

  it("lists pictures that carry their bytes and keeps remote ones as links", async () => {
    const { markdown, images } = await htmlToMarkdown(html["article"]);
    expect(images).toEqual([{ token: "HIVEMINDIMAGE0X", src: "data:image/png;base64,iVBORw0KGgo=", alt: "Local picture" }]);
    expect(markdown).toContain("![Remote](https://example.com/a.png) and HIVEMINDIMAGE0X");
  });

  it("writes a code block from a pre without code", async () => {
    const { markdown } = await htmlToMarkdown("<pre>a\n  b</pre>");
    expect(markdown).toBe("```\na\n  b\n```");
  });
});

// In an editor --------------------------------------------------------------------------------------------------------

function ctx(over: Partial<RichContext> = {}): RichContext {
  return { pictureUrl: () => null, readEmbed: async () => null, renderEmbed: () => () => {}, openPage: vi.fn(), openHref: vi.fn(), fail: vi.fn(), ...over };
}

let views: EditorView[] = [];
afterEach(() => { views.forEach((v) => v.destroy()); views = []; document.body.innerHTML = ""; });

function editor(doc: string, rich: RichContext, cursor = doc.length) {
  const view = new EditorView({ parent: document.body, state: EditorState.create({ doc, selection: { anchor: cursor }, extensions: [history(), richLanguage(), ...richEditing(rich), richPreview] }) });
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  views.push(view);
  return view;
}

/** A paste event carrying `data` (MIME type to text) and `files`. */
function pasteEvent(data: Record<string, string>, files: File[] = []) {
  const e = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(e, "clipboardData", { value: { getData: (t: string) => data[t] ?? "", types: [...Object.keys(data), ...(files.length ? ["Files"] : [])], files } });
  return e;
}
const paste = (view: EditorView, data: Record<string, string>, files: File[] = []) => {
  const e = pasteEvent(data, files);
  view.contentDOM.dispatchEvent(e);
  return e;
};
const ctrlShiftV = (view: EditorView) => view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "V", keyCode: 86, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
const flush = () => new Promise((r) => setTimeout(r, 0));
const PICTURE = "data:image/png;base64,iVBORw0KGgo=";

describe("pasting HTML into a Markdown page", () => {
  it("inserts the Markdown in one step in place of the selection, and Undo takes it back", async () => {
    const view = editor("Intro OLD end", ctx(), 6);
    view.dispatch({ selection: { anchor: 6, head: 9 } });
    const e = paste(view, { "text/html": "<p>Hello <b>there</b></p>", "text/plain": "Hello there" });
    expect(e.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe("Intro Hello **there** end"));
    expect(view.state.selection.main.head).toBe("Intro Hello **there**".length);
    undo(view);
    expect(view.state.doc.toString()).toBe("Intro OLD end");
  });

  it("puts the Markdown where the selection went when the page changed meanwhile", async () => {
    const view = editor("ab", ctx());
    paste(view, { "text/html": "<p>Hello</p>" });
    view.dispatch({ changes: { from: 0, insert: "XX" } });
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe("XXabHello"));
  });

  it("falls back to the plain text when the HTML has no content", async () => {
    const view = editor("", ctx());
    paste(view, { "text/html": "<script>x</script>", "text/plain": "just text" });
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe("just text"));
  });

  it("attaches pictures that carry their bytes and links them where they were", async () => {
    const attach = vi.fn(async (_bytes: Uint8Array, name: string) => `![[${name}]]`);
    const view = editor("", ctx({ attach }));
    paste(view, { "text/html": `<p>See <img src="${PICTURE}" alt="Chart"> and <img src="https://example.com/r.png" alt="Remote"></p>` });
    await vi.waitFor(() => expect(view.state.doc.toString()).toMatch(/^See !\[\[Pasted image \d{14}\.png\]\] and !\[Remote\]\(https:\/\/example\.com\/r\.png\)$/));
    expect(attach).toHaveBeenCalledTimes(1);
    expect(attach.mock.calls[0][0]).toEqual(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  });

  it("leaves the alt text when the page takes no attachments or the attachment fails", async () => {
    const loose = editor("", ctx());
    paste(loose, { "text/html": `<p>See <img src="${PICTURE}" alt="Chart"></p>` });
    await vi.waitFor(() => expect(loose.state.doc.toString()).toBe("See Chart"));

    const fail = vi.fn();
    const broken = editor("", ctx({ attach: async () => { throw new Error("disk full"); }, fail }));
    paste(broken, { "text/html": `<p>See <img src="${PICTURE}" alt="Chart"></p>` });
    await vi.waitFor(() => expect(broken.state.doc.toString()).toBe("See Chart"));
    expect(fail).toHaveBeenCalledWith("Chart was not attached: disk full");
  });

  it("leaves pictures on the clipboard to the picture paste", async () => {
    const attach = vi.fn(async (_bytes: Uint8Array, name: string) => `![[${name}]]`);
    const view = editor("", ctx({ attach }));
    const e = paste(view, { "text/html": "<p>ignored</p>" }, [{ type: "image/png", arrayBuffer: async () => new Uint8Array([1]).buffer } as File]);
    expect(e.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(view.state.doc.toString()).toMatch(/^!\[\[Pasted image \d{14}\.png\]\]$/));
  });

  it("pastes the text of a copy from a code editor, and of text with no HTML", async () => {
    const view = editor("", ctx());
    paste(view, { "text/html": "<div><b>code</b></div>", "text/plain": "code", "vscode-editor-data": "{}" });
    paste(view, { "text/plain": " plain" });
    await flush();
    expect(view.state.doc.toString()).toBe("code plain");
  });

  it("pastes plain text after Ctrl+Shift+V and converts again after that", async () => {
    const view = editor("", ctx());
    ctrlShiftV(view);
    paste(view, { "text/html": "<p>Hello <b>there</b></p>", "text/plain": "Hello there" });
    await flush();
    expect(view.state.doc.toString()).toBe("Hello there");
    paste(view, { "text/html": "<p><b>Again</b></p>", "text/plain": "Again" });
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe("Hello there**Again**"));
  });

  it("leaves a read-only page alone", async () => {
    const ro = new EditorView({ parent: document.body, state: EditorState.create({ extensions: [...richEditing(ctx()), EditorState.readOnly.of(true)] }) });
    views.push(ro);
    paste(ro, { "text/html": "<p>x</p>", "text/plain": "x" });
    await flush();
    expect(ro.state.doc.toString()).toBe("");
  });

  it("is swallowed while a macro replays, as before", async () => {
    const p: CodeEditorProps = {
      doc: "start", docVersion: 0, language: "markdown", live: false, readOnly: false, lineNumbers: false,
      onChange: () => {}, onSave: () => {}, titles: () => [], onOpenLink: () => {},
      rich: ctx(), power: { id: "tab-1", fileName: "a.md", on: true },
    };
    const sw = { preview: new Compartment(), readOnly: new Compartment(), gutter: new Compartment(), rich: new Compartment() };
    const view = new EditorView({ parent: document.body, state: EditorState.create({ doc: p.doc, extensions: editorExtensions(p, { current: p }, sw) }) });
    views.push(view);
    const run = playMacro(view as unknown as Target, [{ t: "text", s: "y" }], 5);
    const e = paste(view, { "text/html": "<p>Pasted</p>", "text/plain": "Pasted" });
    expect(e.defaultPrevented).toBe(true);
    await run;
    await flush();
    expect(view.state.doc.toString()).not.toContain("Pasted");
  });
});
