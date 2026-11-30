// @vitest-environment jsdom
// Moving tabs between windows (DOCOS-1G): the envelope, the two-step move from the source's side, and receiving one.
import { beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  listeners: [] as { event: string; handler: (e: { payload: unknown }) => unknown }[],
  calls: [] as { cmd: string; args: unknown; headers?: Record<string, string> }[],
  /** Runs when `transfer_put` is called: what the target does (confirm, refuse, or nothing). */
  onPut: (_id: string) => {},
  withdrawn: true,
  taken: null as Uint8Array | null,
  destroyed: [] as string[],
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args?: unknown, options?: { headers?: Record<string, string> }) => {
    fake.calls.push({ cmd, args, headers: options?.headers });
    if (cmd === "windows_list") return [{ label: "main", title: "Hivemind", main: true, focused: true }, { label: "doc-1", title: "Plan - Hivemind", main: false, focused: false }, { label: "doc-2", title: "Plan - Hivemind", main: false, focused: false }];
    if (cmd === "window_open") return "doc-9";
    if (cmd === "transfer_put") { const id = "tx-1"; fake.taken = args as Uint8Array; queueMicrotask(() => fake.onPut(id)); return id; }
    if (cmd === "transfer_cancel") return fake.withdrawn;
    if (cmd === "transfer_take") return fake.taken;
    return null;
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, handler: (e: { payload: unknown }) => unknown) => {
    const entry = { event, handler };
    fake.listeners.push(entry);
    return () => { fake.listeners.splice(fake.listeners.indexOf(entry), 1); };
  }),
  emitTo: vi.fn(async () => undefined),
}));
vi.mock("@tauri-apps/api/window", () => ({ Window: { getByLabel: async (label: string) => ({ destroy: async () => { fake.destroyed.push(label); } }) } }));

const t = await import("./transfer");
const { useWorkspace } = await import("../workspace/store");
const { useToasts } = await import("../ui/toast");
const { putDraft, getDraft } = await import("./drafts");
const { useDocxStore, docxKey } = await import("../features/docx/store");

const ws = () => useWorkspace.getState();
const page = (id: string, path: string) => ({ id, kind: "file" as const, file: { notebook: "nb", path }, mode: "live" as const });
const note = (id: string, ref: string) => ({ id, kind: "note" as const, ref, mode: "live" as const });
const cmds = () => fake.calls.map((c) => c.cmd);
const confirm = (ok = true, error?: string) => (id: string) => { for (const l of fake.listeners) if (l.event === "transfer-done") void l.handler({ payload: { id, ok, error } }); };
const toasts = () => useToasts.getState().items.map((i) => i.text);

beforeEach(() => {
  fake.listeners.length = 0; fake.calls.length = 0; fake.onPut = () => {}; fake.withdrawn = true; fake.taken = null; fake.destroyed.length = 0;
  useToasts.setState({ items: [] });
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [page("a", "A.md"), page("b", "B.md"), note("n", "d:1")], active: "a" }], focused: "p0", dirty: {}, reveal: null });
  t.useMoving.setState({ ids: {} });
});

