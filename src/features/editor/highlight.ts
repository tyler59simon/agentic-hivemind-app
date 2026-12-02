// The colours of the editor's text and of code in fences. Live (CodeMirror) and Reading (PageView, through
// `highlightCode`) both read `codeTokens`, so a fence is coloured the same in both.
import { HighlightStyle, LanguageDescription } from "@codemirror/language";
import { highlightTree, tagHighlighter, tags as t, type Tag } from "@lezer/highlight";

interface CodeToken { name: string; tags: Tag[]; color: string; fontWeight?: string }

/** Token groups with their colours, as Live draws them (the diff view's colours). */
export const codeTokens: CodeToken[] = [
  { name: "keyword", tags: [t.keyword, t.modifier], color: "var(--accent)", fontWeight: "600" },
  { name: "string", tags: [t.string, t.regexp], color: "var(--syntax-string)" },
  { name: "comment", tags: [t.comment], color: "var(--muted)" },
  { name: "atom", tags: [t.number, t.bool, t.null, t.atom], color: "var(--teal)" },
  { name: "type", tags: [t.typeName, t.className, t.namespace], color: "var(--syntax-type)" },
  { name: "fn", tags: [t.function(t.variableName), t.function(t.propertyName), t.propertyName, t.tagName, t.attributeName], color: "var(--syntax-fn)" },
];

export const editorHighlight = HighlightStyle.define([
  { tag: t.heading1, fontSize: "1.55em", fontWeight: "700" },
  { tag: t.heading2, fontSize: "1.3em", fontWeight: "700" },
  { tag: t.heading3, fontSize: "1.15em", fontWeight: "700" },
  { tag: [t.heading4, t.heading5, t.heading6], fontWeight: "700" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: t.monospace, fontFamily: "var(--font-mono)", fontSize: "0.92em" },
  { tag: t.link, color: "var(--accent)" },
  { tag: t.url, color: "var(--muted)" },
  { tag: [t.processingInstruction, t.contentSeparator, t.quote], color: "var(--muted)" },
  // Code inside a page's fences (NS-3A), colored as in the diff view. Without these the nested languages parse but
  // draw nothing.
  ...codeTokens.map(({ tags, color, fontWeight }) => ({ tag: tags, color, ...(fontWeight ? { fontWeight } : {}) })),
]);

const highlighter = tagHighlighter(codeTokens.map(({ name, tags }) => ({ tag: tags, class: name })));

/** Fences longer than this are not highlighted. */
export const HIGHLIGHT_LIMIT = 100_000;

/** A piece of a fence and, when it is a token, its inline style. */
export interface CodePart { text: string; style?: { color: string; fontWeight?: string } }

let list: Promise<readonly LanguageDescription[]> | null = null;
const languageList = () => (list ??= import("@codemirror/language-data").then((m) => m.languages));

/** The language a fence's info word names, matched as Live matches it (`ts`, `typescript`, `JavaScript`); null when
 *  there is none. Loads the language list on first use. */
export async function fenceLanguage(name: string): Promise<LanguageDescription | null> {
  return LanguageDescription.matchLanguageName(await languageList(), name, true);
}

/** Whether a fence of this size and language word is worth highlighting at all. */
export const worthHighlighting = (name: string | undefined, source: string) => !!name && source.length <= HIGHLIGHT_LIMIT;

/** The fence's text cut into parts with Live's colours, or null when the language is unknown, fails to load, or the
 *  fence is over `HIGHLIGHT_LIMIT`. */
export async function highlightCode(name: string, source: string): Promise<CodePart[] | null> {
  if (!worthHighlighting(name, source)) return null;
  try {
    const found = await fenceLanguage(name);
    if (!found) return null;
    const tree = (await found.load()).language.parser.parse(source);
    const parts: CodePart[] = [];
    let at = 0;
    highlightTree(tree, highlighter, (from, to, cls) => {
      if (from > at) parts.push({ text: source.slice(at, from) });
      // A range can carry several classes; the first is the most specific.
      const token = codeTokens.find((c) => c.name === cls.split(" ")[0]);
      parts.push({ text: source.slice(from, to), style: token && { color: token.color, ...(token.fontWeight ? { fontWeight: token.fontWeight } : {}) } });
      at = to;
    });
    if (at < source.length) parts.push({ text: source.slice(at) });
    return parts;
  } catch {
    return null;
  }
}
