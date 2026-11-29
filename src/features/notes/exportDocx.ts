// Export to Word (DOCOS-1E). The page's Markdown is read as mdast (the same parser as the rich editor) and written with the
// `docx` package, which loads on first use. What Word cannot hold is written as text and listed in the report: math,
// embedded pages and queries as their source, and a diagram as a picture taken from the drawn page when the browser
// allows, else as its source.
import type { Blockquote, Code, List, ListItem, Nodes, PhrasingContent, Root, Table as MdTable } from "mdast";
import type * as Docx from "docx";
import { findFile, linkedFile } from "./pictures";
import { parseEmbed, splitSize } from "../editor/rich/parse";
import { parse } from "../rich/markdown";
import { isWebUrl } from "../../lib/webImage";
import { extOf, type Pic } from "./exportImages";

type D = typeof Docx;
let loading: Promise<D> | null = null;
const loadDocx = () => (loading ??= import("docx"));

export interface DocxDeps {
  /** The bytes of a picture of the page's notebook, by its path from the notebook's root. */
  image: (path: string) => Promise<Uint8Array>;
  /** Picture bytes as Word holds them, or null when they cannot be decoded. */
  decode: (bytes: Uint8Array, ext: string) => Promise<Pic | null>;
  /** A diagram drawn in the page as a picture, or null. */
  snapshot: (svg: Element) => Promise<Pic | null>;
}

export interface DocxInput {
  text: string;
  title: string;
  /** The page's folder and the notebook's files, which find the pictures a page names. */
  folder: string;
  files: string[];
  /** The finished `.print-root`, for the diagrams. */
  drawn?: ParentNode;
}

/** The widest a picture goes: the text column of a page with 1 inch margins, in pixels at 96 to the inch. */
const COLUMN = 600;
const MONO = "Consolas";
const LINK = "0563C1";
const CALLOUT = /^\[!([A-Za-z][\w-]*)\][+-]?[ \t]*/;

// `Nodes` includes the nodes the rich parser adds (math, wiki links, embeds, comments, highlights).
type Node = Nodes;

interface Style { bold?: boolean; italics?: boolean; strike?: boolean; highlight?: boolean; mono?: boolean }
/** Where a paragraph sits: indented by a quote or a list item, and shaded with a bar by a quote or callout. */
interface Frame { indent: number; shade?: string; bar?: string }

interface Counts { math: number; sources: number; queries: number; pages: number; plain: number; html: number }

/** The mdast nodes below `node` in document order. */
function* walk(node: Node): Generator<Node> {
  yield node;
  for (const child of ("children" in node ? node.children : []) as Node[]) yield* walk(child);
}

/** The drawn diagrams of the page itself (not of an embedded page), in document order: the SVG of one that drew, or the
 *  source block of one that did not, so they line up with the page's ```mermaid blocks. */
function drawnDiagrams(drawn?: ParentNode): Element[] {
  if (!drawn) return [];
  return [...drawn.querySelectorAll(".mermaid-diagram, pre > code.language-mermaid")].filter((el) => !el.closest(".page-embed"));
}

