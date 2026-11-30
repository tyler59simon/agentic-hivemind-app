// @vitest-environment jsdom
// A window tells the others which documents it holds (DOCOS-1G): sorted keys, a moment after the tabs settle, and only when they
// changed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sent = vi.hoisted(() => [] as string[][]);
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args?: { keys?: string[] }) => { if (cmd === "window_docs_set") sent.push(args!.keys!); return null; }),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emitTo: vi.fn(async () => undefined) }));

const { openDocKeys, startDocumentSync } = await import("./sync");
const { useWorkspace } = await import("../workspace/store");

const page = (id: string, path: string) => ({ id, kind: "file" as const, file: { notebook: "nb", path } });
const reset = (tabs: object[] = []) => useWorkspace.setState({ panes: [{ id: "p0", tabs: tabs as never, active: null }], focused: "p0", dirty: {} });

beforeEach(() => { sent.length = 0; vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); reset(); });
afterEach(() => { vi.useRealTimers(); });

describe("the keys a window holds", () => {
  it("are the pages and notes of its tabs, once each and in order, and nothing for tabs no other window could open", () => {
    const panes = [
      { tabs: [page("a", "B.md"), page("a2", "B.md"), { id: "n", kind: "note" as const, ref: "d:1" }, { id: "w", kind: "new-note" as const }] },
      { tabs: [page("c", "A.md"), { id: "f", kind: "find" as const }, { id: "u", kind: "new-file" as const }] },
    ];
    expect(openDocKeys(panes)).toEqual(["file:nb:A.md", "file:nb:B.md", "note:d:1"]);
  });
});

describe("telling the other windows", () => {
  it("sends nothing at first, then the keys a moment after a tab opens, once for a burst of changes", async () => {
    const stop = startDocumentSync();
    await vi.advanceTimersByTimeAsync(500);
    expect(sent).toEqual([]);
    reset([page("a", "A.md")]);
    reset([page("a", "A.md"), page("b", "B.md")]);
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toEqual([]); // still settling
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toEqual([["file:nb:A.md", "file:nb:B.md"]]);
    stop();
  });

  it("sends only when the keys changed: a rename of the active tab or a new pane says nothing", async () => {
    const stop = startDocumentSync();
    reset([page("a", "A.md")]);
    await vi.advanceTimersByTimeAsync(200);
    useWorkspace.setState({ focused: "p0", panes: [{ id: "p0", tabs: [page("a", "A.md")] as never, active: "a" }] });
    await vi.advanceTimersByTimeAsync(200);
    expect(sent).toHaveLength(1);
    reset([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(sent).toEqual([["file:nb:A.md"], []]);
    stop();
  });

  it("tells them what the saved layout already holds when it starts", async () => {
    reset([page("a", "A.md")]);
    const stop = startDocumentSync();
    await vi.advanceTimersByTimeAsync(10);
    expect(sent).toEqual([["file:nb:A.md"]]);
    stop();
  });
});
