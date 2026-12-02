// @vitest-environment jsdom
// PDF-1 Stage B: the selection's client rectangles become QuadPoints in the page's default user space, through the real pdf.js viewport
// (zoom, rotation, crop box offset and /UserUnit are all in `convertToPdfPoint`).
import { PDFDocument, PDFName } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { markupLabel, markupOpacity, mergeLineRects, rectsToQuads, selectionInLayer } from "./markup";

const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
/** The viewport pdf.js makes for a page of the given geometry, as the viewer gets it from `page.getViewport`. */
async function viewport(o: { scale: number; rotation?: 0 | 90 | 180 | 270; crop?: boolean; userUnit?: number }) {
  const doc = await PDFDocument.create();
  const page = doc.addPage(o.crop ? [700, 900] : [612, 792]);
  if (o.crop) page.setCropBox(50, 100, 612, 792);
  if (o.userUnit) page.node.set(PDFName.of("UserUnit"), doc.context.obj(o.userUnit));
  const task = pdfjs.getDocument({ data: await doc.save(), useWorkerFetch: false, disableFontFace: true });
  const vp = (await (await task.promise).getPage(1)).getViewport({ scale: o.scale, rotation: o.rotation ?? 0 });
  await task.destroy();
  return vp;
}
const toPdf = (vp: Awaited<ReturnType<typeof viewport>>) => (vx: number, vy: number) => { const [x, y] = vp.convertToPdfPoint(vx, vy); return { x, y }; };
const card = { left: 10, top: 20 };
/** A box 100 x 20 CSS pixels whose top-left is (72, 72) from the card's corner, at the given scale. */
const box = (k: number, dx = 0, dy = 0) => ({ left: card.left + 72 * k + dx, top: card.top + 72 * k + dy, right: card.left + 172 * k + dx, bottom: card.top + 92 * k + dy });

describe("selection rectangles to QuadPoints", () => {
  it("at zoom 1 and rotation 0 gives the corners top-left, top-right, bottom-left, bottom-right in user space", async () => {
    const vp = await viewport({ scale: 1 });
    expect(rectsToQuads([box(1)], card, 1, toPdf(vp))).toEqual([72, 720, 172, 720, 72, 700, 172, 700]);
  });

  it("at zoom 2 gives the same user-space quad", async () => {
    const vp = await viewport({ scale: 2 });
    expect(rectsToQuads([box(2)], card, 1, toPdf(vp))).toEqual([72, 720, 172, 720, 72, 700, 172, 700]);
  });

  it("allows for the transition stretch of the card", async () => {
    const vp = await viewport({ scale: 1 });
    expect(rectsToQuads([box(1.5)], card, 1.5, toPdf(vp))).toEqual([72, 720, 172, 720, 72, 700, 172, 700]);
  });

  it("at rotation 90 takes the corners as seen on the rotated page", async () => {
    const vp = await viewport({ scale: 1, rotation: 90 });
    // Seen top-left (72,72) is user (72,72); seen top-right (172,72) is user (72,172): the page is turned a quarter clockwise.
    expect(rectsToQuads([box(1)], card, 1, toPdf(vp))).toEqual([72, 72, 72, 172, 92, 72, 92, 172]);
  });

  it("at rotation 90 and zoom 2 is the same quad", async () => {
    const vp = await viewport({ scale: 2, rotation: 90 });
    expect(rectsToQuads([box(2)], card, 1, toPdf(vp))).toEqual([72, 72, 72, 172, 92, 72, 92, 172]);
  });

  it("adds the crop box offset", async () => {
    const vp = await viewport({ scale: 1, crop: true });
    expect(rectsToQuads([box(1)], card, 1, toPdf(vp))).toEqual([122, 820, 222, 820, 122, 800, 222, 800]);
  });

  it("allows for /UserUnit, which is part of the viewport scale", async () => {
    const vp = await viewport({ scale: 1, userUnit: 2 });
    expect(rectsToQuads([box(1)], card, 1, toPdf(vp))).toEqual([36, 756, 86, 756, 36, 746, 86, 746]);
  });

  it("makes one quad for each line", async () => {
    const vp = await viewport({ scale: 1 });
    const quads = rectsToQuads([box(1), box(1, 0, 30)], card, 1, toPdf(vp));
    expect(quads).toHaveLength(16);
    expect(quads.slice(8)).toEqual([72, 690, 172, 690, 72, 670, 172, 670]);
  });
});

