// @vitest-environment jsdom
// OBS-2 Stage E: the rail calendar's week column, month title, marks for daily pages and due tasks, and keyboard.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { DailyCalendar, monthGrid } from "./DailyViews";
import { openPage } from "./actions";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./actions", async (orig) => ({ ...(await orig<typeof import("./actions")>()), openPage: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let periodic: Record<string, unknown> | undefined;
let daily: Record<string, unknown> | undefined;
const sent: { cmd: string; args: Record<string, unknown> }[] = [];
const entry = (path: string) => ({ path, kind: "page", size: 1, mtimeMs: 1 });
const task = (due: string) => ({ notebook: "nb", path: "A.md", title: "A", line: 1, done: false, text: "- [ ] t", due, owner: null, priority: null, sha256: "s", status: " ", statusType: "TODO" });

beforeEach(() => {
  // Only the clock is faked, so timers and promises still run.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 2, 10));
  sent.length = 0;
  vi.mocked(openPage).mockClear();
  periodic = { weekStart: "monday", weekly: { enabled: true }, monthly: { enabled: true } };
  daily = undefined;
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    sent.push({ cmd, args: (args ?? {}) as Record<string, unknown> });
    switch (cmd) {
      case "notebooks_list": return [{ id: "nb", title: "Work", path: "C:\\work", added: "" }];
      case "notebook_meta_get": return { ...(periodic ? { periodic } : {}), ...(daily ? { daily } : {}) };
      case "obsidian_setting": return null;
      case "notebook_tree": return { entries: [entry("Daily/2026-12-01.md"), entry("Weekly/2026-W49.md")], truncated: false };
      case "index_tasks": return [task("2026-12-03"), task("2026-12-03"), task("2026-12-10")];
      case "file_create": return { sha256: "s", size: 0, mtimeMs: 1 };
      default: throw new Error(`no Rust command ${cmd} in this test`);
    }
  });
});

let root: Root | null = null;
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; vi.useRealTimers(); });

async function show() {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root!.render(<QueryClientProvider client={client}><DailyCalendar notebook="nb" /></QueryClientProvider>));
  await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
  return el;
}
const button = (el: HTMLElement, label: string | RegExp) =>
  [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => (typeof label === "string" ? b.getAttribute("aria-label") === label : label.test(b.getAttribute("aria-label") ?? "")))!;
const press = (target: Element, key: string) => act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });

describe("the month grid", () => {
  it("starts on Monday when the week does", () => {
    const dec = monthGrid(new Date(2026, 11, 1), 1);
    expect(dec[0].map((d) => d?.getDate() ?? null)).toEqual([null, 1, 2, 3, 4, 5, 6]);
    expect(dec[dec.length - 1].map((d) => d?.getDate() ?? null)).toEqual([28, 29, 30, 31, null, null, null]);
    // A month that starts on a Sunday needs six rows when Monday comes first.
    expect(monthGrid(new Date(2026, 10, 1), 1)).toHaveLength(6);
  });
});

