// @vitest-environment jsdom
// OBS-1 stage D2 with the app's own document sessions and disk path: an open page changes as an unsaved edit and nothing is
// written for it; a closed page is written with the history source `tags` and the hash it was read with; a page that changed
// underneath is refused and reported.
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: { cmd: string; args: Record<string, unknown> }[] = [];
const disk: Record<string, { text: string; sha256: string }> = {};
let saveStatus: "saved" | "stale" = "saved";
const GRAPH = {
  pages: [
    { notebook: "nb", path: "Open.md", kind: "md", title: "Open", tags: ["old"] },
    { notebook: "nb", path: "Closed.md", kind: "md", title: "Closed", tags: ["old", "old/kid"] },
    { notebook: "nb", path: "Moved.md", kind: "md", title: "Moved", tags: ["old"] },
  ],
  links: [],
};
vi.mock("sigma", () => ({ default: class {} }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown>) => {
    calls.push({ cmd, args });
    if (cmd === "index_graph") return GRAPH;
    if (cmd === "file_read") return { ...disk[`${args.notebook}:${args.path}`], size: 1, mtimeMs: 1, readOnly: null, binary: false, format: { encoding: "UTF-8", bom: false, eol: "lf", confidence: "valid" } };
    if (cmd === "file_save") return saveStatus === "saved" ? { status: "saved", sha256: "sha-new", size: 1, mtimeMs: 2 } : { status: "stale", sha256: "x" };
    return null;
  }),
}));

const { applyTagRename, planTagRename } = await import("./rename");
const { appTagIo } = await import("./renameIo");
const { keyOf, useDocuments } = await import("../../documents/store");

const ref = { notebook: "nb", path: "Open.md" };
const format = { encoding: "UTF-8", bom: false, eol: "lf", confidence: "valid" };
const openPage = (text: string, base = text, sha256 = "sha-open") => useDocuments.setState({
  docs: { [keyOf(ref)]: { status: text === base ? "clean" : "dirty", text, version: 1, base: { text: base, stamp: { sha256, size: 1, mtimeMs: 1 }, format, readOnly: null, binary: false } } as never },
});

beforeEach(() => {
  calls.length = 0;
  saveStatus = "saved";
  useDocuments.setState({ docs: {}, refs: {} });
  disk["nb:Closed.md"] = { text: "---\ntags: [old, old/kid]\n---\nText #old", sha256: "sha-closed" };
  disk["nb:Moved.md"] = { text: "#old", sha256: "sha-moved" };
});

describe("a tag rename through the app", () => {
  it("changes an open page as an unsaved edit and writes a closed page with the tags history source", async () => {
    openPage("Saved #old\nTyped #old/more", "Saved #old");
    const plan = await planTagRename("old", "fresh", appTagIo());
    expect(plan.pages.map((p) => [p.path, p.open, p.inline, p.front])).toEqual([["Open.md", true, 2, 0], ["Closed.md", false, 1, 2], ["Moved.md", false, 1, 0]]);
    const done = await applyTagRename(plan, appTagIo());
    expect(done.skipped).toEqual([]);
    // The open page: the session's text changed, nothing was read or written for it.
    expect(useDocuments.getState().docs[keyOf(ref)].text).toBe("Saved #fresh\nTyped #fresh/more");
    expect(calls.filter((c) => c.cmd.startsWith("file_") && (c.args as { path?: string }).path === "Open.md")).toEqual([]);
    const saves = calls.filter((c) => c.cmd === "file_save").map((c) => c.args);
    expect(saves).toMatchObject([
      { path: "Closed.md", text: "---\ntags: [fresh, fresh/kid]\n---\nText #fresh", source: "tags", pre: { sha256: "sha-closed" } },
      { path: "Moved.md", text: "#fresh", source: "tags", pre: { sha256: "sha-moved" } },
    ]);
  });

  it("refuses a closed page that changed after the preview and an open page whose file changed, and says so", async () => {
    openPage("#old");
    const plan = await planTagRename("old", "fresh", appTagIo());
    disk["nb:Closed.md"] = { text: "#old changed on disk", sha256: "sha-closed-2" };
    openPage("#old", "#old", "sha-open-2");
    const done = await applyTagRename(plan, appTagIo());
    expect(done.skipped.map((s) => [s.path, s.why])).toEqual([["Open.md", "it changed after Hivemind read it"], ["Closed.md", "it changed after Hivemind read it"]]);
    expect(done.updated.map((p) => p.path)).toEqual(["Moved.md"]);
    expect(useDocuments.getState().docs[keyOf(ref)].text).toBe("#old");
  });

  it("reports a page the save command refused as stale", async () => {
    const plan = await planTagRename("old", "fresh", appTagIo());
    saveStatus = "stale";
    const done = await applyTagRename(plan, appTagIo());
    expect(done.updated).toEqual([]);
    expect(done.skipped.every((s) => s.why === "it changed while the tag was renamed")).toBe(true);
  });
});
