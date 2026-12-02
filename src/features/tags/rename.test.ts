import { describe, expect, it, vi } from "vitest";
import { applyTagRename, planTagRename, refuseName, renameInText, type TagIo } from "./rename";
import { tagSpans } from "./tagRule";

const r = (text: string, from = "old", to = "new") => renameInText(text, from, to);

describe("renameInText: tags in the text", () => {
  it("renames a tag, its children and its other letter cases, and counts them", () => {
    const out = r("A #old and #Old/Child and (#old), #old; end #OLD/a/b");
    expect(out.text).toBe("A #new and #new/Child and (#new), #new; end #new/a/b");
    expect(out).toMatchObject({ inline: 5, front: 0 });
  });

  it("leaves other tags alone: a longer name, a tag in a word, a number and a tag that merely contains the name", () => {
    const text = "#older #bold a#old #1 #x/old #old-style";
    expect(r(text).text).toBe(text);
    expect(r(text).inline).toBe(0);
  });

  it("renames to a nested name and onto an existing tag (a merge writes the same text)", () => {
    expect(r("#old/x", "old", "area/new").text).toBe("#area/new/x");
    expect(r("#keep and #old", "old", "keep").text).toBe("#keep and #keep");
  });

  it("never touches code spans, fences, indented code, wikilinks, link destinations, addresses, escapes or block ids", () => {
    const text = [
      "`#old` and ``a ` #old`` stay", "```", "#old", "```", "~~~", "#old", "~~~", "",
      "    #old indented code", "",
      "[[Page#old]] ![[pic.png#old]] [text](https://x.org/#old) https://y.org/a#old", "",
      "\\#old escaped, ^old-id, <a href=\"#old\">",
    ].join("\n");
    expect(r(text)).toEqual({ text, inline: 0, front: 0 });
  });

  it("leaves a fence in a quote or a list, an inline code span over two lines, and a multi-line HTML comment alone", () => {
    const text = [
      "> ```", "> #old", "> ```", "",
      "- item", "  ```", "  #old", "  ```", "",
      "a `code", "#old` span", "",
      "<!--", "#old", "-->", "",
      "real #old",
    ].join("\n");
    const out = r(text);
    expect(out.inline).toBe(1);
    expect(out.text).toBe(text.replace("real #old", "real #new"));
  });

  it("renames a tag in link text and in a list or table, and in the line after a fence", () => {
    const text = "[see #old](x.md)\n- item #old\n| a | #old |\n```\n#old\n```\nafter #old";
    expect(r(text).text).toBe("[see #new](x.md)\n- item #new\n| a | #new |\n```\n#old\n```\nafter #new");
  });

  it("keeps line endings, and a page without the tag is returned as it was", () => {
    expect(r("a #old\r\nb #old\r\n").text).toBe("a #new\r\nb #new\r\n");
    expect(r("nothing here")).toEqual({ text: "nothing here", inline: 0, front: 0 });
  });

  it("finds the same tags as the tag rule, so a rename cannot miss what the index lists", () => {
    const text = "x #old/a y (#old) {#old} [#old] ,#old ;#old";
    expect(tagSpans(text).filter((s) => s.tag.startsWith("old"))).toHaveLength(6);
    expect(r(text).inline).toBe(6);
  });
});

describe("renameInText: front matter", () => {
  const front = (lines: string[], body = "Body") => `---\n${lines.join("\n")}\n---\n${body}`;

  it("renames the list form, with and without #, in quotes, and children", () => {
    const out = r(front(["title: Old", "tags:", "  - old", "  - \"#old/child\"", "  - '#Old'", "  - other", "aliases:", "  - old"]));
    expect(out.text).toBe(front(["title: Old", "tags:", "  - new", "  - \"#new/child\"", "  - '#new'", "  - other", "aliases:", "  - old"]));
    expect(out).toMatchObject({ front: 3, inline: 0 });
  });

  it("renames the inline forms: brackets, commas, spaces, and the singular key", () => {
    expect(r(front(["tags: [old, \"x\", #old/y]"])).text).toBe(front(["tags: [new, \"x\", #new/y]"]));
    expect(r(front(["tags: old, other"])).text).toBe(front(["tags: new, other"]));
    expect(r(front(["tags: old other #old"])).text).toBe(front(["tags: new other #new"]));
    expect(r(front(["tag: old"])).text).toBe(front(["tag: new"]));
    expect(r(front(["tags: [a, old]"])).front).toBe(1);
  });

  it("leaves other keys, a different key case, and a list that belongs to another key alone", () => {
    const text = front(["Tags: [old]", "aliases: [old]", "related: old", "categories:", "  - old"]);
    expect(r(text)).toEqual({ text, inline: 0, front: 0 });
  });

  it("changes the front matter and the text of one page in one pass, and does not read an unterminated block as front matter", () => {
    const both = r(front(["tags: [old]"], "Text #old"));
    expect(both).toMatchObject({ text: front(["tags: [new]"], "Text #new"), inline: 1, front: 1 });
    expect(r("---\ntags: [old]\nno end #old").inline).toBe(1);
  });

  it("keeps CRLF line endings in the front matter", () => {
    expect(r("---\r\ntags:\r\n  - old\r\n---\r\n#old\r\n").text).toBe("---\r\ntags:\r\n  - new\r\n---\r\n#new\r\n");
  });
});

