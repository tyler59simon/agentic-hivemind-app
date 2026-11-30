// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import section from "./fixtures/onenote-section.htm?raw";
import { cleanName, findPart, htmlPages, mhtPages, pageTitle, partSrc, shownParts, splitPages } from "./onenote";
import type { PartInfo } from "../../lib/importer";

const base = "file:///C:/Export/Meetings.htm";
const part = (index: number, location: string, mime = "image/png", cid: string | null = null): PartInfo => ({ index, location, cid, mime, size: 10 });
const parts = [
  part(0, "file:///C:/Export/Meetings_files/image001.png"),
  part(1, "file:///C:/Export/Meetings_files/image002.png"),
  part(2, "file:///C:/Export/Meetings_files/image003.jpg", "image/jpeg"),
  part(3, "file:///C:/Export/Meetings_files/image004.wmz", "image/x-wmz"),
];

describe("a OneNote .mht section", () => {
  let warnings: string[];
  let pages: ReturnType<typeof mhtPages>;
  beforeEach(() => {
    warnings = [];
    pages = mhtPages({ name: "Meetings", html: [{ location: base, cid: null, html: section }], root: 0, parts }, warnings);
  });

  it("splits at page breaks and titles each page from its first line or heading", () => {
    expect(pages.map((p) => p.title)).toEqual(["Kickoff", "Retro what went well", "Follow-ups"]);
  });

  it("points pictures at their parts, adds VML pictures without a fallback once, and reports the rest", () => {
    expect(pages[0].html).toContain(`src="${partSrc(0)}"`);
    const second = pages[1].html;
    expect(second.match(new RegExp(partSrc(1), "g"))).toHaveLength(1);
    expect(second).toContain(`<img src="${partSrc(2)}" alt="Sketch">`);
    expect(second).not.toContain("missing.png");
    expect(second).not.toContain(partSrc(3));
    expect(warnings).toEqual([
      "Meetings: the picture missing.png is not in the export, so it was left out",
      "Meetings: the picture image004.wmz is image/x-wmz, which Hivemind does not attach, so it was left out",
    ]);
  });

  it("converts each page with the paste pipeline, lists and tables included", async () => {
    const { htmlToMarkdown } = await import("../editor/rich/pasteHtml");
    const first = await htmlToMarkdown(pages[0].html, { pictures: /^cid:hivemind-part-/ });
    expect(first.markdown).toContain("1. Budget\n2. Timeline");
    expect(first.images).toEqual([{ token: "HIVEMINDIMAGE0X", src: partSrc(0), alt: "Whiteboard photo" }]);
    const second = await htmlToMarkdown(pages[1].html, { pictures: /^cid:hivemind-part-/ });
    expect(second.markdown).toContain("| Owner | Item |");
    expect(second.images.map((i) => i.src)).toEqual([partSrc(1), partSrc(2)]);
  });

  it("says when a section has no page breaks", () => {
    const w: string[] = [];
    const one = mhtPages({ name: "Solo", html: [{ location: null, cid: null, html: "<p>Only page</p>" }], root: 0, parts: [] }, w);
    expect(one).toHaveLength(1);
    expect(w).toEqual(["Solo: no page breaks were found, so the section became one page"]);
  });
});

describe("finding a picture's part", () => {
  it("by cid, relative location, or a file name only one part has", () => {
    const cid = part(5, "x.png", "image/png", "image001.png@01DA");
    expect(findPart("cid:IMAGE001.PNG@01DA", null, [cid])).toBe(cid);
    expect(findPart("Meetings_files/image002.png", base, parts)).toBe(parts[1]);
    expect(findPart("Meetings_files\\IMAGE003.JPG", null, parts)).toBe(parts[2]);
    const twins = [part(0, "a/pic.png"), part(1, "b/pic.png")];
    expect(findPart("pic.png", null, twins)).toBeUndefined();
  });
});

describe("review fixes", () => {
  it("a picture reused by VML on a later page gets its own img", () => {
    const html = `<p><img src="a.png"></p><br style="page-break-before:always"><p><v:shape><v:imagedata src="a.png"/></v:shape></p>`;
    const w: string[] = [];
    const pages = mhtPages({ name: "S", html: [{ location: null, cid: null, html }], root: 0, parts: [part(0, "a.png")] }, w);
    expect(pages.map((p) => (p.html.match(/<img /g) ?? []).length)).toEqual([1, 1]);
  });

  it("a web address the file holds is attached; one it does not hold stays a link", () => {
    const html = `<p>x</p><img src="https://example.com/a.png"><img src="https://example.com/b.png">`;
    const pages = mhtPages({ name: "S", html: [{ location: null, cid: null, html }], root: 0, parts: [part(4, "https://example.com/a.png")] }, []);
    expect(pages[0].html).toContain(`src="${partSrc(4)}"`);
    expect(pages[0].html).toContain('src="https://example.com/b.png"');
  });

  it("device names get a prefix", () => {
    expect(cleanName("AUX")).toBe("_AUX");
    expect(cleanName("con.notes")).toBe("_con.notes");
    expect(cleanName("Console")).toBe("Console");
  });
});

describe("frames", () => {
  it("a frameset page shows the pages its frames load", () => {
    const html = [
      { location: "file:///C:/E/S.htm", cid: null, html: '<frameset><frame src="S_files/p1.htm"><frame src="S_files/p2.htm"></frameset>' },
      { location: "file:///C:/E/S_files/p2.htm", cid: null, html: "<p>two</p>" },
      { location: "file:///C:/E/S_files/p1.htm", cid: null, html: "<p>one</p>" },
    ];
    expect(shownParts(html, 0).map((h) => h.html)).toEqual(["<p>one</p>", "<p>two</p>"]);
  });
});

describe("names", () => {
  it("cleans titles for file names", () => {
    expect(cleanName('  Plan: Q1/Q2 "draft" [v2] #tag?  ')).toBe("Plan Q1 Q2 draft v2 tag");
    expect(cleanName("a".repeat(100))).toHaveLength(80);
    expect(cleanName("...")).toBe("");
    expect(pageTitle("<p> </p><img src=x>", "Fallback 3")).toBe("Fallback 3");
  });

  it("skips empty pages", () => {
    const doc = new DOMParser().parseFromString('<p>a</p><hr class="hm-page-break"><p> </p><hr class="hm-page-break"><p>b</p>', "text/html");
    expect(splitPages(doc.body)).toEqual(["<p>a</p>", "<p>b</p>"]);
  });
});

describe("a OneNote .docx section", () => {
  it("mammoth's page breaks split the pages, and pictures come as data URLs", async () => {
    const { Document, Packer, Paragraph, TextRun, PageBreak, HeadingLevel, ImageRun } = await import("docx");
    const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
    const doc = new Document({ sections: [{ children: [
      new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun("First page")] }),
      new Paragraph({ children: [new ImageRun({ type: "png", data: png, transformation: { width: 10, height: 10 } })] }),
      new Paragraph({ children: [new PageBreak()] }),
      new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun("Second page")] }),
      new Paragraph({ children: [new TextRun("Body text")] }),
    ] }] });
    const buffer = await Packer.toBuffer(doc);
    const { docxToHtml } = await import("./docx");
    const { html, warnings } = await docxToHtml(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer);
    expect(warnings).toEqual([]);
    const w: string[] = [];
    const pages = htmlPages("Plans", html, w);
    expect(pages.map((p) => p.title)).toEqual(["First page", "Second page"]);
    expect(pages[0].html).toMatch(/<img src="data:image\/png;base64,/);
    expect(w).toEqual([]);
  });
});

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
