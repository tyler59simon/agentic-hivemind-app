import { CompletionContext } from "@codemirror/autocomplete";
import { language } from "@codemirror/language";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { tags } from "@lezer/highlight";
import { setSpellcheck } from "../../lib/spellcheck";
import { editorExtensions, editorHighlight, fragmentSource, followSpec, isOwnEdit, replaceSpec, type CodeEditorProps } from "./CodeEditor";

const props = (over: Partial<CodeEditorProps> = {}): CodeEditorProps => ({
  doc: "# Title", docVersion: 0, language: "markdown", live: false, readOnly: false, lineNumbers: false,
  onChange: () => {}, onSave: () => {}, titles: () => [], onOpenLink: () => {}, ...over,
});
const stateOf = (p: CodeEditorProps) => {
  const sw = { preview: new Compartment(), readOnly: new Compartment(), gutter: new Compartment(), rich: new Compartment() };
  return EditorState.create({ doc: p.doc, extensions: editorExtensions(p, { current: p }, sw) });
};
const wraps = (s: EditorState) => s.facet(EditorView.contentAttributes).some((a) => typeof a === "object" && String(a.class ?? "").includes("cm-lineWrapping"));

// The spellcheck and autocorrect attributes the editor puts on its content element (DESK-8).
const attr = (s: EditorState, name: string) => s.facet(EditorView.contentAttributes).flatMap((a) => (typeof a === "object" && name in a ? [a[name]] : []));

describe("spell checking (DESK-8)", () => {
  afterEach(() => setSpellcheck(true));

  it("is on for Markdown, with the keyboard's own corrections off", () => {
    const s = stateOf(props());
    expect(attr(s, "spellcheck")).toEqual(["true"]);
    expect(attr(s, "autocorrect")).toEqual(["off"]);
    expect(attr(s, "autocapitalize")).toEqual(["off"]);
  });

  it("is off for a text file", () => {
    expect(attr(stateOf(props({ language: "text" })), "spellcheck")).toEqual(["false"]);
  });

  it("is off for Markdown when the setting is off", () => {
    setSpellcheck(false);
    const s = stateOf(props());
    expect(attr(s, "spellcheck")).toEqual(["false"]);
    expect(attr(s, "autocorrect")).toEqual([]);
  });
});

describe("editor configuration", () => {
  it("a note gets the Markdown editor it always had: wrapped, editable, Markdown language", () => {
    const s = stateOf(props());
    expect(s.facet(language)?.name).toBe("markdown");
    expect(s.readOnly).toBe(false);
    expect(wraps(s)).toBe(true);
  });

  it("a text file gets no Markdown and no wrapping, and can be read-only", () => {
    const s = stateOf(props({ language: "text", lineNumbers: true, readOnly: true }));
    expect(s.facet(language)).toBeNull();
    expect(wraps(s)).toBe(false);
    expect(s.readOnly).toBe(true);
  });
});

describe("two panes of one page", () => {
  it("the second pane takes the first pane's edits without reporting them back or moving its own cursor", () => {
    let paneB = EditorState.create({ doc: "alpha\nbeta\ngamma\n", selection: { anchor: 14 } });
    // Pane A typed " one" after "alpha" (the store now holds its text).
    const spec = followSpec(paneB.doc.toString(), "alpha one\nbeta\ngamma\n")!;
    expect(spec.changes).toEqual({ from: 5, to: 5, insert: " one" });
    const tr = paneB.update(spec);
    expect(isOwnEdit(tr)).toBe(false);
    paneB = tr.state;
    expect(paneB.doc.toString()).toBe("alpha one\nbeta\ngamma\n");
    expect(paneB.selection.main.head).toBe(18);
    // Pane B's own typing is reported, so it reaches the store with pane A's edit included.
    const typed = paneB.update({ changes: { from: 18, insert: "!" } });
    expect(isOwnEdit(typed)).toBe(true);
    expect(typed.state.doc.toString()).toBe("alpha one\nbeta\ngam!ma\n");
    expect(followSpec("same", "same")).toBeNull();
  });
});

