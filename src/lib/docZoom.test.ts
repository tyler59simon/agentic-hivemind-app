// @vitest-environment jsdom
// Document zoom (DOC-ZOOM): the steps, how a fit mode resolves, what is remembered per document, and the default
// (sync between windows is in appearance.test.ts).
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  adoptLooseZoom, applyDocZoomDefault, DOC_ZOOM_DEFAULTS, DOC_ZOOM_LIMIT, DOC_ZOOM_STEPS, docZoomDefault, docZoomMoved, docZoomOf, hasTextColumn,
  initDocZoomDefault, isZoomableTab, resolveTextZoom, sanitize, setDocZoomOf, stepDocZoom, stepTabZoom, useDocZoom, useDocZooms, useShownZoom, zoomKindOf, type DocZoom,
} from "./docZoom";
import { prefs } from "./prefs";
import { applyType } from "./typography";
import type { Mode } from "../workspace/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => { localStorage.clear(); applyDocZoomDefault(1, false); useDocZooms.setState({ zooms: {}, loose: {} }); useShownZoom.setState({ byTab: {} }); });
afterEach(() => { document.body.innerHTML = ""; });

const zooms = () => useDocZooms.getState().zooms;
const file = (path: string, notebook = "nb") => ({ id: `t-${path}`, kind: "file" as const, file: { notebook, path } });

describe("stepping", () => {
  it("goes to the next step in and out, and stops at the ends", () => {
    expect(stepDocZoom(1, 1, 1)).toBe(1.1);
    expect(stepDocZoom(1, -1, 1)).toBe(0.9);
    expect(stepDocZoom(0.5, -1, 0.5)).toBe(0.5);
    expect(stepDocZoom(3, 1, 3)).toBe(3);
    expect(stepDocZoom(2, 1, 2)).toBe(2.5);
  });

  it("walks every step in both directions", () => {
    let z = DOC_ZOOM_STEPS[0];
    const up = [z];
    for (let i = 0; i < 20; i++) { z = stepDocZoom(z, 1, z); if (up[up.length - 1] !== z) up.push(z); }
    expect(up).toEqual(DOC_ZOOM_STEPS);
    const down = [z];
    for (let i = 0; i < 20; i++) { z = stepDocZoom(z, -1, z); if (down[down.length - 1] !== z) down.push(z); }
    expect(down).toEqual([...DOC_ZOOM_STEPS].reverse());
  });

  it("steps a fit mode from the percent it shows now", () => {
    expect(stepDocZoom("fit-width", 1, 1.3)).toBe(1.5);
    expect(stepDocZoom("fit-width", -1, 1.3)).toBe(1.25);
    expect(stepDocZoom("fit-page", 1, 0.8)).toBe(0.9);
    expect(stepDocZoom("fit-page", -1, 0.8)).toBe(0.75);
    // A fit that lands on a step is passed, not repeated.
    expect(stepDocZoom("fit-width", 1, 1.25)).toBe(1.5);
    expect(stepDocZoom("fit-width", -1, 1.25)).toBe(1.1);
    expect(stepDocZoom("fit-width", 1, 1.2500001)).toBe(1.5);
    // And it stops at the ends from a fit as well.
    expect(stepDocZoom("fit-width", 1, 4)).toBe(3);
    expect(stepDocZoom("fit-width", -1, 0.3)).toBe(0.5);
  });
});

describe("the zoom a text document draws at", () => {
  it("keeps a percent as it is, within the range", () => {
    expect(resolveTextZoom(1.5, 800, 600)).toBe(1.5);
    expect(resolveTextZoom(9, 800, 600)).toBe(3);
    expect(resolveTextZoom(0.1, 800, 600)).toBe(0.5);
  });

  it("fills the pane with the column for both fit modes", () => {
    expect(resolveTextZoom("fit-width", 900, 600)).toBe(1.5);
    expect(resolveTextZoom("fit-page", 900, 600)).toBe(1.5);
    expect(resolveTextZoom("fit-width", 450, 600)).toBe(0.75);
  });

  it("holds a fit to the range", () => {
    expect(resolveTextZoom("fit-width", 3000, 600)).toBe(3);
    expect(resolveTextZoom("fit-width", 100, 600)).toBe(0.5);
  });

  it("is 100% when the Document width is Full, or a size is unknown", () => {
    expect(resolveTextZoom("fit-width", 900, null)).toBe(1);
    expect(resolveTextZoom("fit-page", 900, null)).toBe(1);
    expect(resolveTextZoom("fit-width", 0, 600)).toBe(1);
    expect(resolveTextZoom("fit-width", NaN, 600)).toBe(1);
    expect(resolveTextZoom("fit-width", 900, 0)).toBe(1);
  });
});