describe("the envelope", () => {
  it("carries JSON and blobs through a round trip, each blob the same bytes", () => {
    const bytes = new Uint8Array([0, 1, 2, 255]);
    const value = { kind: "tabs", tabs: [{ id: "a", title: "Ünïcode ✓" }], big: { nested: [bytes, new Uint8Array(0), bytes] } };
    const packed = t.pack(value);
    expect([...packed.subarray(0, 4)]).toEqual([0x48, 0x4d, 0x54, 0x58]); // "HMTX"
    const back = t.unpack<typeof value>(packed);
    expect(back.tabs).toEqual(value.tabs);
    expect(back.big.nested[0]).toEqual(bytes);
    expect(back.big.nested[1]).toEqual(new Uint8Array(0));
    expect(back.big.nested[2]).toEqual(bytes);
  });

  it("is plain JSON when there are no blobs, and survives a view into a larger buffer", () => {
    const packed = t.pack({ a: 1 });
    const padded = new Uint8Array(packed.length + 7);
    padded.set(packed, 7);
    expect(t.unpack(padded.subarray(7))).toEqual({ a: 1 });
  });

  it("refuses what it did not make: wrong magic, a newer version, cut short", () => {
    const good = t.pack({ a: new Uint8Array([1, 2, 3]) });
    expect(() => t.unpack(new Uint8Array([1, 2, 3]))).toThrow("not a moved tab");
    const wrongMagic = good.slice(); wrongMagic[0] = 0;
    expect(() => t.unpack(wrongMagic)).toThrow("not a moved tab");
    const newer = good.slice(); new DataView(newer.buffer).setUint32(4, 3, true);
    expect(() => t.unpack(newer)).toThrow("another version");
    expect(() => t.unpack(good.subarray(0, good.length - 1))).toThrow("cut short");
    expect(() => t.unpack(good.subarray(0, 14))).toThrow("cut short");
  });

  it("accepts a move of known tabs and nothing else", () => {
    expect(t.acceptTabs({ kind: "tabs", tabs: [{ id: "x", kind: "file" }] })).toHaveLength(1);
    expect(() => t.acceptTabs({ kind: "tabs", tabs: [] })).toThrow("no tabs");
    expect(() => t.acceptTabs({ kind: "other" })).toThrow("no tabs");
    expect(() => t.acceptTabs({ kind: "tabs", tabs: [{ id: "x", kind: "graph" }] })).toThrow("does not know");
    expect(() => t.acceptTabs({ kind: "tabs", tabs: [{ kind: "file" }] })).toThrow("does not know");
  });
});

describe("tabs that move together", () => {
  it("brings the tabs that show the same document, and the tabs that share one with a comparison", () => {
    const all = [page("a", "A.md"), page("a2", "A.md"), page("b", "B.md"), { id: "c", kind: "compare" as const, compare: { left: { notebook: "nb", path: "B.md" }, right: { notebook: "nb", path: "C.md" } } }, note("n", "d:1"), page("d", "D.md")];
    expect(t.withTwins(all, ["a"]).map((x) => x.id)).toEqual(["a", "a2"]);
    expect(t.withTwins(all, ["b"]).map((x) => x.id)).toEqual(["b", "c"]);
    expect(t.withTwins(all, ["c"]).map((x) => x.id)).toEqual(["b", "c"]);
    expect(t.withTwins(all, ["n"]).map((x) => x.id)).toEqual(["n"]);
  });

  it("names the draft keys a tab may have under", async () => {
    expect(await t.draftKeysOfTab({ id: "w", kind: "new-note" })).toEqual(["new-w"]);
    const [file] = await t.draftKeysOfTab(page("a", "A.md"));
    expect(file).toMatch(/^file-[0-9a-f]{64}$/);
    expect(await t.draftKeysOfTab({ id: "f", kind: "find" })).toEqual([]);
  });
});

