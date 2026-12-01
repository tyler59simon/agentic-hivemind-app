// @vitest-environment jsdom
// Named workspaces (DOCOS-1H C): what a snapshot keeps, what opening cleans and skips, names, and serialized writes.
import { beforeEach, describe, expect, it, vi } from "vitest";

let file: unknown[] = [];
let slow = 0;
const sent: string[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown>) => {
    sent.push(cmd);
    if (cmd === "workspaces_get") return file;
    if (cmd === "workspaces_set") { if (slow) await new Promise((r) => setTimeout(r, slow)); file = args.items as unknown[]; return null; }
    return null;
  }),
}));
const emitted: string[] = [];
vi.mock("@tauri-apps/api/event", () => ({ emit: vi.fn(async (e: string) => { emitted.push(e); }), emitTo: vi.fn(async () => undefined), listen: vi.fn(async () => () => undefined) }));
const order: string[] = [];
let flushResult: string[] = [];
vi.mock("../documents/store", async (orig) => ({ ...(await orig<object>()), flushAllDrafts: vi.fn(async () => { order.push("flush"); return flushResult; }) }));
let popped: import("./store").Tab[] = [];
vi.mock("../popout/quit", async (orig) => ({ ...(await orig<object>()), popoutTabs: vi.fn(async () => popped) }));
vi.mock("../lib/transfer", () => ({ whenNothingMoves: vi.fn(async () => undefined) }));

const N = await import("./named");
const { useWorkspace } = await import("./store");
const { useOtherWindows, docKeysOfTab } = await import("../lib/windows");
type Tab = import("./store").Tab;

const note = (id: string, ref = "d:1"): Tab => ({ id, kind: "note", ref, mode: "reading" });
const set = (panes: unknown[], extra: object = {}) => useWorkspace.setState({ panes: panes as never, focused: (panes[0] as { id: string }).id, rail: true, railSplit: false, dirty: {}, ...extra });
const refs = () => useWorkspace.getState().panes.map((p) => p.tabs.map((t) => t.ref ?? t.kind));
const names = () => (file as { name: string }[]).map((w) => w.name);

beforeEach(() => {
  file = []; slow = 0; sent.length = 0; emitted.length = 0; order.length = 0; flushResult = []; popped = [];
  useOtherWindows.getState().replace({});
  set([{ id: "p1", tabs: [], active: null, size: 1 }]);
});

describe("snapshot", () => {
  it("keeps the layout as a restart does and folds the pop-out tabs into the focused pane", async () => {
    set([
      { id: "p1", tabs: [note("a", "d:a"), { id: "n", kind: "new-note" }, { id: "c", kind: "find" }], active: "a", size: 2 },
      { id: "p2", tabs: [note("b", "d:b"), { id: "f", kind: "new-file" }], active: "b", size: 1 },
    ], { focused: "p2", rail: false, railSplit: true });
    popped = [note("doc-1-x", "d:pop"), note("b", "d:dup")];
    const s = await N.snapshot();
    expect(s.panes.map((p) => p.tabs.map((t) => t.ref))).toEqual([["d:a"], ["d:b", "d:pop"]]);
    expect(s).toMatchObject({ focused: "p2", rail: false, railSplit: true });
    expect(s.panes[0].size).toBe(2);
  });
});

describe("saving and names", () => {
  it("saves a workspace, tells the other windows, and replaces a name that differs only in case", async () => {
    set([{ id: "p1", tabs: [note("a")], active: "a", size: 1 }]);
    await N.saveWorkspace("  Writing ");
    expect(names()).toEqual(["Writing"]);
    expect(emitted).toEqual(["workspaces-changed"]);
    set([{ id: "p1", tabs: [note("a", "d:2")], active: "a", size: 1 }]);
    await N.saveWorkspace("writing");
    const list = file as { name: string; state: { panes: { tabs: Tab[] }[] } }[];
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe("writing");
    expect(list[0].state.panes[0].tabs[0].ref).toBe("d:2");
  });

  it("refuses an empty or too long name", async () => {
    await expect(N.saveWorkspace("   ")).rejects.toThrow();
    await expect(N.saveWorkspace("x".repeat(81))).rejects.toThrow();
    expect(file).toEqual([]);
  });

  it("renames, refuses another workspace's name, and deletes without regard to case", async () => {
    await N.saveWorkspace("One");
    await N.saveWorkspace("Two");
    await N.renameWorkspace("one", "ONE!");
    await expect(N.renameWorkspace("Two", "one!")).rejects.toThrow(/exists/);
    await expect(N.renameWorkspace("Missing", "X")).rejects.toThrow(/no workspace/);
    await N.renameWorkspace("Two", "TWO");
    expect(names()).toEqual(["ONE!", "TWO"]);
    await N.deleteWorkspace("two");
    expect(names()).toEqual(["ONE!"]);
  });

  it("runs writes one after another, so quick saves do not lose each other", async () => {
    slow = 15;
    await Promise.all(["A", "B", "C"].map((n) => N.saveWorkspace(n)));
    expect(names()).toEqual(["A", "B", "C"]);
  });

  it("drops stored items without a name or a state", () => {
    expect(N.clean([{ name: "A", state: {} }, { name: " ", state: {} }, { name: "B" }, "x", null]).map((w) => w.name)).toEqual(["A"]);
    expect(N.clean({})).toEqual([]);
  });
});