export async function buildDocx(input: DocxInput, deps: DocxDeps): Promise<{ bytes: Uint8Array; report: string[] }> {
  const d = await loadDocx();
  const tree: Root = parse(input.text);
  const report: string[] = [];
  const counts: Counts = { math: 0, sources: 0, queries: 0, pages: 0, plain: 0, html: 0 };

  // Pictures and diagrams are read first, so the mapping below is a plain walk.
  const pictures = new Map<Node, Pic | null>();
  const loaded = new Map<string, Promise<Pic>>();
  const fetchPicture = (path: string) => {
    let got = loaded.get(path);
    if (!got) {
      got = deps.image(path).then(async (b) => (await deps.decode(b, extOf(path))) ?? Promise.reject(new Error("it could not be decoded")));
      loaded.set(path, got);
    }
    return got;
  };
  const wanted: Node[] = [];
  const diagrams: Code[] = [];
  for (const node of walk(tree)) {
    if (node.type === "image" || (node.type === "embed" && parseEmbed(`![[${node.value}]]`)?.kind === "picture")) wanted.push(node);
    if (node.type === "code" && node.lang?.toLowerCase() === "mermaid") diagrams.push(node);
  }
  await Promise.all(wanted.map(async (node) => {
    const name = pictureName(node, input);
    try {
      if (name.path === null) throw new Error(name.why);
      pictures.set(node, await fetchPicture(name.path));
    } catch (e) {
      pictures.set(node, null);
      report.push(`Picture "${name.label}" is written as its text: ${e instanceof Error ? e.message : String(e)}`);
    }
  }));
  const shown = drawnDiagrams(input.drawn);
  const snapshots = new Map<Node, Pic>();
  // Only when every diagram of the page has an element to match, since the match is by order.
  if (shown.length === diagrams.length) {
    await Promise.all(diagrams.map(async (node, i) => {
      const svg = shown[i].classList.contains("mermaid-diagram") ? shown[i].querySelector("svg") : null;
      const pic = svg ? await deps.snapshot(svg) : null;
      if (pic) snapshots.set(node, pic);
    }));
  }

  const numbering: { reference: string; ordered: boolean; start?: number }[] = [];

  // Inline content.
  const fit = (pic: Pic, width?: number, height?: number) => {
    const w = width ?? pic.width;
    const h = height ?? (width ? Math.round((pic.height * width) / pic.width) : pic.height);
    const scale = Math.min(1, COLUMN / w);
    return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
  };
  const text = (value: string, style: Style, extra: Docx.IRunOptions = {}) =>
    new d.TextRun({ text: value, bold: style.bold, italics: style.italics, strike: style.strike, ...(style.highlight ? { highlight: "yellow" } : {}), ...(style.mono ? { font: MONO } : {}), ...extra });
  const picture = (node: Node, alt: string, size: { width?: number; height?: number }): Docx.ParagraphChild => {
    const pic = pictures.get(node);
    if (!pic) return text(`[${alt || "image"}]`, { italics: true }, { color: "666666" });
    return new d.ImageRun({ type: pic.type, data: pic.data, transformation: fit(pic, size.width, size.height), altText: { name: alt || "picture", description: alt, title: alt } });
  };
  const inline = (nodes: readonly Node[], style: Style = {}): Docx.ParagraphChild[] => nodes.flatMap((n): Docx.ParagraphChild[] => {
    switch (n.type) {
      case "text": return [text(n.value, style)];
      case "strong": return inline(n.children, { ...style, bold: true });
      case "emphasis": return inline(n.children, { ...style, italics: true });
      case "delete": return inline(n.children, { ...style, strike: true });
      case "highlight": return inline(n.children, { ...style, highlight: true });
      case "inlineCode": return [text(n.value, { ...style, mono: true })];
      case "break": return [new d.TextRun({ break: 1 })];
      case "link": {
        if (/^(https?:|mailto:)/i.test(n.url)) {
          return [new d.ExternalHyperlink({ link: n.url, children: [text(textOf(n.children), style, { color: LINK, underline: { type: d.UnderlineType.SINGLE } })] })];
        }
        counts.plain++;
        return inline(n.children, style);
      }
      case "wikiLink": {
        counts.plain++;
        const [target, alias] = n.value.split("|");
        return [text(alias?.trim() || target.replace(/#/g, " > "), style)];
      }
      case "image": {
        const { text: alt, width, height } = splitSize(n.alt ?? "");
        return [picture(n, alt, { width, height })];
      }
      case "embed": {
        const embed = parseEmbed(`![[${n.value}]]`);
        if (embed?.kind === "picture") return [picture(n, embed.alt, embed)];
        counts.pages++;
        return [text(embed?.kind === "page" ? embed.label || embed.target : n.value, { ...style, italics: true })];
      }
      case "inlineMath": counts.math++; return [text(`$${n.value}$`, { ...style, mono: true })];
      case "footnoteReference": return [text(`[${n.label ?? n.identifier}]`, style)];
      case "html": case "raw": counts.html++; return [];
      case "comment": return [];
      default: return "children" in n ? inline(n.children as Node[], style) : "value" in n ? [text(String(n.value), style)] : [];
    }
  });
  /** The plain text of inline nodes, for a link's label. */
  const textOf = (nodes: readonly Node[]): string => nodes.map((n) => ("value" in n ? String(n.value) : "children" in n ? textOf(n.children as Node[]) : "")).join("");

  // Blocks.
  const frame = (f: Frame, extra: Docx.IParagraphOptions = {}): Docx.IParagraphOptions => ({
    ...(f.indent ? { indent: { left: f.indent } } : {}),
    ...(f.shade ? { shading: { type: d.ShadingType.CLEAR, fill: f.shade, color: "auto" } } : {}),
    ...(f.bar ? { border: { left: { style: d.BorderStyle.SINGLE, size: 18, color: f.bar, space: 8 } } } : {}),
    ...extra,
  });
  const para = (children: Docx.ParagraphChild[], f: Frame, extra: Docx.IParagraphOptions = {}) => new d.Paragraph({ children, ...frame(f, extra) });
  /** Source Word has no block for, one monospace paragraph per line on a grey ground. */
  const source = (value: string, f: Frame) => value.replace(/\t/g, "    ").split("\n").map((line, i, all) =>
    para([text(line, { mono: true })], { ...f, shade: f.shade ?? "F3F3F3" }, { spacing: { after: i === all.length - 1 ? 160 : 0 } }));

  const newList = (list: List) => {
    const reference = list.ordered ? `ordered-${numbering.length}` : "bullets";
    if (list.ordered) numbering.push({ reference, ordered: true, start: list.start ?? 1 });
    else if (!numbering.some((n) => n.reference === "bullets")) numbering.push({ reference, ordered: false });
    return reference;
  };
  const HEADINGS = [d.HeadingLevel.HEADING_1, d.HeadingLevel.HEADING_2, d.HeadingLevel.HEADING_3, d.HeadingLevel.HEADING_4, d.HeadingLevel.HEADING_5, d.HeadingLevel.HEADING_6];
  const blocks = (nodes: readonly Node[], f: Frame, level = -1): (Docx.Paragraph | Docx.Table)[] => nodes.flatMap((n) => block(n, f, level));
  const item = (it: ListItem, reference: string, level: number, f: Frame): (Docx.Paragraph | Docx.Table)[] => {
    const mark = it.checked === null || it.checked === undefined ? [] : [text(it.checked ? "☑ " : "☐ ", {})];
    const out: (Docx.Paragraph | Docx.Table)[] = [];
    let first = true;
    for (const child of it.children as Node[]) {
      if (first && child.type === "paragraph") {
        out.push(new d.Paragraph({ children: [...mark, ...inline(child.children)], numbering: { reference, level } }));
      } else if (child.type === "list") {
        out.push(...block(child, f, level + 1));
      } else {
        out.push(...block(child, { ...f, indent: f.indent + 720 * (level + 1) }, level));
      }
      first = false;
    }
    return out.length ? out : [new d.Paragraph({ children: mark, numbering: { reference, level } })];
  };
  const quote = (node: Blockquote, f: Frame, level: number): (Docx.Paragraph | Docx.Table)[] => {
    const first = node.children[0];
    const lead = first?.type === "paragraph" ? first.children[0] : undefined;
    const marker = lead?.type === "text" ? CALLOUT.exec(lead.value) : null;
    if (first?.type !== "paragraph" || lead?.type !== "text" || !marker) return blocks(node.children, { indent: f.indent + 720, bar: "999999" }, level);
    // `> [!note] Title`: the title is the rest of the marker's line, and the paragraph goes on below it.
    const rest = lead.value.slice(marker[0].length);
    const cut = rest.indexOf("\n");
    const words = (value: string): PhrasingContent[] => (value ? [{ type: "text", value }] : []);
    const after = first.children.slice(1);
    const title = [...words(cut < 0 ? rest : rest.slice(0, cut)), ...(cut < 0 ? after : [])];
    const body = cut < 0 ? [] : [...words(rest.slice(cut + 1)), ...after];
    const callout: Frame = { indent: f.indent + 360, shade: "EAF1FB", bar: "4A7FC1" };
    const kind = marker[1].charAt(0).toUpperCase() + marker[1].slice(1).toLowerCase();
    return [
      para(inline(title.length ? title : words(kind), { bold: true }), callout),
      ...(body.length ? [para(inline(body), callout)] : []),
      ...blocks(node.children.slice(1), callout, level),
    ];
  };
  const table = (node: MdTable): Docx.Table => {
    const width = Math.max(...node.children.map((r) => r.children.length));
    const align = (i: number) => ({ left: d.AlignmentType.LEFT, right: d.AlignmentType.RIGHT, center: d.AlignmentType.CENTER }[node.align?.[i] ?? "left"] ?? d.AlignmentType.LEFT);
    return new d.Table({
      width: { size: 100, type: d.WidthType.PERCENTAGE },
      rows: node.children.map((row, r) => new d.TableRow({
        tableHeader: r === 0,
        children: Array.from({ length: width }, (_, c) => new d.TableCell({
          ...(r === 0 ? { shading: { type: d.ShadingType.CLEAR, fill: "E7E6E6", color: "auto" } } : {}),
          children: [new d.Paragraph({ alignment: align(c), children: inline(row.children[c]?.children ?? [], r === 0 ? { bold: true } : {}) })],
        })),
      })),
    });
  };
  const block = (n: Node, f: Frame, level: number): (Docx.Paragraph | Docx.Table)[] => {
    switch (n.type) {
      case "heading": return [para(inline(n.children), f, { heading: HEADINGS[n.depth - 1] })];
      case "paragraph": return [para(inline(n.children), f)];
      case "list": {
        const reference = newList(n);
        return n.children.flatMap((it) => item(it, reference, Math.max(0, level), f));
      }
      case "blockquote": return quote(n, f, level);
      case "thematicBreak": return [para([], f, { border: { bottom: { style: d.BorderStyle.SINGLE, size: 6, color: "999999", space: 1 } } })];
      case "table": return [table(n), new d.Paragraph({})];
      case "code": {
        const lang = n.lang?.toLowerCase();
        const pic = snapshots.get(n);
        if (pic) return [para([new d.ImageRun({ type: pic.type, data: pic.data, transformation: fit(pic), altText: { name: "diagram", description: "Diagram", title: "Diagram" } })], f)];
        if (lang === "mermaid") counts.sources++;
        else if (lang === "query") counts.queries++;
        return source(n.value, f);
      }
      case "math": counts.math++; return source(`$$\n${n.value}\n$$`, f);
      case "html": case "raw": counts.html++; return [];
      case "yaml": case "comment": case "definition": case "footnoteDefinition": return [];
      default: return (n.type as string) === "toml" ? [] : "children" in n ? blocks(n.children as Node[], f, level) : "value" in n ? [para(inline([n]), f)] : [];
    }
  };

  const children = blocks(tree.children as Node[], { indent: 0 });

  if (counts.math) report.push(`Math (${counts.math}) is written as its TeX source`);
  if (counts.sources) report.push(`Diagrams (${counts.sources}) are written as their source, because the picture could not be taken`);
  if (counts.queries) report.push(`Queries (${counts.queries}) are written as their source`);
  if (counts.pages) report.push(`Embedded pages (${counts.pages}) are written as their name`);
  if (counts.plain) report.push(`Links to other pages (${counts.plain}) are plain text`);
  if (counts.html) report.push(`HTML written in the page (${counts.html}) is left out`);

  const levels = (ordered: boolean, start = 1): Docx.ILevelsOptions[] => Array.from({ length: 9 }, (_, level) => ({
    level,
    format: ordered ? d.LevelFormat.DECIMAL : d.LevelFormat.BULLET,
    text: ordered ? `%${level + 1}.` : ["•", "◦", "▪"][level % 3],
    alignment: d.AlignmentType.START,
    ...(ordered && level === 0 ? { start } : {}),
    style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } },
  }));
  const doc = new d.Document({
    title: input.title,
    creator: "Hivemind",
    numbering: { config: numbering.map((n) => ({ reference: n.reference, levels: levels(n.ordered, n.start) })) },
    sections: [{ children }],
  });
  return { bytes: new Uint8Array(await d.Packer.toArrayBuffer(doc)), report };
}

/** What a picture node names: its path from the notebook's root, or why there is none. `label` is how the report names it. */
function pictureName(node: Node, input: DocxInput): { path: string; label: string } | { path: null; label: string; why: string } {
  if (node.type === "embed") {
    const embed = parseEmbed(`![[${node.value}]]`);
    const src = embed?.kind === "picture" ? embed.src : node.value;
    const path = findFile(src, input.files, input.folder);
    return path ? { path, label: src } : { path: null, label: src, why: "no file of that name is in the notebook" };
  }
  if (node.type !== "image") return { path: null, label: "", why: "it is not a picture" };
  if (isWebUrl(node.url)) return { path: null, label: node.url, why: "pictures from the web are not loaded" };
  const path = linkedFile(node.url, input.folder, input.files);
  return path ? { path, label: node.url } : { path: null, label: node.url, why: "it is not a file of the notebook" };
}
