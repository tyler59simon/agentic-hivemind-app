// The Tags view's tree (OBS-1 stage D): `a/b/c` is `c` under `b` under `a`, as in Obsidian's tag pane. A node's count is the
// number of pages that use the tag or any tag below it, each page once, so a page tagged `a` and `a/b` counts once under `a`.

export interface TagNode {
  /** The last part of the tag (`b` for `a/b`). */
  name: string;
  /** The whole tag (`a/b`), which is what a search for the node asks for. */
  tag: string;
  /** Pages that use this tag or one below it. */
  count: number;
  /** Pages that use exactly this tag (0 when the node only exists as a parent). */
  own: number;
  children: TagNode[];
}

/** The tree of the tags of `pages` (each page's tags, lower case), most used first, then by name. */
export function buildTagTree(pages: { tags: string[] }[]): TagNode[] {
  interface Work { name: string; tag: string; below: Set<number>; own: Set<number>; children: Map<string, Work> }
  const root = new Map<string, Work>();
  pages.forEach((page, id) => {
    for (const tag of new Set(page.tags)) {
      let level = root;
      let path = "";
      for (const part of tag.split("/")) {
        if (!part) continue;
        path = path ? `${path}/${part}` : part;
        let node = level.get(part);
        if (!node) { node = { name: part, tag: path, below: new Set(), own: new Set(), children: new Map() }; level.set(part, node); }
        node.below.add(id);
        level = node.children;
      }
      // `level` is now the children of the last part; its owner holds the page as its own.
      const owner = path ? find(root, path) : undefined;
      owner?.own.add(id);
    }
  });
  function find(level: Map<string, Work>, path: string): Work | undefined {
    let node: Work | undefined;
    let at = level;
    for (const part of path.split("/")) { node = at.get(part); if (!node) return undefined; at = node.children; }
    return node;
  }
  const done = (level: Map<string, Work>): TagNode[] =>
    [...level.values()]
      .map((w): TagNode => ({ name: w.name, tag: w.tag, count: w.below.size, own: w.own.size, children: done(w.children) }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return done(root);
}
