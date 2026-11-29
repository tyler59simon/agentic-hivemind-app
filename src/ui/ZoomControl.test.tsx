// @vitest-environment jsdom
// The document zoom control (DOC-ZOOM): its buttons and names, the preset menu, what it shows in a fit mode, and its ends.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DocZoom } from "../lib/docZoom";
import { ZoomControl } from "./ZoomControl";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let el: HTMLElement;
const changes: DocZoom[] = [];
async function mount(props: { zoom: DocZoom; shown?: number; paged?: boolean }) {
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const shown = props.shown ?? (typeof props.zoom === "number" ? props.zoom : 1);
  await act(async () => root!.render(<ZoomControl zoom={props.zoom} shown={shown} paged={props.paged} onChange={(z) => changes.push(z)} />));
}
const button = (name: string) => el.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
const open = () => act(async () => button("Zoom presets").click());
const items = () => [...document.querySelectorAll<HTMLElement>("[role=menu] [role^=menuitem]")];

beforeEach(() => { changes.length = 0; });
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; vi.restoreAllMocks(); });

describe("the zoom control", () => {
  it("has named buttons and a status that says the percent", async () => {
    await mount({ zoom: 1.25 });
    expect(el.querySelector("[role=group]")!.getAttribute("aria-label")).toBe("Document zoom");
    expect(button("Zoom out")).not.toBeNull();
    expect(button("Zoom in")).not.toBeNull();
    expect(button("Zoom presets").getAttribute("aria-haspopup")).toBe("menu");
    const status = el.querySelector("[role=status]")!;
    expect(status.textContent).toBe("125%");
    expect(status.getAttribute("aria-label")).toBe("Zoom level");
  });

  it("steps out and in from the zoom it has", async () => {
    await mount({ zoom: 1 });
    await act(async () => button("Zoom in").click());
    await act(async () => button("Zoom out").click());
    expect(changes).toEqual([1.1, 0.9]);
  });

  it("stops at the ends of the range", async () => {
    await mount({ zoom: 3 });
    expect(button("Zoom in").disabled).toBe(true);
    expect(button("Zoom out").disabled).toBe(false);
    await act(async () => root!.unmount());
    el.remove();
    await mount({ zoom: 0.5 });
    expect(button("Zoom out").disabled).toBe(true);
    expect(button("Zoom in").disabled).toBe(false);
  });

  it("lists the presets, Fit width and Actual size, and Fit page only for paged documents", async () => {
    await mount({ zoom: 1 });
    await open();
    expect(items().map((i) => i.textContent)).toEqual(["50%", "67%", "75%", "90%", "100%", "110%", "125%", "150%", "175%", "200%", "250%", "300%", "Fit width", "Actual size"]);
    expect(items().find((i) => i.textContent === "100%")!.getAttribute("aria-checked")).toBe("true");
    expect(items().find((i) => i.textContent === "110%")!.getAttribute("aria-checked")).toBe("false");
    await act(async () => root!.unmount());
    el.remove();
    document.body.innerHTML = "";
    await mount({ zoom: 1, paged: true });
    await open();
    expect(items().map((i) => i.textContent).slice(-3)).toEqual(["Fit width", "Fit page", "Actual size"]);
  });

  it("picks a preset, a fit mode or Actual size, and closes", async () => {
    await mount({ zoom: 1, paged: true });
    for (const label of ["200%", "Fit width", "Fit page", "Actual size"]) {
      await open();
      await act(async () => items().find((i) => i.textContent === label)!.click());
      expect(document.querySelector("[role=menu]")).toBeNull();
    }
    expect(changes).toEqual([2, "fit-width", "fit-page", 1]);
  });

  it("shows the percent a fit mode comes to, marks the mode, and steps from that percent", async () => {
    await mount({ zoom: "fit-width", shown: 1.3 });
    expect(el.querySelector("[role=status]")!.textContent).toBe("130%");
    await act(async () => button("Zoom in").click());
    await act(async () => button("Zoom out").click());
    expect(changes).toEqual([1.5, 1.25]);
    await open();
    expect(items().find((i) => i.textContent === "Fit width")!.getAttribute("aria-checked")).toBe("true");
    expect(items().filter((i) => i.getAttribute("aria-checked") === "true")).toHaveLength(1);
  });

  it("is a menu the keyboard can use: it opens on the button and closes with Escape", async () => {
    await mount({ zoom: 1 });
    await open();
    expect(items()[0]).toBe(document.activeElement);
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(document.querySelector("[role=menu]")).toBeNull();
  });
});
