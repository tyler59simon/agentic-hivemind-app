// MD-1 stage C: the syntax of the Markdown embeds, as pure functions.
import { describe, expect, it } from "vitest";
import { parseEmbed } from "../editor/rich/parse";
import {
  continuation, fenceFor, fenceKind, galleryLines, parseFence, parseKeys, parsePdfFragment, pdfTarget, setKeys, wikiName, withMarks,
} from "./syntax";

describe("PDF embeds", () => {
  it("reads the page and the region", () => {
    expect(parsePdfFragment("page=3")).toEqual({ page: 3 });
    expect(parsePdfFragment("page=3&rect=10,20,300,120.5")).toEqual({ page: 3, rect: { x: 10, y: 20, w: 300, h: 120.5 } });
    expect(parsePdfFragment("")).toEqual({ page: 1 });
    expect(parsePdfFragment("height=300&page=2")).toEqual({ page: 2 });
  });

  it("names a bad page or region and keeps what it could read", () => {
    expect(parsePdfFragment("page=0").problem).toMatch(/whole number/);
    expect(parsePdfFragment("page=abc")).toMatchObject({ page: 1, problem: expect.stringMatching(/page/) });
    expect(parsePdfFragment("page=2&rect=1,2,3")).toMatchObject({ page: 2, problem: expect.stringMatching(/four numbers/) });
    expect(parsePdfFragment("rect=1,2,0,5").problem).toMatch(/width and a height/);
    expect(parsePdfFragment("rect=a,b,c,d").rect).toBeUndefined();
  });

  it("is a pdf embed, with the page and region, and a plain file is page 1", () => {
    expect(parseEmbed("![[x.pdf#page=3]]")).toEqual({ kind: "pdf", file: "x.pdf", page: 3 });
    expect(parseEmbed("![[docs/X.PDF#page=3&rect=1,2,3,4]]")).toEqual({ kind: "pdf", file: "docs/X.PDF", page: 3, rect: { x: 1, y: 2, w: 3, h: 4 } });
    expect(parseEmbed("![[x.pdf]]")).toEqual({ kind: "pdf", file: "x.pdf", page: 1 });
    expect(parseEmbed("![[x.pdf#page=nope]]")).toMatchObject({ kind: "pdf", page: 1, problem: expect.any(String) });
    // A page named like a PDF only by its heading stays a page embed.
    expect(parseEmbed("![[Plan#x.pdf]]")).toMatchObject({ kind: "page", target: "Plan" });
  });

  it("writes the target back", () => {
    expect(pdfTarget("x.pdf", 1)).toBe("x.pdf");
    expect(pdfTarget("x.pdf", 3)).toBe("x.pdf#page=3");
    expect(pdfTarget("x.pdf", 3, { x: 1, y: 2.5, w: 3, h: 4 })).toBe("x.pdf#page=3&rect=1,2.5,3,4");
    expect(pdfTarget("x.pdf", 1, { x: 1, y: 2, w: 3, h: 4 })).toBe("x.pdf#page=1&rect=1,2,3,4");
  });
});

describe("drawing embeds", () => {
  it("is a drawing embed", () => {
    expect(parseEmbed("![[Drawing 1.excalidraw]]")).toEqual({ kind: "drawing", file: "Drawing 1.excalidraw" });
    expect(parseEmbed("![[a/b.excalidraw]]")).toEqual({ kind: "drawing", file: "a/b.excalidraw" });
  });
});

