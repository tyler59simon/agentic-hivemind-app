// Moving a tab to a pane at a place among its tabs (DOCOS-1G Stage D): reorder in a strip, move to another pane.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_PANES, useWorkspace, type Pane } from "./store";

vi.mock("@tauri-apps/api/event", () => ({ emitTo: vi.fn(async () => undefined), listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

const ws = () => useWorkspace.getState();
const tab = (id: string) => ({ id, kind: "note" as const, ref: `d:${id}` });
const pane = (id: string, ids: string[], active: string | null = ids[0] ?? null): Pane => ({ id, tabs: ids.map(tab), active });
const layout = () => ws().panes.map((p) => `${p.id}:${p.tabs.map((t) => t.id).join("")}`);
const set = (panes: Pane[], focused = panes[0].id, dirty: Record<string, boolean> = {}) => useWorkspace.setState({ panes, focused, dirty });

beforeEach(() => set([pane("p0", ["a", "b", "c"]), pane("p1", ["x", "y"])]));

describe("moveTabTo", () => {
  it("reorders within a pane: the slot counts the tabs as they are now, so later slots shift past the lifted tab", () => {
    ws().moveTabTo("a", "p0", 3);
    expect(layout()).toEqual(["p0:bca", "p1:xy"]);
    ws().moveTabTo("a", "p0", 0);
    expect(layout()).toEqual(["p0:abc", "p1:xy"]);
    ws().moveTabTo("c", "p0", 1);
    expect(layout()).toEqual(["p0:acb", "p1:xy"]);
    ws().moveTabTo("c", "p0", 3); // after b
    expect(layout()).toEqual(["p0:abc", "p1:xy"]);
  });

  it("leaves the order alone when the slot is next to the tab, and still shows it", () => {
    ws().activate("p0", "b");
    ws().moveTabTo("a", "p0", 1);
    ws().moveTabTo("a", "p0", 0);
    expect(layout()).toEqual(["p0:abc", "p1:xy"]);
    expect(ws().panes[0].active).toBe("a");
    expect(ws().focused).toBe("p0");
  });

  it("moves to another pane at the slot, shows it there and focuses that pane", () => {
    ws().moveTabTo("b", "p1", 1);
    expect(layout()).toEqual(["p0:ac", "p1:xby"]);
    expect(ws().panes[1].active).toBe("b");
    expect(ws().focused).toBe("p1");
  });

  it("keeps the source pane's active tab unless that was the one moved, then shows its neighbour", () => {
    ws().activate("p0", "a");
    ws().moveTabTo("c", "p1", 0);
    expect(ws().panes[0].active).toBe("a");
    ws().moveTabTo("a", "p1", 0);
    expect(ws().panes[0].active).toBe("b");
    set([pane("p0", ["a", "b", "c"], "c"), pane("p1", ["x"])]);
    ws().moveTabTo("c", "p1", 1);
    expect(ws().panes[0].active).toBe("b");
  });

  it("holds the slot to the pane's tabs: below zero, past the end, fractions and numbers that are not numbers", () => {
    ws().moveTabTo("a", "p1", -5);
    expect(layout()).toEqual(["p0:bc", "p1:axy"]);
    ws().moveTabTo("b", "p1", 99);
    expect(layout()).toEqual(["p0:c", "p1:axyb"]);
    ws().moveTabTo("c", "p1", 1.9);
    expect(layout()).toEqual(["p1:acxyb"]);
    ws().moveTabTo("c", "p1", Number.NaN);
    expect(layout()).toEqual(["p1:axybc"]);
    ws().moveTabTo("a", "p1", Number.MAX_SAFE_INTEGER);
    expect(layout()).toEqual(["p1:xybca"]);
  });

  it("removes the pane the move empties, as closing its last tab does, and moves the focus off it", () => {
    set([pane("p0", ["a"]), pane("p1", ["x", "y"])], "p0");
    ws().moveTabTo("a", "p1", 2);
    expect(layout()).toEqual(["p1:xya"]);
    expect(ws().focused).toBe("p1");
  });

  it("never adds a pane, so the count stays within the limit, and does nothing for an unknown tab or pane", () => {
    set([pane("p0", ["a", "b"]), pane("p1", ["x"]), pane("p2", ["y"])]);
    expect(ws().panes).toHaveLength(MAX_PANES);
    ws().moveTabTo("a", "p2", 0);
    ws().moveTabTo("b", "p1", 0);
    expect(ws().panes.length).toBeLessThanOrEqual(MAX_PANES);
    const before = layout();
    ws().moveTabTo("nope", "p1", 0);
    ws().moveTabTo("y", "nope", 0);
    ws().moveTabTo("y", "new", 0);
    expect(layout()).toEqual(before);
  });

  it("keeps the unsaved flag of the tab (it is kept by id) and the other panes' sizes", () => {
    set([{ ...pane("p0", ["a", "b"]), size: 2 }, { ...pane("p1", ["x"]), size: 1 }, { ...pane("p2", ["y"]), size: 3 }], "p0", { a: true });
    ws().moveTabTo("a", "p2", 0);
    expect(ws().dirty).toEqual({ a: true });
    expect(ws().panes.map((p) => p.size)).toEqual([2, 1, 3]);
  });
});
