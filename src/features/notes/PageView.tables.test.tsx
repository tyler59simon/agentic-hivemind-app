// @vitest-environment jsdom
// MD-1 stage E: formulas and saved views of a table in Reading, and in the copy drawn for export and the HTML file.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => {}) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("../../lib/lm", () => ({ read: vi.fn(async () => null) }));
vi.mock("../review/language", () => ({ loadLanguage: vi.fn(async () => null) }));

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
  await act(async () => { root!.render(<PageView text={text} tabId="t" onLink={() => {}} eager={eager} />); });
  return el;
}

const TABLE = "| Item | Amount | Status |\n| --- | --- | --- |\n| a | 10 | open |\n| b | 5 | done |\n| c | 7 | open |\n| Total | =SUM(B2:B4) | |";
const VIEWS = "---\ntable-views:\n  costs:\n    - name: Open by amount\n      sort: [{ column: Amount, dir: desc }]\n      filter: [{ column: Status, op: equals, value: open }]\n---\n\n";
const body = (el: Element) => [...el.querySelectorAll("tbody tr")].map((tr) => [...tr.children].map((c) => c.textContent));

describe("formulas in Reading", () => {
  it("show the result with the formula as a title", async () => {
    const el = await show(TABLE);
    const cell = el.querySelectorAll("tbody tr")[3].children[1];
    expect(cell.textContent).toBe("22");
    expect(cell.getAttribute("title")).toBe("=SUM(B2:B4)");
  });

  it("show an error as its text with the formula as the title", async () => {
    const cell = (await show("| A |\n| - |\n| =B9 |")).querySelector("tbody td")!;
    expect(cell.textContent).toBe("#REF!");
    expect(cell.getAttribute("title")).toBe("=B9");
    expect(cell.classList.contains("formula-error")).toBe(true);
  });

  it("are not taken apart by Markdown: =A2*B2*2 keeps both asterisks", async () => {
    const el = await show("| A | B | C |\n| - | - | - |\n| 2 | 3 | =A2*B2*2 |");
    expect(el.querySelectorAll("tbody td")[2].textContent).toBe("12");
  });

  it("show a cell that is not a formula as text, and \\= as a literal =", async () => {
    const el = await show("| A | B |\n| - | - |\n| =hello | \\=SUM(A1) |");
    const cells = [...el.querySelectorAll("tbody td")];
    expect(cells.map((c) => c.textContent)).toEqual(["=hello", "=SUM(A1)"]);
    expect(cells[0].getAttribute("title")).toBeNull();
  });
});

describe("saved views in Reading", () => {
  it("draws all rows, with a picker above the table, until a view is chosen", async () => {
    const el = await show(`${VIEWS}${TABLE}\n\n^costs\n`);
    const select = el.querySelector<HTMLSelectElement>("select[aria-label='Table view']")!;
    expect([...select.options].map((o) => o.textContent)).toEqual(["All rows", "Open by amount"]);
    expect(body(el)).toHaveLength(4);
    // The block id is not text of the page.
    expect(el.textContent).not.toContain("^costs");
  });

  it("draws a sorted and filtered copy when a view is chosen; formulas keep their stored-row results", async () => {
    const el = await show(`${VIEWS}${TABLE.replace("| Total | =SUM(B2:B4) | |", "| Total | =SUM(B2:B4) | open |")}\n\n^costs\n`);
    const select = el.querySelector<HTMLSelectElement>("select[aria-label='Table view']")!;
    await act(async () => {
      select.value = "Open by amount";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(body(el)).toEqual([["Total", "22", "open"], ["a", "10", "open"], ["c", "7", "open"]]);
    await act(async () => {
      select.value = "";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(body(el)).toHaveLength(4);
  });

  it("has no picker when the table has no id, the id has no views, or a view is malformed", async () => {
    expect((await show(`${VIEWS}${TABLE}`)).querySelector("select")).toBeNull();
    await act(async () => root?.unmount());
    expect((await show(`${VIEWS}${TABLE}\n\n^other\n`)).querySelector("select")).toBeNull();
    await act(async () => root?.unmount());
    const el = await show(`---\ntable-views:\n  costs:\n    - sort: 5\n---\n\n${TABLE}\n\n^costs\n`);
    expect(el.querySelector("select")).toBeNull();
    expect(body(el)).toHaveLength(4);
  });

  it("is not drawn in the copy made for export or print, which shows every row", async () => {
    const el = await show(`${VIEWS}${TABLE}\n\n^costs\n`, true);
    expect(el.querySelector("select")).toBeNull();
    expect(body(el)).toHaveLength(4);
  });
});

describe("the HTML export of a table", () => {
  it("keeps the results and the formula titles", async () => {
    const el = await show(`${VIEWS}${TABLE}\n\n^costs\n`, true);
    const { bytes } = await buildHtml(el, { title: "T" }, { image: async () => new Uint8Array(), font: async () => null });
    const page = new DOMParser().parseFromString(new TextDecoder().decode(bytes), "text/html");
    const cell = page.querySelectorAll("tbody tr")[3].children[1];
    expect(cell.textContent).toBe("22");
    expect(cell.getAttribute("title")).toBe("=SUM(B2:B4)");
    expect(page.querySelectorAll("tbody tr")).toHaveLength(4);
  });
});
