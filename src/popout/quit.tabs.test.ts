// @vitest-environment jsdom
// What the quit path and a workspace save ask the pop-outs (DOCOS-1H C): a window that was silent at a cancelled quit is asked again.
import { describe, expect, it, vi } from "vitest";

const asked: string[][] = [];
vi.mock("../lib/windows", async (orig) => ({
  ...(await orig<object>()),
  askWindows: vi.fn(async (_e: string, _p: unknown, _ms: number, except: string[] = []) => {
    asked.push(except);
    return [{ label: "doc-1", title: "", answered: false, reply: null }];
  }),
}));
vi.mock("../lib/transfer", () => ({ whenNothingMoves: vi.fn(async () => undefined) }));

const Q = await import("./quit");

describe("silent pop-outs", () => {
  it("are skipped by the quit path only, not by a save", async () => {
    await Q.probePopouts(); // doc-1 is silent
    asked.length = 0;
    await Q.appendPopoutTabs();
    await Q.popoutTabs();
    expect(asked).toEqual([["doc-1"], []]);
  });
});
