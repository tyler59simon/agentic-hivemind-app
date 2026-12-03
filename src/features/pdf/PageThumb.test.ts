import { describe, expect, it } from "vitest";
import { createThumbQueue } from "./PageThumb";

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("the thumbnail queue", () => {
  it("runs the limit at a time, in the order added, and starts the next when one ends", async () => {
    const q = createThumbQueue(2);
    const ran: number[] = [];
    const ends: (() => void)[] = [];
    for (const n of [1, 2, 3]) q.add(() => { ran.push(n); return new Promise<void>((r) => ends.push(r)); });
    expect(ran).toEqual([1, 2]);
    ends[0]();
    await tick();
    expect(ran).toEqual([1, 2, 3]);
  });

  it("frees the slot when a job fails, and drops a job taken out before it ran", async () => {
    const q = createThumbQueue(1);
    const ran: number[] = [];
    q.add(async () => { ran.push(1); throw new Error("no page"); });
    const drop = q.add(async () => { ran.push(2); });
    drop();
    q.add(async () => { ran.push(3); });
    await tick();
    await tick();
    expect(ran).toEqual([1, 3]);
  });
});
