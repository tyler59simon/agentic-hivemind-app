// The quick switcher's reading of what is typed (OBS-1 stage C), as Obsidian's: `Page#` lists a page's headings, `Page#^` its
// blocks, and what follows the `#` or `^` narrows the list. Anything else is a search for a page by name or alias.
export type Typed =
  | { kind: "pages" }
  | { kind: "headings"; page: string; filter: string }
  | { kind: "blocks"; page: string; filter: string };

export function readTyped(query: string): Typed {
  const at = query.indexOf("#");
  // A `#` with no page before it is a plain search (Obsidian's own switcher has no heading search across pages).
  if (at <= 0 || !query.slice(0, at).trim()) return { kind: "pages" };
  const page = query.slice(0, at).trim();
  const rest = query.slice(at + 1);
  return rest.startsWith("^") ? { kind: "blocks", page, filter: rest.slice(1).trim() } : { kind: "headings", page, filter: rest.trim() };
}
