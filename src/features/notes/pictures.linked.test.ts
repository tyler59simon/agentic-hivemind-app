// NS-9A: Markdown link paths as a vault writes them, in Obsidian's order: the page's folder, the root, then the only file so named.
import { describe, expect, it } from "vitest";
import { findFile, linkedFile, pictureUrl } from "./pictures";

const base = "http://hmfile.localhost/g1/";

describe("linkedFile", () => {
  const files = ["Inbox.md", "Plans/A.md", "Plans/shot.png", "Plans/img/new.png", "assets/shot.png", "assets/only.png", "Elsewhere/Q1.md", "Other/Q1.md", "Other/dup.png", "Third/dup.png"];
  const table: [string, string, string, string | null][] = [
    ["from the page's folder first", "shot.png", "Plans", "Plans/shot.png"],
    ["a path from the root when the page's folder has none", "assets/shot.png", "Plans", "assets/shot.png"],
    ["a bare name that only one file has", "only.png", "Plans", "assets/only.png"],
    ["a path end that only one file has", "img/new.png", "Inbox-folder", "Plans/img/new.png"],
    ["escapes decoded, and the file's own letter case", "ASSETS/Only%2Epng", "Plans", "assets/only.png"],
    ["a bare name two files have is not guessed: the page-relative path stays", "dup.png", "Plans", "Plans/dup.png"],
    ["a path to nothing stays page-relative", "gone.png", "Plans", "Plans/gone.png"],
    ["relative links climb", "../assets/only.png", "Plans", "assets/only.png"],
    ["a link that climbs above the root names nothing", "../../assets/only.png", "Plans", null],
    ["no web or absolute path", "https://example.com/a.png", "Plans", null],
  ];
  it.each(table)("%s", (_why, src, folder, want) => {
    expect(linkedFile(src, folder, files)).toBe(want);
  });

  it("is the page-relative path when the notebook's files are not known", () => {
    expect(linkedFile("assets/shot.png", "Plans", [])).toBe("Plans/assets/shot.png");
  });

  it("gives a picture its URL from the root or by name, and never one outside the grant", () => {
    expect(pictureUrl("assets/shot%20x.png", base, "Plans", ["assets/shot x.png"])).toBe(`${base}assets/shot%20x.png`);
    expect(pictureUrl("only.png", base, "Plans", files)).toBe(`${base}assets/only.png`);
    expect(pictureUrl("../../x.png", base, "Plans", files)).toBeNull();
  });
});

describe("findFile with a relative name", () => {
  const files = ["Plans/A.md", "assets/shot.png", "Plans/img/new.png", "shot.png"];
  it("reads . and .. from the page's folder, and names nothing above the root", () => {
    expect(findFile("../assets/shot.png", files, "Plans")).toBe("assets/shot.png");
    expect(findFile("./img/new.png", files, "Plans")).toBe("Plans/img/new.png");
    expect(findFile("../../assets/shot.png", files, "Plans")).toBeNull();
    expect(findFile("../shot.png", files, "")).toBeNull();
    // Only the file at that path: no search by name.
    expect(findFile("../new.png", files, "Plans/img")).toBeNull();
    // A name without dots is read as before.
    expect(findFile("shot.png", files, "Plans")).toBe("shot.png");
  });
});
