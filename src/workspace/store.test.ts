import { beforeEach, describe, expect, it, vi } from "vitest";
import { useApp } from "../store";
import { useOtherWindows } from "../lib/windows";
import { useToasts } from "../ui/toast";
import { activeTab, MAX_PANES, notesOnly, railShown, useWorkspace } from "./store";

// Other windows are asked through Tauri's event and command calls (DOCOS-1G).
const { emitTo, invoke } = vi.hoisted(() => ({ emitTo: vi.fn(async () => undefined), invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ emitTo, listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const ws = () => useWorkspace.getState();
const reset = () => {
  const pane = { id: "p0", tabs: [], active: null };
  useWorkspace.setState({ panes: [pane], focused: "p0", dirty: {}, rail: true, railSplit: false, reveal: null });
  useApp.setState({ route: { page: "home" }, back: [] });
};

describe("workspace", () => {
  beforeEach(reset);

  it("opens a note once and re-focuses it", () => {
    ws().openNote("d:1", { title: "One" });
    ws().openNote("d:2");
    ws().openNote("d:1");
    expect(ws().panes[0].tabs.map((t) => t.ref)).toEqual(["d:1", "d:2"]);
    expect(activeTab(ws())?.ref).toBe("d:1");
  });

  it("splits into a new pane up to the limit, then reuses the other pane", () => {
    ws().openNote("d:1");
    ws().openNote("d:1", { split: true });
    expect(ws().panes).toHaveLength(2);
    expect(activeTab(ws())?.ref).toBe("d:1");
    expect(ws().focused).toBe(ws().panes[1].id);
    ws().focus(ws().panes[0].id);
    ws().openNote("d:2", { split: true });
    expect(ws().panes).toHaveLength(2); // the other pane exists, so it is reused
    for (let i = 0; i < 5; i++) ws().split();
    expect(ws().panes.length).toBeLessThanOrEqual(MAX_PANES);
  });

  it("closing the last tab of a pane removes the pane, except the last pane", () => {
    ws().openNote("d:1");
    ws().openNote("d:2", { split: true });
    const second = ws().panes[1];
    ws().closeTab(second.id, second.tabs[0].id);
    expect(ws().panes).toHaveLength(1);
    const first = ws().panes[0];
    ws().closeTab(first.id, first.tabs[0].id);
    expect(ws().panes).toHaveLength(1);
    expect(ws().panes[0].tabs).toEqual([]);
  });

  it("activates a neighbour when the active tab closes, and forgets its dirty flag", () => {
    ws().openNote("d:1"); ws().openNote("d:2"); ws().openNote("d:3");
    const pane = ws().panes[0];
    ws().activate(pane.id, pane.tabs[1].id);
    ws().setDirty(pane.tabs[1].id, true);
    ws().closeTab(pane.id, pane.tabs[1].id);
    expect(activeTab(ws())?.ref).toBe("d:3");
    expect(ws().dirty).toEqual({});
  });

  it("cycles tabs both ways and replaces a new note's ref after capture", () => {
    ws().openNote("d:1"); ws().openNote("d:2");
    ws().cycle(1);
    expect(activeTab(ws())?.ref).toBe("d:1");
    ws().cycle(-1);
    expect(activeTab(ws())?.ref).toBe("d:2");
    ws().replaceRef("d:2", "d:9");
    expect(ws().panes[0].tabs.map((t) => t.ref)).toEqual(["d:1", "d:9"]);
  });

  it("opens and refocuses notes in the Notes workspace", () => {
    ws().openNote("d:1");
    expect(useApp.getState().route).toEqual({ page: "notes" });
    useApp.getState().go({ page: "home" });
    ws().openNote("d:1"); // already open: still brought into view
    expect(useApp.getState().route).toEqual({ page: "notes" });
  });

  it("brings the workspace into view when a note opens from Tasks or Views", () => {
    for (const view of ["tasks", "views"] as const) {
      useApp.getState().go({ page: "notes", view });
      const back = useApp.getState().back;
      ws().openNote("d:1");
      expect(useApp.getState().route).toEqual({ page: "notes" });
      expect(useApp.getState().back).toEqual(back);
    }
  });

  it("the context rail steps aside when notes are side by side, and each layout remembers its own choice", () => {
    ws().openNote("d:1");
    expect(railShown(ws())).toBe(true);
    ws().openNote("d:2", { split: true });
    expect(railShown(ws())).toBe(false);
    ws().setRail(true);
    expect([ws().rail, ws().railSplit, railShown(ws())]).toEqual([true, true, true]);
    const second = ws().panes[1];
    ws().closeTab(second.id, second.tabs[0].id);
    ws().setRail(false);
    expect([ws().rail, ws().railSplit, railShown(ws())]).toEqual([false, true, false]);
  });

  it("a narrow window has its own rail switch, off at first, so the rail never covers the note by itself (DESK-WIN)", () => {
    ws().openNote("d:1");
    expect([railShown(ws()), railShown(ws(), true)]).toEqual([true, false]);
    ws().setRail(true, true);
    expect([ws().rail, ws().railNarrow, railShown(ws(), true)]).toEqual([true, true, true]);
    ws().setRail(false, true);
    expect([ws().rail, railShown(ws()), railShown(ws(), true)]).toEqual([true, true, false]);
  });

  it("a new note is always its own tab", () => {
    ws().openTab({ kind: "new-note" });
    ws().openTab({ kind: "new-note" });
    expect(ws().panes[0].tabs.map((t) => t.kind)).toEqual(["new-note", "new-note"]);
  });

  it("a new text file is always its own tab, is never split and is not kept across restarts", () => {
    ws().openTab({ kind: "new-file" });
    ws().openTab({ kind: "new-file" });
    expect(ws().panes[0].tabs.map((t) => t.kind)).toEqual(["new-file", "new-file"]);
    ws().split();
    expect(ws().panes[1]?.tabs ?? []).toEqual([]);
    const stored = useWorkspace.persist.getOptions().partialize!(ws());
    expect(JSON.stringify(stored)).not.toContain("new-file");
  });

  it("an older stored layout keeps only its note tabs", () => {
    const stored = {
      focused: "b", panel: null,
      panes: [
        { id: "a", active: "t2", tabs: [{ id: "t1", kind: "note", ref: "d:1" }, { id: "t2", kind: "graph" }] },
        { id: "b", active: "t3", tabs: [{ id: "t3", kind: "project", slug: "x" }] },
      ],
    } as unknown as Parameters<typeof notesOnly>[0];
    const next = notesOnly(stored);
    expect(next.panes.map((p) => [p.id, p.active, p.tabs.map((t) => t.id)])).toEqual([["a", "t1", ["t1"]]]);
    expect([next.focused, next.rail]).toEqual(["a", false]);
    expect(notesOnly({}).panes).toHaveLength(1);
  });
});

describe("a document another window holds (DOCOS-1G)", () => {
  beforeEach(() => { reset(); emitTo.mockClear(); invoke.mockClear(); useOtherWindows.setState({ docs: { "doc-2": ["file:nb:Plan.md", "note:d:7"] } }); useToasts.setState({ items: [] }); });

  it("hands a page to the window that holds it: that window shows it, and no second session opens here", () => {
    ws().openTab({ kind: "file", file: { notebook: "nb", path: "Plan.md" } });
    expect(ws().panes[0].tabs).toEqual([]);
    expect(emitTo).toHaveBeenCalledWith("doc-2", "focus-tab", { keys: ["file:nb:Plan.md"] });
    expect(invoke).toHaveBeenCalledWith("window_focus", { label: "doc-2" });
  });

  it("carries a PDF place with the request, and says that nothing opened here", () => {
    useOtherWindows.setState({ docs: { "doc-2": ["file:nb:Scan.pdf"] } });
    expect(ws().openTab({ kind: "file", file: { notebook: "nb", path: "Scan.pdf" } }, { place: { page: 3, selection: [1, 0, 2, 4] } })).toBe(false);
    expect(emitTo).toHaveBeenCalledWith("doc-2", "focus-tab", { keys: ["file:nb:Scan.pdf"], place: { page: 3, selection: [1, 0, 2, 4] } });
  });

  it("does so for a note, and for a split request too", () => {
    ws().openNote("d:7", { split: true });
    expect(ws().panes).toHaveLength(1);
    expect(ws().panes[0].tabs).toEqual([]);
    expect(emitTo).toHaveBeenCalledWith("doc-2", "focus-tab", { keys: ["note:d:7"] });
  });

  it("opens a page no other window holds, and leaves the Notes page alone in a pop-out", () => {
    ws().openTab({ kind: "file", file: { notebook: "nb", path: "Other.md" } });
    expect(ws().panes[0].tabs).toHaveLength(1);
    expect(emitTo).not.toHaveBeenCalled();
  });

  it("refuses a comparison that holds a file another window has, and says why", () => {
    ws().openTab({ kind: "compare", compare: { left: { notebook: "nb", path: "Plan.md" }, right: { notebook: "nb", path: "B.md" } } });
    expect(ws().panes[0].tabs).toEqual([]);
    expect(useToasts.getState().items[0]?.text).toContain("another window");
  });

  it("follows a window that closed: its pages open here again", () => {
    useOtherWindows.getState().set("doc-2", []);
    ws().openTab({ kind: "file", file: { notebook: "nb", path: "Plan.md" } });
    expect(ws().panes[0].tabs).toHaveLength(1);
  });
});

describe("tabs that come from another window", () => {
  beforeEach(reset);

  it("insertTabs keeps their ids, shows the last, and gives a clashing id a new one", () => {
    ws().openNote("d:1");
    const first = ws().panes[0].tabs[0];
    ws().insertTabs([{ id: "tab-doc-1-a", kind: "note", ref: "d:2" }, { id: first.id, kind: "note", ref: "d:3" }]);
    const tabs = ws().panes[0].tabs;
    expect(tabs.map((t) => t.ref)).toEqual(["d:1", "d:2", "d:3"]);
    expect(tabs[1].id).toBe("tab-doc-1-a");
    expect(tabs[2].id).not.toBe(first.id);
    expect(ws().panes[0].active).toBe(tabs[2].id);
  });

  it("takeTab removes a tab quietly, from whichever pane has it, and forgets its unsaved mark", () => {
    ws().openNote("d:1");
    ws().openNote("d:2", { split: true });
    const second = ws().panes[1].tabs[0];
    ws().setDirty(second.id, true);
    ws().takeTab(second.id);
    expect(ws().panes).toHaveLength(1);
    expect(ws().dirty[second.id]).toBeUndefined();
    ws().takeTab("not a tab");
    expect(ws().panes[0].tabs).toHaveLength(1);
  });
});