describe("fences", () => {
  it("knows the three kinds by the first word", () => {
    expect(fenceKind("note")).toBe("note");
    expect(fenceKind(" CODE ")).toBe("code");
    expect(fenceKind("diagram extra")).toBe("diagram");
    expect(fenceKind("mermaid")).toBeNull();
    expect(fenceKind("")).toBeNull();
  });

  it("reads key: value lines and skips others", () => {
    expect(parseKeys(["file: src/a.ts", "# comment", "Lines : 10-40", "", "x:y"])).toEqual([["file", "src/a.ts"], ["lines", "10-40"], ["x", "y"]]);
  });

  it("parses a note", () => {
    expect(parseFence("note", ["ref: sandbox:ab12cd34"])).toEqual({ kind: "note", ref: "sandbox:ab12cd34", title: "" });
    expect(parseFence("note", ["ref: Plan", "title: The plan", "future: kept"])).toEqual({ kind: "note", ref: "Plan", title: "The plan" });
    expect(parseFence("note", [])).toBeNull();
    expect(parseFence("note", ["just some words", "title: x"])).toBeNull();
    expect(parseFence("note", ["ref:"])).toBeNull();
    expect(parseFence("note", ["ref: --help"])).toMatchObject({ kind: "error" });
  });

  it("parses a code range with its hash", () => {
    const sha = "a".repeat(64);
    expect(parseFence("code", ["file: src/app.ts", "lines: 10-40", `sha256: ${sha}`, "title: Entry"]))
      .toEqual({ kind: "code", file: "src/app.ts", from: 10, to: 40, sha256: sha, title: "Entry" });
    expect(parseFence("code", ["file: a.ts", "lines: 7"])).toMatchObject({ from: 7, to: 7, sha256: "" });
    expect(parseFence("code", ["lines: 1-2"])).toBeNull();
    expect(parseFence("code", ["print(1)"])).toBeNull();
    expect(parseFence("code", ["file: a.ts"])).toMatchObject({ kind: "error", message: expect.stringContaining("lines") });
    expect(parseFence("code", ["file: a.ts", "lines: 9-3"])).toMatchObject({ kind: "error" });
    expect(parseFence("code", ["file: a.ts", "lines: 0-3"])).toMatchObject({ kind: "error" });
    expect(parseFence("code", ["file: a.ts", "lines: 1-500"])).toMatchObject({ kind: "error", message: expect.stringContaining("200") });
    expect(parseFence("code", ["file: a.ts", "lines: 1", "sha256: nope"])).toMatchObject({ kind: "error" });
    expect(parseFence("code", ["file: C:\\x.ts", "lines: 1"])).toMatchObject({ kind: "error" });
  });

  it("parses a diagram", () => {
    expect(parseFence("diagram", ["system: my-app", "view: diagrams/context.svg"])).toEqual({ kind: "diagram", system: "my-app", view: "diagrams/context.svg", title: "" });
    expect(parseFence("diagram", ["view: a.png"])).toBeNull();
    expect(parseFence("diagram", ["system: my-app"])).toMatchObject({ kind: "error" });
    expect(parseFence("diagram", ["system: My App", "view: a.svg"])).toMatchObject({ kind: "error" });
    expect(parseFence("diagram", ["system: a", "view: ../secret"])).toMatchObject({ kind: "error" });
  });

  it("sets keys where they stand and keeps unknown keys and other lines", () => {
    const body = ["file: a.ts", "# mine", "future: 1", "lines: 1-2"];
    expect(setKeys(body, { lines: "5-6", sha256: "abc", title: null })).toEqual(["file: a.ts", "# mine", "future: 1", "lines: 5-6", "sha256: abc"]);
    expect(setKeys(["title: x", "ref: a"], { title: null })).toEqual(["ref: a"]);
  });

  it("writes what a dialog picked, keeping what it does not know", () => {
    expect(fenceFor("note", { ref: "Plan", title: "Plan" })).toEqual(["```note", "ref: Plan", "```"]);
    expect(fenceFor("note", { ref: "sandbox:1", title: "The plan" }, ["ref: old", "extra: 1"])).toEqual(["```note", "ref: sandbox:1", "extra: 1", "title: The plan", "```"]);
    expect(fenceFor("code", { file: "a.ts", from: 3, to: 3, sha256: "h", title: "" })).toEqual(["```code", "file: a.ts", "lines: 3", "sha256: h", "```"]);
    expect(fenceFor("diagram", { system: "s", path: "d/x.svg", title: "T" })).toEqual(["```diagram", "system: s", "view: d/x.svg", "title: T", "```"]);
  });

  it("puts container marks back", () => {
    expect(withMarks(["a", "b", "c"], "- ", "  ")).toBe("- a\n  b\n  c");
    expect(continuation("> - ")).toBe(">   ");
    expect(continuation("12. ")).toBe("    ");
  });
});

describe("galleries and names", () => {
  it("writes a gallery callout, leaving out the default title", () => {
    expect(galleryLines("", ["a.png", "b/c.png"])).toEqual(["> [!gallery]", "> ![[a.png]]", "> ![[b/c.png]]"]);
    expect(galleryLines("Gallery", ["a.png"])[0]).toBe("> [!gallery]");
    expect(galleryLines("Trip", ["a.png"])[0]).toBe("> [!gallery] Trip");
  });

  it("names a file by its file name unless another file has it", () => {
    expect(wikiName("img/a.png", ["img/a.png", "b.png"])).toBe("a.png");
    expect(wikiName("img/a.png", ["img/a.png", "old/A.png"])).toBe("img/a.png");
  });
});