describe("refuseName", () => {
  it("accepts a tag name and refuses the same tag, spaces, digits only and double slashes", () => {
    expect(refuseName("old", "#new")).toBeNull();
    expect(refuseName("old", "area/new")).toBeNull();
    for (const bad of ["", "old", "#OLD", "a b", "123", "a//b", "a/", "/new", "old//child", "#/new"]) expect(refuseName("old", bad), bad).not.toBeNull();
  });
});

// ---- plan and apply ------------------------------------------------------------------------------------------------------

type Disk = Record<string, { text: string; sha256: string; readOnly?: string | null }>;
const key = (nb: string, path: string) => `${nb}:${path}`;

function rig(disk: Disk, tags: Record<string, string[]>, open: Record<string, { text: string; sha256: string } | "busy"> = {}) {
  const saved: { key: string; text: string; pre: { sha256: string } }[] = [];
  const edits: { key: string; text: string }[] = [];
  const written: string[] = [];
  let outcome: "saved" | "stale" | "gone" = "saved";
  const io: TagIo = {
    pages: async () => Object.keys(tags).map((k) => { const [notebook, path] = [k.slice(0, k.indexOf(":")), k.slice(k.indexOf(":") + 1)]; return { notebook, path, title: path, tags: tags[k] }; }),
    open: (nb, path) => open[key(nb, path)] ?? null,
    read: async (nb, path) => { const f = disk[key(nb, path)]; return { text: f.text, sha256: f.sha256, size: f.text.length, mtimeMs: 1, format: {}, binary: false, readOnly: f.readOnly ?? null }; },
    save: async (nb, path, text, pre) => { if (outcome === "saved") saved.push({ key: key(nb, path), text, pre }); return outcome; },
    edit: (nb, path, text) => { edits.push({ key: key(nb, path), text }); },
    written: (nb, path) => { written.push(key(nb, path)); },
  };
  return { io, saved, edits, written, setOutcome: (o: typeof outcome) => { outcome = o; } };
}

const DISK: Disk = {
  "nb:a.md": { text: "#old here and #old/x", sha256: "h-a" },
  "nb:b.md": { text: "---\ntags: [old]\n---\nplain", sha256: "h-b" },
  "nb2:c.md": { text: "`#old` only in code", sha256: "h-c" },
  "nb:d.md": { text: "#new already, and #old", sha256: "h-d" },
  "nb:e.md": { text: "#old in a locked page", sha256: "h-e", readOnly: "read-only" },
  "nb:f.canvas": { text: "{}", sha256: "h-f" },
};
const TAGS = {
  "nb:a.md": ["old", "old/x"], "nb:b.md": ["old"], "nb2:c.md": ["old"], "nb:d.md": ["new", "old"], "nb:e.md": ["old"], "nb:f.canvas": ["old"], "nb:g.md": ["new/sub"], "nb:z.md": ["unrelated"],
};

