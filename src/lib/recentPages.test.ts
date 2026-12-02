// @vitest-environment jsdom
// OBS-1 stage C: the pages opened most recently, newest first, kept over a restart.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("sigma", () => ({ default: class {} }));

const { RECENT_PAGES, useRecentPages, watchRecentPages } = await import("./recentPages");
const { useWorkspace } = await import("../workspace/store");

const ref = (path: string, notebook = "nb-1") => ({ notebook, path });
const paths = () => useRecentPages.getState().pages.map((p) => p.path);

beforeEach(() => { localStorage.clear(); useRecentPages.setState({ pages: [] }); });

describe("recent pages", () => {
  it("keeps the newest first, moves a page opened again to the front and holds a bounded list", () => {
    const { push } = useRecentPages.getState();
    push(ref("A.md")); push(ref("B.md")); push(ref("C.md")); push(ref("A.md"));
    expect(paths()).toEqual(["A.md", "C.md", "B.md"]);
    for (let i = 0; i < RECENT_PAGES + 5; i++) push(ref(`P${i}.md`));
    expect(useRecentPages.getState().pages).toHaveLength(RECENT_PAGES);
    expect(paths()[0]).toBe(`P${RECENT_PAGES + 4}.md`);
  });

  it("is written to local storage and read back after a restart", async () => {
    useRecentPages.getState().push(ref("A.md")); useRecentPages.getState().push(ref("B.md", "nb-2"));
    const saved = localStorage.getItem("hivemind.recent-pages")!;
    expect(JSON.parse(saved).state.pages).toEqual([ref("B.md", "nb-2"), ref("A.md")]);
    useRecentPages.setState({ pages: [] }); // the restart: memory is empty, storage still has what was saved
    localStorage.setItem("hivemind.recent-pages", saved);
    await useRecentPages.persist.rehydrate();
    expect(useRecentPages.getState().pages).toEqual([ref("B.md", "nb-2"), ref("A.md")]);
  });

  it("follows a moved page or folder and forgets a page", () => {
    const s = useRecentPages.getState();
    s.push(ref("Old/A.md")); s.push(ref("Old/B.md")); s.push(ref("Other.md", "nb-2")); s.push(ref("Old/C.md", "nb-2"));
    s.moved("nb-1", "Old", "New");
    expect(useRecentPages.getState().pages.map((p) => `${p.notebook}:${p.path}`)).toEqual(["nb-2:Old/C.md", "nb-2:Other.md", "nb-1:New/B.md", "nb-1:New/A.md"]);
    s.forget(ref("New/B.md"));
    expect(paths()).toEqual(["Old/C.md", "Other.md", "New/A.md"]);
  });

  it("holds a page once when a move lands on a name the list already has", () => {
    const s = useRecentPages.getState();
    s.push(ref("Old/A.md")); s.push(ref("New/A.md")); s.push(ref("Old/B.md"));
    s.moved("nb-1", "Old", "New");
    expect(paths()).toEqual(["New/B.md", "New/A.md"]);
  });

  it("records the page on screen when the active tab changes, and not a file from outside a notebook", () => {
    watchRecentPages();
    const ws = useWorkspace.getState();
    ws.openTab({ kind: "file", file: ref("Seen.md"), mode: "live", title: "Seen" });
    ws.openTab({ kind: "file", file: { notebook: "@loose1", path: "x.txt" }, mode: "source", title: "x" });
    ws.openTab({ kind: "file", file: ref("Later.md"), mode: "live", title: "Later" });
    expect(paths()).toEqual(["Later.md", "Seen.md"]);
  });
});
