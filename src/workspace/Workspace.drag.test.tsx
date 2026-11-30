// @vitest-environment jsdom
// Dragging a tab with the pointer (DOCOS-1G Stage D): click or drag, Escape, and where the drop goes (this window, another
// window, nowhere), with the cursor read from Rust as `window_hit` says.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const fake = vi.hoisted(() => ({
  calls: [] as { cmd: string; args?: unknown }[],
  hit: null as unknown,
  sent: [] as { ids: string[]; to: string; opts: unknown }[],
  /** When set, `window_hit` answers only once it resolves. */
  gate: null as Promise<void> | null,
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args?: unknown) => {
    fake.calls.push({ cmd, args });
    if (cmd === "window_hit") { await fake.gate; if (fake.hit instanceof Error) throw fake.hit; return fake.hit; }
    if (cmd === "windows_list") return [];
    return null;
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emitTo: vi.fn(async () => undefined) }));
vi.mock("../lib/transfer", async (original) => ({
  ...(await original<typeof import("../lib/transfer")>()),
  sendTabs: vi.fn(async (ids: string[], to: string, opts: unknown) => { fake.sent.push({ ids, to, opts }); return { ok: true, label: to }; }),
}));
vi.mock("../features/editor/NoteTab", () => ({ NoteTab: () => null }));
vi.mock("../features/editor/NewNote", () => ({ NewNote: () => null }));
vi.mock("../features/notes/FileTab", () => ({ FileTab: () => null, saveFileTab: vi.fn() }));
vi.mock("../features/notes/NewFileTab", () => ({ NewFileTab: () => null }));
Element.prototype.scrollIntoView = () => {};
const capture = { set: vi.fn(), has: vi.fn(() => true), release: vi.fn() };
Element.prototype.setPointerCapture = capture.set;
Element.prototype.hasPointerCapture = capture.has;
Element.prototype.releasePointerCapture = capture.release;

const { Workspace } = await import("./Workspace");
const { useWorkspace } = await import("./store");
const { useTabDrag, DRAG_PX } = await import("./tabDrag");
const { useMoving } = await import("../lib/transfer");

let root: Root | null = null;
/** What `document.elementFromPoint` answers: set per test. */
let under: Element | null = null;
document.elementFromPoint = () => under;

const note = (id: string) => ({ id, kind: "note" as const, ref: `d:${id}`, title: id.toUpperCase(), mode: "live" as const });
const layout = () => useWorkspace.getState().panes.map((p) => `${p.id}:${p.tabs.map((t) => t.id).join("")}`);
const pill = (id: string) => document.querySelector<HTMLElement>(`[data-tab-id="${id}"]`)!;
const main = (id: string) => pill(id).querySelector<HTMLElement>(".tab-main")!;
const strip = (paneId: string) => document.querySelector<HTMLElement>(`[data-ws-pane="${paneId}"] [data-ws-strip]`)!;
const body = (paneId: string) => document.querySelector<HTMLElement>(`[data-ws-pane="${paneId}"] .pane-body`)!;
const ghost = () => document.querySelector(".tab-ghost");
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
/** jsdom has no layout: each pill is 100px wide, from the left of its strip. */
const measure = () => {
  for (const pane of document.querySelectorAll("[data-ws-pane]")) {
    [...pane.querySelectorAll<HTMLElement>("[data-tab-id]")].forEach((p, i) => {
      p.getBoundingClientRect = () => ({ left: i * 100, width: 100, right: i * 100 + 100, top: 0, bottom: 30, height: 30, x: i * 100, y: 0, toJSON: () => ({}) });
    });
  }
};

/** A pointer event of `type` at (x, y) on `el` (it bubbles to the window, as a captured pointer's events do). */
const fire = async (el: Element | Window, type: string, x = 0, y = 0, extra: PointerEventInit = {}) => {
  await act(async () => { el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX: x, clientY: y, ...extra })); });
};
const press = (id: string, x = 10, y = 10) => { measure(); return fire(main(id), "pointerdown", x, y); };
const dragTo = (id: string, x: number, y: number) => fire(main(id), "pointermove", x, y);
const release = (id: string, x: number, y: number) => fire(main(id), "pointerup", x, y);

