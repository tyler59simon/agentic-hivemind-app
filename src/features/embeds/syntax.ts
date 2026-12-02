// The Markdown syntax of the embeds (MD-1 stage C), as pure functions of text so Live, Reading and the exports agree.
//
//   ![[x.pdf#page=3&rect=x,y,w,h]]   a page of a PDF, with an optional region (PDF user-space numbers)
//   ![[x.excalidraw]]                a drawing
//   > [!gallery] Title               a callout whose lines are picture embeds (drawn in `gallery.ts` terms by the views)
//   ```note / ```code / ```diagram   fences of `key: value` lines
//
// A key this file does not know is kept when a fence is written again and is otherwise ignored. A required key that is
// missing or unreadable gives a short message that the block shows in place of the embed; nothing here throws.
import { MAX_GALLERY, MAX_RANGE_LINES, SLUG } from "./limits";
import type { PdfRect } from "./pdf";

// ---- PDF pages and drawings ----

export const isPdf = (path: string) => /\.pdf$/i.test(path);
export const isDrawing = (path: string) => /\.excalidraw$/i.test(path);

export interface PdfFragment { page: number; rect?: PdfRect; problem?: string }

/** The part of `![[x.pdf#...]]` after the `#`: `page=3` and `rect=x,y,w,h`, joined with `&`. Another key is ignored. A
 *  page or rect that cannot be read is named in `problem`, and the page then stays what it could be read as. */
export function parsePdfFragment(fragment: string): PdfFragment {
  let page = 1;
  let rect: PdfRect | undefined;
  let problem: string | undefined;
  for (const part of fragment.split("&")) {
    const eq = part.indexOf("=");
    const key = (eq < 0 ? part : part.slice(0, eq)).trim().toLowerCase();
    const value = eq < 0 ? "" : part.slice(eq + 1).trim();
    if (key === "page") {
      if (/^[1-9]\d{0,5}$/.test(value)) page = Number(value);
      else problem = "The page must be a whole number from 1, as in #page=3.";
    } else if (key === "rect") {
      const nums = value.split(",").map((n) => (n.trim() === "" ? NaN : Number(n)));
      if (nums.length === 4 && nums.every(Number.isFinite) && nums[2] > 0 && nums[3] > 0) rect = { x: nums[0], y: nums[1], w: nums[2], h: nums[3] };
      else problem = "The region must be four numbers x,y,w,h with a width and a height above 0, as in #page=3&rect=50,600,300,120.";
    }
  }
  return { page, ...(rect ? { rect } : {}), ...(problem ? { problem } : {}) };
}

/** The target of a PDF embed: `x.pdf#page=3`, with `&rect=x,y,w,h` for a region. Page 1 without a region is the bare file. */
export function pdfTarget(file: string, page: number, rect?: PdfRect): string {
  const r = rect ? `&rect=${[rect.x, rect.y, rect.w, rect.h].map((n) => String(Math.round(n * 100) / 100)).join(",")}` : "";
  return page === 1 && !rect ? file : `${file}#page=${page}${r}`;
}

/** The name an embed uses for the file at `path` (from the notebook's root): its file name when no other file has that
 *  name, else the whole path. */
export function wikiName(path: string, files: readonly string[]): string {
  const name = path.split("/").pop() ?? path;
  const same = files.filter((f) => (f.split("/").pop() ?? f).toLowerCase() === name.toLowerCase() && f !== path);
  return same.length ? path : name;
}

// ---- Fences ----

export const FENCE_KINDS = ["note", "code", "diagram"] as const;
export type FenceKind = (typeof FENCE_KINDS)[number];

/** The fence kind an info string names (`note`, `code` or `diagram`, as its first word), or null. */
export function fenceKind(info: string): FenceKind | null {
  const word = info.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  return (FENCE_KINDS as readonly string[]).includes(word) ? (word as FenceKind) : null;
}

const KEY_LINE = /^(\s*)([A-Za-z][\w-]*)\s*:\s?(.*?)\s*$/;

/** The `key: value` lines of a fence body, keys lowercased, in order. A line that is not one is skipped. */
export function parseKeys(lines: readonly string[]): [string, string][] {
  const out: [string, string][] = [];
  for (const line of lines) {
    const m = KEY_LINE.exec(line);
    if (m) out.push([m[2].toLowerCase(), m[3]]);
  }
  return out;
}

/** `lines` with each key in `changes` set to its value (or removed for null) where it stands, and the keys it had not
 *  met added at the end. Every other line, an unknown key too, stays as it was. */
export function setKeys(lines: readonly string[], changes: Record<string, string | null>): string[] {
  const left = new Map(Object.entries(changes));
  const out: string[] = [];
  for (const line of lines) {
    const m = KEY_LINE.exec(line);
    const key = m?.[2].toLowerCase();
    if (!m || !key || !left.has(key)) { out.push(line); continue; }
    const value = left.get(key)!;
    left.delete(key);
    if (value !== null) out.push(`${m[1]}${m[2]}: ${value}`);
  }
  for (const [key, value] of left) if (value !== null) out.push(`${key}: ${value}`);
  return out;
}

/** The lines of a whole fence: the opening line, the body and the closing line. */
export const fenceLines = (kind: FenceKind, body: readonly string[]) => [`\`\`\`${kind}`, ...body, "```"];

