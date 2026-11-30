import { describe, expect, it } from "vitest";
import { step } from "./listKeys";

describe("step", () => {
  it("moves one row and holds at the ends", () => {
    expect(step(["a", "b", "c"], "b", 1)).toBe("c");
    expect(step(["a", "b", "c"], "c", 1)).toBe("c");
    expect(step(["a", "b", "c"], "a", -1)).toBe("a");
  });

  it("starts at the first row going down and the last going up, and has nothing in an empty list", () => {
    expect(step(["a", "b"], undefined, 1)).toBe("a");
    expect(step(["a", "b"], "gone", -1)).toBe("b");
    expect(step([], undefined, 1)).toBeUndefined();
  });
});
