// @vitest-environment jsdom
// NS-9A: a Markdown link to a page of the notebook opens it in the reading view, found the way pictures are.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PageView } from "./PageView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => {}) }));

let root: Root | null = null;
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });

const files = ["Plans/A.md", "Plans/B.md", "Elsewhere/Q1.md", "Q1.md", "Other/Only.md", "Plans/spec.pdf", "Plans/Dup.md", "Else/Dup.md"];
const targets: [string, boolean][] = [];

async function open(text: string, withFiles = true) {
  targets.length = 0;
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => {
    root!.render(<PageView text={text} tabId="t1" onLink={(t, split) => { targets.push([t, split]); }} pictures={{ folder: "Plans", files: withFiles ? files : undefined }} />);
  });
  return (label: string) => act(async () => { [...el.querySelectorAll("a")].find((a) => a.textContent === label)!.click(); });
}

describe("Markdown links to pages in the reading view", () => {
  it("go to onLink as a path from this page's folder: page-relative first, then the root, then a unique name", async () => {
    const click = await open("[b](B.md) [q](Elsewhere/Q1.md) [only](Only.md) [up](../Q1.md) [enc](Elsewhere/Q1%2Emd)");
    for (const label of ["b", "q", "only", "up", "enc"]) await click(label);
    expect(targets).toEqual([["./B.md", false], ["./../Elsewhere/Q1.md", false], ["./../Other/Only.md", false], ["./../Q1.md", false], ["./../Elsewhere/Q1.md", false]]);
  });

  it("do nothing for a file that is not a page, a page that is not there, a link out of the notebook or a web link", async () => {
    const click = await open("[pdf](spec.pdf) [gone](Gone.md) [out](../../A.md) [mail](mailto:a@b.c) [top](#heading)");
    for (const label of ["pdf", "gone", "out", "mail", "top"]) await click(label);
    expect(targets).toEqual([]);
  });

  it("do nothing without the notebook's files", async () => {
    const click = await open("[b](B.md)", false);
    await click("b");
    expect(targets).toEqual([]);
  });
});
