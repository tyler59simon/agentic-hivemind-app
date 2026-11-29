// Which viewer a file tab shows, from its mode and its document (NS-6B), and the tab as it is drawn for the zoom rules (DOC-ZOOM).
import { describe, expect, it } from "vitest";
import type { DocState } from "./session";
import { drawnTab, viewerOf } from "./viewer";
import { hasTextColumn, zoomKindOf } from "../lib/docZoom";

const doc = (patch: Partial<DocState>) => ({ status: "clean", error: undefined, base: null, ...patch }) as DocState;
const binary = doc({ status: "readOnly", base: { binary: true } as DocState["base"] });
const huge = doc({ status: "error", error: "a.log is larger than 64 MB" });
const file = (path: string, mode?: "source" | "live" | "bigfile" | "hex") => ({ id: "t", kind: "file" as const, file: { notebook: "nb", path }, mode });

describe("viewerOf", () => {
  it("is what the user picked in the tab, then what the document needs", () => {
    expect(viewerOf({ mode: "hex" }, undefined)).toBe("hex");
    expect(viewerOf({ mode: "bigfile" }, doc({}))).toBe("bigfile");
    expect(viewerOf({ mode: "source" }, binary)).toBe("hex");
    expect(viewerOf({ mode: "live" }, huge)).toBe("bigfile");
    expect(viewerOf({}, binary)).toBe("hex");
  });

  it("is none for an ordinary document, a missing one, another error or a text file that is read only", () => {
    expect(viewerOf({ mode: "live" }, undefined)).toBeNull();
    expect(viewerOf({ mode: "live" }, doc({}))).toBeNull();
    expect(viewerOf({ mode: "live" }, doc({ status: "error", error: "not found" }))).toBeNull();
    expect(viewerOf({ mode: "source" }, doc({ status: "readOnly", base: { binary: false } as DocState["base"] }))).toBeNull();
  });
});

describe("drawnTab", () => {
  it("gives a tab in a viewer that viewer as its mode, so the zoom rules see what is drawn", () => {
    expect(zoomKindOf(file("a.dat", "source"))).toBe("text");
    expect(zoomKindOf(drawnTab(file("a.dat", "source"), binary))).toBeNull();
    expect(hasTextColumn(file("a.md", "live"))).toBe(true);
    expect(hasTextColumn(drawnTab(file("a.md", "live"), huge))).toBe(false);
    expect(zoomKindOf(drawnTab(file("a.md", "live"), huge))).toBe("text");
  });

  it("returns the same tab when no viewer is on", () => {
    const tab = file("a.md", "live");
    expect(drawnTab(tab, doc({}))).toBe(tab);
    expect(drawnTab(tab, undefined)).toBe(tab);
  });
});
