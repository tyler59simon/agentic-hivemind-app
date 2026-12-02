// @vitest-environment jsdom
// OBS-1 stage C: the Link button rewrites exactly the occurrence the index located: plain, by alias and in another letter case,
// through an open page's document session and on disk, and refuses when the page changed underneath.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Mention } from "../../lib/noteindex";

const calls: { cmd: string; args: Record<string, unknown> }[] = [];
let disk = { text: "", sha256: "sha-1", readOnly: null as string | null, binary: false };
let saveStatus: "saved" | "stale" | "gone" = "saved";
vi.mock("sigma", () => ({ default: class {} }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown>) => {
    calls.push({ cmd, args });
    if (cmd === "file_read") return { ...disk, size: 1, mtimeMs: 1, format: { encoding: "UTF-8", bom: false, eol: "lf", confidence: "valid" } };
    if (cmd === "file_save") return saveStatus === "saved" ? { status: "saved", sha256: "sha-2", size: 1, mtimeMs: 2 } : { status: saveStatus, sha256: "x" };
    return null;
  }),
}));

const { inPlainText, linkAt, linkFor, linkMention } = await import("./mentions");
const { keyOf, useDocuments } = await import("../../documents/store");

const mention = (over: Partial<Mention>): Mention => ({
  notebook: "nb-1", path: "Page.md", title: "Page", snippet: "", line: 0, start: 0, end: 0, matched: "", name: "Costs", alias: false, sha256: "sha-1", ...over,
});
beforeEach(() => { calls.length = 0; saveStatus = "saved"; useDocuments.setState({ docs: {}, refs: {} }); });

describe("the link text", () => {
  it("is [[Page]] for the name as written, and [[Page|text]] for an alias or another letter case", () => {
    expect(linkFor({ matched: "Costs" }, "Costs")).toBe("[[Costs]]");
    expect(linkFor({ matched: "costs" }, "Costs")).toBe("[[Costs|costs]]");
    expect(linkFor({ matched: "Master plan" }, "Roadmap")).toBe("[[Roadmap|Master plan]]");
    // In a table the bar is escaped, as the scanner reads it.
    expect(linkFor({ matched: "costs" }, "Costs", true)).toBe("[[Costs\\|costs]]");
  });

  it("changes only the located occurrence, even when the text says the name twice", () => {
    const text = "Costs here and Costs there.\nAnd costs.";
    const second = mention({ line: 0, start: 15, end: 20, matched: "Costs" });
    expect(linkAt(text, second, "Costs")).toBe("Costs here and [[Costs]] there.\nAnd costs.");
    const lower = mention({ line: 1, start: 4, end: 9, matched: "costs" });
    expect(linkAt(text, lower, "Costs")).toBe("Costs here and Costs there.\nAnd [[Costs|costs]].");
    const alias = mention({ line: 0, start: 0, end: 5, matched: "Costs", alias: true, name: "Costs" });
    expect(linkAt(text, alias, "Budget")).toBe("[[Budget|Costs]] here and Costs there.\nAnd costs.");
  });

  it("refuses when the span no longer holds the text the index saw", () => {
    expect(linkAt("Other text", mention({ line: 0, start: 0, end: 5, matched: "Costs" }), "Costs")).toBeNull();
    expect(linkAt("one line", mention({ line: 4, start: 0, end: 5, matched: "Costs" }), "Costs")).toBeNull();
  });

  it("writes in a table row with the bar escaped", () => {
    const text = "| a | costs |";
    expect(linkAt(text, mention({ line: 0, start: 6, end: 11, matched: "costs" }), "Costs")).toBe("| a | [[Costs\\|costs]] |");
  });
});

describe("inPlainText", () => {
  it("is false in front matter, fences, code spans, links, URLs, tags and block ids, and inside a word", () => {
    const text = ["---", "title: costs", "---", "plain costs", "`costs`", "[[costs]] and [x](costs.md)", "see https://a.test/costs", "#costs ^costs", "```", "costs", "```", "acostsb"].join("\n");
    const at = (line: number, word = "costs") => inPlainText(text, line, text.split("\n")[line].indexOf(word), text.split("\n")[line].indexOf(word) + word.length);
    expect([1, 3, 4, 5, 6, 7, 9, 11].map((l) => at(l))).toEqual([false, true, false, false, false, false, false, false]);
  });
});

