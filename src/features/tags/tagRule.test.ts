// The tag rule shared with the index (`src-tauri/src/notes_index/links.rs`). The first two cases are the Rust tests' own strings
// (`tags_need_a_boundary_and_a_letter` and `code_holds_text_but_no_links_tags_or_headings`), so a change to one rule shows up in both.
import { describe, expect, it } from "vitest";
import { isTagName, tagSpans } from "./tagRule";

const tags = (text: string) => text.split("\n").flatMap((line) => tagSpans(line).map((s) => s.tag));

describe("tagSpans", () => {
  it("needs a boundary and a character that is not a digit (the index's test string)", () => {
    expect(tags("A #one, (#two/sub) a#three #123 #4/5 url.com/#frag &#39; #Mixed_Case-x\n# Heading #notatag")).toEqual(["one", "two/sub", "mixed_case-x", "notatag"]);
  });

  it("finds tags outside code spans only (the index's test string, one line at a time)", () => {
    expect(tags("Inline `[[no]] #no` and [[yes]] #yes")).toEqual(["yes"]);
    expect(tags("``a ` #no`` #yes")).toEqual(["yes"]);
  });

  it("gives the span of the # and the name in UTF-16 units, after a character outside the first plane", () => {
    expect(tagSpans("a #b/c, 😀 #d")).toEqual([{ from: 2, to: 6, tag: "b/c" }, { from: 11, to: 13, tag: "d" }]);
  });

  it("leaves a trailing slash or dash out of the tag, and reads unicode letters", () => {
    expect(tagSpans("#plan/ #done- #日本語 #1-2")).toMatchObject([{ tag: "plan", to: 5 }, { tag: "done", to: 12 }, { tag: "日本語" }, { tag: "1-2" }]);
  });

  it("does not take tags from links, addresses, html, escapes, footnote marks or block ids", () => {
    expect(tags("[[Page#Heading]] and ![[pic.png#x]] [text #in](https://x.org/#frag) <a href=\"#top\"> https://x.org/a")).toEqual(["in"]);
    expect(tags("\\#escaped [^1] text ^block-id #real")).toEqual(["real"]);
    expect(tags("see https://example.com/#anchor and #tag")).toEqual(["tag"]);
    expect(tags("paragraph ^abc#def")).toEqual([]);
  });

  it("treats the text after other text as not the start of a line", () => {
    expect(tagSpans("#x", "a")).toEqual([]);
    expect(tagSpans("#x", " ")).toHaveLength(1);
  });
});

describe("isTagName", () => {
  it("accepts a name the rule reads whole, with or without #", () => {
    expect(isTagName("plan/q1")).toBe(true);
    expect(isTagName("#plan")).toBe(true);
    for (const bad of ["", "#", "123", "a b", "a//b", "a/", "x#y", "`x`"]) expect(isTagName(bad), bad).toBe(false);
  });
});