describe("moving a tab out", () => {
  it("freezes the tab, puts it for the window, and closes it once the window has it", async () => {
    fake.onPut = confirm();
    const moving: boolean[] = [];
    const stop = t.useMoving.subscribe((s) => moving.push(!!s.ids.a));
    const sent = await t.sendTabs(["a"], "doc-1");
    stop();
    expect(sent).toEqual({ ok: true, label: "doc-1" });
    expect(moving).toEqual([true, false]);
    expect(ws().panes[0].tabs.map((x) => x.id)).toEqual(["b", "n"]);
    const put = fake.calls.find((c) => c.cmd === "transfer_put")!;
    expect(put.headers).toEqual({ to: "doc-1" });
    expect(t.unpack<{ tabs: { id: string }[] }>(put.args as Uint8Array).tabs.map((x) => x.id)).toEqual(["a"]);
    expect(cmds()).toContain("window_focus");
    expect(cmds()).not.toContain("window_open");
  });

  it("opens a new window for Open in new window, and closes it again when the move fails", async () => {
    fake.onPut = confirm(false, "The other window could not open the tab.");
    const sent = await t.sendTabs(["a"], "new");
    expect(sent.ok).toBe(false);
    expect(cmds()).toContain("window_open");
    expect(fake.calls.find((c) => c.cmd === "transfer_put")!.headers).toEqual({ to: "doc-9" });
    expect(fake.destroyed).toEqual(["doc-9"]);
    expect(ws().panes[0].tabs.map((x) => x.id)).toEqual(["a", "b", "n"]); // unfrozen and still here
    expect(t.isMoving("a")).toBe(false);
    expect(toasts()).toEqual(["The other window could not open the tab."]);
  });

  it("moves the other tabs of the same page with it", async () => {
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [page("a", "A.md"), page("b", "B.md")], active: "a" }, { id: "p1", tabs: [page("a2", "A.md")], active: "a2" }], focused: "p0" });
    fake.onPut = confirm();
    await t.sendTabs(["a"], "main");
    const put = fake.calls.find((c) => c.cmd === "transfer_put")!;
    expect(t.unpack<{ tabs: { id: string }[] }>(put.args as Uint8Array).tabs.map((x) => x.id)).toEqual(["a", "a2"]);
    expect(ws().panes.flatMap((p) => p.tabs.map((x) => x.id))).toEqual(["b"]);
  });

  it("takes the confirmation that arrives before transfer_put has returned", async () => {
    const original = fake.onPut;
    fake.onPut = (id) => { original(id); confirm()(id); };
    expect((await t.sendTabs(["b"], "main")).ok).toBe(true);
  });

  it("refuses a Word tab that is still opening, and says so", async () => {
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [page("w", "Letter.docx"), page("b", "B.md")], active: "w" }], focused: "p0", dirty: {} });
    const ref = { notebook: "nb", path: "Letter.docx" };
    useDocxStore.setState({ sessions: { [docxKey(ref)]: { status: "loading" } as never }, refs: { [docxKey(ref)]: ref } });
    const sent = await t.sendTabs(["w"], "doc-1");
    useDocxStore.setState({ sessions: {}, refs: {} });
    expect(sent.ok).toBe(false);
    expect(toasts()[0]).toBe("Wait for Letter.docx to finish opening, then move it.");
    expect(cmds()).not.toContain("transfer_put");
    expect(ws().panes[0].tabs).toHaveLength(2);
    expect(t.isMoving("w")).toBe(false);
  });

  // A07, Stage B: a new note moves (its state travels with it; see transfer.sessions.test.ts).
  it("no longer refuses a new note", async () => {
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [{ id: "w", kind: "new-note" as const }], active: "w" }], focused: "p0", dirty: {} });
    fake.onPut = confirm();
    expect((await t.sendTabs(["w"], "doc-1")).ok).toBe(true);
    expect(t.unpack<{ tabs: { id: string }[] }>(fake.taken!).tabs.map((x) => x.id)).toEqual(["w"]);
    expect(ws().panes[0].tabs).toHaveLength(0);
  });

  it("waits while a tab is moving", async () => {
    let released = false;
    t.useMoving.getState().set(["a"], true);
    const waited = t.whenNothingMoves().then(() => { released = true; });
    await new Promise((r) => setTimeout(r, 10));
    expect(released).toBe(false);
    t.useMoving.getState().set(["a"], false);
    await waited;
    expect(released).toBe(true);
    await t.whenNothingMoves();
  });

  it("refuses a tab that is already moving", async () => {
    t.useMoving.getState().set(["a"], true);
    expect((await t.sendTabs(["a"], "doc-1", { quiet: true })).ok).toBe(false);
    expect(cmds()).not.toContain("transfer_put");
  });

  it("takes the move back after the time is up, and unfreezes the tab", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const sent = t.sendTabs(["a"], "doc-1");
      await vi.advanceTimersByTimeAsync(t.MOVE_TIMEOUT_MS + 100);
      expect((await sent).ok).toBe(false);
      expect(cmds()).toContain("transfer_cancel");
      expect(toasts()[0]).toContain("did not take the tab in time");
      expect(ws().panes[0].tabs.map((x) => x.id)).toEqual(["a", "b", "n"]);
      expect(t.isMoving("a")).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it("keeps waiting when the window had already taken it, and closes the tab when its answer comes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fake.withdrawn = false;
      const sent = t.sendTabs(["a"], "doc-1");
      await vi.advanceTimersByTimeAsync(t.MOVE_TIMEOUT_MS + 100);
      confirm()("tx-1");
      expect((await sent).ok).toBe(true);
      expect(ws().panes[0].tabs.map((x) => x.id)).toEqual(["b", "n"]);
    } finally { vi.useRealTimers(); }
  });

  it("folds the clean tabs of a window back to the main window, and says why when it cannot", async () => {
    fake.onPut = confirm(false, "gone");
    expect((await t.foldBack()).ok).toBe(false);
    expect(toasts()).toEqual(["gone"]);
    expect(ws().panes[0].tabs).toHaveLength(3);
    fake.onPut = confirm();
    expect((await t.foldBack(["a", "b"])).ok).toBe(true);
    expect(ws().panes[0].tabs.map((x) => x.id)).toEqual(["n"]);
  });
});

