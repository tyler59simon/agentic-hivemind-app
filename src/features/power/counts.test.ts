import { describe, expect, it } from "vitest";
import { countText } from "./counts";

describe("countText", () => {
  it("counts words as runs of text with a letter or digit, and characters without line breaks", () => {
    expect(countText("hello world")).toEqual({ words: 2, characters: 11 });
    expect(countText("one\ntwo  three\r\n")).toEqual({ words: 3, characters: 13 });
    expect(countText("- [ ] task *bold* ---\n# Title")).toEqual({ words: 3, characters: 28 });
    expect(countText("")).toEqual({ words: 0, characters: 0 });
  });

  it("skips the front matter of a page, but not of a selection", () => {
    const page = "---\ntitle: A long title\ntags: [x]\n---\nBody here";
    expect(countText(page, true)).toEqual({ words: 2, characters: 9 });
    expect(countText(page).words).toBeGreaterThan(2);
    expect(countText("---\ntitle: x\n", true).words).toBe(2);
  });

  it("counts each Han, kana or Hangul character as a word, and a code point once", () => {
    expect(countText("日本語です")).toEqual({ words: 5, characters: 5 });
    expect(countText("Hello 世界 ok 한국")).toEqual({ words: 6, characters: 14 });
    expect(countText("a 😀 b")).toEqual({ words: 2, characters: 5 });
  });
});
