// OBS-1 stage C: how the quick switcher reads what is typed, and what a typed page name makes.
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("sigma", () => ({ default: class {} }));
const { readTyped } = await import("./switcher");
const { splitTyped } = await import("../notes/actions");

describe("readTyped", () => {
  it("reads Page#heading, Page#^block and plain text", () => {
    expect(readTyped("Roadmap")).toEqual({ kind: "pages" });
    expect(readTyped("Roadmap#")).toEqual({ kind: "headings", page: "Roadmap", filter: "" });
    expect(readTyped("Roadmap#Risk plan")).toEqual({ kind: "headings", page: "Roadmap", filter: "Risk plan" });
    expect(readTyped("Roadmap#^")).toEqual({ kind: "blocks", page: "Roadmap", filter: "" });
    expect(readTyped("Roadmap#^cos")).toEqual({ kind: "blocks", page: "Roadmap", filter: "cos" });
    // A # with no page before it is a plain search: the core switcher has no heading search across pages.
    expect(readTyped("#risk")).toEqual({ kind: "pages" });
    expect(readTyped("  #")).toEqual({ kind: "pages" });
  });
});

describe("splitTyped", () => {
  it("splits a folder from the name and refuses names no file can have", () => {
    expect(splitTyped("Idea")).toEqual({ folder: null, name: "Idea" });
    expect(splitTyped("  Projects/Deep/Idea.md ")).toEqual({ folder: "Projects/Deep", name: "Idea" });
    expect(splitTyped("A" + String.fromCharCode(92) + "B")).toEqual({ folder: "A", name: "B" });
    expect(splitTyped("/Lead")).toEqual({ folder: null, name: "Lead" });
    for (const bad of ["", "  ", "a/../b", "..", "x:y", "what?", "a/"]) {
      if (bad === "a/") expect(splitTyped(bad)).toEqual({ folder: null, name: "a" });
      else expect(splitTyped(bad)).toBeNull();
    }
  });
});