describe("what is remembered per document", () => {
  it("keeps the latest zoom of a key", () => {
    useDocZooms.getState().set("file:nb:a.md", 1.5);
    useDocZooms.getState().set("file:nb:a.md", "fit-width");
    expect(zooms()).toEqual({ "file:nb:a.md": "fit-width" });
  });

  it("holds a number to the range", () => {
    useDocZooms.getState().set("note:x", 12);
    expect(zooms()["note:x"]).toBe(3);
  });

  it("keeps at most the limit and lets the one zoomed longest ago go", () => {
    const { set } = useDocZooms.getState();
    for (let i = 0; i < DOC_ZOOM_LIMIT; i++) set(`file:nb:${i}.md`, 2);
    set("file:nb:0.md", 1.5);   // the oldest is used again, so the next oldest goes
    set("file:nb:new.md", 0.75);
    const keys = Object.keys(zooms());
    expect(keys).toHaveLength(DOC_ZOOM_LIMIT);
    expect(keys).not.toContain("file:nb:1.md");
    expect(keys).toContain("file:nb:0.md");
    expect(keys[keys.length - 1]).toBe("file:nb:new.md");
    expect(zooms()["file:nb:0.md"]).toBe(1.5);
  });

  it("is kept on this computer and read back, with a bad stored entry repaired", async () => {
    useDocZooms.getState().set("file:nb:a.md", 2);
    expect(JSON.parse(localStorage.getItem("hivemind.docZoom")!).state.zooms).toEqual({ "file:nb:a.md": 2 });
    localStorage.setItem("hivemind.docZoom", JSON.stringify({ state: { zooms: { "file:nb:a.md": 1.25, "file:nb:b.md": "wide", "note:c": 99 } }, version: 1 }));
    await useDocZooms.persist.rehydrate();
    expect(zooms()).toEqual({ "file:nb:a.md": 1.25 });
  });

  it("starts empty when what was stored is not a map", async () => {
    localStorage.setItem("hivemind.docZoom", "{not json");
    await useDocZooms.persist.rehydrate();
    expect(zooms()).toEqual({});
  });
});

describe("sanitize", () => {
  it("drops values that are not a zoom", () => {
    const bad = { a: "huge", b: null, c: true, d: NaN, e: -1, f: 0.2, g: 3.5, h: [1], i: { z: 1 }, "": 1.5 };
    const good = { "file:nb:a.md": 0.5, "file:nb:b.md": 3, "note:c": "fit-width", "note:d": "fit-page", "note:e": 0.67 };
    expect(sanitize({ zooms: { ...bad, ...good } })).toEqual(good);
  });

  it("accepts nothing it cannot read", () => {
    for (const stored of [null, undefined, 4, "x", [], {}, { zooms: null }, { zooms: [1.5] }, { zooms: "1.5" }]) expect(sanitize(stored)).toEqual({});
  });

  it("keeps the newest entries when more than the limit are stored", () => {
    const many = Object.fromEntries(Array.from({ length: DOC_ZOOM_LIMIT + 20 }, (_, i) => [`file:nb:${i}.md`, 1.5]));
    const kept = Object.keys(sanitize({ zooms: many }));
    expect(kept).toHaveLength(DOC_ZOOM_LIMIT);
    expect(kept[0]).toBe("file:nb:20.md");
  });
});

