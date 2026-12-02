// @vitest-environment jsdom
// MD-1 stage B: blocks inside list items and quotes draw in Live, keep their container marks, and show their source
// under the cursor.
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { describe, expect, it, vi } from "vitest";
import { richBlocks } from "./blocks";
import { richContext, richRefresh, type RichContext } from "./context";
import { richLanguage } from "./index";

function ctx(): RichContext {
  return {
    pictureUrl: vi.fn((src: string) => `http://hmfile.localhost/g/${src}`),
    readEmbed: vi.fn(async () => null), renderEmbed: vi.fn(() => () => {}), openPage: vi.fn(), openHref: vi.fn(), fail: vi.fn(),
  };
}

function stateOf(doc: string, cursor = doc.length) {
  const state = EditorState.create({ doc, selection: { anchor: cursor }, extensions: [richLanguage(), richContext.of(ctx()), richBlocks] });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return state.update({ effects: richRefresh.of(null) }).state;
}

/** The block decorations, as `Inner@from-to` for a nested widget, `Widget@from-to`, `line:class@from` or `hide@from-to`. */
function shown(state: EditorState): string[] {
  const out: string[] = [];
  state.field(richBlocks).deco.between(0, state.doc.length, (from, to, d) => {
    const w = d.spec.widget;
    if (w) out.push(`${w.inner ? `${w.constructor.name}(${w.inner.constructor.name})` : w.constructor.name}@${from}-${to}`);
    else if (d.spec.class) out.push(`line:${d.spec.class}@${from}`);
    else out.push(`hide@${from}-${to}`);
  });
  return out;
}

const widgets = (state: EditorState) => shown(state).filter((s) => !s.startsWith("line:") && !s.startsWith("hide"));
const TABLE = "| a | b |\n|---|---|\n| 1 | 2 |";
const quoted = (text: string) => text.split("\n").map((l) => `> ${l}`).join("\n");
const itemed = (text: string) => text.split("\n").map((l, i) => (i === 0 ? `- ${l}` : `  ${l}`)).join("\n");

const KINDS: [string, string, string][] = [
  ["a table", TABLE, "TableWidget"],
  ["a math block", "$$\nx^2\n$$", "MathWidget"],
  ["a Mermaid fence", "```mermaid\nflowchart LR\n  A --> B\n```", "MermaidWidget"],
  ["a page embed", "![[Plan]]", "EmbedWidget"],
  ["a picture", "![cat|200](cat.png)", "PictureWidget"],
];

