// Tag rename (OBS-1 stage D2): `#old` becomes `#new` in every page, its children with it (`#old/child` becomes `#new/child`, as in
// Obsidian), in the text and in the front matter's `tags`. `renameInText` finds tags by the index's rule (`tagSpans`) and reads
// the front matter the way the index does (`front_tags` in `src-tauri/src/notes_index/links.rs`), so it changes what the index
// lists as that tag and nothing else: never a code span, a fence, indented code, a link, an address or a block id.
// `planTagRename` reads the pages and counts what would change; `applyTagRename` writes them, each page only while it has the
// bytes the plan read.
import { GFM, parser as baseParser } from "@lezer/markdown";
import { richSyntax } from "../editor/rich/syntax";
import { frontBlock } from "../notes/frontmatter";
import { isTagName, tagKey, tagSpans } from "./tagRule";

/** What a rename changed in one text. */
export interface Renamed { text: string; inline: number; front: number }

/** Whether the lower-case tag `tag` is `from` or one of the tags below it. */
const under = (tag: string, from: string) => tag === from || tag.startsWith(`${from}/`);

/** `name` with the part that spelled `from` (compared without letter case) spelled `to` instead; null when `name` is not under it. */
function respell(name: string, from: string, to: string): string | null {
  const key = name.toLowerCase();
  if (!under(key, from)) return null;
  const size = [...from].length;
  const head = [...name].slice(0, size).join("");
  if (head.toLowerCase() !== from) return null;
  return to + name.slice(head.length);
}

