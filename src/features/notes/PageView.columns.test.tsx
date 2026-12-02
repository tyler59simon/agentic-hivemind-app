// @vitest-environment jsdom
// MD-1 stage D: a `[!multi-column]` callout in Reading is a grid of its child callouts; the copy drawn for export keeps
// it, and so does the HTML file.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => {}) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("../../lib/lm", () => ({ read: vi.fn(async () => null) }));
vi.mock("../embeds/pdf", () => ({ drawPage: vi.fn(async () => ({ ok: true, pages: 3 })) }));
vi.mock("../review/language", () => ({ loadLanguage: vi.fn(async () => null) }));

import { stillDrawing } from "./printPage";
import { buildHtml } from "./exportHtml";
import { PageView } from "./PageView";

Range.prototype.getClientRects = function () { return [] as unknown as DOMRectList; };
Range.prototype.getBoundingClientRect = function () { return new DOMRect(); };

let root: Root | null = null;
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });

async function show(text: string, eager = false) {
  const el = document.createElement("div");
  el.className = "print-root";
  document.body.append(el);
  root = createRoot(el);
  const pictures = { base: "http://hmfile.localhost/g/", folder: "", notebook: "nb", files: ["x.pdf"] };
  await act(async () => { root!.render(<PageView text={text} tabId="t" onLink={() => {}} pictures={pictures} eager={eager} />); });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  return el;
}

const col = (type: string, title: string, body: string) => `> > [!${type}] ${title}\n> > ${body}`;
const layout = (head: string, ...cols: string[]) => `> [!multi-column]${head}\n>\n${cols.join("\n>\n")}`;
const many = (n: number) => layout("", ...Array.from({ length: n }, (_, i) => col("note", `Title ${i + 1}`, `Body ${i + 1}`)));

describe("multi-column in Reading", () => {
  for (const n of [2, 3, 4]) {
    it(`draws ${n} child callouts as a grid of ${n} columns, each the callout it is`, async () => {
      const el = await show(many(n));
      const grid = el.querySelector<HTMLElement>(".callout-columns > .callout-columns-grid")!;
      expect(grid.dataset.columns).toBe(String(n));
      const cols = [...grid.children];
      expect(cols).toHaveLength(n);
      cols.forEach((c, i) => {
        expect(c.classList.contains("callout")).toBe(true);
        expect(c.querySelector(".callout-title")!.textContent).toBe(`Title ${i + 1}`);
        expect(c.textContent).toContain(`Body ${i + 1}`);
      });
      // The outer callout has no title bar of its own.
      expect(el.querySelector(".callout-columns > .callout-title")).toBeNull();
      expect(el.textContent).not.toContain("multi-column");
    });
  }

  it("puts 5 child callouts in a grid that is 4 wide, so the fifth wraps onto a new row", async () => {
    const el = await show(many(5));
    const grid = el.querySelector<HTMLElement>(".callout-columns-grid")!;
    expect(grid.dataset.columns).toBe("4");
    expect(grid.children).toHaveLength(5);
  });

  it("shows the title after the marker as a small caption above the grid", async () => {
    const el = await show(layout(" Compare", col("note", "A", "x"), col("tip", "B", "y")));
    const box = el.querySelector(".callout-columns")!;
    expect(box.firstElementChild!.className).toBe("callout-columns-caption");
    expect(box.firstElementChild!.textContent).toBe("Compare");
    expect(box.children).toHaveLength(2);
  });

  it("keeps each column's type colour, a fold, and its body blocks", async () => {
    const el = await show(layout("", "> > [!warning]- Folded\n> > hidden", "> > [!tip]+ Open\n> >\n> > | a | b |\n> > |---|---|\n> > | 1 | 2 |"));
    const [a, b] = [...el.querySelectorAll(".callout-columns-grid > *")];
    expect(a.tagName).toBe("DETAILS");
    expect(a.classList.contains("callout-warning")).toBe(true);
    expect(b.tagName).toBe("DETAILS");
    expect(b.querySelector("table td")!.textContent).toBe("1");
  });

  it("is an ordinary callout when anything but child callouts is directly inside, or when there is one", async () => {
    for (const text of [
      `> [!multi-column]\n> plain text\n>\n${col("note", "A", "x")}\n>\n${col("tip", "B", "y")}`,
      `> [!multi-column]\n>\n${col("note", "A", "x")}\n>\n> - a list\n>\n${col("tip", "B", "y")}`,
      `> [!multi-column]\n>\n${col("note", "A", "x")}`,
    ]) {
      const el = await show(text);
      expect(el.querySelector(".callout-columns"), text).toBeNull();
      expect(el.querySelector(".callout-multi-column, .callout-note"), text).not.toBeNull();
      await act(async () => root?.unmount());
      el.remove();
    }
  });

  it("keeps the layout in the export copy (stillDrawing waits only for what is drawing) and in the HTML file", async () => {
    const el = await show(layout(" Compare", col("note", "A", "x"), col("tip", "B", "![[x.pdf#page=2]]")), true);
    expect(el.querySelector(".callout-columns-grid")).not.toBeNull();
    // The PDF page inside a column counts like any other embed.
    expect(stillDrawing(document.createRange().createContextualFragment('<div class="callout-columns-grid"><div class="callout"><div class="hm-embed md-embed" data-embed-state="drawing"></div></div></div>'))).toBe("an embed");
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(stillDrawing(el)).toBeNull();
    const { bytes } = await buildHtml(el, { title: "T", base: "http://hmfile.localhost/g/" }, { image: async () => new Uint8Array([1]), font: async () => null });
    const page = new DOMParser().parseFromString(new TextDecoder().decode(bytes), "text/html");
    const grid = page.querySelector<HTMLElement>(".callout-columns > .callout-columns-grid")!;
    expect(grid.dataset.columns).toBe("2");
    expect(grid.children).toHaveLength(2);
    expect(page.querySelector(".callout-columns-caption")!.textContent).toBe("Compare");
  });
});
