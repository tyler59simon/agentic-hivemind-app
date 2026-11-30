// @vitest-environment jsdom
// Which window this is, what the other windows hold, and how windows ask each other things (DOCOS-1G). The Tauri side is a
// small fake: listeners by event name and window, `emit_to` delivery, and a table of windows that answer or stay silent.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface Listener { event: string; target?: { kind: string; label?: string }; handler: (e: { payload: unknown }) => unknown }
const fake = vi.hoisted(() => ({
  listeners: [] as Listener[],
  windows: [] as { label: string; title: string; main: boolean; focused: boolean }[],
  docs: {} as Record<string, string[]>,
  sent: [] as { label: string; event: string; payload: { request: string } }[],
  /** What a window answers to an event, by event and window label; a window with no entry is silent. */
  answer: {} as Record<string, Record<string, unknown>>,
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => (cmd === "windows_list" ? fake.windows : cmd === "window_docs_all" ? fake.docs : null)),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, handler: Listener["handler"], options?: { target?: Listener["target"] }) => {
    const entry = { event, handler, target: options?.target };
    fake.listeners.push(entry);
    return () => { fake.listeners.splice(fake.listeners.indexOf(entry), 1); };
  }),
  emitTo: vi.fn(async (label: string, event: string, payload: { request: string }) => {
    fake.sent.push({ label, event, payload });
    if (fake.answer[event] && label in fake.answer[event]) {
      const reply = fake.answer[event][label];
      for (const l of [...fake.listeners]) if (l.event === "window-reply") await l.handler({ payload: { request: payload.request, from: label, reply } });
    }
  }),
}));

const w = await import("./windows");

const win = (label: string, title = label) => ({ label, title, main: label === "main", focused: false });
beforeEach(() => {
  fake.listeners.length = 0; fake.windows = [win("main", "Hivemind"), win("doc-1", "Plan - Hivemind")]; fake.docs = {}; fake.sent.length = 0; fake.answer = {};
  w.useOtherWindows.setState({ docs: {} });
  window.location.hash = "";
});
afterEach(() => { vi.useRealTimers(); window.location.hash = ""; });

describe("which window this is", () => {
  it("reads the label from the hash every time", () => {
    expect([w.windowLabel(), w.isPopout()]).toEqual(["main", false]);
    window.location.hash = "#window=doc-3";
    expect([w.windowLabel(), w.isPopout()]).toEqual(["doc-3", true]);
    window.location.hash = "#capture";
    expect(w.windowLabel()).toBe("main");
    window.location.hash = "#window=doc-";
    expect(w.windowLabel()).toBe("main");
  });

  it("listens as this window, so an event sent to another window does not reach it", async () => {
    window.location.hash = "#window=doc-2";
    await w.listenHere("tab-transfer", () => {});
    expect(fake.listeners[0].target).toEqual({ kind: "WebviewWindow", label: "doc-2" });
  });
});