describe("mergeLineRects", () => {
  const r = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom });
  it("joins the pieces of one line, keeps separate lines apart, and drops line-end whitespace", () => {
    const merged = mergeLineRects([r(10, 10, 50, 30), r(52, 11, 90, 31), r(10, 40, 80, 60), r(90, 10, 90.2, 30)]);
    expect(merged).toEqual([r(10, 10, 90, 31), r(10, 40, 80, 60)]);
  });

  it("keeps two columns on one line apart when the gap is wider than a line", () => {
    expect(mergeLineRects([r(10, 10, 50, 30), r(200, 10, 250, 30)])).toHaveLength(2);
  });
});

describe("selectionInLayer", () => {
  it("takes the part of the text nodes inside the range", () => {
    const layer = document.createElement("div");
    layer.innerHTML = "<span>Hello</span><span>big</span><span>world</span>";
    document.body.append(layer);
    Range.prototype.getClientRects = function () { return [{ left: 1, top: 2, right: 3, bottom: 4 }] as unknown as DOMRectList; };
    const spans = layer.querySelectorAll("span");
    const range = document.createRange();
    range.setStart(spans[0].firstChild!, 2);
    range.setEnd(spans[2].firstChild!, 3);
    const got = selectionInLayer(range, layer);
    expect(got.text).toBe("llo big wor");
    expect(got.rects).toHaveLength(3);
    layer.remove();
  });
});

describe("markup defaults", () => {
  it("draws a pastel highlight at full strength, a dark one thinned, and lines at full strength", () => {
    expect(markupOpacity("Highlight", "#fef08a")).toBe(1);
    expect(markupOpacity("Highlight", "#111827")).toBe(0.4);
    expect(markupOpacity("Underline", "#111827")).toBe(1);
  });
  it("labels an unsaved annotation by kind, page and text", () => {
    const m = { id: "a", pageId: "p", subtype: "StrikeOut" as const, quads: [], color: "#000000", opacity: 1, text: "x".repeat(50), created: "" };
    expect(markupLabel(m, 3)).toBe(`Strikethrough, page 3: "${"x".repeat(40)}..."`);
  });
});

describe("annotation ids, labels and text a text box can draw", () => {
  it("reads the object number from a pdf.js id and refuses an annotation with no object of its own", async () => {
    const { annotTarget } = await import("./markup");
    expect(annotTarget("12R")).toBe(12);
    expect(annotTarget("40R2")).toBe(40);
    expect(annotTarget("pdfjs_internal_id_77")).toBeNull();
  });

  it("labels pending annotations and changes for the list of unsaved changes", async () => {
    const { editLabel, markupLabel } = await import("./markup");
    const base = { id: "a", pageId: "p", quads: [], color: "#000000", opacity: 1, created: "" };
    expect(markupLabel({ ...base, subtype: "Ink", text: "" }, 2)).toBe("Freehand drawing, page 2");
    expect(markupLabel({ ...base, subtype: "Text", text: "Check" }, 1)).toBe('Sticky note, page 1: "Check"');
    expect(markupLabel({ ...base, subtype: "FreeText", text: "Hello" }, 1)).toBe('Text box, page 1: "Hello"');
    const edit = { eid: "e", id: "12R", pageId: "p", subtype: "FreeText", created: "" };
    expect(editLabel({ ...edit, delete: true }, 3)).toBe("Delete text box, page 3");
    expect(editLabel({ ...edit, contents: "Hi", color: "#111111", rect: [0, 0, 1, 1] }, 3)).toBe('Change text box, page 3: text "Hi", colour, position');
  });

  it("finds the characters outside WinAnsi that the writer would refuse", async () => {
    const { unsupportedChars } = await import("./markup");
    expect(unsupportedChars("Café “quoted” €5\nnext")).toEqual([]);
    expect(unsupportedChars("日本 日")).toEqual(["日", "本"]);
  });
});