describe("a file or folder that moves", () => {
  const seed = () => useDocZooms.setState({ zooms: {
    "file:nb:Notes/a.md": 1.5, "file:nb:Notes/sub/b.md": "fit-width", "file:nb:Notes2/c.md": 2, "file:nb:Notes.md": 0.75,
    "file:other:Notes/a.md": 1.25, "note:abc": 1.1,
  } });

  it("carries a file's zoom to its new name", () => {
    seed();
    docZoomMoved("nb", "Notes/a.md", "Notes/z.md");
    expect(zooms()).toEqual({
      "file:nb:Notes/z.md": 1.5, "file:nb:Notes/sub/b.md": "fit-width", "file:nb:Notes2/c.md": 2, "file:nb:Notes.md": 0.75,
      "file:other:Notes/a.md": 1.25, "note:abc": 1.1,
    });
  });

  it("carries everything under a folder, and leaves a folder with a similar name and other notebooks alone", () => {
    seed();
    docZoomMoved("nb", "Notes", "Archive/Notes");
    expect(zooms()).toEqual({
      "file:nb:Archive/Notes/a.md": 1.5, "file:nb:Archive/Notes/sub/b.md": "fit-width", "file:nb:Notes2/c.md": 2, "file:nb:Notes.md": 0.75,
      "file:other:Notes/a.md": 1.25, "note:abc": 1.1,
    });
  });

  it("changes nothing when the move touches no remembered document", () => {
    seed();
    const before = zooms();
    docZoomMoved("nb", "Elsewhere", "Else");
    expect(zooms()).toBe(before);
  });

  it("is kept after the move", () => {
    seed();
    docZoomMoved("nb", "Notes/a.md", "b.md");
    expect(JSON.parse(localStorage.getItem("hivemind.docZoom")!).state.zooms["file:nb:b.md"]).toBe(1.5);
  });
});

describe("the default", () => {
  it("is 100% until it is changed, and offers the steps and Fit width", () => {
    expect(docZoomDefault()).toBe(1);
    expect(DOC_ZOOM_DEFAULTS.map((d) => d.label)).toEqual(["50%", "67%", "75%", "90%", "100%", "110%", "125%", "150%", "175%", "200%", "250%", "300%", "Fit width"]);
  });

  it("is kept on this computer, and read back at start", () => {
    applyDocZoomDefault(1.75);
    expect(prefs.docZoom()).toBe(1.75);
    applyDocZoomDefault("fit-width");
    expect(localStorage.getItem(prefs.docZoomKey)).toBe("fit-width");
    applyDocZoomDefault(1, false);
    initDocZoomDefault();
    expect(docZoomDefault()).toBe("fit-width");
  });

  it("is not saved by applying a value that came from the settings file", () => {
    applyDocZoomDefault(2, false);
    expect(localStorage.getItem(prefs.docZoomKey)).toBeNull();
  });

  it("is 100% for a value that is not offered", () => {
    applyDocZoomDefault(1.3);
    expect(docZoomDefault()).toBe(1);
    applyDocZoomDefault("fit-page" as unknown as "fit-width");
    expect(docZoomDefault()).toBe(1);
    for (const copy of ["nonsense", "0", "-1", "", "NaN"]) {
      localStorage.setItem(prefs.docZoomKey, copy);
      expect(prefs.docZoom()).toBe(1);
    }
  });
});

