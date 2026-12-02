// @vitest-environment jsdom
// A PDF with a /Highlight annotation made by another app (generated here with pdf-lib, with an appearance stream) is read by the real
// pdf.js, and only what the annotation layer draws goes through to it.
import { describe, expect, it } from "vitest";
import { pdfWithAnnotations } from "./annotatedPdf.testutil";
import { annotationsForLayer, nonEmptyDivs } from "./pageLayers";

describe("annotations from other apps", () => {
  it("are read by pdf.js, and only links go to the annotation layer", async () => {
    const bytes = await pdfWithAnnotations();
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = pdfjs.getDocument({ data: bytes.slice(), useWorkerFetch: false, disableFontFace: true });
    const doc = await task.promise;
    const all = await (await doc.getPage(1)).getAnnotations({ intent: "display" });
    expect(all.map((a: { subtype: string }) => a.subtype).sort()).toEqual(["Highlight", "Link"]);
    expect(annotationsForLayer(all).map((a: { subtype: string }) => a.subtype)).toEqual(["Link"]);
    await task.destroy();
  });
});

describe("nonEmptyDivs", () => {
  it("skips the elements of empty strings, which the search does not count", () => {
    const divs = ["a", "b", "c"].map((t) => Object.assign(document.createElement("span"), { textContent: t }));
    expect(nonEmptyDivs(["x", "", "y"], divs)).toEqual([divs[0], divs[2]]);
  });
});