describe("what the other windows hold", () => {
  it("names the keys of a tab, a comparison with both of its files", () => {
    expect(w.docKeysOfTab({ kind: "file", file: { notebook: "nb", path: "A.md" } })).toEqual(["file:nb:A.md"]);
    expect(w.docKeysOfTab({ kind: "note", ref: "d:1" })).toEqual(["note:d:1"]);
    expect(w.docKeysOfTab({ kind: "compare", compare: { left: { notebook: "nb", path: "A.md" }, right: { notebook: "nb", path: "B.md" } } })).toEqual(["file:nb:A.md", "file:nb:B.md"]);
    expect(w.docKeysOfTab({ kind: "new-note" })).toEqual([]);
    expect(w.docKeysOfTab({ kind: "new-file" })).toEqual([]);
    expect(w.docKeysOfTab({ kind: "find" })).toEqual([]);
  });

  it("starts from the listing and follows window-docs, a closed window clearing its keys", async () => {
    fake.docs = { main: ["file:nb:Mine.md"], "doc-1": ["file:nb:A.md"] };
    const stop = w.startWindowMirror();
    await vi.waitFor(() => expect(w.ownerOf("file:nb:A.md")).toBe("doc-1"));
    expect(w.ownerOf("file:nb:Mine.md")).toBeNull(); // this window's own keys are not another window's
    const heard = fake.listeners.find((l) => l.event === "window-docs")!;
    await heard.handler({ payload: { label: "doc-2", keys: ["note:d:1"] } });
    expect(w.ownerOf("note:d:1")).toBe("doc-2");
    await heard.handler({ payload: { label: "doc-1", keys: [] } });
    expect(w.ownerOf("file:nb:A.md")).toBeNull();
    stop();
    expect(w.ownerOf("note:d:1")).toBeNull();
  });

  it("finds a page under a folder, and names the window in the refusal", async () => {
    w.useOtherWindows.setState({ docs: { "doc-1": ["file:nb:Plans/Q1/A.md"] } });
    expect(w.ownerUnder("nb", "Plans")).toEqual({ label: "doc-1", path: "Plans/Q1/A.md" });
    expect(w.ownerUnder("nb", "Plans/Q1/A.md")).not.toBeNull();
    expect(w.ownerUnder("nb", "Plans/Q")).toBeNull();
    expect(w.ownerUnder("other", "Plans")).toBeNull();
    await expect(w.refuseWhenOpenElsewhere("nb", ["Elsewhere", "Plans"], "delete it")).rejects.toThrow("A.md is open in Plan - Hivemind. Close it there before you delete it.");
    await expect(w.refuseWhenOpenElsewhere("nb", ["Elsewhere"], "delete it")).resolves.toBeUndefined();
  });
});

describe("asking the other windows", () => {
  it("collects the replies of the windows that answer and names the one that does not", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fake.windows = [win("main", "Hivemind"), win("doc-1", "Plan - Hivemind"), win("doc-2", "Notes - Hivemind")];
    fake.answer = { ping: { "doc-1": { n: 1 } } };
    const asked = w.askWindows<{ n: number }>("ping", { hello: true }, 1000);
    await vi.advanceTimersByTimeAsync(1100);
    expect(await asked).toEqual([
      { label: "doc-1", title: "Plan - Hivemind", answered: true, reply: { n: 1 } },
      { label: "doc-2", title: "Notes - Hivemind", answered: false, reply: null },
    ]);
    expect(fake.sent.map((s) => s.label)).toEqual(["doc-1", "doc-2"]);
    expect(fake.listeners.some((l) => l.event === "window-reply")).toBe(false); // stopped listening
  });

  it("returns as soon as every window has answered, and asks nobody when it is alone", async () => {
    fake.answer = { ping: { "doc-1": "pong" } };
    const started = Date.now();
    expect((await w.askWindows<string>("ping", undefined, 5000))[0].reply).toBe("pong");
    expect(Date.now() - started).toBeLessThan(1000);
    fake.windows = [win("main")];
    expect(await w.askWindows("ping")).toEqual([]);
  });

  it("does not ask a window it was told to leave out", async () => {
    fake.answer = { ping: { "doc-1": "pong" } };
    expect(await w.askWindows("ping", undefined, 100, ["doc-1"])).toEqual([]);
    expect(fake.sent).toEqual([]);
  });

  it("answers a question with the handler's reply, addressed to the asker", async () => {
    window.location.hash = "#window=doc-1";
    const stop = w.answerWindows<number, { n: number }>("double", (p) => p.n * 2);
    await vi.waitFor(() => expect(fake.listeners.length).toBe(1));
    expect(fake.listeners[0].target).toEqual({ kind: "WebviewWindow", label: "doc-1" });
    await fake.listeners[0].handler({ payload: { request: "r1", from: "main", payload: { n: 4 } } });
    expect(fake.sent[0]).toMatchObject({ label: "main", event: "window-reply", payload: { request: "r1", from: "doc-1", reply: 8 } });
    stop();
  });
});