describe("receiving a tab", () => {
  const move = (tabs: unknown[]) => { fake.taken = t.pack({ kind: "tabs", tabs }); };

  it("opens the tabs with the ids they had, drops the stale draft this window cached, and confirms", async () => {
    await putDraft({ key: "d:1", ref: "d:1", baseRevision: "r", base: {} as never, mine: { title: "old" } as never, savedAt: "t" });
    move([note("tab-doc-1-x", "d:1")]);
    await t.receiveTransfer("tx-7");
    expect(ws().panes[0].tabs[ws().panes[0].tabs.length - 1]).toMatchObject({ id: "tab-doc-1-x", ref: "d:1" });
    expect(ws().panes[0].active).toBe("tab-doc-1-x");
    const done = fake.calls.find((c) => c.cmd === "transfer_done")!;
    expect(done.args).toEqual({ id: "tx-7", ok: true, error: null });
    // The cache was forgotten, so the next read asks Rust (the fake answers null).
    expect(await getDraft("d:1")).toBeNull();
  });

  it("tells the source when the move cannot be read, and opens nothing", async () => {
    fake.taken = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    await t.receiveTransfer("tx-8");
    expect(ws().panes[0].tabs).toHaveLength(3);
    expect(fake.calls.find((c) => c.cmd === "transfer_done")!.args).toMatchObject({ id: "tx-8", ok: false });
  });

  it("takes each move once, however many times it is named", async () => {
    move([page("tab-x", "X.md")]);
    await Promise.all([t.receiveTransfer("tx-9"), t.receiveTransfer("tx-9")]);
    await t.receiveTransfer("tx-9");
    expect(fake.calls.filter((c) => c.cmd === "transfer_take")).toHaveLength(1);
    expect(ws().panes[0].tabs.filter((x) => x.id === "tab-x")).toHaveLength(1);
  });

  // A09: the main window may be on Home or Settings when a pop-out asks for a page it holds.
  it("shows the Notes workspace when a tab is asked for from another page, and leaves the page alone when it has no such tab", async () => {
    const { useApp } = await import("../store");
    useApp.setState({ route: { page: "home" }, back: [] });
    t.focusTab(["file:nb:Nowhere.md"]);
    expect(useApp.getState().route).toEqual({ page: "home" });
    t.focusTab(["file:nb:B.md"]);
    expect(ws().panes[0].active).toBe("b");
    expect(useApp.getState().route.page).toBe("notes");
    useApp.setState({ route: { page: "home" }, back: [] });
  });

  it("listens for both events before it resolves, and stops both", async () => {
    const stop = await t.listenTransfers();
    expect(fake.listeners.map((l) => l.event).sort()).toEqual(["focus-tab", "tab-transfer"]);
    stop();
    expect(fake.listeners).toEqual([]);
  });

  it("starts with the moves that were waiting, and then follows tab-transfer and focus-tab", async () => {
    move([page("tab-y", "Y.md")]);
    const stop = t.startTransferListeners(["tx-10"]);
    await vi.waitFor(() => expect(ws().panes[0].tabs.some((x) => x.id === "tab-y")).toBe(true));
    await vi.waitFor(() => expect(fake.listeners.map((l) => l.event).sort()).toEqual(["focus-tab", "tab-transfer"]));
    move([page("tab-z", "Z.md")]);
    await fake.listeners.find((l) => l.event === "tab-transfer")!.handler({ payload: { id: "tx-11" } });
    await vi.waitFor(() => expect(ws().panes[0].tabs.some((x) => x.id === "tab-z")).toBe(true));
    await fake.listeners.find((l) => l.event === "focus-tab")!.handler({ payload: { keys: ["file:nb:B.md"] } });
    expect(ws().panes[0].active).toBe("b");
    stop();
    expect(fake.listeners).toEqual([]);
  });
});

