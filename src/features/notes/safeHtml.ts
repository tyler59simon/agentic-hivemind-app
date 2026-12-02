// Safe HTML in Reading view (MD-1 A). A page may hold raw HTML. Reading draws a small allowlist and shows every other
// tag as the text it was written as: nothing is dropped silently and nothing else becomes an element. Comments are
// dropped. The plugin turns mdast `html` nodes into elements (through `data.hName`), so no HTML parser, `rehype-raw` or
// innerHTML is involved and nothing can run.
interface Node { type: string; value?: string; children?: Node[]; data?: { hName?: string; hProperties?: Record<string, unknown> } }

/** Tag name to the attributes it may carry (all others make the tag literal text). A Map, so `constructor` and other
 *  inherited names are not tags. */
const ALLOWED = new Map<string, readonly string[]>(Object.entries({
  details: ["open"], summary: [], kbd: [], sub: [], sup: [], u: [], mark: [], ins: [], del: [], small: [], abbr: ["title"], span: [], div: [],
}));
const VOID = new Set(["br"]);
/** Tags that lay out blocks: blank space beside them is layout, not content. */
const BLOCK = new Set(["details", "summary", "div"]);

const TOKEN = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:\s+[^\s"'<>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/g;
const ATTR = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/** An open element. `literal` marks an opener that was rejected (a disallowed attribute): it still pairs with its closer,
 *  so the closer cannot close an outer element, but both are drawn as text. */
interface Frame { tag: string; source: string; props: Record<string, unknown>; children: Node[]; literal?: boolean }

/** The attributes of an open tag when every one is allowed for `tag`, else null. */
function attributes(tag: string, text: string): Record<string, unknown> | null {
  const allowed = ALLOWED.get(tag) ?? [];
  const props: Record<string, unknown> = {};
  for (const m of text.matchAll(ATTR)) {
    const name = m[1].toLowerCase();
    if (!allowed.includes(name)) return null;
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
    // Blank space with a line break in it is layout beside a block tag and at the start or end of the block, and one
    // space between inline content.
    let blank = false;
    let afterBlock = true;
    const settle = (nextBlock: boolean) => {
      if (blank && !afterBlock && !nextBlock) literal(" ");
      blank = false;
    };
    const text = (t: string) => {
      if (!t) return;
      if (t.trim() || !t.includes("\n")) { settle(false); literal(t); afterBlock = false; } else blank = true;
    };
    for (const m of value.matchAll(TOKEN)) {
      text(value.slice(at, m.index));
      at = m.index + m[0].length;
      if (m[0].startsWith("<!--")) continue;
      const tag = m[2].toLowerCase();
      settle(BLOCK.has(tag));
      afterBlock = BLOCK.has(tag);
      if (m[1]) {
        // A closing tag with attributes or a slash is not a closing tag.
        const open = m[3].trim() || m[4] ? -1 : stack.map((f) => f.tag).lastIndexOf(tag);
        if (open < 0) { literal(m[0]); continue; }
        unwind(open + 1);
        const f = stack.pop()!;
        if (f.literal) {
          put({ type: "text", value: f.source });
          for (const c of f.children) put(c);
          literal(m[0]);
        } else put(element(f.tag, f.props, f.children));
      } else if (tag === "br" && !m[3].trim()) {
        put({ type: "break" });
      } else if (ALLOWED.has(tag) && !VOID.has(tag) && !m[4]) {
        const props = attributes(tag, m[3]);
        stack.push({ tag, source: m[0], props: props ?? {}, children: [], literal: !props });
      } else literal(m[0]);
    }
    text(value.slice(at));
  }
  unwind(0);
  parent.children = out;
}

/** remark plugin: draw the allowlisted HTML as elements and every other tag as text. */
export function remarkSafeHtml() {
  return (tree: Node) => rebuild(tree);
}