export type FenceSpec =
  | { kind: "note"; ref: string; title: string }
  | { kind: "code"; file: string; from: number; to: number; sha256: string; title: string }
  | { kind: "diagram"; system: string; view: string; title: string }
  | { kind: "error"; fence: FenceKind; message: string };

const LINES = /^(\d{1,8})(?:\s*-\s*(\d{1,8}))?$/;
/** A diagram's path in its system's manifest: relative, with no `..`. */
const manifestPath = (v: string) => v.length > 0 && v.length <= 300 && !v.includes("\\") && !v.startsWith("/") && !/^[A-Za-z]:/.test(v) && v.split("/").every((p) => p && p !== "." && p !== "..");

/** The key whose line makes a fence of each kind an embed. Without it the fence is an ordinary code block: people write
 *  ```code and ```note fences for plain text. */
const REQUIRED: Record<FenceKind, string> = { note: "ref", code: "file", diagram: "system" };

/** What a fence of `kind` with this body shows: null when it has no line for the kind's required key (it is an ordinary
 *  code block), an `error` when a key is there but unreadable or another required key is missing. */
export function parseFence(kind: FenceKind, body: readonly string[]): FenceSpec | null {
  if (!parseKeys(body).some(([k, v]) => k === REQUIRED[kind] && v.trim() !== "")) return null;
  const keys = new Map<string, string>();
  for (const [k, v] of parseKeys(body)) if (!keys.has(k)) keys.set(k, v);
  const title = keys.get("title") ?? "";
  const error = (message: string): FenceSpec => ({ kind: "error", fence: kind, message });
  if (kind === "note") {
    const ref = (keys.get("ref") ?? "").trim();
    // A ref goes to the memory command as an argument, so one that starts with `-` would be read as an option.
    if (ref.startsWith("-")) return error("This note reference is not valid.");
    return { kind, ref, title };
  }
  if (kind === "code") {
    const file = (keys.get("file") ?? "").trim();
    if (/[\\:*?"<>|\u0000-\u001f]/.test(file) || file.startsWith("/")) return error(`${file} is not a path inside the notebook.`);
    const m = LINES.exec((keys.get("lines") ?? "").trim());
    if (!m) return error("A code block needs a line `lines: 10-40` (or one line number).");
    const from = Number(m[1]), to = m[2] === undefined ? from : Number(m[2]);
    if (from < 1) return error("Line numbers start at 1.");
    if (to < from) return error("The last line is before the first.");
    if (to - from + 1 > MAX_RANGE_LINES) return error(`A range holds at most ${MAX_RANGE_LINES} lines.`);
    const sha256 = (keys.get("sha256") ?? "").trim().toLowerCase();
    if (sha256 && !/^[0-9a-f]{64}$/.test(sha256)) return error("sha256 must be 64 hexadecimal digits.");
    return { kind, file, from, to, sha256, title };
  }
  const system = (keys.get("system") ?? "").trim();
  const view = (keys.get("view") ?? "").trim();
  if (!system || !view) return error("A diagram block needs the lines `system: <system>` and `view: <view>`.");
  if (!SLUG.test(system)) return error(`${system} is not a system name.`);
  if (!manifestPath(view)) return error(`${view} is not a diagram path.`);
  return { kind, system, view, title };
}

/** The `key: value` changes that make a fence of `kind` say what a dialog picked; a key with no value is removed. */
export function fenceChanges(kind: FenceKind, pick: Record<string, unknown>): Record<string, string | null> {
  const title = typeof pick.title === "string" && pick.title.trim() ? pick.title.trim() : null;
  if (kind === "note") return { ref: String(pick.ref ?? ""), title: title && title !== pick.ref ? title : null };
  if (kind === "code") {
    const from = Number(pick.from), to = Number(pick.to);
    return { file: String(pick.file ?? ""), lines: from === to ? String(from) : `${from}-${to}`, sha256: String(pick.sha256 ?? ""), title };
  }
  return { system: String(pick.system ?? ""), view: String(pick.path ?? ""), title };
}

/** The fence lines (opening, body, closing) for a dialog's pick. `body` is an existing fence's lines to keep the keys the
 *  dialog does not know. */
export function fenceFor(kind: FenceKind, pick: Record<string, unknown>, body: readonly string[] = []): string[] {
  return fenceLines(kind, setKeys(body, fenceChanges(kind, pick)));
}

/** Put container marks back: `first` before the first line and `rest` before each other one. */
export const withMarks = (lines: readonly string[], first: string, rest: string) => lines.map((l, i) => (i === 0 ? first : rest) + l).join("\n");

/** What stands in the place of a list marker on the lines after it: spaces of its width. */
export const continuation = (lead: string) => lead.replace(/[-*+]|\d+[.)]/g, (m) => " ".repeat(m.length));

// ---- Galleries ----

/** The title a `[!gallery]` callout shows by default, which is not written. */
export const GALLERY_TITLE = "Gallery";

/** The lines of a gallery callout (without container marks): `[!gallery] Title` and a picture embed for each file. */
export function galleryLines(title: string, names: readonly string[]): string[] {
  const t = title.trim();
  return [`> [!gallery]${t && t !== GALLERY_TITLE ? ` ${t}` : ""}`, ...names.slice(0, MAX_GALLERY).map((n) => `> ![[${n}]]`)];
}
