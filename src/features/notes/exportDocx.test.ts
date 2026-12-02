// @vitest-environment jsdom
// DOCOS-1E: the Word export maps a page's mdast to docx paragraphs and runs. Each case writes the file, unzips it with
// fflate and checks fragments of word/document.xml, plus the report of what the file could not carry.
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { buildDocx, type DocxDeps } from "./exportDocx";
import type { Pic } from "./exportImages";

const PIC: Pic = { data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), type: "png", width: 1200, height: 600 };
const deps = (over: Partial<DocxDeps> = {}): DocxDeps => ({
  image: async () => new Uint8Array([1, 2, 3]),
  decode: async () => PIC,
  snapshot: async () => null,
  ...over,
});

async function make(text: string, over: Partial<DocxDeps> = {}, input: { files?: string[]; drawn?: ParentNode } = {}) {
  const { bytes, report } = await buildDocx({ text, title: "Page", folder: "", files: input.files ?? [], drawn: input.drawn }, deps(over));
  const zip = unzipSync(bytes);
  return { doc: strFromU8(zip["word/document.xml"]), zip, report, rels: strFromU8(zip["word/_rels/document.xml.rels"]), numbering: zip["word/numbering.xml"] ? strFromU8(zip["word/numbering.xml"]) : "" };
}

describe("the mdast to Word mapping", () => {
  // The Markdown, then what its document.xml holds.
  const cases: [string, string, (string | RegExp)[]][] = [
    ["headings 1 to 6", "# One\n\n## Two\n\n###### Six", ['w:val="Heading1"', 'w:val="Heading2"', 'w:val="Heading6"', ">One<", ">Six<"]],
    ["bold, italic and strikethrough", "**b** *i* ~~s~~", [/<w:b\/>[\s\S]*>b</, /<w:i\/>[\s\S]*>i</, /<w:strike\/>[\s\S]*>s</]],
    ["nested emphasis", "***both***", [/<w:b\/>/, /<w:i\/>/]],
    ["inline code in a monospace font", "use `npm test` now", [/w:ascii="Consolas"[\s\S]*>npm test</]],
    ["a code block, one paragraph per line", "```ts\nconst a = 1;\n\tconst b = 2;\n```", [/Consolas[\s\S]*>const a = 1;</, />    const b = 2;</, "F3F3F3"]],
    ["an external link", "[site](https://example.com/a?b=1)", ["<w:hyperlink", ">site<", "0563C1"]],
    ["a wiki link as its alias", "see [[Plans/Q1|the plan]]", [">the plan<"]],
    ["a wiki link without an alias, as its target", "see [[Plans/Q1#Goals]]", [">Plans/Q1 &gt; Goals<"]],
    ["a link to another page as plain text", "[Q1](Plans/Q1.md)", [">Q1<"]],
    ["a bullet list with a nested one", "- a\n  - b\n- c", [/<w:ilvl w:val="0"\/>/, /<w:ilvl w:val="1"\/>/, ">a<", ">b<", ">c<"]],
    ["a numbered list", "1. one\n2. two", [/<w:numId w:val="\d+"\/>/, ">one<", ">two<"]],
    ["a task list", "- [x] done\n- [ ] open", [">☑ <", ">☐ <"]],
    ["a table with a shaded header row", "| A | B |\n| - | -: |\n| 1 | 2 |", ["<w:tbl>", "<w:tblHeader/>", 'w:fill="E7E6E6"', 'w:val="right"', ">A<", ">2<"]],
    ["a blockquote, indented with a bar", "> quoted", [/<w:ind w:left="720"/, "<w:pBdr>", ">quoted<"]],
    ["a callout, shaded, with its title in bold", "> [!warning] Careful\n> body text", ['w:fill="EAF1FB"', />Careful</, ">body text<"]],
    ["a callout with no title takes its type", "> [!tip]\n> body", [/>Tip</, ">body<"]],
    ["a horizontal rule as a bottom border", "a\n\n---\n\nb", [/<w:pBdr><w:bottom /]],
    ["a hard line break", "one  \ntwo", ["<w:br/>"]],
    ["a highlight", "==marked==", ['w:val="yellow"']],
  ];
  it.each(cases)("%s", async (_name, markdown, expected) => {
    const { doc } = await make(markdown);
    for (const part of expected) {
      if (typeof part === "string") expect(doc).toContain(part);
      else expect(doc).toMatch(part);
    }
  });

  it("writes a placeholder line for each embed of MD-1 stage C and lists them in the report", async () => {
    const text = [
      "![[x.pdf#page=3&rect=1,2,3,4]]", "![[Drawing 1.excalidraw]]",
      "```note\nref: sandbox:ab12cd34\ntitle: The plan\n```",
      "```code\nfile: src/app.ts\nlines: 10-40\n```",
      "```diagram\nsystem: my-app\nview: d/context.png\n```",
      "```code\nfile: a.ts\nlines: x\n```", "```code\nonly text\n```",
    ].join("\n\n");
    const { doc, report } = await make(text);
    for (const line of ["[PDF page: x.pdf, page 3]", "[Drawing: Drawing 1.excalidraw]", "[Memory note: The plan]", "[Code range: src/app.ts, lines 10-40]", "[Architecture diagram: my-app, d/context.png]"]) {
      expect(doc).toContain(line);
    }
    expect(doc).toContain("[code block: A code block needs a line");
    // A code fence with no key line is ordinary code, not a placeholder.
    expect(doc).toContain("only text");
    expect(report).toContain("Embeds (6: PDF pages, drawings, note cards, code ranges, diagrams) are written as a placeholder line");
  });

  it("writes the pictures of a gallery callout as they are", async () => {
    const { doc, report } = await make("> [!gallery]\n> ![[a.png]]\n> ![[b.png]]", {}, { files: ["a.png", "b.png"] });
    expect(doc.match(/<w:drawing>/g)).toHaveLength(2);
    expect(report.join()).not.toContain("Embeds");
  });

  it("writes the columns of a multi-column callout one after another as titled quotes, and says so", async () => {
    const text = ["> [!multi-column] Compare", ">", "> > [!note] Left", "> > Left text", ">", "> > [!tip] Right", "> > Right text", ">", "> > [!warning] Third", "> > Third text"].join("\n");
    const { doc, report } = await make(text);
    const order = ["Compare", "Left", "Left text", "Right", "Right text", "Third", "Third text"].map((w) => doc.indexOf(`>${w}<`));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(doc).toContain('w:fill="EAF1FB"');
    // The layout has no title bar of its own.
    expect(doc).not.toContain("Multi-column");
    expect(report).toContain("Columns (1) are written stacked, one after another as titled quotes");
  });

  it("writes a multi-column callout that is not a layout as an ordinary callout, with no columns line", async () => {
    const { doc, report } = await make(["> [!multi-column]", "> plain text", ">", "> > [!note] A", "> > x"].join("\n"));
    expect(doc).toContain(">Multi-column<");
    expect(report.join()).not.toContain("Columns");
  });

  it("writes a link as a relationship to its address", async () => {
    const { rels } = await make("[site](https://example.com/a)");
    expect(rels).toContain('Target="https://example.com/a"');
    expect(rels).toContain('TargetMode="External"');
  });

  it("numbers each ordered list from its own start", async () => {
    const { numbering } = await make("3. three\n4. four\n\ntext\n\n1. one");
    expect(numbering).toMatch(/<w:start w:val="3"\/>/);
    expect(numbering).toMatch(/<w:start w:val="1"\/>/);
    expect(numbering).toContain('w:numFmt w:val="decimal"');
  });

  it("holds an empty page", async () => {
    const { doc, report } = await make("");
    expect(doc).toContain("<w:body>");
    expect(report).toEqual([]);
  });
});

