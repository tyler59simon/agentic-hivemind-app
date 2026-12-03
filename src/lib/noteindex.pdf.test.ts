// PDF-3 Stage B: how a PDF hit is named and what the PDF tab says about the file's text index.
import { describe, expect, it } from "vitest";
import { pdfSuffix, pdfTextLine, type PdfTextStatus } from "./noteindex";

const status = (over: Partial<PdfTextStatus>): PdfTextStatus => ({ status: "ok", pages: 12, indexed: 12, textPages: 12, ocrPages: 0, note: "", ...over });

describe("pdfSuffix", () => {
  it("is the file's own extension for a PDF and nothing for any other page", () => {
    expect(pdfSuffix("pdf", "Reports/Q3.pdf")).toBe(".pdf");
    expect(pdfSuffix("pdf", "Reports/Q3.PDF")).toBe(".PDF");
    expect(pdfSuffix("md", "Reports/Q3.md")).toBe("");
    expect(pdfSuffix("canvas", "Board.canvas")).toBe("");
  });
});

describe("pdfTextLine", () => {
  it("says how many pages are indexed", () => {
    expect(pdfTextLine(status({}))).toBe("Text indexed: 12 of 12 pages");
    expect(pdfTextLine(status({ pages: 12, indexed: 11, note: "some pages could not be read: page 4: bad" }))).toBe("Text indexed: 11 of 12 pages (some pages could not be read: page 4: bad)");
  });

  it("says when a limit cut the reading", () => {
    expect(pdfTextLine(status({ status: "truncated", pages: 3000, indexed: 2000, note: "only the first 2000 pages are read" }))).toBe("Text partly indexed: 2000 of 3000 pages, truncated (only the first 2000 pages are read)");
  });

  it("says how many pages have text from OCR (PDF-3 Stage C)", () => {
    expect(pdfTextLine(status({ pages: 3, indexed: 3, textPages: 3, ocrPages: 3 }))).toBe("Text from OCR: 3 of 3 pages");
    expect(pdfTextLine(status({ pages: 10, indexed: 10, textPages: 10, ocrPages: 4 }))).toBe("Text indexed: 6 of 10 pages, plus 4 from OCR");
  });

  it("says when text recognition found no text on a scan", () => {
    expect(pdfTextLine(status({ status: "empty", note: "OCR found no text on 3 pages" }))).toBe("No text layer, and text recognition found no text (OCR found no text on 3 pages): search finds this file by name only");
  });

  it("says a scan has no text layer", () => {
    expect(pdfTextLine(status({ status: "empty", note: "no page has text" }))).toBe("No text layer: search finds this file by name only");
  });

  it("says the engine is missing, with the reason", () => {
    expect(pdfTextLine(status({ status: "no-engine", pages: 0, indexed: 0, textPages: 0, note: "no PDFium library found" }))).toBe("Text not indexed: the PDF engine is missing (no PDFium library found)");
  });

  it("says a password is needed, and gives the reason for an error", () => {
    expect(pdfTextLine(status({ status: "encrypted", note: "needs a password" }))).toBe("Text not indexed: the file needs a password");
    expect(pdfTextLine(status({ status: "error", note: "70000000 bytes is over the 64 MB limit" }))).toBe("Text not indexed: 70000000 bytes is over the 64 MB limit");
    expect(pdfTextLine(status({ status: "error", note: "" }))).toBe("Text not indexed: the file could not be read");
  });

  it("says so when the index has no row for the file yet", () => {
    expect(pdfTextLine(null)).toBe("Text not indexed yet");
    expect(pdfTextLine(undefined)).toBe("Text not indexed yet");
  });
});
