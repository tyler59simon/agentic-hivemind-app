// @vitest-environment jsdom
// OBS-1 stage D: Reading draws `#tags` as pills by the index's rule; a click opens notebook search for `tag:#name`; a copy drawn
// to export or print has the pills as styled text, with no click handler.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PageView } from "./PageView";
import { useNotesSearch } from "../search/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
beforeEach(() => useNotesSearch.setState({ query: "", open: false }));
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });

async function show(text: string, eager = false) {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => { root!.render(<PageView text={text} tabId="t1" onLink={() => {}} pictures={{ folder: "" }} eager={eager} />); });
  return el;
}
const pills = (el: Element) => [...el.querySelectorAll<HTMLElement>(".tag-pill")].map((p) => [p.dataset.tag, p.textContent]);

describe("tags in Reading", () => {
  it("draws #tag and #nested/tag as pills, and not a number, code, a link, an address or a heading mark", async () => {
    const el = await show([
      "Plan #one and #work/q1 here, #123 is a number, `#code` stays.", "",
      "[a link #inside](https://x.org/#frag) and https://y.org/#anchor and [[Page#Head]]", "",
      "# Title #real", "", "```", "#fenced", "```", "", "\\#escaped and a#b", "",
    ].join("\n"));
    expect(pills(el)).toEqual([["one", "#one"], ["work/q1", "#work/q1"], ["real", "#real"]]);
    expect(el.querySelector("code")!.textContent).toBe("#code");
  });

  it("does not draw the front matter's tags in the page body", async () => {
    const el = await show("---\ntags: [a, b]\n---\nBody #c");
    expect(pills(el)).toEqual([["c", "#c"]]);
  });

  it("opens search for the tag on a click and on Enter", async () => {
    const el = await show("A #plan/q1 tag");
    const pill = el.querySelector<HTMLElement>(".tag-pill")!;
    await act(async () => { pill.click(); });
    expect(useNotesSearch.getState().query).toBe("tag:#plan/q1");
    expect(useNotesSearch.getState().open).toBe(true);
    useNotesSearch.setState({ query: "", open: false });
    await act(async () => { pill.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(useNotesSearch.getState().query).toBe("tag:#plan/q1");
  });

  it("draws the pill as styled text, with no link role, in a copy made to export or print", async () => {
    const el = await show("A #plan tag", true);
    const pill = el.querySelector<HTMLElement>(".tag-pill")!;
    expect(pill.textContent).toBe("#plan");
    expect(pill.getAttribute("role")).toBeNull();
    await act(async () => { pill.click(); });
    expect(useNotesSearch.getState().open).toBe(false);
  });
});
