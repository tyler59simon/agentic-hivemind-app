// Safe HTML in Reading view (MD-1 A). A page may hold raw HTML. Reading draws a small allowlist and shows every other
// tag as the text it was written as: nothing is dropped silently and nothing else becomes an element. Comments are
// dropped. The plugin turns mdast `html` nodes into elements (through `data.hName`), so no HTML parser, `rehype-raw` or
// innerHTML is involved and nothing can run.
interface Node { type: string; value?: string; children?: Node[]; data?: { hName?: string; hProperties?: Record<string, unknown> } }

/** Tag name to the attributes it may carry (all others make the tag literal text). */
const ALLOWED: Record<string, readonly string[]> = {
  details: ["open"], summary: [], kbd: [], sub: [], sup: [], u: [], mark: [], ins: [], del: [], small: [], abbr: ["title"], span: [], div: [],
};
const VOID = new Set(["br"]);

const TOKEN = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:\s+[^\s"'<>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/g;
const ATTR = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

interface Frame { tag: string; source: string; props: Record<string, unknown>; children: Node[] }

/** The attributes of an open tag when every one is allowed for `tag`, else null. */
function attributes(tag: string, text: string): Record<string, unknown> | null {
  const props: Record<string, unknown> = {};
  for (const m of text.matchAll(ATTR)) {
    const name = m[1].toLowerCase();
    if (!ALLOWED[tag].includes(name)) return null;
    props[name] = name === "open" ? true : (m[2] ?? m[3] ?? m[4] ?? "");
  }
  return props;
}

const element = (tag: string, props: Record<string, unknown>, children: Node[]): Node => ({ type: "safeHtml", data: { hName: tag, hProperties: props }, children });

/** Rebuild the children of one parent: html nodes become elements, the rest stay where they are. Tags may open in one
 *  html node and close in a later sibling (`<details>`, a paragraph, `</details>`). */
function rebuild(parent: Node) {
  const kids = parent.children;
  if (!kids) return;
  const out: Node[] = [];
  const stack: Frame[] = [];
  const put = (n: Node) => (stack.length ? stack[stack.length - 1].children : out).push(n);
  const literal = (text: string) => put({ type: "text", value: text });
  // An element that never closed gives back its tag as text, followed by what it held.
  const unwind = (to: number) => {
    while (stack.length > to) {
      const f = stack.pop()!;
      const target = stack.length ? stack[stack.length - 1].children : out;
      target.push({ type: "text", value: f.source }, ...f.children);
    }
  };
  for (const kid of kids) {
    if (kid.type !== "html") {
      if (kid.children) rebuild(kid);
      put(kid);
      continue;
    }
    const value = kid.value ?? "";
    let at = 0;
    for (const m of value.matchAll(TOKEN)) {
      const text = value.slice(at, m.index);
      // Blank space between block tags is layout, not content.
      if (text && (text.trim() || !text.includes("\n"))) literal(text);
      at = m.index + m[0].length;
      if (m[0].startsWith("<!--")) continue;
      const tag = m[2].toLowerCase();
      if (m[1]) {
        const open = stack.map((f) => f.tag).lastIndexOf(tag);
        if (open < 0) { literal(m[0]); continue; }
        unwind(open + 1);
        const f = stack.pop()!;
        put(element(f.tag, f.props, f.children));
      } else if (tag === "br" && !m[3].trim()) {
        put({ type: "break" });
      } else if (tag in ALLOWED && !VOID.has(tag) && !m[4]) {
        const props = attributes(tag, m[3]);
        if (props) stack.push({ tag, source: m[0], props, children: [] });
        else literal(m[0]);
      } else literal(m[0]);
    }
    const rest = value.slice(at);
    if (rest && (rest.trim() || !rest.includes("\n"))) literal(rest);
  }
  unwind(0);
  parent.children = out;
}

/** remark plugin: draw the allowlisted HTML as elements and every other tag as text. */
export function remarkSafeHtml() {
  return (tree: Node) => rebuild(tree);
}
