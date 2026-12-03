// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { parseMode, parseSpread, rowOfPage, spreadRows, usePdfView } from "./readingView";

describe("spreadRows", () => {
  it("shows one page in a row when the spread is off", () => {
    expect(spreadRows(3, "none")).toEqual([[0], [1], [2]]);
  });

  it("pairs 1-2, 3-4 with odd pages first, and leaves the last odd page alone", () => {
    expect(spreadRows(5, "odd")).toEqual([[0, 1], [2, 3], [4]]);
    expect(spreadRows(4, "odd")).toEqual([[0, 1], [2, 3]]);
  });

  it("leaves the cover alone and pairs 2-3, 4-5 with even pages first, and a last page that has no partner stays alone", () => {
    expect(spreadRows(5, "even")).toEqual([[0], [1, 2], [3, 4]]);
    expect(spreadRows(4, "even")).toEqual([[0], [1, 2], [3]]);
  });

  it("copes with no pages and one page", () => {
    expect(spreadRows(0, "odd")).toEqual([]);
    expect(spreadRows(0, "even")).toEqual([]);
    expect(spreadRows(1, "odd")).toEqual([[0]]);
    expect(spreadRows(1, "even")).toEqual([[0]]);
  });

  it("finds the row of a page", () => {
    const rows = spreadRows(5, "even");
    expect([0, 1, 2, 3, 4].map((i) => rowOfPage(rows, i))).toEqual([0, 1, 1, 2, 2]);
  });
});

describe("the settings", () => {
  beforeEach(() => { localStorage.clear(); usePdfView.setState({ mode: "light", spread: "none" }); });

  it("accept only the known values", () => {
    expect(parseMode("night")).toBe("night");
    expect(parseMode("blue")).toBeNull();
    expect(parseMode(undefined)).toBeNull();
    expect(parseSpread("even")).toBe("even");
    expect(parseSpread("both")).toBeNull();
  });

  it("are kept in the browser's storage and read back, a damaged value falling back to the default", async () => {
    usePdfView.getState().setMode("sepia");
    usePdfView.getState().setSpread("odd");
    const raw = JSON.parse(localStorage.getItem("hivemind.pdfView")!);
    expect(raw.state).toEqual({ mode: "sepia", spread: "odd" });
    usePdfView.setState({ mode: "light", spread: "none" });
    localStorage.setItem("hivemind.pdfView", JSON.stringify({ state: { mode: "neon", spread: "even" }, version: 1 }));
    await usePdfView.persist.rehydrate();
    expect(usePdfView.getState()).toMatchObject({ mode: "light", spread: "even" });
  });
});
