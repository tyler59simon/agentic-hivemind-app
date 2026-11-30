// @vitest-environment jsdom
// A pop-out window (DOCOS-1G) has no sidebar, notes list or context rail: the panes get the whole window.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { useBudget } from "./useBudget";
import { useApp } from "../store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Show() {
  const b = useBudget();
  return <p>{JSON.stringify({ sidebar: b.sidebar, tree: b.tree, rail: b.rail })}</p>;
}

const widths = async () => {
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  await act(async () => root.render(<Show />));
  const text = el.textContent!;
  await act(async () => root.unmount());
  el.remove();
  return JSON.parse(text) as { sidebar: number; tree: number; rail: number };
};

afterEach(() => { window.location.hash = ""; useApp.setState({ route: { page: "home" } }); });

describe("the width budget of a pop-out", () => {
  it("gives the sidebar, the notes list and the rail nothing, on the Notes page too", async () => {
    window.innerWidth = 1600;
    useApp.setState({ route: { page: "notes" } });
    const main = await widths();
    expect(main.sidebar).toBeGreaterThan(0);
    expect(main.tree).toBeGreaterThan(0);
    window.location.hash = "#window=doc-1";
    expect(await widths()).toEqual({ sidebar: 0, tree: 0, rail: 0 });
  });
});