/** The paragraphs of document.xml, each as its XML. */
const paragraphs = (doc: string) => doc.match(/<w:p>[\s\S]*?<\/w:p>/g) ?? [];

describe("callouts, lists, references and footnotes", () => {
  it("ends a callout's title at the end of its first line, whatever formatting the title has", async () => {
    const { doc } = await make("> [!note] **Bold title** and *more*\n> Body text here");
    const [title, body] = paragraphs(doc).filter((p) => p.includes('w:fill="EAF1FB"'));
    expect(title).toContain(">Bold title<");
    expect(title).toContain(">more<");
    expect(title).not.toContain("Body text");
    expect(title).toMatch(/<w:b\/>/);
    expect(body).toContain(">Body text here<");
    expect(body).not.toContain("Bold title");
    expect(body).not.toMatch(/<w:b\/>/);
  });

  it("keeps a callout's title and body apart when the title is formatted and the body starts on the next quote line", async () => {
    const { doc } = await make("> [!tip]- Plain **bold**\n>\n> Second paragraph");
    const shaded = paragraphs(doc).filter((p) => p.includes('w:fill="EAF1FB"'));
    expect(shaded).toHaveLength(2);
    expect(shaded[0]).toContain(">Plain <");
    expect(shaded[0]).toContain(">bold<");
    expect(shaded[1]).toContain(">Second paragraph<");
  });

  it("starts a nested ordered list at its own number, on its own level", async () => {
    // A nested list that starts above 1 needs a blank line before it, or it is only a continuation of the item's text.
    const { numbering } = await make("1. a\n\n   3. x\n   4. y\n\n2. b");
    // The outer list starts at 1 on level 0; the nested one starts at 3 on level 1 and leaves level 0 at its default.
    const starts = [...numbering.matchAll(/<w:abstractNum[\s\S]*?<\/w:abstractNum>/g)].map((m) => m[0]);
    const nested = starts.find((x) => /<w:lvl w:ilvl="1"[^>]*><w:start w:val="3"\/>/.test(x));
    expect(nested).toBeDefined();
    expect(nested).toMatch(/<w:lvl w:ilvl="0"[^>]*><w:start w:val="1"\/>/);
    expect(starts.some((x) => /<w:lvl w:ilvl="0"[^>]*><w:start w:val="1"\/>/.test(x) && !/<w:lvl w:ilvl="1"[^>]*><w:start w:val="3"\/>/.test(x))).toBe(true);
  });

  it("resolves reference-style links and pictures from their definitions", async () => {
    const asked: string[] = [];
    const { doc, rels, report } = await make("See [the site][s] and ![Chart][c].\n\n[s]: https://example.com/x\n[C]: img/chart.png", { image: async (p) => { asked.push(p); return new Uint8Array([1]); } });
    expect(rels).toContain('Target="https://example.com/x"');
    expect(doc).toContain(">the site<");
    expect(doc).toContain("<w:drawing>");
    expect(asked).toEqual(["img/chart.png"]);
    expect(report).toEqual([]);
  });

  it("reports a reference-style picture that cannot be read, and keeps a reference without a definition as written", async () => {
    const { doc, report } = await make("![Gone][g] and [nope][missing] and [shortcut]\n\n[g]: https://example.com/g.png", { image: async () => { throw new Error("no"); } });
    expect(doc).toContain(">[Gone]<");
    expect(doc).toContain("[nope][missing]");
    expect(doc).toContain("[shortcut]");
    expect(report).toEqual(['Picture "https://example.com/g.png" is written as its text: pictures from the web are not loaded']);
  });

  it("writes footnotes as Word footnotes, numbered by first reference, with their text", async () => {
    const { doc, zip } = await make("One[^b] and two[^a] and one again[^b].\n\n[^a]: The **second** note.\n[^b]: The first note.");
    expect(doc.match(/<w:footnoteReference w:id="\d+"\/>/g)).toHaveLength(3);
    const notes = strFromU8(zip["word/footnotes.xml"]);
    expect(notes).toContain(">The first note.<");
    expect(notes).toContain(">second<");
    // `b` was referred to first, so it is note 1 (Word's own separators take the ids before it).
    const ids = [...doc.matchAll(/<w:footnoteReference w:id="(\d+)"\/>/g)].map((m) => m[1]);
    expect(ids[0]).toBe(ids[2]);
    expect(ids[1]).not.toBe(ids[0]);
    expect(Number(ids[1])).toBe(Number(ids[0]) + 1);
  });

  it("keeps an unreferenced footnote's text at the end, and a reference to nothing as written", async () => {
    const { doc } = await make("Text[^x] here.\n\n[^orphan]: Nobody refers to this.");
    expect(doc).toContain("Text[^x] here.");
    expect(doc).toContain(">Nobody refers to this.<");
    expect(doc).toContain(">[^orphan]: <");
  });
});