describe("opening", () => {
  const stored = (state: unknown) => { file = [{ name: "W", saved: "2026-12-01T00:00:00Z", state }]; };

  it("flushes drafts before the layout is replaced", async () => {
    stored({ panes: [{ id: "q", tabs: [note("t")], active: "t", size: 1 }], focused: "q", rail: true, railSplit: false });
    const seen: string[][] = [];
    const un = useWorkspace.subscribe(() => seen.push([...order]));
    await N.openWorkspace("w");
    un();
    expect(order).toEqual(["flush"]);
    expect(seen[0]).toEqual(["flush"]);
    expect(refs()).toEqual([["d:1"]]);
  });

  it("does not switch when a draft could not be kept", async () => {
    stored({ panes: [{ id: "q", tabs: [note("t", "d:new")], active: "t" }], focused: "q" });
    set([{ id: "p1", tabs: [note("a")], active: "a", size: 1 }]);
    flushResult = ["a.md: disk full"];
    await expect(N.openWorkspace("W")).rejects.toThrow(/disk full/);
    expect(refs()).toEqual([["d:1"]]);
  });

  it("drops unknown kinds, fixes sizes, and gives every pane and tab a fresh id", async () => {
    stored({
      panes: [
        { id: "q1", tabs: [note("t1", "d:1"), { id: "t2", kind: "graph" }, { id: "t3", kind: "file" }], active: "t2", size: 0 },
        { id: "q2", tabs: [note("t4", "d:2")], active: "t4", size: 3 },
        "junk",
      ],
      focused: "q2", rail: false, railSplit: true,
    });
    await N.openWorkspace("W");
    const s = useWorkspace.getState();
    expect(refs()).toEqual([["d:1"], ["d:2"]]);
    expect(s.panes.map((p) => p.size!).reduce((a, b) => a + b, 0)).toBeCloseTo(2);
    expect(s.panes[0].size!).toBeGreaterThan(0);
    expect(s.panes[0].active).toBe(s.panes[0].tabs[0].id);
    expect(s.focused).toBe(s.panes[1].id);
    const all = s.panes.flatMap((p) => [p.id, ...p.tabs.map((t) => t.id)]);
    expect(all.some((i) => ["q1", "q2", "t1", "t4"].includes(i))).toBe(false);
    expect(new Set(all).size).toBe(all.length);
    expect(s).toMatchObject({ rail: false, railSplit: true, dirty: {} });
  });

  it("leaves out a document another window holds, and the pane that empties", async () => {
    stored({ panes: [{ id: "q1", tabs: [note("t1", "d:held")], active: "t1" }, { id: "q2", tabs: [note("t2", "d:ok"), note("t3", "d:held")], active: "t3" }], focused: "q1" });
    useOtherWindows.getState().set("doc-1", docKeysOfTab(note("x", "d:held")));
    const r = await N.openWorkspace("W");
    expect(r.skipped).toBe(2);
    expect(refs()).toEqual([["d:ok"]]);
    const pane = useWorkspace.getState().panes[0];
    expect(pane.active).toBe(pane.tabs[0].id);
  });

  it("keeps one empty pane when the workspace is empty, and fails for an unknown name", async () => {
    stored({ panes: [], focused: "" });
    await N.openWorkspace("W");
    expect(useWorkspace.getState().panes).toHaveLength(1);
    await expect(N.openWorkspace("nope")).rejects.toThrow(/no workspace/);
  });

  it("names what opening would lose", () => {
    const s = { panes: [{ id: "p", tabs: [{ id: "n", kind: "new-note" } as Tab], active: "n" }], dirty: { n: true } };
    expect(N.lostOnOpen(s)).toHaveLength(1);
    expect(N.lostOnOpen({ ...s, dirty: {} })).toEqual([]);
  });
});
