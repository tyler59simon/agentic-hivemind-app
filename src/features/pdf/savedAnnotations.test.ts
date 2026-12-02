// @vitest-environment jsdom
// The files `src-tauri/src/pdf_annots.rs` writes (committed in `fixtures/`, kept current by the Rust test `committed_fixtures_match_the_writer`)
// are read by the real pdf.js: the incremental revision, in a classic xref file and in an xref stream file, shows the Highlight with its QuadPoints.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const open = async (name: string) => {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const data = new Uint8Array(readFileSync(join(process.cwd(), "src/features/pdf/fixtures", name)));
  const task = pdfjs.getDocument({ data, useWorkerFetch: false, disableFontFace: true });
  return { task, doc: await task.promise };
};

describe.each(["highlight-classic.pdf", "highlight-xrefstream.pdf"])("%s", (name) => {
  it("has the Highlight with its QuadPoints, colour, text, author and appearance", async () => {
    const { task, doc } = await open(name);
    const annots = await (await doc.getPage(1)).getAnnotations({ intent: "display" });
    expect(annots).toHaveLength(1);
    const a = annots[0];
    expect(a.subtype).toBe("Highlight");
    expect(a.rect).toEqual([100, 700, 300, 720]);
    expect(Array.from(a.quadPoints as ArrayLike<number>)).toEqual([100, 720, 300, 720, 100, 700, 300, 700]);
    expect(Array.from(a.color)).toEqual([255, 235, 59]);
    expect(a.contentsObj.str).toBe("Note é");
    expect(a.titleObj.str).toBe("Tyler");
    expect(a.hasAppearance).toBe(true);
    expect(a.id).toBeTruthy();
    await task.destroy();
  });

  it("draws the page content and the highlight over it", async () => {
    const { task, doc } = await open(name);
    const ops = await (await doc.getPage(1)).getOperatorList({ intent: "display", annotationMode: 1 });
    expect(ops.fnArray.length).toBeGreaterThan(5);
    await task.destroy();
  });
});

describe("ink-note-freetext.pdf", () => {
  it("has the Ink, Text and FreeText with their geometry, text and appearance", async () => {
    const { task, doc } = await open("ink-note-freetext.pdf");
    const annots = await (await doc.getPage(1)).getAnnotations({ intent: "display" });
    expect(annots.map((a) => a.subtype)).toEqual(["Ink", "Text", "FreeText"]);
    const [ink, note, box] = annots;
    expect(ink.rect).toEqual([98.5, 98.5, 301.5, 301.5]);
    expect(ink.inkLists.map((l: ArrayLike<number>) => Array.from(l))).toEqual([[100, 100, 150, 140, 200, 100], [300, 300]]);
    expect(Array.from(ink.color)).toEqual([220, 38, 38]);
    expect(ink.borderStyle.width).toBe(3);
    expect(ink.hasAppearance).toBe(true);
    expect(note.rect).toEqual([72, 680, 92, 700]);
    expect(note.contentsObj.str).toBe("Check this");
    expect(note.titleObj.str).toBe("Tyler");
    expect(note.name).toBe("NoIcon"); // pdf.js draws no icon of its own when the note has an appearance stream
    expect(note.hasAppearance).toBe(true);
    expect(box.rect).toEqual([100, 500, 220, 560]);
    expect(box.contentsObj.str).toContain("Hello wrapped text");
    expect(box.hasAppearance).toBe(true);
    await task.destroy();
  });

  it("draws every appearance", async () => {
    const { task, doc } = await open("ink-note-freetext.pdf");
    const ops = await (await doc.getPage(1)).getOperatorList({ intent: "display", annotationMode: 1 });
    expect(ops.fnArray.length).toBeGreaterThan(20);
    await task.destroy();
  });
});

describe("edited-and-deleted.pdf", () => {
  it("shows the edited highlight and no longer the deleted note, and the ids are the object numbers", async () => {
    const { task, doc } = await open("edited-and-deleted.pdf");
    const annots = await (await doc.getPage(1)).getAnnotations({ intent: "display" });
    expect(annots.map((a) => a.subtype)).toEqual(["Highlight", "Ink"]);
    expect(annots[0].contentsObj.str).toBe("Edited comment");
    expect(annots[0].id).toMatch(/^\d+R$/);
    await task.destroy();
  });
});
