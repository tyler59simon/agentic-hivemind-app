// Bookmarks (DOCOS-1H B): the list rules, the two stores, and the paths following a rename.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";

const sent: { cmd: string; args: Record<string, unknown> }[] = [];
let sidecar: Record<string, unknown> = {};
let app: unknown[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown>) => {
    sent.push({ cmd, args });
    if (cmd === "notebook_meta_get") return sidecar;
    if (cmd === "notebook_meta_set") {
      const patch = args.patch as Record<string, unknown>;
      for (const [k, v] of Object.entries(patch)) { if (v === null) delete sidecar[k]; else sidecar[k] = v; }
      return sidecar;
    }
    if (cmd === "bookmarks_get") return app;
    if (cmd === "bookmarks_set") { app = args.items as unknown[]; return null; }
    return null;
  }),
}));

const emitted: unknown[][] = [];
vi.mock("@tauri-apps/api/event", () => ({ emit: vi.fn(async (...args: unknown[]) => { emitted.push(args); }), listen: vi.fn(async () => () => undefined) }));

const B = await import("./bookmarks");
type Bookmark = import("./bookmarks").Bookmark;

const page = (path: string, title = path): Bookmark => ({ kind: "file", title, notebook: "nb", path });
/** As the sidecar keeps it: no notebook id. */
const bare = (path: string, title = path) => ({ kind: "file", title, path });
const note: Bookmark = { kind: "note", title: "Plan", ref: "work:abc" };
const search: Bookmark = { kind: "search", title: "Search: tax", query: "tax" };
const loose: Bookmark = { kind: "file", title: "todo.txt", notebook: "@a1b2", path: "todo.txt" };

beforeEach(() => { emitted.length = 0; sent.length = 0; sidecar = {}; app = []; });

describe("the list rules", () => {
  it("keeps bookmarks of a known kind with a title and drops the rest", () => {
    expect(B.clean([page("a.md"), { kind: "bogus", title: "x" }, { kind: "file" }, "text", null, { kind: "note", title: "N", ref: "d:1", extra: 1 }]))
      .toEqual([page("a.md"), { kind: "note", title: "N", ref: "d:1" }]);
    expect(B.clean(undefined)).toEqual([]);
    expect(B.clean({})).toEqual([]);
  });

  it("adds a bookmark once, whatever its title", () => {
    const list = B.added([], page("a.md", "A"));
    expect(B.added(list, page("a.md", "Renamed"))).toBe(list);
    expect(B.added(list, { ...page("a.md"), kind: "heading", sub: "Intro" })).toHaveLength(2);
  });

  it("removes by what is named, and retitles and moves by place", () => {
    const list = [page("a.md"), page("b.md"), page("c.md")];
    expect(B.removed(list, page("b.md", "other title")).map((b) => b.path)).toEqual(["a.md", "c.md"]);
    expect(B.retitled(list, 1, "  Beta ")[1].title).toBe("Beta");
    expect(B.retitled(list, 1, "   ")).toBe(list);
    expect(B.moved(list, 1, -1).map((b) => b.path)).toEqual(["b.md", "a.md", "c.md"]);
    expect(B.moved(list, 1, 1).map((b) => b.path)).toEqual(["a.md", "c.md", "b.md"]);
    expect(B.moved(list, 0, -1)).toBe(list);
    expect(B.moved(list, 2, 1)).toBe(list);
  });

  it("puts the app list first, then each notebook in order, with the edges of each store marked", () => {
    const rows = B.merge([note, search], [{ id: "n1", items: [page("a.md"), page("b.md")] }, { id: "n2", items: [] }, { id: "n3", items: [page("c.md")] }]);
    expect(rows.map((r) => [r.store, r.bookmark.title, r.first, r.last])).toEqual([
      [null, "Plan", true, false], [null, "Search: tax", false, true],
      ["n1", "a.md", true, false], ["n1", "b.md", false, true],
      ["n3", "c.md", true, true],
    ]);
  });

  it("stores notebook items in the notebook and everything else in the app", () => {
    expect(B.storeOf(page("a.md"))).toBe("nb");
    expect(B.storeOf({ ...page("Docs"), kind: "folder" })).toBe("nb");
    expect(B.storeOf(note)).toBeNull();
    expect(B.storeOf(search)).toBeNull();
    expect(B.storeOf(loose)).toBeNull();
  });
});