describe("planTagRename", () => {
  it("counts pages and occurrences across notebooks, names the children, and says what it merges into", async () => {
    const { io } = rig(DISK, TAGS);
    const plan = await planTagRename("#old", "new", io);
    expect(plan.pages.map((p) => [p.notebook, p.path, p.inline, p.front])).toEqual([["nb", "a.md", 2, 0], ["nb", "b.md", 0, 1], ["nb", "d.md", 1, 0]]);
    expect(plan).toMatchObject({ from: "old", to: "new", inline: 3, front: 1, unchanged: 1, children: ["old/x"] });
    // `new` is used by d.md, and `new/sub` is below it in g.md.
    expect(plan.merged).toBe(2);
    expect(plan.skipped.map((s) => [s.path, s.why])).toEqual([["e.md", "read-only"], ["f.canvas", "it is not a Markdown page"]]);
  });

  it("reads an open page from its document session and marks it open", async () => {
    const { io } = rig(DISK, { "nb:a.md": ["old"] }, { "nb:a.md": { text: "unsaved #old #old", sha256: "h-a" } });
    const plan = await planTagRename("old", "new", io);
    expect(plan.pages).toMatchObject([{ path: "a.md", inline: 2, open: true, sha256: "h-a" }]);
  });

  it("reports an open page that is not ready", async () => {
    const { io } = rig(DISK, { "nb:a.md": ["old"] }, { "nb:a.md": "busy" });
    expect((await planTagRename("old", "new", io)).skipped).toEqual([{ notebook: "nb", path: "a.md", why: "it is not ready to edit" }]);
  });
});

describe("applyTagRename", () => {
  it("writes closed pages with the stale check and changes open pages as unsaved edits", async () => {
    const open = { "nb:a.md": { text: "#old edited, #old", sha256: "h-a" } };
    const { io, saved, edits, written } = rig(DISK, TAGS, open);
    const plan = await planTagRename("old", "new", io);
    const done = await applyTagRename(plan, io);
    expect(edits).toEqual([{ key: "nb:a.md", text: "#new edited, #new" }]);
    expect(saved.map((s) => [s.key, s.text, s.pre.sha256])).toEqual([["nb:b.md", "---\ntags: [new]\n---\nplain", "h-b"], ["nb:d.md", "#new already, and #new", "h-d"]]);
    expect(written).toEqual(["nb:b.md", "nb:d.md"]);
    expect(done.updated.map((p) => p.path)).toEqual(["b.md", "d.md"]);
    expect(done.edited.map((p) => p.path)).toEqual(["a.md"]);
    expect(done.skipped).toEqual([]);
  });

  it("refuses a closed page that changed after the preview, and an open page whose file changed", async () => {
    const open = { "nb:a.md": { text: "#old", sha256: "h-a" } };
    const { io, saved, edits } = rig(DISK, TAGS, open);
    const plan = await planTagRename("old", "new", io);
    DISK["nb:b.md"] = { ...DISK["nb:b.md"], sha256: "h-b2" };
    open["nb:a.md"] = { text: "#old", sha256: "h-a2" };
    const done = await applyTagRename(plan, io);
    DISK["nb:b.md"] = { ...DISK["nb:b.md"], sha256: "h-b" };
    expect(done.skipped.map((s) => [s.path, s.why])).toEqual([["a.md", "it changed after Hivemind read it"], ["b.md", "it changed after Hivemind read it"]]);
    expect(edits).toEqual([]);
    expect(saved.map((s) => s.key)).toEqual(["nb:d.md"]);
  });

  it("reports a page the save command found changed or gone, and never calls it written", async () => {
    const { io, written, setOutcome } = rig(DISK, { "nb:a.md": ["old"] });
    const plan = await planTagRename("old", "new", io);
    setOutcome("stale");
    expect((await applyTagRename(plan, io)).skipped[0].why).toBe("it changed while the tag was renamed");
    setOutcome("gone");
    expect((await applyTagRename(plan, io)).skipped[0].why).toBe("it was deleted");
    expect(written).toEqual([]);
  });

  it("reads the open page's current text when it was typed in since the preview", async () => {
    const open = { "nb:a.md": { text: "#old", sha256: "h-a" } };
    const { io, edits } = rig(DISK, { "nb:a.md": ["old"] }, open);
    const plan = await planTagRename("old", "new", io);
    open["nb:a.md"] = { text: "#old and more #old", sha256: "h-a" };
    await applyTagRename(plan, io);
    expect(edits[0].text).toBe("#new and more #new");
  });

  it("does not write when the rename has nothing to change any more", async () => {
    const { io, saved } = rig(DISK, { "nb:a.md": ["old"] });
    const plan = await planTagRename("old", "new", io);
    const spy = vi.spyOn(io, "read").mockResolvedValue({ text: "no tags now", sha256: "h-a", size: 1, mtimeMs: 1, format: {}, binary: false, readOnly: null });
    const done = await applyTagRename(plan, io);
    spy.mockRestore();
    expect(saved).toEqual([]);
    expect(done.skipped[0].why).toBe("its tags already say what they should");
  });
});
