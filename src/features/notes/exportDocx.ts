// Export to Word (DOCOS-1E). The page's Markdown is read as mdast (the same parser as the rich editor) and written with the
// `docx` package, which loads on first use. What Word cannot hold is written as text and listed in the report: math,
// embedded pages and queries as their source, and a diagram as a picture taken from the drawn page when the browser
// allows, else as its source.
import type { Blockquote, Code, FootnoteDefinition, List, ListItem, Nodes, PhrasingContent, Root, Table as MdTable } from "mdast";
import type * as Docx from "docx";
import { findFile, linkedFile } from "./pictures";
import { fenceKind, parseFence, type FenceSpec } from "../embeds/syntax";
import { parseEmbed, splitSize } from "../editor/rich/parse";
import { parse } from "../rich/markdown";
import { cellsOfMdast, showCells } from "../tables/sheet";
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

/** A blockquote whose first line opens a callout (`> [!type]`). */
const isCalloutQuote = (n: Node) => {
  if (n.type !== "blockquote") return false;
  const first = n.children[0];
  const lead = first?.type === "paragraph" ? first.children[0] : undefined;
  return lead?.type === "text" && CALLOUT.test(lead.value);
};

// `Nodes` includes the nodes the rich parser adds (math, wiki links, embeds, comments, highlights).
type Node = Nodes;

interface Style { bold?: boolean; italics?: boolean; strike?: boolean; highlight?: boolean; mono?: boolean }
/** Where a paragraph sits: indented by a quote or a list item, and shaded with a bar by a quote or callout. */
interface Frame { indent: number; shade?: string; bar?: string }

interface Counts { math: number; sources: number; queries: number; pages: number; plain: number; html: number; embeds: number; columns: number }