async function mount(panes = [{ id: "p0", tabs: [note("a"), note("b"), note("c")], active: "a" }, { id: "p1", tabs: [note("x")], active: "x" }]) {
  useWorkspace.setState({ panes, focused: panes[0].id, dirty: {}, reveal: null });
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient()}><Workspace /></QueryClientProvider>));
}

beforeEach(() => {
  fake.calls.length = 0; fake.sent.length = 0; fake.gate = null;
  fake.hit = { screen: { x: 1000, y: 500 }, window: { label: "main", x: 150, y: 20 } };
  under = null;
  capture.set.mockClear(); capture.release.mockClear();
  window.location.hash = "";
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  document.body.className = "";
  useTabDrag.setState({ drag: null });
});

const hitCalls = () => fake.calls.filter((c) => c.cmd === "window_hit").length;

describe("pressing a tab", () => {
  it("takes pointer capture on the tab, so the pointer keeps reporting outside the window", async () => {
    await mount();
    await fire(main("a"), "pointerdown", 10, 10, { pointerId: 7 });
    expect(capture.set).toHaveBeenCalledWith(7);
    expect(capture.set.mock.contexts[0]).toBe(main("a"));
    await fire(main("a"), "pointercancel", 10, 10, { pointerId: 7 });
  });

  it("is a click under the threshold: nothing shows, nothing is asked, and the click picks the tab", async () => {
    await mount();
    await press("b", 150, 10);
    await dragTo("b", 150 + DRAG_PX - 2, 10);
    expect(ghost()).toBeNull();
    await release("b", 152, 10);
    expect(hitCalls()).toBe(0);
    expect(layout()).toEqual(["p0:abc", "p1:x"]);
    await act(async () => main("b").click());
    expect(useWorkspace.getState().panes[0].active).toBe("b");
  });

  it("is a drag from the threshold on", async () => {
    await mount();
    await press("b", 150, 10);
    await dragTo("b", 150 + DRAG_PX, 10);
    expect(ghost()).not.toBeNull();
    await fire(main("b"), "pointercancel");
  });

  it("ignores other buttons and the close mark", async () => {
    await mount();
    await fire(main("a"), "pointerdown", 10, 10, { button: 2 });
    await dragTo("a", 200, 200);
    expect(ghost()).toBeNull();
    await fire(pill("a").querySelector(".tab-close")!, "pointerdown", 10, 10);
    await dragTo("a", 200, 200);
    expect(ghost()).toBeNull();
  });
});

