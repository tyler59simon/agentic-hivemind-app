// PDF-3 Stage B: a PDF result shows its extension and its page, and opens at that page.
import { describe, expect, it } from "vitest";
import { MARK_CLOSE, MARK_OPEN, type IndexHit } from "../../lib/noteindex";
import { buildGroups, type GroupInput } from "./groups";

const hit = (kind: "md" | "pdf", path: string, over: Partial<IndexHit> = {}): IndexHit => {
  const title = path.split("/").pop()!.replace(/\.(md|pdf)$/, "");
  return { notebook: "nb-1", path, kind, title, titleMarked: `${MARK_OPEN}${title}${MARK_CLOSE}`, mtimeMs: 1, snippet: "words", ...over };
};
const input = (here: IndexHit[]): GroupInput => ({ current: "nb-1", titles: new Map([["nb-1", "Main"]]), here, other: [], memory: [] });

describe("PDF rows", () => {
  it("shows .pdf after the title and the page in the detail, so a PDF is not taken for a Markdown page of the same name", () => {
    const [group] = buildGroups(input([hit("md", "Plans/Roadmap.md"), hit("pdf", "Plans/Roadmap.pdf", { page: 3, snippet: `a ${MARK_OPEN}zebra${MARK_CLOSE} here` })]));
    const [md, pdf] = group.rows;
    expect([md.title, pdf.title]).toEqual(["Roadmap", "Roadmap.pdf"]);
    expect(pdf.marked).toBe(`${MARK_OPEN}Roadmap${MARK_CLOSE}.pdf`);
    expect(md.detail).toBe("Plans");
    expect(pdf.detail).toBe("Plans · page 3");
    expect(pdf.snippet).toBe(`a ${MARK_OPEN}zebra${MARK_CLOSE} here`);
    expect([md.page, pdf.page]).toEqual([undefined, 3]);
    expect(md.key).not.toBe(pdf.key);
    expect(pdf.open).toEqual({ page: { notebook: "nb-1", path: "Plans/Roadmap.pdf" } });
  });

  it("has no page when no page matched (the file name did)", () => {
    const [group] = buildGroups(input([hit("pdf", "Roadmap.pdf")]));
    expect(group.rows[0]).toMatchObject({ title: "Roadmap.pdf", detail: "", page: undefined });
  });
});