describe("the zoom of a tab's document", () => {
  function mount(tab: Parameters<typeof useDocZoom>[0]) {
    const seen: { zoom: DocZoom; setZoom: (z: DocZoom) => void }[] = [];
    const Probe = () => { seen.push(useDocZoom(tab)); return null; };
    const root = createRoot(document.createElement("div"));
    return { seen, last: () => seen[seen.length - 1], render: () => act(async () => root.render(createElement(Probe))), root };
  }

  it("is the default until the document gets its own, and then follows the document, not the tab", async () => {
    applyDocZoomDefault(1.25, false);
    const a = mount(file("a.md"));
    await a.render();
    expect(a.last().zoom).toBe(1.25);
    await act(async () => a.last().setZoom(2));
    expect(a.last().zoom).toBe(2);
    expect(zooms()).toEqual({ "file:nb:a.md": 2 });
    // The same document in another tab (a split pane, or the file opened again) shows the same zoom.
    const again = mount({ ...file("a.md"), id: "other-tab" });
    await again.render();
    expect(again.last().zoom).toBe(2);
    // Another document is not affected, and a later change of the default leaves a document with its own zoom alone.
    const b = mount(file("b.md"));
    await b.render();
    expect(b.last().zoom).toBe(1.25);
    await act(async () => applyDocZoomDefault("fit-width", false));
    expect(a.last().zoom).toBe(2);
    expect(b.last().zoom).toBe("fit-width");
  });

  it("uses a note's ref as its key", async () => {
    const n = mount({ id: "t1", kind: "note", ref: "sandbox:abc" });
    await n.render();
    await act(async () => n.last().setZoom("fit-page"));
    expect(zooms()).toEqual({ "note:sandbox:abc": "fit-page" });
  });

  it("keeps the zoom of a new note or new file in memory, per tab, and never in the saved map", async () => {
    const n = mount({ id: "tab-1", kind: "new-note" });
    const f = mount({ id: "tab-2", kind: "new-file" });
    const same = mount({ id: "tab-1", kind: "new-note" });
    await n.render();
    await f.render();
    await same.render();
    await act(async () => n.last().setZoom(1.5));
    expect(n.last().zoom).toBe(1.5);
    expect(same.last().zoom).toBe(1.5);
    expect(f.last().zoom).toBe(1);
    expect(zooms()).toEqual({});
    expect(localStorage.getItem("hivemind.docZoom") ?? "").not.toContain("tab-1");
  });

  it("does nothing for no tab", async () => {
    const none = mount(undefined);
    await none.render();
    await act(async () => none.last()?.setZoom(2));
    expect(none.last().zoom).toBe(1);
    expect(zooms()).toEqual({});
    expect(useDocZooms.getState().loose).toEqual({});
  });
});

describe("which tabs zoom as documents", () => {
  const f = (path: string, mode?: Mode) => ({ id: "t", kind: "file" as const, file: { notebook: "nb", path }, mode });

  it("takes notes, new notes, new files, Markdown pages, code and text files and the large file view", () => {
    for (const tab of [{ id: "t", kind: "note" as const, ref: "d:1" }, { id: "t", kind: "new-note" as const }, { id: "t", kind: "new-file" as const },
      f("a.md", "reading"), f("a.md", "live"), f("a.md", "source"), f("a.markdown"), f("code.ts"), f("log.txt", "source"), f("log.txt", "bigfile"), f("a.md", "bigfile")]) {
      expect(isZoomableTab(tab), `${tab.kind} ${(tab as { file?: { path: string } }).file?.path ?? ""}`).toBe(true);
    }
  });

  it("leaves out rich pages, boards, drawings, SVG and Mermaid files, PDF and Word, the hex view, history and tabs that are not documents", () => {
    for (const path of ["p.hmdoc", "c.canvas", "d.drawio", "d.dio", "i.svg", "m.mmd", "m.mermaid"]) expect(isZoomableTab(f(path)), path).toBe(false);
    for (const mode of ["hex", "history"] as const) for (const path of ["r.pdf", "w.docx"]) expect(isZoomableTab(f(path, mode)), `${path} ${mode}`).toBe(false);
    expect(isZoomableTab(f("w.docx", "edit"))).toBe(false);
    expect(isZoomableTab(f("a.bin", "hex"))).toBe(false);
    expect(isZoomableTab(f("a.md", "history"))).toBe(false);
    expect(isZoomableTab({ id: "t", kind: "find" })).toBe(false);
    expect(isZoomableTab({ id: "t", kind: "compare" })).toBe(false);
    expect(isZoomableTab(undefined)).toBe(false);
  });

  it("scales PDF and Word preview pages itself, so the pane marks them without scaling their text", () => {
    for (const path of ["r.pdf", "R.PDF", "w.docx"]) {
      for (const mode of [undefined, "preview", "edit"] as const) {
        if (path.endsWith("docx") && mode === "edit") continue;
        expect([path, mode, zoomKindOf(f(path, mode))]).toEqual([path, mode, "paged"]);
      }
    }
    expect(zoomKindOf(f("a.md", "live"))).toBe("text");
    expect(zoomKindOf({ id: "t", kind: "note" as const, ref: "d:1" })).toBe("text");
    expect(zoomKindOf(f("p.hmdoc"))).toBeNull();
    for (const path of ["r.pdf", "w.docx"]) expect(hasTextColumn(f(path)), path).toBe(false);
  });

  it("has the Document width column for notes and Markdown pages only", () => {
    expect(hasTextColumn({ id: "t", kind: "note", ref: "d:1" })).toBe(true);
    expect(hasTextColumn({ id: "t", kind: "new-note" })).toBe(true);
    expect(hasTextColumn(f("a.md", "live"))).toBe(true);
    expect(hasTextColumn(f("a.md", "reading"))).toBe(true);
    expect(hasTextColumn(f("a.md", "bigfile"))).toBe(false);
    expect(hasTextColumn(f("code.ts"))).toBe(false);
    expect(hasTextColumn({ id: "t", kind: "new-file" })).toBe(false);
    expect(hasTextColumn(f("p.hmdoc"))).toBe(false);
  });
});

