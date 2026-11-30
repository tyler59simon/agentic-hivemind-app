// @vitest-environment jsdom
// A quit or a window close waits for the drafts still in their one second debounce: a Memory note edited just before, and a new
// note (DOCOS-1G review, A02).
import { beforeEach, describe, expect, it, vi } from "vitest";

const disk = vi.hoisted(() => ({ gate: null as Promise<void> | null, fail: false, puts: [] as string[], done: [] as string[] }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args?: { key?: string }) => {
    if (cmd === "draft_put") {
      disk.puts.push(args!.key!);
      if (disk.gate) await disk.gate;
      if (disk.fail) throw new Error("The disk is full");
      disk.done.push(args!.key!);
    }
    return null;
  }),
}));

const sessions = await import("./noteSessions");
const fresh = await import("./newNoteFlush");
const { flushWindowDrafts } = await import("../../documents/flush");
const { putDraft } = await import("../../lib/drafts");

const fields = (title: string) => ({ title, body: "", type: "knowledge" as const, tags: [], context: "", review_by: "", files: [] });
const edited = (ref: string) => {
  const stop = sessions.acquire("store", ref);
  const key = sessions.sessionKey("store", ref);
  sessions.patchSession(key, { st: { base: fields("Old"), rev: "r1", mine: fields("Old"), version: 1 } });
  sessions.editSession(key, { title: `New ${ref}` });
  return stop;
};
const gate = () => { let open!: () => void; disk.gate = new Promise<void>((r) => { open = r; }); return () => { disk.gate = null; open(); }; };
const settled = async (p: Promise<unknown>) => { let done = false; void p.then(() => { done = true; }); await new Promise((r) => setTimeout(r, 20)); return done; };

beforeEach(() => { disk.gate = null; disk.fail = false; disk.puts.length = 0; disk.done.length = 0; });

describe("a Memory note edited a moment ago", () => {
  it("is written by the flush, which does not return before the write has", async () => {
    const stop = edited("d:1");
    expect(sessions.noteDraftsPending()).toBe(true);
    expect(disk.puts).toEqual([]); // still in the debounce
    const release = gate();
    const flushed = flushWindowDrafts();
    expect(await settled(flushed)).toBe(false);
    expect(disk.puts).toHaveLength(1);
    release();
    expect(await flushed).toEqual([]);
    expect(disk.done).toHaveLength(1);
    expect(sessions.noteDraftsPending()).toBe(false);
    stop();
  });

  it("names the note when its draft cannot be kept, and stops naming it once a later write works", async () => {
    const stop = edited("d:2");
    disk.fail = true;
    expect(await flushWindowDrafts()).toEqual([expect.stringContaining("New d:2: Error: The disk is full")]);
    disk.fail = false;
    sessions.editSession(sessions.sessionKey("store", "d:2"), { title: "again" });
    expect(await flushWindowDrafts()).toEqual([]);
    stop();
  });

  it("waits for the write the last pane starts as it closes", async () => {
    const stop = edited("d:3");
    const release = gate();
    stop(); // the pane ends: persist runs now, un-awaited by the pane
    const flushed = flushWindowDrafts();
    expect(await settled(flushed)).toBe(false);
    release();
    await flushed;
    expect(disk.done).toHaveLength(1);
  });
});

describe("a new note", () => {
  it("is written by the flush, also when its tab closed meanwhile", async () => {
    const write = vi.fn(async () => { await putDraft({ key: "new-t1", domain: "d", mine: fields("x"), savedAt: "t" }); return null; });
    const forget = fresh.registerNewNote("t1", write);
    const release = gate();
    const flushed = flushWindowDrafts();
    expect(await settled(flushed)).toBe(false);
    release();
    expect(await flushed).toEqual([]);
    expect(write).toHaveBeenCalledOnce();
    forget();
    fresh.trackDraftWrite(new Promise((r) => setTimeout(r, 30)));
    expect(fresh.newNoteDraftsPending()).toBe(true);
    await flushWindowDrafts();
    expect(fresh.newNoteDraftsPending()).toBe(false);
  });

  it("reports the line a failed write gives", async () => {
    const forget = fresh.registerNewNote("t2", async () => "Plan: Error: The disk is full");
    expect(await flushWindowDrafts()).toEqual(["Plan: Error: The disk is full"]);
    forget();
  });
});
