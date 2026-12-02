// @vitest-environment jsdom
// MD-1 stage C: drawing a region of a PDF page (`![[x.pdf#page=3&rect=x,y,w,h]]`) with a fake pdf.js page.
import { describe, expect, it, vi } from "vitest";

const render = vi.fn(() => ({ promise: Promise.resolve() }));
// A 600 by 800 page: user space has its origin at the bottom left, the viewport at the top left.
const viewport = (scale: number) => ({
  width: 600 * scale, height: 800 * scale,
  convertToViewportPoint: (x: number, y: number) => [x * scale, (800 - y) * scale],
});
const page = { getViewport: ({ scale }: { scale: number }) => viewport(scale), render };
vi.mock("../../lib/pdfjs", () => ({
  openPdfJsDocument: async () => ({ promise: Promise.resolve({ numPages: 5, getPage: async () => page }), destroy: async () => {} }),
}));

const { drawPage } = await import("./pdf");

describe("drawing a PDF page", () => {
  it("draws the whole page at the width", async () => {
    const canvas = document.createElement("canvas");
    const r = await drawPage("u1", 2, canvas, 300, () => true);
    expect(r).toEqual({ ok: true, pages: 5 });
    expect(canvas.width).toBe(300);
    expect(canvas.height).toBe(400);
  });

  it("draws only the region, scaled to the width and shifted to its corner", async () => {
    const canvas = document.createElement("canvas");
    render.mockClear();
    // 150 wide and 100 high at 100 from the left and 200 from the bottom: the viewport's top is 800 - 300 = 500.
    const r = await drawPage("u2", 1, canvas, 300, () => true, { x: 100, y: 200, w: 150, h: 100 });
    expect(r.ok).toBe(true);
    expect(canvas.width).toBe(300);
    expect(canvas.height).toBe(200);
    expect(render).toHaveBeenCalledWith(expect.objectContaining({ transform: [1, 0, 0, 1, -200, -1000] }));
  });

  it("says when the page is not there", async () => {
    const r = await drawPage("u3", 9, document.createElement("canvas"), 300, () => true);
    expect(r).toMatchObject({ ok: false, reason: expect.stringContaining("5 pages") });
  });
});