describe("a bookmark that is missing", () => {
  const known = (paths: string[] | null, looseFiles: [string, boolean][] = []): import("./bookmarks").Existence => ({
    paths: new Map([["nb", paths ? new Set(paths) : null]]), loose: new Map(looseFiles),
  });
  it("is one whose file or folder is not in the notebook listing", () => {
    expect(B.isMissing(page("Gone.md"), known(["a.md"]))).toBe(true);
    expect(B.isMissing(page("A.MD"), known(["a.md"]))).toBe(false);
    expect(B.isMissing({ kind: "heading", title: "h", notebook: "nb", path: "a.md", sub: "Intro" }, known(["a.md"]))).toBe(false);
    expect(B.isMissing({ kind: "folder", title: "f", notebook: "nb", path: "Docs" }, known(["a.md"]))).toBe(true);
  });
  it("is not guessed while the listing is unknown or cut short, nor for notes and searches", () => {
    expect(B.isMissing(page("Gone.md"), known(null))).toBe(false);
    expect(B.isMissing(note, known([]))).toBe(false);
    expect(B.isMissing(search, known([]))).toBe(false);
  });
  it("is a loose file the recent list says is gone", () => {
    expect(B.isMissing(loose, known([], [["a1b2", false]]))).toBe(true);
    expect(B.isMissing(loose, known([], [["a1b2", true]]))).toBe(false);
    expect(B.isMissing(loose, known([]))).toBe(false);
  });
});

describe("paths following a rename", () => {
  it("rewrites a file's bookmarks and keeps its heading", () => {
    const list = [page("a.md"), { ...page("a.md"), kind: "heading" as const, sub: "Intro" }, page("b.md"), note];
    const next = B.retargeted(list, "a.md", "c.md");
    expect(next.map((b) => b.path)).toEqual(["c.md", "c.md", "b.md", undefined]);
    expect(next[1].sub).toBe("Intro");
  });
  it("rewrites what is inside a renamed folder, and nothing that only shares a prefix", () => {
    const list = [{ ...page("Docs"), kind: "folder" as const }, page("Docs/a.md"), page("Docs/sub/b.md"), page("Docs2/c.md"), page("Docs.md")];
    expect(B.retargeted(list, "Docs", "Notes").map((b) => b.path)).toEqual(["Notes", "Notes/a.md", "Notes/sub/b.md", "Docs2/c.md", "Docs.md"]);
  });
  it("returns the same list when nothing is touched", () => {
    const list = [page("a.md"), note];
    expect(B.retargeted(list, "x.md", "y.md")).toBe(list);
  });
  it("is written to the sidecar, and only when a bookmark moved", async () => {
    sidecar = { order: { "": ["a"] }, bookmarks: [bare("Docs/a.md", "A"), bare("z.md", "Z")] };
    const client = new QueryClient();
    await B.retargetBookmarks(client, "nb", "Docs", "Notes");
    expect(sidecar.bookmarks).toEqual([bare("Notes/a.md", "A"), bare("z.md", "Z")]);
    expect(sidecar.order).toEqual({ "": ["a"] });
    sent.length = 0;
    await B.retargetBookmarks(client, "nb", "Elsewhere", "Else");
    expect(sent.some((s) => s.cmd === "notebook_meta_set")).toBe(false);
  });
  it("never throws when the sidecar cannot be read", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    vi.mocked(invoke).mockRejectedValueOnce(new Error("no sidecar"));
    await expect(B.retargetBookmarks(new QueryClient(), "nb", "a.md", "b.md")).resolves.toBeUndefined();
  });
});

