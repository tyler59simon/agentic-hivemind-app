// What a bookmark of a tab, a heading or a block names, and what opening one does (DOCOS-1H B).
import { beforeEach, describe, expect, it, vi } from "vitest";

const disk = { text: "# Disk\n\nSaved ^x\n" };
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async (cmd: string) => (cmd === "file_read" ? { ...disk, sha256: "", size: 0, mtimeMs: 0, format: {}, readOnly: null, binary: false } : null)) }));
const { anchorAt, bookmarkOfTab, openBookmark, searchBookmark } = await import("./bookmarkActions");
const { useWorkspace } = await import("../../workspace/store");
const { useNotesSearch } = await import("../search/store");
const { useTreeReveal } = await import("../../lib/bookmarks");
const { keyOf, useDocuments } = await import("../../documents/store");

const ref = { notebook: "nb", path: "Plans/Q1.md" };
const text = ["# Plans", "", "Intro line", "", "## Risks", "", "A risk that matters ^risk-1", "", "- item one", "- item two ^two", "", "Plain paragraph", "second line ^para", "", "Tail text"].join("\n");
const at = (needle: string) => text.indexOf(needle);

describe("the heading or block at the cursor", () => {
  it("names the block id on the cursor paragraph or list item", () => {
    expect(anchorAt(ref, text, at("A risk"))).toMatchObject({ kind: "block", sub: "risk-1", notebook: "nb", path: "Plans/Q1.md" });
    expect(anchorAt(ref, text, at("item two"))).toMatchObject({ kind: "block", sub: "two" });
    // The id ends the last line of the paragraph.
    expect(anchorAt(ref, text, at("Plain"))).toMatchObject({ kind: "block", sub: "para" });
  });
  it("falls back to the heading the cursor sits under", () => {
    expect(anchorAt(ref, text, at("item one"))).toMatchObject({ kind: "heading", sub: "Risks", title: "Q1 > Risks" });
    expect(anchorAt(ref, text, at("Intro"))).toMatchObject({ kind: "heading", sub: "Plans" });
  });
  it("is null above the first heading when there is no block id", () => {
    expect(anchorAt(ref, "plain words\n\n# Later", 3)).toBeNull();
  });
});

describe("bookmarks of tabs and searches", () => {
  it("makes a file bookmark of a file tab, with a loose file grant as its notebook, and a note bookmark of a note tab", () => {
    expect(bookmarkOfTab({ id: "t", kind: "file", file: ref, title: "Q1" })).toEqual({ kind: "file", title: "Q1", notebook: "nb", path: "Plans/Q1.md" });
    expect(bookmarkOfTab({ id: "t", kind: "file", file: { notebook: "@ab", path: "x.txt" } })).toMatchObject({ title: "x.txt", notebook: "@ab" });
    expect(bookmarkOfTab({ id: "t", kind: "note", ref: "work:1", title: "Plan" })).toEqual({ kind: "note", title: "Plan", ref: "work:1" });
    expect(bookmarkOfTab({ id: "t", kind: "new-note" })).toBeNull();
    expect(bookmarkOfTab(undefined)).toBeNull();
  });
  it("names a search by its trimmed words", () => {
    expect(searchBookmark("  tax rules ")).toEqual({ kind: "search", title: "Search: tax rules", query: "tax rules" });
  });
});

describe("opening a bookmark", () => {
  beforeEach(() => useWorkspace.setState({ panes: [{ id: "p", tabs: [], active: null }], focused: "p", dirty: {} }));
  it("opens a file in a tab", () => {
    openBookmark({ kind: "file", title: "Q1", ...ref });
    expect(useWorkspace.getState().panes[0].tabs.map((t) => t.file)).toEqual([ref]);
  });
  it("opens a note by its reference", () => {
    openBookmark({ kind: "note", title: "Plan", ref: "work:1" });
    expect(useWorkspace.getState().panes[0].tabs[0]).toMatchObject({ kind: "note", ref: "work:1" });
  });
  it("puts the words of a search in the search box, and asks the tree to show a folder", () => {
    openBookmark({ kind: "search", title: "Search: tax", query: "tax" });
    expect(useNotesSearch.getState()).toMatchObject({ query: "tax", open: true });
    openBookmark({ kind: "folder", title: "Plans", notebook: "nb", path: "Plans" });
    expect(useTreeReveal.getState().target).toMatchObject({ notebook: "nb", path: "Plans" });
  });
});

describe("the block under the cursor, as the parser reads the page (B06)", () => {
  it("does not take the id of a later paragraph across a heading", () => {
    expect(anchorAt(ref, "Intro line\n# Head\nbody ^b", 3)).toBeNull();
  });
  it("takes the innermost block, and one before an id that stands alone", () => {
    const nested = "- outer ^o\n  - inner ^i\n\n| a |\n| - |\n\n^tbl\n";
    expect(anchorAt(ref, nested, nested.indexOf("inner"))).toMatchObject({ kind: "block", sub: "i" });
    expect(anchorAt(ref, nested, nested.indexOf("outer"))).toMatchObject({ kind: "block", sub: "o" });
    expect(anchorAt(ref, nested, nested.indexOf("| a"))).toMatchObject({ kind: "block", sub: "tbl" });
  });
});

describe("revealing a heading or block", () => {
  const key = keyOf(ref);
  const seed = (text: string) => useDocuments.setState({ docs: { [key]: { status: "dirty", base: null, text, version: 1 } } } as never);
  const settle = () => new Promise((r) => setTimeout(r, 20));
  beforeEach(() => useWorkspace.setState({ panes: [{ id: "p", tabs: [], active: null }], focused: "p", dirty: {}, reveal: null }));

  it("reads the open page with its unsaved edits, not the saved file (B04)", async () => {
    seed("# Plans\n\n## Typed but unsaved\n");
    openBookmark({ kind: "heading", title: "h", ...ref, sub: "Typed but unsaved" });
    await settle();
    expect(useWorkspace.getState().reveal).toMatchObject({ line: 2 });
  });

  it("finds a block id in the page, not inside a code fence (B06)", async () => {
    seed("```\nfake ^id1\n```\n\nreal ^id1\n");
    openBookmark({ kind: "block", title: "b", ...ref, sub: "id1" });
    await settle();
    expect(useWorkspace.getState().reveal).toMatchObject({ line: 4 });
  });

  it("reveals in the tab it opened beside the old one, not the first tab with the page (B05a)", async () => {
    seed("# Plans\n\n## Risks\n");
    useWorkspace.getState().openTab({ kind: "file", file: ref, mode: "live", title: "Q1" });
    const first = useWorkspace.getState().panes[0].tabs[0].id;
    openBookmark({ kind: "heading", title: "h", ...ref, sub: "Risks" }, { split: true });
    await settle();
    const tabs = useWorkspace.getState().panes.flatMap((p) => p.tabs);
    expect(tabs).toHaveLength(2);
    const second = tabs.find((t) => t.id !== first)!.id;
    expect(useWorkspace.getState().reveal).toMatchObject({ tabId: second, line: 2 });
  });
});