/** One front matter entry as written (quotes, `#` and spacing around the name kept): the entry with the tag respelled, or null. */
function fixItem(raw: string, from: string, to: string): string | null {
  const m = /^(\s*["']*\s*#*\s*)([\s\S]*?)(\s*["']*\s*)$/.exec(raw);
  if (!m || !m[2]) return null;
  const name = respell(m[2], from, to);
  return name === null ? null : `${m[1]}${name}${m[3]}`;
}

/** The block's lines with the `tags` entries respelled, and how many entries changed. */
function renameFront(front: string, from: string, to: string): { text: string; count: number } {
  let count = 0;
  let listing = false;
  const fix = (raw: string) => { const next = fixItem(raw, from, to); if (next === null) return raw; count++; return next; };
  const lines = front.split("\n").map((whole) => {
    const cr = whole.endsWith("\r") ? "\r" : "";
    const line = cr ? whole.slice(0, -1) : whole;
    const key = line.startsWith("tags:") ? "tags:" : line.startsWith("tag:") ? "tag:" : "";
    if (key) {
      const rest = line.slice(key.length);
      const m = /^(\s*\[*)([\s\S]*?)(\]*\s*)$/.exec(rest)!;
      listing = m[2].trim() === "";
      const value = m[2];
      const next = value.includes(",") ? value.split(",").map(fix).join(",") : value.replace(/\S+/g, fix);
      return key + m[1] + next + m[3] + cr;
    }
    if (listing && line.trimStart().startsWith("-") && /^[ -]/.test(line)) {
      const m = /^(\s*-+\s*)([\s\S]*)$/.exec(line)!;
      return m[1] + fix(m[2]) + cr;
    }
    if (line.trim() && !/^[ \t]/.test(line)) listing = false;
    return whole;
  });
  return { text: lines.join("\n"), count };
}

/** Which lines of `lines` (from `first`) are page text: not in a fence or in indented code. The same reading as `inPlainText` in
 *  `src/features/links/rewrite.ts`. */
function textLines(lines: string[], first: number): boolean[] {
  const plain = new Array<boolean>(lines.length).fill(false);
  let fence: { ch: string; size: number } | null = null;
  let inList = false, prevBlank = true, codeRun = false;
  for (let i = first; i < lines.length; i++) {
    const l = lines[i].replace(/\r$/, "");
    const f = /^(`{3,}|~{3,})(.*)$/.exec(l.trimStart());
    if (f) {
      const [ch, size] = [f[1][0], f[1].length];
      if (!fence) { fence = { ch, size }; prevBlank = false; continue; }
      if (fence.ch === ch && size >= fence.size && !f[2].trim()) { fence = null; prevBlank = false; continue; }
    }
    if (fence) continue;
    if (!l.trim()) { prevBlank = true; codeRun = false; continue; }
    const indented = l.startsWith("\t") || l.startsWith("    ");
    const code: boolean = indented && !inList && (prevBlank || codeRun);
    if (!indented) inList = /^\s*([-*+]|\d+[.)])[ \t]/.test(l);
    codeRun = code;
    prevBlank = false;
    plain[i] = !code;
  }
  return plain;
}

const parser = baseParser.configure([GFM, richSyntax]);
/** Nodes whose text is never a tag: code of every kind (also inside a quote or a list item, and spans over several lines), raw
 *  HTML and comments, and math. */
const SKIP = new Set(["FencedCode", "CodeBlock", "InlineCode", "HTMLBlock", "HTMLTag", "CommentBlock", "Comment", "InlineMath", "BlockMath", "ProcessingInstructionBlock"]);

/** The ranges of `text` that are not page text, read from the whole document's syntax tree. */
function skipRanges(text: string): [number, number][] {
  const out: [number, number][] = [];
  parser.parse(text).iterate({ enter: (n) => { if (SKIP.has(n.name)) { out.push([n.from, n.to]); return false; } } });
  return out;
}

/** `text` with the tag `from` and the tags below it renamed to `to` (both without `#`; `from` in lower case). */
export function renameInText(text: string, from: string, to: string): Renamed {
  let head = "";
  let body = text;
  let front = 0;
  const block = frontBlock(text);
  if (block) {
    const closeEnd = text.indexOf("\n", block.close);
    const end = closeEnd < 0 ? text.length : closeEnd + 1;
    const fixed = renameFront(text.slice(block.from, block.close), from, to);
    // `renameFront` works on the lines between the fences; the fences and everything after stay as they were.
    head = text.slice(0, block.from) + fixed.text + text.slice(block.close, end);
    body = text.slice(end);
    front = fixed.count;
  }
  const lines = body.split("\n");
  const plain = textLines(lines, 0);
  const skip = body.includes("#") ? skipRanges(body) : [];
  const inSkip = (a: number, b: number) => skip.some(([f, t]) => a < t && b > f);
  let inline = 0;
  let offset = 0;
  const out = lines.map((line, i) => {
    const base = offset;
    offset += line.length + 1;
    if (!plain[i] || !line.includes("#")) return line;
    let next = "";
    let at = 0;
    for (const span of tagSpans(line)) {
      if (!under(span.tag, from) || inSkip(base + span.from, base + span.to)) continue;
      const name = respell(line.slice(span.from + 1, span.to), from, to);
      if (name === null) continue;
      next += line.slice(at, span.from + 1) + name;
      at = span.to;
      inline++;
    }
    return at ? next + line.slice(at) : line;
  });
  return { text: head + out.join("\n"), inline, front };
}

// ---- the plan --------------------------------------------------------------------------------------------------------------

/** One page the rename changes. `sha256` is the page's hash when it was read: the page is written only while it still has it. */
export interface PagePlan { notebook: string; path: string; title: string; sha256: string; inline: number; front: number; open: boolean }
export interface Skipped { notebook: string; path: string; why: string }
export interface TagPlan {
  from: string;
  to: string;
  pages: PagePlan[];
  /** Occurrences the rename changes, in text and in front matter. */
  inline: number;
  front: number;
  /** Pages the index lists with the tag whose text shows no change (the tag only in code, say), and pages that could not be read. */
  unchanged: number;
  skipped: Skipped[];
  /** Pages that already use the new tag or one below it: the rename merges into it. */
  merged: number;
  /** The tags below `from` that follow it. */
  children: string[];
}

/** What the plan and the write need from the app, so they can be tested without it. */
export interface TagIo {
  /** The indexed pages and their tags. */
  pages: () => Promise<{ notebook: string; path: string; title: string; tags: string[] }[]>;
  /** The page as the document session holds it, when it is open; null when it is not. */
  open: (notebook: string, path: string) => { text: string; sha256: string } | "busy" | null;
  read: (notebook: string, path: string) => Promise<{ text: string; sha256: string; size: number; mtimeMs: number; format: unknown; binary: boolean; readOnly: string | null }>;
  save: (notebook: string, path: string, text: string, pre: { sha256: string; size: number; mtimeMs: number }, format: unknown) => Promise<"saved" | "stale" | "gone">;
  /** Change an open page as an unsaved edit. */
  edit: (notebook: string, path: string, text: string) => void;
  /** Called after a page was written to disk, so an open tab follows it. */
  written: (notebook: string, path: string) => void;
}

const isPage = (path: string) => /\.(md|markdown)$/i.test(path);

/** Why `to` cannot be the new name, or null. */
export function refuseName(from: string, to: string): string | null {
  const name = to.trim().replace(/^#/, "");
  if (!isTagName(name)) return "A tag name has letters, digits, _, - and / (for a tag below another), at least one letter, and no space.";
  if (name.startsWith("/") || name.endsWith("/") || name.includes("//")) return "A tag name cannot start or end with / or have an empty part (//).";
  if (tagKey(name) === from) return "That is the tag's name already.";
  return null;
}

/** What renaming `#from` to `#to` would change: every notebook's pages the index lists with the tag or one below it, read now. */
export async function planTagRename(fromTag: string, toTag: string, io: TagIo): Promise<TagPlan> {
  const from = tagKey(fromTag);
  const to = toTag.trim().replace(/^#/, "");
  const all = await io.pages();
  const plan: TagPlan = {
    from, to, pages: [], inline: 0, front: 0, unchanged: 0, skipped: [], children: [],
    merged: all.filter((p) => p.tags.some((t) => under(t, tagKey(to)))).length,
  };
  const kids = new Set<string>();
  for (const page of all) {
    const hit = page.tags.filter((t) => under(t, from));
    if (!hit.length) continue;
    hit.filter((t) => t !== from).forEach((t) => kids.add(t));
    const { notebook, path } = page;
    if (!isPage(path)) { plan.skipped.push({ notebook, path, why: "it is not a Markdown page" }); continue; }
    try {
      const open = io.open(notebook, path);
      if (open === "busy") { plan.skipped.push({ notebook, path, why: "it is not ready to edit" }); continue; }
      let text: string, sha256: string;
      if (open) ({ text, sha256 } = open);
      else {
        const loaded = await io.read(notebook, path);
        if (loaded.binary || loaded.readOnly) { plan.skipped.push({ notebook, path, why: loaded.readOnly ?? "it is not a text file" }); continue; }
        ({ text, sha256 } = loaded);
      }
      const done = renameInText(text, from, to);
      if (!done.inline && !done.front) { plan.unchanged++; continue; }
      plan.pages.push({ notebook, path, title: page.title, sha256, inline: done.inline, front: done.front, open: !!open });
      plan.inline += done.inline;
      plan.front += done.front;
    } catch (e) {
      plan.skipped.push({ notebook, path, why: String(e instanceof Error ? e.message : e) });
    }
  }
  plan.children = [...kids].sort();
  return plan;
}

export interface TagResult { updated: PagePlan[]; edited: PagePlan[]; skipped: Skipped[] }

/** Write the plan page by page. An open page changes as an unsaved edit of its document session (the user saves it, as with the
 *  Link button of an unlinked mention); another page is written on disk with the save command's stale check and the history
 *  source `tags`. A page whose bytes are not the ones the plan read is skipped and reported, and so is one that is not ready. */
export async function applyTagRename(plan: TagPlan, io: TagIo): Promise<TagResult> {
  const out: TagResult = { updated: [], edited: [], skipped: [] };
  for (const page of plan.pages) {
    const skip = (why: string) => out.skipped.push({ notebook: page.notebook, path: page.path, why });
    try {
      const open = io.open(page.notebook, page.path);
      if (open === "busy") { skip("it is not ready to edit"); continue; }
      if (open) {
        if (open.sha256 !== page.sha256) { skip("it changed after Hivemind read it"); continue; }
        const next = renameInText(open.text, plan.from, plan.to);
        if (!next.inline && !next.front) { skip("its tags already say what they should"); continue; }
        io.edit(page.notebook, page.path, next.text);
        out.edited.push(page);
        continue;
      }
      const loaded = await io.read(page.notebook, page.path);
      if (loaded.binary || loaded.readOnly) { skip(loaded.readOnly ?? "it is not a text file"); continue; }
      if (loaded.sha256 !== page.sha256) { skip("it changed after Hivemind read it"); continue; }
      const next = renameInText(loaded.text, plan.from, plan.to);
      if (next.text === loaded.text) { skip("its tags already say what they should"); continue; }
      const done = await io.save(page.notebook, page.path, next.text, { sha256: loaded.sha256, size: loaded.size, mtimeMs: loaded.mtimeMs }, loaded.format);
      if (done === "saved") { out.updated.push(page); io.written(page.notebook, page.path); }
      else skip(done === "stale" ? "it changed while the tag was renamed" : "it was deleted");
    } catch (e) {
      skip(String(e instanceof Error ? e.message : e));
    }
  }
  return out;
}
