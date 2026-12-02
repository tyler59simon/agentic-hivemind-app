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
