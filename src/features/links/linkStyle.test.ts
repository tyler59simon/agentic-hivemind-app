// NS-9A: the links a vault's settings ask for, and that a notebook with no vault keeps the links Hivemind has always written.
import { describe, expect, it } from "vitest";
import { linkStyleOf, linkTo, type LinkStyle } from "./linkStyle";

const files = ["Inbox.md", "Plans/Q1.md", "Plans/Notes.md", "Archive/Notes.md", "assets/shot.png", "Plans/img/shot.png", "Plans/spec.pdf", "Plans/Q2.hmdoc"];
const style = (markdown: boolean, format: LinkStyle["format"]): LinkStyle => ({ markdown, format });

describe("the style a vault asks for", () => {
  it("is none for a notebook that is not a vault, and Obsidian's own otherwise", () => {
    expect(linkStyleOf(undefined)).toBeNull();
    expect(linkStyleOf({ vault: false, useMarkdownLinks: true, newLinkFormat: "absolute" })).toBeNull();
    expect(linkStyleOf({ vault: true, useMarkdownLinks: false, newLinkFormat: "shortest" })).toEqual(style(false, "shortest"));
    expect(linkStyleOf({ vault: true, useMarkdownLinks: true, newLinkFormat: "relative" })).toEqual(style(true, "relative"));
    expect(linkStyleOf({ vault: true, useMarkdownLinks: false, newLinkFormat: "absolute" })).toEqual(style(false, "absolute"));
  });
});

describe("a link to a file", () => {
  // [style, file, written in, link]
  const table: [string, LinkStyle | null, string, string, string][] = [
    ["no vault: the Markdown picture link of today, relative to the page", null, "Plans/img/shot.png", "Plans/Q1.md", "![shot.png](img/shot.png)"],
    ["no vault: from the root", null, "assets/shot.png", "Inbox.md", "![shot.png](assets/shot.png)"],
    ["no vault: up and over, and spaces escaped", null, "assets/My shot (1).png", "Plans/Q1.md", "![My shot (1).png](../assets/My%20shot%20%281%29.png)"],
    ["no vault: a file that is not a picture", null, "Plans/spec.pdf", "Plans/Q1.md", "[spec.pdf](spec.pdf)"],
    ["wiki, shortest: a name no other file has", style(false, "shortest"), "Plans/spec.pdf", "Inbox.md", "[[spec.pdf]]"],
    ["wiki, shortest: a picture embeds", style(false, "shortest"), "Plans/img/new.png", "Inbox.md", "![[new.png]]"],
    ["wiki, shortest: a taken name takes its path", style(false, "shortest"), "assets/shot.png", "Inbox.md", "![[assets/shot.png]]"],
    ["wiki, shortest: a page drops .md", style(false, "shortest"), "Plans/Q1.md", "Inbox.md", "[[Q1]]"],
    ["wiki, shortest: pages that share a name take their path", style(false, "shortest"), "Archive/Notes.md", "Inbox.md", "[[Archive/Notes]]"],
    ["wiki, shortest: a page the tree does not list yet counts as unique", style(false, "shortest"), "Plans/New.md", "Inbox.md", "[[New]]"],
    ["wiki, shortest: a rich page keeps its extension", style(false, "shortest"), "Plans/Q2.hmdoc", "Inbox.md", "[[Q2.hmdoc]]"],
    ["wiki, relative", style(false, "relative"), "assets/shot.png", "Plans/Q1.md", "![[../assets/shot.png]]"],
    ["wiki, relative: the same folder", style(false, "relative"), "Plans/Notes.md", "Plans/Q1.md", "[[Notes]]"],
    ["wiki, absolute", style(false, "absolute"), "Plans/Notes.md", "Inbox.md", "[[Plans/Notes]]"],
    ["Markdown, shortest: a name no other file has", style(true, "shortest"), "Plans/spec.pdf", "Inbox.md", "[spec.pdf](spec.pdf)"],
    ["Markdown, shortest: a taken name takes its path", style(true, "shortest"), "assets/shot.png", "Plans/Q1.md", "![shot.png](assets/shot.png)"],
    ["Markdown, shortest: a page keeps .md in the path, not in the text", style(true, "shortest"), "Plans/Q1.md", "Inbox.md", "[Q1](Q1.md)"],
    ["Markdown, relative", style(true, "relative"), "Plans/img/shot.png", "Plans/Q1.md", "![shot.png](img/shot.png)"],
    ["Markdown, absolute: escaped", style(true, "absolute"), "Plans/Q1 plan.md", "Inbox.md", "[Q1 plan](Plans/Q1%20plan.md)"],
  ];
  it.each(table)("%s", (_why, s, path, from, link) => {
    expect(linkTo(s, path, from, files)).toBe(link);
  });
});