describe("dragging within the window", () => {
  it("shows the tab's name at the pointer and a mark at the slot, and takes them away at the end", async () => {
    await mount();
    under = strip("p0");
    await press("a");
    await dragTo("a", 160, 12); // right of b's middle
    expect(ghost()!.textContent).toBe("A");
    expect(pill("a").classList.contains("dragging")).toBe(true);
    expect(pill("c").classList.contains("drop-before")).toBe(true);
    await dragTo("a", 120, 12); // left of b's middle
    expect(pill("b").classList.contains("drop-before")).toBe(true);
    expect(pill("c").classList.contains("drop-before")).toBe(false);
    await dragTo("a", 290, 12); // right of the last tab's middle: the end
    expect(document.querySelector("[data-ws-pane=p0] [role=tablist]")!.classList.contains("drop-end")).toBe(true);
    expect(document.body.classList.contains("tab-dragging")).toBe(true);
    await release("a", 290, 12);
    await settle();
    expect(ghost()).toBeNull();
    expect(document.querySelector(".drop-end, .drop-before")).toBeNull();
    expect(document.body.classList.contains("tab-dragging")).toBe(false);
    expect(capture.release).toHaveBeenCalled();
  });

  it("reorders in the strip when the cursor is over this window", async () => {
    await mount();
    under = strip("p0");
    await press("a");
    await dragTo("a", 290, 12);
    await release("a", 290, 12);
    await settle();
    expect(hitCalls()).toBe(1);
    expect(layout()).toEqual(["p0:bca", "p1:x"]);
    expect(fake.sent).toEqual([]);
  });

  it("moves to another pane when let go over its body, and into its strip at the slot", async () => {
    await mount();
    under = body("p1");
    await press("b");
    await dragTo("b", 400, 200);
    expect(document.querySelector('[data-ws-pane="p1"]')!.classList.contains("drop-body")).toBe(true);
    await release("b", 400, 200);
    await settle();
    expect(layout()).toEqual(["p0:ac", "p1:xb"]);
    under = strip("p1");
    await press("a");
    await dragTo("a", 120, 12); // between x and b
    await release("a", 120, 12);
    await settle();
    expect(layout()).toEqual(["p0:c", "p1:xab"]);
  });

  it("does nothing when let go over its own pane's body or over no pane", async () => {
    await mount();
    under = body("p0");
    await press("a");
    await dragTo("a", 300, 200);
    expect(document.querySelector(".drop-body")).toBeNull();
    await release("a", 300, 200);
    await settle();
    under = null;
    await press("a");
    await dragTo("a", 300, 200);
    await release("a", 300, 200);
    await settle();
    expect(layout()).toEqual(["p0:abc", "p1:x"]);
    expect(fake.sent).toEqual([]);
  });

  it("swallows the click that ends a drag, and not the next one", async () => {
    await mount();
    under = body("p0"); // a drop that moves nothing, so only the click could change the active tab
    await press("a");
    await dragTo("a", 290, 200);
    // The browser sends the click right after the pointerup, in the same task.
    await act(async () => {
      main("a").dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 1, clientX: 290, clientY: 200 }));
      main("b").click();
    });
    expect(useWorkspace.getState().panes[0].active).toBe("a");
    await settle();
    await act(async () => main("c").click());
    expect(useWorkspace.getState().panes[0].active).toBe("c");
  });
});

describe("cancelling", () => {
  it("Escape takes the ghost away at once, drops nothing when the button is let go, and the click does not pick the tab", async () => {
    await mount();
    under = strip("p0");
    await press("a");
    await dragTo("a", 290, 12);
    expect(ghost()).not.toBeNull();
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => { window.dispatchEvent(esc); });
    expect(esc.defaultPrevented).toBe(true);
    expect(ghost()).toBeNull();
    await dragTo("a", 100, 12); // the button is still down: nothing shows
    expect(ghost()).toBeNull();
    await act(async () => {
      main("a").dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 1, clientX: 100, clientY: 12 }));
      main("b").click();
    });
    await settle();
    expect(hitCalls()).toBe(0);
    expect(layout()).toEqual(["p0:abc", "p1:x"]);
    expect(useWorkspace.getState().panes[0].active).toBe("a");
    expect(fake.sent).toEqual([]);
    // The key is not kept: a later Escape is left alone.
    const later = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    window.dispatchEvent(later);
    expect(later.defaultPrevented).toBe(false);
  });

  it("pointercancel and a lost capture end the drag cleanly and drop nothing", async () => {
    await mount();
    under = strip("p0");
    await press("a");
    await dragTo("a", 290, 12);
    await fire(main("a"), "pointercancel", 290, 12);
    expect(ghost()).toBeNull();
    expect(document.body.classList.contains("tab-dragging")).toBe(false);
    await release("a", 290, 12);
    await press("b");
    await dragTo("b", 290, 12);
    await act(async () => { main("b").dispatchEvent(new PointerEvent("lostpointercapture", { bubbles: true, pointerId: 1 })); });
    expect(ghost()).toBeNull();
    await release("b", 290, 12);
    await settle();
    expect(hitCalls()).toBe(0);
    expect(layout()).toEqual(["p0:abc", "p1:x"]);
    // A new press starts a new drag.
    await press("a");
    await dragTo("a", 290, 12);
    expect(ghost()).not.toBeNull();
    await fire(main("a"), "pointercancel");
  });

  it("follows only the pointer that pressed", async () => {
    await mount();
    await press("a");
    await fire(main("a"), "pointermove", 300, 300, { pointerId: 2 });
    expect(ghost()).toBeNull();
    await fire(main("a"), "pointerup", 300, 300, { pointerId: 2 });
    await dragTo("a", 300, 300);
    expect(ghost()).not.toBeNull();
    // Another pointer's cancel and lost capture leave the drag alone (D08).
    await fire(main("a"), "pointercancel", 0, 0, { pointerId: 2 });
    await act(async () => { main("a").dispatchEvent(new PointerEvent("lostpointercapture", { bubbles: true, pointerId: 2 })); });
    expect(ghost()).not.toBeNull();
    await fire(main("a"), "pointercancel");
    expect(ghost()).toBeNull();
  });

  it("ends the drag when its tab leaves the page, so no release is needed and the next drag can start (D03)", async () => {
    await mount();
    under = strip("p0");
    await press("a");
    await dragTo("a", 290, 12);
    expect(ghost()).not.toBeNull();
    const gone = main("a");
    await act(async () => { useWorkspace.getState().closeTab("p0", "a"); });
    // The browser reports the lost capture at the document when the element is gone.
    expect(ghost()).toBeNull();
    expect(document.body.classList.contains("tab-dragging")).toBe(false);
    await act(async () => { document.dispatchEvent(new PointerEvent("lostpointercapture", { bubbles: true, pointerId: 1 })); });
    expect(gone.isConnected).toBe(false);
    await press("b");
    await dragTo("b", 290, 12);
    expect(ghost()).not.toBeNull();
    await fire(main("b"), "pointercancel");
  });

  it("ends the drag on a lost capture reported at the document", async () => {
    await mount();
    await press("a");
    await dragTo("a", 290, 12);
    await act(async () => { document.dispatchEvent(new PointerEvent("lostpointercapture", { bubbles: true, pointerId: 1 })); });
    expect(ghost()).toBeNull();
    await press("b");
    await dragTo("b", 290, 12);
    expect(ghost()).not.toBeNull();
    await fire(main("b"), "pointercancel");
  });
});