/** The line Word gets in place of a live embed (MD-1 stage C). */
function placeholderOf(spec: FenceSpec): string {
  switch (spec.kind) {
    case "note": return `[Memory note: ${spec.title || spec.ref}]`;
    case "code": return `[Code range: ${spec.file}, lines ${spec.from}${spec.to === spec.from ? "" : `-${spec.to}`}]`;
    case "diagram": return `[Architecture diagram: ${spec.system}, ${spec.view}]`;
    case "error": return `[${spec.fence} block: ${spec.message}]`;
  }
}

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
  const counts: Counts = { math: 0, sources: 0, queries: 0, pages: 0, plain: 0, html: 0, embeds: 0, columns: 0 };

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
  // `[text][ref]` and `![alt][ref]` take their address from a definition anywhere on the page; footnotes likewise.
  const defs = new Map<string, string>();
  const noteDefs = new Map<string, FootnoteDefinition>();
  const all = [...walk(tree)];
  for (const node of all) {
    if (node.type === "definition") defs.set(node.identifier, node.url);
    if (node.type === "footnoteDefinition") noteDefs.set(node.identifier, node);
  }
  for (const node of all) {
    if (node.type === "image" || (node.type === "imageReference" && defs.has(node.identifier)) || (node.type === "embed" && parseEmbed(`![[${node.value}]]`)?.kind === "picture")) wanted.push(node);
    if (node.type === "code" && node.lang?.toLowerCase() === "mermaid") diagrams.push(node);
  }
  await Promise.all(wanted.map(async (node) => {
    const name = pictureName(node, input, defs);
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

  const numbering: { reference: string; ordered: boolean; start?: number; level: number }[] = [];
  // Word footnotes, numbered in the order the page refers to them.
  const noteIds = new Map<string, number>();
  const footnotes: Record<number, { children: Docx.Paragraph[] }> = {};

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
  /** A reference as it was written, for one with no definition. */
  const written = (n: { type: "linkReference" | "imageReference"; label?: string | null; referenceType: string }, inner: string) => {
    const open = n.type === "imageReference" ? "![" : "[";
    return n.referenceType === "full" ? `${open}${inner}][${n.label ?? ""}]` : n.referenceType === "collapsed" ? `${open}${inner}][]` : `${open}${inner}]`;
  };
  const link = (url: string, children: readonly Node[], style: Style): Docx.ParagraphChild[] => {
    if (/^(https?:|mailto:)/i.test(url)) {
      return [new d.ExternalHyperlink({ link: url, children: [text(textOf(children), style, { color: LINK, underline: { type: d.UnderlineType.SINGLE } })] })];
    }
    counts.plain++;
    return inline(children, style);
  };
  const noteId = (identifier: string): number => {
    let id = noteIds.get(identifier);
    if (id === undefined) {
      id = noteIds.size + 1;
      noteIds.set(identifier, id);
      const body = blocks(noteDefs.get(identifier)!.children, { indent: 0 }).filter((b): b is Docx.Paragraph => b instanceof d.Paragraph);
      footnotes[id] = { children: body.length ? body : [new d.Paragraph({})] };
    }
    return id;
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
      case "link": return link(n.url, n.children, style);
      case "linkReference": {
        const url = defs.get(n.identifier);
        return url === undefined ? [text(written(n, textOf(n.children)), style)] : link(url, n.children, style);
      }
      case "wikiLink": {
        counts.plain++;
        const [target, alias] = n.value.split("|");
        return [text(alias?.trim() || target.replace(/#/g, " > "), style)];
      }
      case "image": case "imageReference": {
        if (n.type === "imageReference" && !defs.has(n.identifier)) return [text(written(n, n.alt ?? ""), style)];
        const { text: alt, width, height } = splitSize(n.alt ?? "");
        return [picture(n, alt, { width, height })];
      }
      case "embed": {
        const embed = parseEmbed(`![[${n.value}]]`);
        if (embed?.kind === "picture") return [picture(n, embed.alt, embed)];
        if (embed?.kind === "pdf" || embed?.kind === "drawing") {
          counts.embeds++;
          const label = embed.kind === "pdf" ? `[PDF page: ${embed.file}, page ${embed.page}]` : `[Drawing: ${embed.file}]`;
          return [text(label, { ...style, italics: true })];
        }
        counts.pages++;
        return [text(embed?.kind === "page" ? embed.label || embed.target : n.value, { ...style, italics: true })];
      }
      case "inlineMath": counts.math++; return [text(`$${n.value}$`, { ...style, mono: true })];
      case "footnoteReference": return noteDefs.has(n.identifier) ? [new d.FootnoteReferenceRun(noteId(n.identifier))] : [text(`[^${n.label ?? n.identifier}]`, style)];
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

  const newList = (list: List, level: number) => {
    const reference = list.ordered ? `ordered-${numbering.length}` : "bullets";
    if (list.ordered) numbering.push({ reference, ordered: true, start: list.start ?? 1, level });
    else if (!numbering.some((n) => n.reference === "bullets")) numbering.push({ reference, ordered: false, level: 0 });
    return reference;
  };
  const HEADINGS = [d.HeadingLevel.HEADING_1, d.HeadingLevel.HEADING_2, d.HeadingLevel.HEADING_3, d.HeadingLevel.HEADING_4, d.HeadingLevel.HEADING_5, d.HeadingLevel.HEADING_6];
  // A table's block id (`^costs`, a paragraph after it) names its saved views and is not part of the text.
  const isTableId = (n: Node, before?: Node) => before?.type === "table" && n.type === "paragraph" && n.children.length === 1 && n.children[0].type === "text" && /^\^[A-Za-z0-9-]+$/.test(n.children[0].value.trim());
  const blocks = (nodes: readonly Node[], f: Frame, level = -1): (Docx.Paragraph | Docx.Table)[] => nodes.flatMap((n, i) => (isTableId(n, nodes[i - 1]) ? [] : block(n, f, level)));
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
    const kids = first?.type === "paragraph" ? first.children : [];
    const lead = kids[0];
    const marker = lead?.type === "text" ? CALLOUT.exec(lead.value) : null;
    if (first?.type !== "paragraph" || lead?.type !== "text" || !marker) return blocks(node.children, { indent: f.indent + 720, bar: "999999" }, level);
    // `> [!note] Title`: the title is the whole first line, formatting included, and the paragraph goes on below it. The
    // line ends at a line break, or at a node that runs on past it, as in Reading view (`remarkCallouts`).
    const words = (value: string): PhrasingContent[] => (value ? [{ type: "text", value }] : []);
    const end = lead.value.indexOf("\n");
    const titled = words(end < 0 ? lead.value.slice(marker[0].length) : lead.value.slice(marker[0].length, end));
    let rest: PhrasingContent[] = [];
    if (end >= 0) {
      rest = [...words(lead.value.slice(end + 1)), ...kids.slice(1)];
    } else {
      let i = 1;
      for (; i < kids.length; i++) {
        const k = kids[i];
        if (k.type === "break") { i++; break; }
        if (k.type === "text" && k.value.includes("\n")) {
          const nl = k.value.indexOf("\n");
          titled.push(...words(k.value.slice(0, nl)));
          rest.push(...words(k.value.slice(nl + 1)));
          i++;
          break;
        }
        if (k.position && lead.position && k.position.end.line > lead.position.start.line) break;
        titled.push(k);
      }
      rest = [...rest, ...kids.slice(i)];
    }
    const last = titled[titled.length - 1];
    if (last?.type === "text") titled[titled.length - 1] = { ...last, value: last.value.replace(/\s+$/, "") };
    // `[!multi-column]` over two or more child callouts (MD-1 stage D): Word has no columns here, so each child callout is
    // written after the other as the titled quote it is, under the layout's caption when it has one.
    const columns = node.children.slice(1);
    if (marker[1].toLowerCase() === "multi-column" && !rest.length && columns.length >= 2 && columns.every(isCalloutQuote)) {
      counts.columns++;
      const caption = titled.some((t) => t.type !== "text" || t.value);
      return [...(caption ? [para(inline(titled, { bold: true }), f)] : []), ...blocks(columns, f, level)];
    }
    const callout: Frame = { indent: f.indent + 360, shade: "EAF1FB", bar: "4A7FC1" };
    const kind = marker[1].charAt(0).toUpperCase() + marker[1].slice(1).toLowerCase();
    return [
      para(inline(titled.some((t) => t.type !== "text" || t.value) ? titled : words(kind), { bold: true }), callout),
      ...(rest.length ? [para(inline(rest), callout)] : []),
      ...blocks(node.children.slice(1), callout, level),
    ];
  };
  const table = (node: MdTable): Docx.Table => {
    const width = Math.max(...node.children.map((r) => r.children.length));
    // Formulas are written as their results; the table is all of its stored rows, whatever views the page saves.
    const cells = cellsOfMdast(node, input.text);
    const shown = cells ? showCells(cells) : null;
    const align = (i: number) => ({ left: d.AlignmentType.LEFT, right: d.AlignmentType.RIGHT, center: d.AlignmentType.CENTER }[node.align?.[i] ?? "left"] ?? d.AlignmentType.LEFT);
    return new d.Table({
      width: { size: 100, type: d.WidthType.PERCENTAGE },
      rows: node.children.map((row, r) => new d.TableRow({
        tableHeader: r === 0,
        children: Array.from({ length: width }, (_, c) => new d.TableCell({
          ...(r === 0 ? { shading: { type: d.ShadingType.CLEAR, fill: "E7E6E6", color: "auto" } } : {}),
          children: [new d.Paragraph({ alignment: align(c), children: inline(shown?.[r]?.[c]?.formula ? [{ type: "text", value: shown[r][c].text }] : row.children[c]?.children ?? [], r === 0 ? { bold: true } : {}) })],
        })),
      })),
    });
  };
  const block = (n: Node, f: Frame, level: number): (Docx.Paragraph | Docx.Table)[] => {
    switch (n.type) {
      case "heading": return [para(inline(n.children), f, { heading: HEADINGS[n.depth - 1] })];
      case "paragraph": return [para(inline(n.children), f)];
      case "list": {
        // The list's own level: a nested ordered list starts counting at its start on that level, not on the first.
        const own = Math.max(0, level);
        const reference = newList(n, own);
        return n.children.flatMap((it) => item(it, reference, own, f));
      }
      case "blockquote": return quote(n, f, level);
      case "thematicBreak": return [para([], f, { border: { bottom: { style: d.BorderStyle.SINGLE, size: 6, color: "999999", space: 1 } } })];
      case "table": return [table(n), new d.Paragraph({})];
      case "code": {
        const lang = n.lang?.toLowerCase();
        const kind = fenceKind(n.lang ?? "");
        const embed = kind ? parseFence(kind, n.value.split("\n")) : null;
        if (embed) {
          counts.embeds++;
          return [para([text(placeholderOf(embed), { italics: true })], f)];
        }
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
  // A definition nothing refers to has no place in Word's footnotes, so its text goes at the end.
  for (const [id, def] of noteDefs) {
    if (noteIds.has(id)) continue;
    children.push(para([text(`[^${def.label ?? id}]: `, {})], { indent: 0 }), ...blocks(def.children, { indent: 0 }));
  }

  if (counts.math) report.push(`Math (${counts.math}) is written as its TeX source`);
  if (counts.sources) report.push(`Diagrams (${counts.sources}) are written as their source, because the picture could not be taken`);
  if (counts.queries) report.push(`Queries (${counts.queries}) are written as their source`);
  if (counts.pages) report.push(`Embedded pages (${counts.pages}) are written as their name`);
  if (counts.embeds) report.push(`Embeds (${counts.embeds}: PDF pages, drawings, note cards, code ranges, diagrams) are written as a placeholder line`);
  if (counts.columns) report.push(`Columns (${counts.columns}) are written stacked, one after another as titled quotes`);
  if (counts.plain) report.push(`Links to other pages (${counts.plain}) are plain text`);
  if (counts.html) report.push(`HTML written in the page (${counts.html}) is left out`);

  const levels = (ordered: boolean, start: number, from: number): Docx.ILevelsOptions[] => Array.from({ length: 9 }, (_, level) => ({
    level,
    format: ordered ? d.LevelFormat.DECIMAL : d.LevelFormat.BULLET,
    text: ordered ? `%${level + 1}.` : ["•", "◦", "▪"][level % 3],
    alignment: d.AlignmentType.START,
    ...(ordered && level === from ? { start } : {}),
    style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } },
  }));
  const doc = new d.Document({
    title: input.title,
    creator: "Hivemind",
    numbering: { config: numbering.map((n) => ({ reference: n.reference, levels: levels(n.ordered, n.start ?? 1, n.level) })) },
    ...(Object.keys(footnotes).length ? { footnotes } : {}),
    sections: [{ children }],
  });
  return { bytes: new Uint8Array(await d.Packer.toArrayBuffer(doc)), report };
}

/** What a picture node names: its path from the notebook's root, or why there is none. `label` is how the report names it. */
function pictureName(node: Node, input: DocxInput, defs: Map<string, string>): { path: string; label: string } | { path: null; label: string; why: string } {
  if (node.type === "embed") {
    const embed = parseEmbed(`![[${node.value}]]`);
    const src = embed?.kind === "picture" ? embed.src : node.value;
    const path = findFile(src, input.files, input.folder);
    return path ? { path, label: src } : { path: null, label: src, why: "no file of that name is in the notebook" };
  }
  const url = node.type === "image" ? node.url : node.type === "imageReference" ? defs.get(node.identifier) : undefined;
  if (url === undefined) return { path: null, label: "", why: "it is not a picture" };
  if (isWebUrl(url)) return { path: null, label: url, why: "pictures from the web are not loaded" };
  const path = linkedFile(url, input.folder, input.files);
  return path ? { path, label: url } : { path: null, label: url, why: "it is not a file of the notebook" };
}
