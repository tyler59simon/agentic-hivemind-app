// The word and character counts of the status line (OBS-1 stage D), counted the way Obsidian's word-count plugin reports them:
// front matter is not counted; the Markdown source is counted as written (no marks are stripped); a word is a run of
// non-space characters that holds a letter or a digit, and each Han, Hiragana, Katakana or Hangul character is a word of its
// own (those scripts have no spaces); a character is one Unicode code point, spaces included and line breaks left out.
import { frontBlock } from "../notes/frontmatter";

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const WORDY = /[\p{L}\p{N}]/u;

export interface Counts { words: number; characters: number }

/** `text` without its front matter block, when it has one. */
export function withoutFront(text: string): string {
  const front = frontBlock(text);
  if (!front) return text;
  const at = text.indexOf("\n", front.close);
  return at < 0 ? "" : text.slice(at + 1);
}

/** Words and characters of `text`. `front` skips the front matter (a whole page; not a selection). */
export function countText(text: string, front = false): Counts {
  const body = front ? withoutFront(text) : text;
  let words = 0;
  const rest = body.replace(CJK, () => { words++; return " "; });
  for (const token of rest.split(/\s+/)) if (token && WORDY.test(token)) words++;
  const flat = body.replace(/[\r\n]/g, "");
  // A code point is one character, so a surrogate pair counts once.
  const pairs = flat.match(/[\ud800-\udbff][\udc00-\udfff]/g)?.length ?? 0;
  return { words, characters: flat.length - pairs };
}
