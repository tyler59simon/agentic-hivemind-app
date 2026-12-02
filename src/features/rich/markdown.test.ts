// The Markdown reader (used by the Word export) takes Obsidian syntax as Live does (NS-3A's `richSyntax` is the reference).
import { GFM, parser as lezer } from "@lezer/markdown";
import type { Nodes } from "mdast";
import type { Construct, Event, Token, TokenizeContext } from "micromark-util-types";
import { describe, expect, it } from "vitest";
import { richSyntax } from "../editor/rich/syntax";
import { parse } from "./markdown";
import { obsidian } from "./micromark/obsidian";

const live = lezer.configure([GFM, richSyntax]);
const LIVE: Record<string, string> = { InlineMath: "inlineMath", BlockMath: "math", Highlight: "highlight", Comment: "comment" };

/** The Obsidian constructs Live finds, as `type:from-to`. */
function liveFinds(text: string): string[] {
  const out: string[] = [];
  live.parse(text).iterate({ enter: (n) => { if (LIVE[n.name]) out.push(`${LIVE[n.name]}:${n.from}-${n.to}`); } });
  return out.sort();
}

/** The same constructs Rich parses. */
function richFinds(text: string): string[] {
  const out: string[] = [];
  const visit = (n: Nodes) => {
    if (Object.values(LIVE).includes(n.type)) out.push(`${n.type}:${n.position!.start.offset}-${n.position!.end.offset}`);
    if ("children" in n) for (const c of n.children as Nodes[]) visit(c);
  };
  visit(parse(text));
  return out.sort();
}

const CASES = [
  "Prices like $5 and $6 stay text.",
  "Math $x^2$ and $$\\sum x$$ inline.",
  "Not math: $ x$, $x $, \\$x$ and $x$5.",
  "`$code$` is code, $a$b$ is one.",
  "A ==highlight== and ===three=== and == spaced ==.",
  "%%a%% b %%c%% and %% spaced %%.",
  "==bold **inside**== and %%comment with *stars*%%",
  "$$\nE = mc^2\n$$",
  "$$ a + b $$",
  "$$\nunclosed math to the end\nof the page",
  "Text\n$$\ninterrupts\n$$",
  "- item\n\n  $$\n  x\n  $$\n- next",
  "> $$\n> x\n> $$",
  // Codex review of 2392f6b, R1-P1: a comment over two lines of one paragraph.
  "Before %%first\nsecond%% after.",
];

describe("the Markdown reader takes Obsidian syntax as Live does", () => {
  it.each(CASES)("%j", (text) => {
    expect(richFinds(text)).toEqual(liveFinds(text));
  });

  it("reads [[links]] and ![[embeds]] as single nodes, not as brackets", () => {
    const p = parse("See [[Page#Part|shown]] and ![[pic.png|300]], not [[]] or [[a\nb]].").children[0] as { children: Nodes[] };
    expect(p.children.filter((c) => c.type !== "text").map((c) => `${c.type}:${(c as { value: string }).value}`)).toEqual(["wikiLink:Page#Part|shown", "embed:pic.png|300"]);
  });
});


describe("the Obsidian highlight construct", () => {
  it("matches runs of == that never pair in linear work (R1-15)", () => {
    // The resolver's reads of the event list are counted, not timed, so a busy machine cannot decide it (Codex review
    // of b0afec0, R2-9). The scan back over earlier runs read about n * n / 2 events.
    const highlight = (obsidian().text as Record<number, Construct>)[61];
    const n = 4000;
    const events: Event[] = [];
    const context = { parser: { constructs: { insideSpan: { null: undefined } } } } as unknown as TokenizeContext;
    for (let i = 0; i < n; i++) {
      const token = { type: "obsidianHighlightTemporary", _open: false, _close: true, start: {}, end: {} } as unknown as Token;
      events.push(["enter", token, context], ["exit", token, context]);
    }
    let reads = 0;
    const counted = new Proxy(events, { get(target, key, receiver) { if (typeof key === "string" && /^\d+$/.test(key)) reads++; return Reflect.get(target, key, receiver); } });
    highlight.resolveAll!(counted, context);
    expect(reads).toBeLessThan(10 * events.length);
  });
});
