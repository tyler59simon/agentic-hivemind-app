// OBS-1 stage C: the front matter block is not Markdown, so its closing `---` is no Setext underline and its lines hold no blocks.
import { describe, expect, it } from "vitest";
import { blockRanges, headingList } from "./parse";

const page = "---\naliases: [Master plan]\ntags: x\n---\n# Roadmap\nIntro ^intro\n\nSetext\n======\n";

describe("front matter", () => {
  it("is skipped by the heading and block lists, and positions stay offsets into the whole page", () => {
    const heads = headingList(page);
    expect(heads.map((h) => h.title)).toEqual(["Roadmap", "Setext"]);
    expect(page.slice(heads[0].from, heads[0].from + 9)).toBe("# Roadmap");
    const [block] = blockRanges(page);
    expect(block.id).toBe("intro");
    expect(page.slice(block.from, block.to)).toBe("Intro ^intro");
  });

  it("leaves a page without a closed block alone", () => {
    expect(headingList("---\nnot closed\n# Title\n").map((h) => h.title)).toEqual(["Title"]);
    expect(headingList("# Title\n---\n").map((h) => h.title)).toEqual(["Title"]);
  });
});