describe("a tab that changes while the cursor is being read (D05)", () => {
  const hold = () => { let open = () => {}; fake.gate = new Promise<void>((r) => { open = r; }); return open; };

  it("is not moved in this window once a menu move has frozen it", async () => {
    await mount();
    under = strip("p0");
    await press("a");
    await dragTo("a", 290, 12);
    const open = hold();
    await release("a", 290, 12);
    useMoving.getState().set(["a"], true);
    open();
    await settle();
    useMoving.getState().set(["a"], false);
    expect(layout()).toEqual(["p0:abc", "p1:x"]);
    expect(fake.sent).toEqual([]);
  });

  it("is not sent anywhere once it is frozen, and a pop-out whose last tab froze is not moved", async () => {
    window.location.hash = "#window=doc-3";
    await mount([{ id: "p0", tabs: [note("a")], active: "a" }]);
    fake.hit = { screen: { x: 2400, y: 640 }, window: null };
    await press("a");
    await dragTo("a", 1500, 900);
    const open = hold();
    await release("a", 1500, 900);
    useMoving.getState().set(["a"], true);
    open();
    await settle();
    useMoving.getState().set(["a"], false);
    expect(fake.sent).toEqual([]);
    expect(fake.calls.some((c) => c.cmd === "window_move")).toBe(false);
  });

  it("is left alone when it closed meanwhile", async () => {
    await mount();
    under = strip("p0");
    await press("a");
    await dragTo("a", 290, 12);
    const open = hold();
    await release("a", 290, 12);
    await act(async () => { useWorkspace.getState().closeTab("p0", "a"); });
    open();
    await settle();
    expect(layout()).toEqual(["p0:bc", "p1:x"]);
  });
});

describe("keyboard focus after a drag (D09)", () => {
  const frame = () => act(async () => { await new Promise((r) => requestAnimationFrame(() => r(null))); });

  it("is on the moved tab in the other pane when the dragged tab had it", async () => {
    await mount();
    under = body("p1");
    main("b").focus();
    await press("b");
    await dragTo("b", 400, 200);
    await release("b", 400, 200);
    await settle();
    await frame();
    expect(layout()).toEqual(["p0:ac", "p1:xb"]);
    expect(document.activeElement).toBe(main("b"));
  });

  it("is not taken when the tab did not have it", async () => {
    await mount();
    under = body("p1");
    const other = document.createElement("input");
    document.body.append(other);
    await press("b");
    other.focus();
    await dragTo("b", 400, 200);
    await release("b", 400, 200);
    await settle();
    await frame();
    expect(document.activeElement).toBe(other);
  });
});