describe("the two stores", () => {
  it("adds a notebook bookmark to the sidecar once and removes the key when the list empties", async () => {
    const client = new QueryClient();
    await B.addBookmark(client, page("a.md"));
    await B.addBookmark(client, page("a.md", "Again"));
    expect(sidecar.bookmarks).toEqual([bare("a.md")]);
    expect(sent.filter((s) => s.cmd === "notebook_meta_set")).toHaveLength(1);
    await B.removeBookmark(client, page("a.md"));
    expect("bookmarks" in sidecar).toBe(false);
    expect(sent.some((s) => s.cmd === "bookmarks_set")).toBe(false);
  });
  it("keeps notes, searches and loose files in the app list", async () => {
    const client = new QueryClient();
    await B.addBookmark(client, note);
    await B.addBookmark(client, search);
    await B.addBookmark(client, loose);
    await B.addBookmark(client, note);
    expect(app).toEqual([note, search, loose]);
    expect(sent.some((s) => s.cmd === "notebook_meta_set")).toBe(false);
    await B.removeBookmark(client, search);
    expect(app).toEqual([note, loose]);
  });
});

describe("quick changes in a row (B01)", () => {
  it("keeps both of two adds started together, in both stores", async () => {
    const client = new QueryClient();
    await Promise.all([B.addBookmark(client, page("a.md")), B.addBookmark(client, page("b.md")), B.addBookmark(client, note), B.addBookmark(client, search)]);
    expect((sidecar.bookmarks as { path: string }[]).map((b) => b.path)).toEqual(["a.md", "b.md"]);
    expect(app).toEqual([note, search]);
  });
  it("goes on after a change that failed", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    vi.mocked(invoke).mockRejectedValueOnce(new Error("busy"));
    const client = new QueryClient();
    const [first, second] = await Promise.allSettled([B.addBookmark(client, page("a.md")), B.addBookmark(client, page("b.md"))]);
    expect(first.status).toBe("rejected");
    expect(second.status).toBe("fulfilled");
    expect((sidecar.bookmarks as { path: string }[]).map((b) => b.path)).toEqual(["b.md"]);
  });
});

describe("a sidecar travels with the folder (B03)", () => {
  it("takes the id of the notebook that holds the list, not one written in it", () => {
    expect(B.clean([{ ...bare("a.md"), notebook: "old-machine-id" }], "nb")).toEqual([page("a.md")]);
    expect(B.clean([{ ...bare("a.md"), notebook: "old-machine-id" }])[0].notebook).toBe("old-machine-id");
  });
  it("writes no notebook id into the sidecar, and finds a bookmark whose stored id is stale", async () => {
    sidecar = { bookmarks: [{ ...bare("a.md"), notebook: "stale" }] };
    const client = new QueryClient();
    await B.addBookmark(client, page("b.md"));
    expect(sidecar.bookmarks).toEqual([bare("a.md"), bare("b.md")]);
    await B.removeBookmark(client, page("a.md"));
    expect(sidecar.bookmarks).toEqual([bare("b.md")]);
  });
});

describe("a rename onto a bookmarked path (B09)", () => {
  it("keeps the first of the two bookmarks that now name one thing", () => {
    const list = [page("A.md", "First"), page("B.md", "Second"), page("C.md")];
    expect(B.retargeted(list, "A.md", "B.md").map((b) => [b.path, b.title])).toEqual([["B.md", "First"], ["C.md", "C.md"]]);
  });
});

describe("other windows (B11a)", () => {
  it("tells every window which list changed", async () => {
    const client = new QueryClient();
    await B.addBookmark(client, page("a.md"));
    await B.addBookmark(client, note);
    expect(emitted).toEqual([["bookmarks-changed", { store: "nb" }], ["bookmarks-changed", { store: null }]]);
  });
  it("reads the list that changed again", () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    B.onBookmarksChanged(client, { store: "nb" });
    B.onBookmarksChanged(client, { store: null });
    expect(spy.mock.calls.map((c) => c[0]?.queryKey)).toEqual([["notebook-meta", "nb"], ["bookmarks"]]);
  });
});