describe("an outside rewrite of the page", () => {
  const apply = (doc: string, next: string, anchor: number, head = anchor) => {
    const spec = replaceSpec(doc, next)!;
    const tr = EditorState.create({ doc, selection: { anchor, head } }).update(spec);
    expect(tr.state.doc.toString()).toBe(next);
    expect(isOwnEdit(tr)).toBe(true);
    return tr.state.selection.main;
  };

  it("keeps the caret after a link that grew or shrank", () => {
    const doc = "see [[B]] then type";
    const grown = apply(doc, "see [[Bigger name]] then type", doc.indexOf(" then") + 3);
    expect(grown.head).toBe("see [[Bigger name]]".length + 3);
    const small = "see [[Bigger name]] then type";
    const shrunk = apply(small, doc, small.indexOf(" then") + 3);
    expect(shrunk.head).toBe(doc.indexOf(" then") + 3);
  });

  it("leaves the caret alone when only a later link changes", () => {
    const doc = "type here, see [[B]]";
    expect(apply(doc, "type here, see [[Bigger name]]", 4).head).toBe(4);
  });

  it("keeps the caret on the same text between links that both changed", () => {
    const doc = "[[A]] mid dle [[B]]";
    const next = "[[Alpha beta]] mid dle [[Bigger name]]";
    const head = apply(doc, next, doc.indexOf("dle")).head;
    expect(next.slice(head)).toBe("dle [[Bigger name]]");
  });

  it("keeps a selection on the same text between links", () => {
    const doc = "[[A]] keep this [[B]]";
    const next = "[[Alpha beta]] keep this [[Bigger name]]";
    const sel = apply(doc, next, doc.indexOf("keep"), doc.indexOf(" [[B"));
    expect(next.slice(sel.from, sel.to)).toBe("keep this");
  });

  it("is null when the text is the same", () => {
    expect(replaceSpec("same", "same")).toBeNull();
  });

  it("takes CRLF and CR text as the editor's own line breaks: no blank lines added, nothing to do when unchanged", () => {
    const doc = "one\ntwo [[B]]\nthree\n";
    const state = EditorState.create({ doc, selection: { anchor: doc.indexOf("three") } });
    for (const eol of ["\r\n", "\r"]) {
      const next = ["one", "two [[Bigger name]]", "three", ""].join(eol);
      const tr = state.update(replaceSpec(doc, next)!);
      expect(tr.state.doc.toString()).toBe("one\ntwo [[Bigger name]]\nthree\n");
      expect(tr.state.doc.lines).toBe(4);
      expect(tr.state.doc.sliceString(tr.state.selection.main.head)).toBe("three\n");
      expect(replaceSpec(doc, doc.replace(/\n/g, eol))).toBeNull();
    }
  });

  const rewrite = (doc: string, next: string, anchor: number) => {
    const spec = replaceSpec(doc, next)!;
    const tr = EditorState.create({ doc, selection: { anchor } }).update(spec);
    expect(tr.state.doc.toString()).toBe(next);
    return { changes: spec.changes as { from: number; to: number; insert: string }[], head: tr.state.selection.main.head, text: next };
  };
  const checklist = (name: string) => Array.from({ length: 20 }, (_, i) => `- [ ] item ${i + 1} [[${name}]]`).join("\n");

  it("keeps the caret in prose when a link in each of 20 items is renamed, to a name of the same length or a longer one", () => {
    const doc = checklist("Weekly sync notes");
    const caret = doc.indexOf("item 11 [[") + "item 1".length;
    for (const name of ["Hiring pipeline q", "Hiring pipeline qqqq"]) {
      const { changes, head, text } = rewrite(doc, checklist(name), caret);
      expect(text.slice(head - "item 1".length, head + "1 [[".length)).toBe("item 11 [[");
      expect(Math.max(...changes.map((c) => c.to - c.from + c.insert.length))).toBeLessThan(30); // none spans the prose between links
    }
  });

  it("does not turn a large page into one change: a changed header and footer stay small, the caret in the middle stays put", () => {
    const rows = Array.from({ length: 20000 }, () => "| row | some text in the row | 1 |").join("\n");
    const doc = `# Report v1\n${rows}\nupdated 2026-01-01\n`;
    const next = `# Report v2 final\n${rows}\nupdated 2026-12-31\n`;
    expect(doc.length).toBeGreaterThan(600_000);
    const caret = doc.length >> 1;
    const started = Date.now();
    const { changes, head, text } = rewrite(doc, next, caret);
    expect(Date.now() - started).toBeLessThan(2000); // generous: the first version of this took seconds
    expect(changes.length).toBeLessThan(20);
    expect(changes.reduce((n, c) => n + (c.to - c.from) + c.insert.length, 0)).toBeLessThan(200);
    expect(text.slice(head, head + 20)).toBe(doc.slice(caret, caret + 20));
  });

  it("replaces a piece too large to compare by characters with one trimmed change, not the whole page", () => {
    const big = "x".repeat(30_000);
    const doc = `head\n${big}[[B]]${big}\ntail\n`;
    const next = `head\n${big}[[Bigger name]]${big}\ntail\n`;
    const { changes, head } = rewrite(doc, next, doc.length - 2);
    expect(changes).toEqual([{ from: 5 + 30_000 + 3, to: 5 + 30_000 + 3, insert: "igger name" }]);
    expect(head).toBe(next.length - 2);
  });
});

describe("highlighting", () => {
  it("colors code inside a page's fences, not only Markdown (NS-3A UI pass)", () => {
    for (const tag of [tags.keyword, tags.string, tags.number, tags.comment, tags.typeName, tags.function(tags.variableName)]) {
      expect(editorHighlight.style([tag])).toBeTruthy();
    }
  });
});

describe("[[Page#...]] completion (Codex review of bea5911)", () => {
  const page = { title: "P", path: "P.md", text: "# Good\n\n## A | B\n\n## [x]\n\n## C#\n\n## ^up\n\nText ^blk\n" };
  const at = (doc: string) => new CompletionContext(EditorState.create({ doc }), doc.length, true);

  it("offers only headings it can write inside a link", async () => {
    const r = await fragmentSource(async () => page)(at("[[P#"));
    expect(r!.options.map((o) => o.label)).toEqual(["Good"]);
  });

  it("stops treating a heading result as valid once a ^ is typed", async () => {
    const heads = await fragmentSource(async () => page)(at("[[P#"));
    expect((heads!.validFor as RegExp).test("Go")).toBe(true);
    expect((heads!.validFor as RegExp).test("^")).toBe(false);
    const blocks = await fragmentSource(async () => page)(at("[[P#^"));
    expect(blocks!.options.map((o) => o.label)).toEqual(["blk"]);
    expect((blocks!.validFor as RegExp).test("bl")).toBe(true);
  });
});