describe("zoom read and changed outside a component", () => {
  const tab = { id: "t1", kind: "file" as const, file: { notebook: "nb", path: "a.md" } };

  it("reads the default until the document has a zoom, and sets by the document's key", () => {
    applyDocZoomDefault(1.5, false);
    expect(docZoomOf(tab)).toBe(1.5);
    setDocZoomOf(tab, 2);
    expect(docZoomOf(tab)).toBe(2);
    expect(zooms()).toEqual({ "file:nb:a.md": 2 });
  });

  it("steps from what the pane draws in a fit mode, and Reset goes to 100%", () => {
    setDocZoomOf(tab, "fit-width");
    useShownZoom.getState().show("t1", 1.3);
    stepTabZoom(tab, 1);
    expect(docZoomOf(tab)).toBe(1.5);
    stepTabZoom(tab, -1);
    expect(docZoomOf(tab)).toBe(1.25);
    stepTabZoom(tab, 0);
    expect(docZoomOf(tab)).toBe(1);
    // With nothing drawn yet, a fit steps from 100%.
    setDocZoomOf(tab, "fit-page");
    useShownZoom.getState().show("t1", null);
    stepTabZoom(tab, 1);
    expect(docZoomOf(tab)).toBe(1.1);
  });

  it("keeps a new tab's zoom in memory and hands it to the document once that is saved", () => {
    const fresh = { id: "n1", kind: "new-note" as const };
    setDocZoomOf(fresh, 1.75);
    expect(docZoomOf(fresh)).toBe(1.75);
    expect(zooms()).toEqual({});
    adoptLooseZoom("n1", "note:d:9");
    expect(zooms()).toEqual({ "note:d:9": 1.75 });
    expect(useDocZooms.getState().loose).toEqual({});
    // A tab that never got a zoom changes nothing.
    adoptLooseZoom("n2", "note:d:10");
    expect(zooms()).toEqual({ "note:d:9": 1.75 });
  });

  it("forgets what a pane no longer draws", () => {
    useShownZoom.getState().show("t1", 2);
    expect(useShownZoom.getState().byTab).toEqual({ t1: 2 });
    useShownZoom.getState().show("t1", null);
    useShownZoom.getState().show("never", null);
    expect(useShownZoom.getState().byTab).toEqual({});
  });
});

describe("the Document width attribute", () => {
  it("is on <html> for App.css, which keeps a Full width column from being multiplied", () => {
    applyType("doc_width", "full", false);
    expect(document.documentElement.dataset.docWidth).toBe("full");
    applyType("doc_width", "narrow", false);
    expect(document.documentElement.dataset.docWidth).toBe("narrow");
    applyType("doc_width", "normal", false);
  });
});