describe("dragging out of the window", () => {
  it("sends the tab to the window the cursor is over, with the point in that window", async () => {
    await mount();
    fake.hit = { screen: { x: 900, y: 300 }, window: { label: "doc-2", x: 412, y: 118 } };
    under = null; // the pointer is outside this window's page
    await press("a");
    await dragTo("a", -50, 400);
    await release("a", -50, 400);
    await settle();
    expect(fake.sent).toEqual([{ ids: ["a"], to: "doc-2", opts: { at: { x: 412, y: 118 } } }]);
    expect(layout()).toEqual(["p0:abc", "p1:x"]);
  });

  it("sends it to another window even when the pointer still reports a spot here (that window is in front)", async () => {
    await mount();
    fake.hit = { screen: { x: 900, y: 300 }, window: { label: "doc-1", x: 10, y: 10 } };
    under = strip("p0");
    await press("a");
    await dragTo("a", 290, 12);
    await release("a", 290, 12);
    await settle();
    expect(fake.sent.map((s) => s.to)).toEqual(["doc-1"]);
    expect(layout()).toEqual(["p0:abc", "p1:x"]);
  });

  it("opens a new window at the cursor when no window is under it", async () => {
    await mount();
    fake.hit = { screen: { x: 2400, y: 640 }, window: null };
    await press("c");
    await dragTo("c", 1500, 900);
    await release("c", 1500, 900);
    await settle();
    expect(fake.sent).toEqual([{ ids: ["c"], to: "new", opts: { at: { x: 2400, y: 640 } } }]);
  });

  it("moves a pop-out instead when its last tab is let go over no window", async () => {
    window.location.hash = "#window=doc-3";
    await mount([{ id: "p0", tabs: [note("a")], active: "a" }]);
    fake.hit = { screen: { x: 2400, y: 640 }, window: null };
    await press("a");
    await dragTo("a", 1500, 900);
    await release("a", 1500, 900);
    await settle();
    expect(fake.sent).toEqual([]);
    expect(fake.calls.find((c) => c.cmd === "window_move")!.args).toEqual({ label: "doc-3", at: { x: 2400, y: 640 } });
  });

  it("opens a new window from a pop-out that has other tabs, and from the main window even with one tab", async () => {
    window.location.hash = "#window=doc-3";
    await mount([{ id: "p0", tabs: [note("a"), note("b")], active: "a" }]);
    fake.hit = { screen: { x: 5, y: 6 }, window: null };
    await press("a");
    await dragTo("a", 1500, 900);
    await release("a", 1500, 900);
    await settle();
    expect(fake.sent).toEqual([{ ids: ["a"], to: "new", opts: { at: { x: 5, y: 6 } } }]);
    await act(async () => root!.unmount());
    root = null;
    document.body.innerHTML = "";
    fake.sent.length = 0;
    window.location.hash = "";
    await mount([{ id: "p0", tabs: [note("a")], active: "a" }]);
    await press("a");
    await dragTo("a", 1500, 900);
    await release("a", 1500, 900);
    await settle();
    expect(fake.sent).toEqual([{ ids: ["a"], to: "new", opts: { at: { x: 5, y: 6 } } }]);
    expect(fake.calls.some((c) => c.cmd === "window_move")).toBe(false);
  });

  it("moves nothing when Rust cannot say where the cursor is and the pointer is outside; inside it trusts the pointer", async () => {
    await mount();
    fake.hit = new Error("no cursor");
    under = null;
    await press("a");
    await dragTo("a", -40, 12);
    await release("a", -40, 12);
    await settle();
    expect(fake.sent).toEqual([]);
    expect(layout()).toEqual(["p0:abc", "p1:x"]);
    under = strip("p0");
    await press("a");
    await dragTo("a", 290, 12);
    await release("a", 290, 12);
    await settle();
    expect(layout()).toEqual(["p0:bca", "p1:x"]);
  });
});
