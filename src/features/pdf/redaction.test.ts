import { describe, expect, it } from "vitest";
import { liveMarks, quadRects, redactionLines } from "./redaction";
import type { RedactionReport } from "../../lib/pdf";
import type { RedactMark } from "./store";
import type { PdfPageSpec } from "./pdfWriter";

describe("redaction helpers", () => {
  it("a selection quad becomes its box, a little narrower so a letter that only touches it stays", () => {
    // top-left, top-right, bottom-left, bottom-right
    expect(quadRects([10, 50, 110, 50, 10, 40, 110, 40])).toEqual([[10.4, 40, 109.6, 50]]);
    expect(quadRects([10, 50, 11, 50, 10, 40, 11, 40])).toEqual([[10, 40, 11, 50]]);
    expect(quadRects([1, 2, 3])).toEqual([]);
    expect(quadRects([0, 10, 50, 10, 0, 0, 50, 0, 60, 10, 90, 10, 60, 0, 90, 0])).toHaveLength(2);
  });

  it("marks on pages that are not pages of the file as it is on disk are left out, and the others get their page number", () => {
    const pages = [
      { id: "base-0", source: "base", sourcePageIndex: 0, rotation: 0 },
      { id: "base-2", source: "base", sourcePageIndex: 2, rotation: 0 },
      { id: "new-1", source: "blank", rotation: 0 },
    ] as unknown as PdfPageSpec[];
    const marks: RedactMark[] = [
      { id: "a", pageId: "base-2", page: 3, rect: [1, 2, 3, 4] },
      { id: "b", pageId: "base-1", page: 2, rect: [1, 2, 3, 4] },
      { id: "c", pageId: "new-1", page: 1, rect: [1, 2, 3, 4] },
    ];
    expect(liveMarks(marks, pages)).toEqual({ marks: [{ page: 3, rect: [1, 2, 3, 4] }], ignored: 2 });
  });

  it("says what was removed in plain words", () => {
    const report: RedactionReport = { pages: 2, marks: 3, charsRemoved: 1, textObjectsCut: 1, imagesEdited: 2, objectsRemoved: 0, annotationsRemoved: 0, fieldsCleared: 1, signaturesRemoved: 1, metadataStripped: false, warnings: [], checks: [] };
    expect(redactionLines(report)).toEqual(["Removed 1 character of text, pixels of 2 pictures, 1 form field from 2 pages.", "The digital signatures were removed."]);
    expect(redactionLines({ ...report, charsRemoved: 0, imagesEdited: 0, fieldsCleared: 0, signaturesRemoved: 0, metadataStripped: true })[0]).toContain("nothing but the marked area");
  });
});