describe("the windows a tab can move to", () => {
  it("lists the other windows by title, with the label when two share a title", async () => {
    expect(await t.destinations()).toEqual([
      { label: "doc-1", name: "Plan - Hivemind (doc-1)" },
      { label: "doc-2", name: "Plan - Hivemind (doc-2)" },
    ]);
  });

  it("includes the main window for a pop-out, and not the pop-out itself", async () => {
    window.location.hash = "#window=doc-1";
    try {
      expect((await t.destinations()).map((d) => d.label)).toEqual(["main", "doc-2"]);
    } finally { window.location.hash = ""; }
  });
});

// Stage D: a drag that lets go over another window sends the point, and that window puts the tabs in the pane under it.
describe("a drop point", () => {
  const sentMove = () => t.unpack<{ drop?: { x: number; y: number } }>(fake.calls.find((c) => c.cmd === "transfer_put")!.args as Uint8Array);

  it("travels with a move to an existing window, and not with one to a new window", async () => {
    fake.onPut = confirm();
    await t.sendTabs(["a"], "doc-1", { at: { x: 412, y: 118 } });
    expect(sentMove().drop).toEqual({ x: 412, y: 118 });
    fake.calls.length = 0;
    await t.sendTabs(["b"], "new", { at: { x: 2400, y: 640 } });
    expect(sentMove().drop).toBeUndefined();
    fake.calls.length = 0;
    await t.sendTabs(["n"], "doc-1");
    expect(sentMove().drop).toBeUndefined();
  });

  describe("on arrival", () => {
    const panes = () => useWorkspace.setState({ panes: [{ id: "p0", tabs: [page("a", "A.md")], active: "a" }, { id: "p1", tabs: [page("b", "B.md")], active: "b" }], focused: "p0" });
    const section = (id: string) => { const el = document.createElement("section"); el.dataset.wsPane = id; const inner = document.createElement("div"); el.append(inner); return inner; };
    const land = (drop?: { x: number; y: number }) => { fake.taken = t.pack({ kind: "tabs", tabs: [page("tab-in", "In.md")], ...(drop ? { drop } : {}) }); return t.receiveTransfer(`tx-${Math.random()}`); };
    const paneOf = () => ws().panes.find((p) => p.tabs.some((x) => x.id === "tab-in"))?.id;
    let asked: number[][] = [];
    beforeEach(() => {
      asked = [];
      Object.defineProperty(window, "devicePixelRatio", { value: 2, configurable: true });
      document.elementFromPoint = (x: number, y: number) => { asked.push([x, y]); return under; };
      panes();
    });
    let under: Element | null = null;

    it("puts the tabs in the pane under the point, which it turns from physical to CSS pixels", async () => {
      under = section("p1");
      await land({ x: 600, y: 300 });
      expect(asked).toEqual([[300, 150]]);
      expect(paneOf()).toBe("p1");
      expect(ws().focused).toBe("p1");
    });

    it("uses the pane in front when the point is over no pane, or there is no point", async () => {
      under = document.createElement("div");
      await land({ x: 10, y: 10 });
      expect(paneOf()).toBe("p0");
      useWorkspace.getState().takeTab("tab-in");
      asked = [];
      await land();
      expect(asked).toEqual([]);
      expect(paneOf()).toBe("p0");
    });

    it("ignores a point that is not numbers", async () => {
      under = section("p1");
      await land({ x: "no", y: null } as never);
      expect(paneOf()).toBe("p0");
    });
  });
});