describe("linking on disk", () => {
  const text = "# Page\nSome costs and Costs.";
  it("writes the page with the one occurrence changed, only while it still has the hash the index read", async () => {
    disk = { ...disk, text, sha256: "sha-1" };
    const done = await linkMention(mention({ line: 1, start: 15, end: 20, matched: "Costs" }), "Costs");
    expect(done).toEqual({ ok: true, delta: 4 });
    const save = calls.find((c) => c.cmd === "file_save")!;
    expect(save.args.text).toBe("# Page\nSome costs and [[Costs]].");
    expect(save.args.pre).toMatchObject({ sha256: "sha-1" });
  });

  it("changes the lowercase occurrence into an alias-style link", async () => {
    disk = { ...disk, text, sha256: "sha-1" };
    await linkMention(mention({ line: 1, start: 5, end: 10, matched: "costs" }), "Costs");
    expect(calls.find((c) => c.cmd === "file_save")!.args.text).toBe("# Page\nSome [[Costs|costs]] and Costs.");
  });

  it("refuses without writing when the file has another hash, or changed while it was written", async () => {
    disk = { ...disk, text, sha256: "sha-9" };
    const first = await linkMention(mention({ line: 1, start: 15, end: 20, matched: "Costs" }), "Costs");
    expect(first.ok).toBe(false);
    expect(calls.some((c) => c.cmd === "file_save")).toBe(false);
    disk = { ...disk, text, sha256: "sha-1" };
    saveStatus = "stale";
    const second = await linkMention(mention({ line: 1, start: 15, end: 20, matched: "Costs" }), "Costs");
    expect(second.ok).toBe(false);
  });

  it("refuses a read-only page", async () => {
    disk = { ...disk, text, sha256: "sha-1", readOnly: "This page is read-only" };
    const done = await linkMention(mention({ line: 1, start: 15, end: 20, matched: "Costs" }), "Costs");
    expect(done).toEqual({ ok: false, why: "This page is read-only" });
    disk.readOnly = null;
  });
});

describe("linking in an open page", () => {
  const ref = { notebook: "nb-1", path: "Page.md" };
  const open = (text: string, status: "clean" | "dirty", sha256 = "sha-1") => useDocuments.setState({
    docs: { [keyOf(ref)]: { status, text, version: 1, base: { text, stamp: { sha256, size: 1, mtimeMs: 1 }, format: { encoding: "UTF-8", bom: false, eol: "lf", confidence: "valid" }, readOnly: null, binary: false } } as never },
  });

  it("changes the session's text, so the editor follows, and writes nothing itself", async () => {
    open("# Page\nSome costs and Costs.", "clean");
    const done = await linkMention(mention({ line: 1, start: 15, end: 20, matched: "Costs" }), "Costs");
    expect(done.ok).toBe(true);
    expect(useDocuments.getState().docs[keyOf(ref)].text).toBe("# Page\nSome costs and [[Costs]].");
    expect(calls.some((c) => c.cmd === "file_save" || c.cmd === "file_read")).toBe(false);
  });

  it("checks a draft with unsaved edits by the index's rules: the word now in a code span is refused", async () => {
    const draft = "# Page\nSome `costs and Costs`.";
    useDocuments.setState({ docs: { [keyOf(ref)]: { status: "dirty", text: draft, version: 1, base: { text: "# Page\nSome costs and Costs.", stamp: { sha256: "sha-1", size: 1, mtimeMs: 1 }, format: { encoding: "UTF-8", bom: false, eol: "lf", confidence: "valid" }, readOnly: null, binary: false } } as never } });
    const done = await linkMention(mention({ line: 1, start: 15, end: 20, matched: "Costs" }), "Costs");
    expect(done.ok).toBe(false);
    expect(useDocuments.getState().docs[keyOf(ref)].text).toBe(draft);
  });

  it("keeps the user's unsaved edits and refuses when the position moved or the hash differs", async () => {
    open("# Page\nNew first line\nSome costs and Costs.", "dirty");
    expect((await linkMention(mention({ line: 1, start: 15, end: 20, matched: "Costs" }), "Costs")).ok).toBe(false);
    expect(useDocuments.getState().docs[keyOf(ref)].text).toBe("# Page\nNew first line\nSome costs and Costs.");
    open("# Page\nSome costs and Costs.", "clean", "sha-other");
    expect((await linkMention(mention({ line: 1, start: 15, end: 20, matched: "Costs" }), "Costs")).ok).toBe(false);
    expect(useDocuments.getState().docs[keyOf(ref)].text).toBe("# Page\nSome costs and Costs.");
  });
});