describe("blocks inside a list item or quote", () => {
  for (const [label, block, widget] of KINDS) {
    it(`draws ${label} in a list item and in a quote, and shows its source under the cursor`, () => {
      for (const wrap of [itemed, quoted]) {
        const doc = `Intro\n\n${wrap(block)}\n\nEnd`;
        const from = 7, to = 7 + wrap(block).length;
        expect(widgets(stateOf(doc))).toEqual([`NestedWidget(${widget})@${from}-${to}`]);
        expect(widgets(stateOf(doc, from + 4))).toEqual([]);
        expect(widgets(stateOf(doc, to))).toEqual([]);
      }
    });
  }

  it("draws a block in a list item that is not its first paragraph, and in a list inside a quote", () => {
    const doc = `- text\n\n  ${TABLE.split("\n").join("\n  ")}\n\nEnd`;
    expect(widgets(stateOf(doc))).toEqual([`NestedWidget(TableWidget)@8-43`]);
    // `$$` in a list in a quote was read as inline math: the indent was measured from the page margin.
    expect(widgets(stateOf("> - $$x$$\n\nEnd"))).toEqual(["NestedWidget(MathWidget)@0-9"]);
    expect(widgets(stateOf("> - $$\n>   x\n>   $$\n\nEnd"))).toEqual(["NestedWidget(MathWidget)@0-19"]);
  });

  it("draws a callout inside a list item, indented, with its marks hidden", () => {
    const doc = "- > [!note] Title\n  > body\n\nEnd";
    expect(shown(stateOf(doc))).toEqual([
      "line:cm-callout cm-callout-note cm-callout-first@0",
      "NestMarkWidget@0-2", "CalloutTitleWidget@2-17",
      "line:cm-callout cm-callout-note cm-callout-last@18",
      "hide@18-22",
    ]);
    // Drawn in the item's content column.
    stateOf(doc).field(richBlocks).deco.between(0, 0, (_f, _t, d) => { if (d.spec.class) expect(d.spec.attributes).toEqual({ style: "margin-left:2ch" }); });
    // The cursor in the callout shows its source.
    expect(shown(stateOf(doc, 20))).toEqual([
      "line:cm-callout cm-callout-note cm-callout-first@0", "line:cm-callout cm-callout-note cm-callout-last@18",
    ]);
  });

  it("draws a callout inside a callout, and a table inside a callout", () => {
    const doc = "> [!note] Outer\n> text\n> > [!tip] Inner\n> > inner body\n\nEnd";
    expect(shown(stateOf(doc))).toEqual([
      "line:cm-callout cm-callout-note cm-callout-first@0", "CalloutTitleWidget@0-15",
      "line:cm-callout cm-callout-note@16", "hide@16-18",
      "line:cm-callout cm-callout-note@23", "line:cm-callout-nest cm-callout-nest-tip cm-callout-nest-first@23", "hide@23-25", "CalloutTitleWidget@25-39",
      "line:cm-callout cm-callout-note cm-callout-last@40", "line:cm-callout-nest cm-callout-nest-tip cm-callout-nest-last@40", "hide@40-42", "hide@42-44",
    ]);
    // The cursor in the outer callout shows the source of both, and the inner one keeps its lines' classes.
    const inside = shown(stateOf(doc, 5));
    expect(inside.some((x) => x.startsWith("CalloutTitleWidget") || x.startsWith("hide"))).toBe(false);
    expect(inside).toContain("line:cm-callout-nest cm-callout-nest-tip cm-callout-nest-first@23");
    // A table in a callout is a widget inside the callout's box.
    expect(widgets(stateOf(`> [!note] T\n${quoted(TABLE)}\n\nEnd`)).filter((x) => x.startsWith("Nested"))).toEqual([`NestedWidget(TableWidget)@12-${12 + quoted(TABLE).length}`]);
  });

  it("leaves top-level blocks alone", () => {
    const doc = `${TABLE}\n\n> [!note] N\n> x\n\nEnd`;
    expect(widgets(stateOf(doc))).toEqual([`TableWidget@0-${TABLE.length}`, "CalloutTitleWidget@" + (TABLE.length + 2) + "-" + (TABLE.length + 13)]);
  });

  it("draws nothing for a block whose lines do not carry the container's marks", () => {
    // A lazy continuation line has no `>`; the table is not drawn.
    expect(widgets(stateOf("> | a | b |\n|---|---|\n| 1 | 2 |\n\nEnd"))).toEqual([]);
  });

  it("matches a full redraw after edits and cursor moves inside a container", () => {
    let state = stateOf(`- ${TABLE.replace(/\n/g, "\n  ")}\n- other\n\n> [!note] N\n> ${TABLE.replace(/\n/g, "\n> ")}\n\nEnd`, 0);
    const moves = [5, 40, 80, 100, 0, 110];
    for (const at of moves) {
      state = state.update({ selection: { anchor: Math.min(at, state.doc.length) } }).state;
      const fresh = stateOf(state.doc.toString(), state.selection.main.anchor);
      expect(shown(state)).toEqual(shown(fresh));
    }
    state = state.update({ changes: { from: 3, insert: "x" } }).state;
    expect(shown(state)).toEqual(shown(stateOf(state.doc.toString(), state.selection.main.anchor)));
  });
});

describe("review fixes", () => {
  it("builds 25 nested list levels with a nested block quickly", () => {
    const lines: string[] = [];
    for (let i = 0; i < 25; i++) lines.push(`${"  ".repeat(i)}- item ${i}`);
    lines.push(`${"  ".repeat(25)}$$`, `${"  ".repeat(25)}x`, `${"  ".repeat(25)}$$`, "", "End");
    const start = performance.now();
    const state = stateOf(lines.join("\n"), 0);
    expect(widgets(state).filter((w) => w.startsWith("NestedWidget(MathWidget)"))).toHaveLength(1);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("decorates a nested table once when one transaction changes many places in its list", () => {
    const items = Array.from({ length: 60 }, (_, i) => `- item ${i}`).join("\n");
    const doc = `${items}\n- ${TABLE.replace(/\n/g, "\n  ")}\n\nEnd`;
    const state = stateOf(doc, doc.length);
    const changes = Array.from({ length: 60 }, (_, i) => ({ from: doc.indexOf(`item ${i}`) + 4, insert: "x" }));
    const after = state.update({ changes }).state;
    expect(widgets(after).filter((w) => w.startsWith("NestedWidget(TableWidget)"))).toHaveLength(1);
    expect(shown(after)).toEqual(shown(stateOf(after.doc.toString(), after.selection.main.anchor)));
  });
});