describe("the calendar with weekly and monthly notes on", () => {
  it("shows Monday first and the week numbers in a column", async () => {
    const el = await show();
    expect([...el.querySelectorAll(".calendar-dow")].map((d) => d.textContent)).toEqual(["Wk", "M", "T", "W", "T", "F", "S", "S"]);
    expect([...el.querySelectorAll(".calendar-week")].map((b) => b.textContent)).toEqual(["49", "50", "51", "52", "53"]);
    expect(button(el, "Week 49, has a note, open the weekly note")).toBeTruthy();
    expect(button(el, "Week 53, open the weekly note")).toBeTruthy();
  });

  it("opens, and makes, the weekly note of a week from its number", async () => {
    const el = await show();
    await act(async () => { button(el, "Week 53, open the weekly note").click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(sent.find((s) => s.cmd === "file_create")?.args).toMatchObject({ notebook: "nb", path: "Weekly/2026-W53.md" });
    expect(openPage).toHaveBeenCalledWith({ notebook: "nb", path: "Weekly/2026-W53.md" });
  });

  it("opens the monthly note from the month's title", async () => {
    const el = await show();
    const title = button(el, "Open the monthly note for December 2026");
    expect(title.textContent).toBe("December 2026");
    await act(async () => { title.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(sent.find((s) => s.cmd === "file_create")?.args).toMatchObject({ path: "Monthly/2026-12.md" });
    expect(openPage).toHaveBeenCalledWith({ notebook: "nb", path: "Monthly/2026-12.md" });
  });

  it("marks days with a daily page and counts the open tasks due, from the index", async () => {
    const el = await show();
    expect(button(el, "1 December 2026, has a page").classList.contains("has-page")).toBe(true);
    const due = button(el, "3 December 2026, 2 tasks due");
    expect(due.querySelector(".calendar-due")?.textContent).toBe("2");
    expect(button(el, "10 December 2026, 1 task due")).toBeTruthy();
    expect(button(el, "4 December 2026")).toBeTruthy();
    expect(sent.find((s) => s.cmd === "index_tasks")?.args).toEqual({
      filters: { notebook: "nb", done: false, conds: [{ field: "due", op: "onOrAfter", value: "2026-12-01" }, { field: "due", op: "onOrBefore", value: "2026-12-31" }] },
    });
  });

  it("moves between days and months with the keys, one tab stop at a time", async () => {
    const el = await show();
    const stops = () => [...el.querySelectorAll<HTMLElement>(".calendar-day")].filter((d) => d.tabIndex === 0).map((d) => d.dataset.day);
    expect(stops()).toEqual(["2"]);                                   // today
    const two = el.querySelector<HTMLElement>('[data-day="2"]')!;
    two.focus();
    await press(two, "ArrowRight");
    expect(document.activeElement).toBe(el.querySelector('[data-day="3"]'));
    expect(stops()).toEqual(["3"]);
    await press(document.activeElement!, "ArrowDown");
    expect((document.activeElement as HTMLElement).dataset.day).toBe("10");
    // Down from the last week runs into the next month.
    const thirty = el.querySelector<HTMLElement>('[data-day="30"]')!;
    thirty.focus();
    await press(thirty, "ArrowDown");
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(el.querySelector(".calendar-month")?.textContent).toBe("January 2027");
    expect((document.activeElement as HTMLElement).dataset.day).toBe("6");
    await press(document.activeElement!, "PageUp");
    expect(el.querySelector(".calendar-month")?.textContent).toBe("December 2026");
    expect((document.activeElement as HTMLElement).dataset.day).toBe("6");
  });

  it("keeps the week buttons in the arrow key order, with the grid still one tab stop", async () => {
    const el = await show();
    const stops = () => [...el.querySelectorAll<HTMLElement>(".calendar-grid button")].filter((b) => b.tabIndex === 0);
    expect(stops().map((b) => b.dataset.day)).toEqual(["2"]);
    expect([...el.querySelectorAll<HTMLElement>(".calendar-week")].every((b) => b.tabIndex === -1)).toBe(true);
    // Left from the first day of a row goes to its week number, Right from the number to the row's first day.
    const seven = el.querySelector<HTMLElement>('[data-day="7"]')!;
    seven.focus();
    await press(seven, "ArrowLeft");
    expect(document.activeElement).toBe(el.querySelector('[data-week="1"]'));
    expect(document.activeElement?.textContent).toBe("50");
    await press(document.activeElement!, "ArrowDown");
    expect(document.activeElement?.textContent).toBe("51");
    await press(document.activeElement!, "ArrowUp");
    await press(document.activeElement!, "ArrowRight");
    expect(document.activeElement).toBe(seven);
    // The first row starts on Tuesday the 1st: Left from it goes to week 49 too, not into November.
    const one = el.querySelector<HTMLElement>('[data-day="1"]')!;
    one.focus();
    await press(one, "ArrowLeft");
    expect(document.activeElement?.textContent).toBe("49");
    await press(document.activeElement!, "ArrowRight");
    expect(document.activeElement).toBe(one);
    // A day in the middle of a row still moves by one day.
    await press(one, "ArrowRight");
    expect((document.activeElement as HTMLElement).dataset.day).toBe("2");
  });

  it("finds a daily page named with the old week count in late December", async () => {
    daily = { format: "YYYY-MM-DD-[W]ww" };
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
      sent.push({ cmd, args: (args ?? {}) as Record<string, unknown> });
      if (cmd === "notebook_tree") return { entries: [entry("Daily/2026-12-27-W53.md")], truncated: false };
      if (cmd === "notebooks_list") return [{ id: "nb", title: "Work", path: "C:\work", added: "" }];
      if (cmd === "notebook_meta_get") return { periodic, daily };
      if (cmd === "index_tasks") return [];
      return null;
    });
    const el = await show();
    expect(button(el, "27 December 2026, has a page").classList.contains("has-page")).toBe(true);
  });

  it("steps by month with the arrow buttons", async () => {
    const el = await show();
    await act(async () => { button(el, "Next month").click(); });
    expect(el.querySelector(".calendar-month")?.textContent).toBe("January 2027");
    // Week 53 of 2026 holds January 1 (a Friday), so the first row of January is still 53.
    expect(el.querySelector(".calendar-week")?.textContent).toBe("53");
  });
});

describe("the calendar with no week start set", () => {
  it("starts on Sunday, as it always did", async () => {
    periodic = { weekly: { enabled: true } };
    const el = await show();
    expect([...el.querySelectorAll(".calendar-dow")].map((d) => d.textContent)).toEqual(["Wk", "S", "M", "T", "W", "T", "F", "S"]);
    // December 2026 starts on a Tuesday: two blank cells, then the 1st, in the first row after the week number.
    const cells = [...el.querySelectorAll(".calendar-grid > *")].slice(8, 17).map((c) => c.firstChild?.textContent ?? "");
    expect(cells).toEqual(["49", "", "", "1", "2", "3", "4", "5", "50"]);
  });
});

describe("the calendar with the periodic notes off", () => {
  it("has no week column and a month title that is not a button", async () => {
    periodic = undefined;
    const el = await show();
    expect(el.querySelector(".calendar-week")).toBeNull();
    expect([...el.querySelectorAll(".calendar-dow")]).toHaveLength(7);
    expect(el.querySelector("button.calendar-month")).toBeNull();
    expect(el.querySelector(".calendar-month")?.textContent).toBe("December 2026");
  });
});