describe("pictures", () => {
  it("embeds a picture the page names, sized to the column with its aspect ratio kept", async () => {
    const asked: string[] = [];
    const { doc, zip, report } = await make("![A chart](img/chart.png)", { image: async (p) => { asked.push(p); return new Uint8Array([1]); } });
    expect(asked).toEqual(["img/chart.png"]);
    expect(doc).toContain("<w:drawing>");
    // 1200 x 600 pixels, scaled to the 600 pixel column: 600 x 300 pixels is 5715000 x 2857500 EMU.
    expect(doc).toContain('cx="5715000"');
    expect(doc).toContain('cy="2857500"');
    expect(Object.keys(zip).some((f) => f.startsWith("word/media/"))).toBe(true);
    expect(report).toEqual([]);
  });

  it("uses a width written in the alt text, and finds an ![[embedded]] picture by its name", async () => {
    const asked: string[] = [];
    const { doc } = await make("![alt|300](a.png)\n\n![[Assets/b.png|100x50]]", { image: async (p) => { asked.push(p); return new Uint8Array([1]); } }, { files: ["a.png", "Assets/b.png"] });
    expect(asked.sort()).toEqual(["Assets/b.png", "a.png"]);
    expect(doc).toContain('cx="2857500"');
    expect(doc).toContain('cx="952500"');
  });

  it("writes a picture that cannot be read as its alt text and names it in the report", async () => {
    const { doc, report } = await make("![Chart](missing.png)\n\n![web](https://example.com/x.png)", { image: async () => { throw new Error("it is outside the notebook"); } });
    expect(doc).not.toContain("<w:drawing>");
    expect(doc).toContain(">[Chart]<");
    expect(doc).toContain(">[web]<");
    expect(report).toEqual([
      'Picture "https://example.com/x.png" is written as its text: pictures from the web are not loaded',
      'Picture "missing.png" is written as its text: it is outside the notebook',
    ]);
  });

  it("reports a picture that cannot be decoded", async () => {
    const { report } = await make("![x](a.png)", { decode: async () => null });
    expect(report).toEqual(['Picture "a.png" is written as its text: it could not be decoded']);
  });

  it("reads a picture used twice once", async () => {
    let reads = 0;
    await make("![a](a.png) ![b](a.png)", { image: async () => { reads++; return new Uint8Array([1]); } });
    expect(reads).toBe(1);
  });
});

describe("what Word cannot hold", () => {
  const drawn = (html: string) => { const el = document.createElement("div"); el.innerHTML = html; return el; };

  it("writes math, queries and embedded pages as text and says so", async () => {
    const { doc, report } = await make("Inline $x^2$ here.\n\n$$\ne = mc^2\n$$\n\n```query\nTASKS\n```\n\n![[Other page]]");
    expect(doc).toContain(">$x^2$<");
    expect(doc).toContain(">$$<");
    expect(doc).toContain(">e = mc^2<");
    expect(doc).toContain(">TASKS<");
    expect(doc).toContain(">Other page<");
    expect(report).toEqual([
      "Math (2) is written as its TeX source",
      "Queries (1) are written as their source",
      "Embedded pages (1) are written as their name",
    ]);
  });

  it("takes a picture of a drawn diagram", async () => {
    const page = drawn('<div class="mermaid-diagram"><svg viewBox="0 0 10 10"></svg></div>');
    const { doc, report } = await make("```mermaid\ngraph TD\nA-->B\n```", { snapshot: async () => PIC }, { drawn: page });
    expect(doc).toContain("<w:drawing>");
    expect(doc).not.toContain("graph TD");
    expect(report).toEqual([]);
  });

  it("writes a diagram as its source when the picture cannot be taken, and lines diagrams up by order", async () => {
    // The first diagram did not draw (its source block is still there); the second did, inside an embedded page's
    // neighbour, and the embedded page's own diagram is not counted.
    const page = drawn('<pre><code class="language-mermaid">bad</code></pre><div class="page-embed"><div class="mermaid-diagram"><svg></svg></div></div><div class="mermaid-diagram"><svg></svg></div>');
    const seen: Element[] = [];
    const { doc, report } = await make("```mermaid\nbad\n```\n\n![[Embedded]]\n\n```mermaid\ngood\n```", { snapshot: async (svg) => { seen.push(svg); return PIC; } }, { drawn: page });
    expect(seen).toHaveLength(1);
    expect(doc).toContain(">bad<");
    expect(doc).not.toContain(">good<");
    expect(report).toEqual(["Diagrams (1) are written as their source, because the picture could not be taken", "Embedded pages (1) are written as their name"]);
  });

  it("writes every diagram as source when the page's diagrams cannot be matched to the drawn ones", async () => {
    const { doc, report } = await make("```mermaid\ngraph TD\n```", { snapshot: async () => PIC }, { drawn: drawn("<p>nothing</p>") });
    expect(doc).toContain(">graph TD<");
    expect(report).toEqual(["Diagrams (1) are written as their source, because the picture could not be taken"]);
  });

  it("counts links to other pages and leaves out HTML and comments", async () => {
    const { doc, report } = await make("[[A]] and [[B|b]] and [C](C.md)\n\n<div>raw</div>\n\n%%hidden%%");
    expect(doc).not.toContain(">raw<");
    expect(doc).not.toContain(">hidden<");
    expect(report).toEqual(["Links to other pages (3) are plain text", "HTML written in the page (1) is left out"]);
  });

  it("says nothing when the page has none of it", async () => {
    const { report } = await make("# Plain\n\nJust **text** and a [link](https://a.test).");
    expect(report).toEqual([]);
  });
});

describe("table formulas (MD-1 stage E)", () => {
  it("writes a formula's result, not the formula, and every stored row whatever views the page saves", async () => {
    const text = "---\ntable-views:\n  t:\n    - name: v\n      filter: [{ column: A, op: equals, value: 1 }]\n---\n\n| A | B |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n| =A2+A3 | =SUM(B2:B3) |\n\n^t\n";
    const { doc } = await make(text);
    expect(doc).toContain(">4<");
    expect(doc).toContain(">6<");
    expect(doc).not.toContain("SUM");
    expect(doc).not.toContain("^t");
    expect(doc.match(/<w:tr>|<w:tr /g)).toHaveLength(4);
  });

  it("writes an error result as its text and a cell that is not a formula as written", async () => {
    const { doc } = await make("| A | B |\n| - | - |\n| =B9 | =hello |");
    expect(doc).toContain(">#REF!<");
    expect(doc).toContain(">=hello<");
  });
});
