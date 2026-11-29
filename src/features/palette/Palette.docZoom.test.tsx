// @vitest-environment jsdom
// DOC-ZOOM: the palette zooms the document on screen (in, out, actual size, fit to width) when the open tab is a zoomable document,
// and offers nothing of the kind for a tab that is not one, or when no tab is on screen.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("sigma", () => ({ default: class {} }));
const asked: string[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    asked.push(cmd);
    switch (cmd) {
      case "notebooks_list": return [];
      case "lm": return { exit_code: 0, error: null, result: { domains: [], notes: [] } };
    }
    return null;
  }),
}));

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { Palette } = await import("./Palette");
const { useApp } = await import("../../store");
const { useWorkspace } = await import("../../workspace/store");
const { applyDocZoomDefault, docZoomOf, useDocZooms, useShownZoom } = await import("../../lib/docZoom");

let root: Root | null = null;
const labels = () => [...document.querySelectorAll<HTMLButtonElement>(".palette li button")].map((b) => b.querySelector("span")!.textContent);
const row = (label: string) => [...document.querySelectorAll<HTMLButtonElement>(".palette li button")].find((b) => b.querySelector("span")!.textContent === label);
const settle = async () => { for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 20)); }); };
const DOC = ["Zoom document in", "Zoom document out", "Document actual size", "Fit document to width"];

const openWith = async (tab: Record<string, unknown> | null) => {
  useWorkspace.setState({ panes: [{ id: "p0", tabs: tab ? [{ id: "t1", ...tab } as never] : [], active: tab ? "t1" : null }], focused: "p0" });
  useApp.setState({ route: { page: "notes" } });
  document.body.innerHTML = '<main id="page"></main>';
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Palette onSettings={() => {}} onReconnect={() => {}} /></QueryClientProvider>));
  await act(async () => useApp.getState().setPalette("commands"));
  await settle();
};

beforeEach(() => { asked.length = 0; applyDocZoomDefault(1, false); useDocZooms.setState({ zooms: {}, loose: {} }); useShownZoom.setState({ byTab: {} }); });
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  useApp.getState().setPalette(null);
  document.body.innerHTML = "";
});

describe("the palette's document zoom commands", () => {
  it("are listed for a Markdown page, and keep the window zoom commands", async () => {
    await openWith({ kind: "file", file: { notebook: "nb", path: "a.md" }, mode: "live" });
    expect(labels()).toEqual(expect.arrayContaining([...DOC, "Zoom in", "Zoom out", "Reset zoom"]));
  });

  it("are listed for a memory note, a PDF and a Word document, and not for a rich page, a board or no tab", async () => {
    for (const tab of [{ kind: "note", ref: "d:1", mode: "reading" }, { kind: "file", file: { notebook: "nb", path: "r.pdf" } }, { kind: "file", file: { notebook: "nb", path: "w.docx" } }]) {
      await openWith(tab);
      expect(labels(), JSON.stringify(tab)).toEqual(expect.arrayContaining(DOC));
      await act(async () => root!.unmount());
    }
    for (const tab of [{ kind: "file", file: { notebook: "nb", path: "p.hmdoc" } }, { kind: "file", file: { notebook: "nb", path: "c.canvas" } },
      { kind: "file", file: { notebook: "nb", path: "w.docx" }, mode: "edit" }, null]) {
      await openWith(tab);
      for (const label of DOC) expect(labels(), `${label} ${JSON.stringify(tab)}`).not.toContain(label);
      expect(labels()).toContain("Zoom in");
      await act(async () => root!.unmount());
    }
  });

  it("are not listed for a file that opens in the hex or large file viewer by itself, as the pane does not zoom it either", async () => {
    const { useDocuments } = await import("../../documents/store");
    const { keyOf } = await import("../../documents/store");
    const bin = { notebook: "nb", path: "a.dat" };
    useDocuments.setState({ docs: { [keyOf(bin)]: { status: "readOnly", text: "", version: 0, base: { binary: true } } as never }, refs: {} });
    await openWith({ kind: "file", file: bin, mode: "source" });
    for (const label of DOC) expect(labels(), label).not.toContain(label);
    expect(labels()).toContain("Zoom in");
    await act(async () => root!.unmount());
    useDocuments.setState({ docs: {}, refs: {} });
    await openWith({ kind: "file", file: bin, mode: "source" });
    expect(labels()).toEqual(expect.arrayContaining(DOC));
  });

  it("are not listed when the tab is not on screen (another page is)", async () => {
    await openWith({ kind: "file", file: { notebook: "nb", path: "a.md" }, mode: "live" });
    await act(async () => useApp.setState({ route: { page: "home" } }));
    await settle();
    for (const label of DOC) expect(labels()).not.toContain(label);
  });

  it("zoom the document of the tab on screen, not the window", async () => {
    await openWith({ kind: "file", file: { notebook: "nb", path: "a.md" }, mode: "live" });
    const tab = useWorkspace.getState().panes[0].tabs[0];
    await act(async () => row("Zoom document in")!.click());
    expect(docZoomOf(tab)).toBe(1.1);
    expect(useApp.getState().palette).toBeNull();
    await act(async () => useApp.getState().setPalette("commands"));
    await settle();
    await act(async () => row("Zoom document out")!.click());
    await act(async () => useApp.getState().setPalette("commands"));
    await settle();
    await act(async () => row("Zoom document out")!.click());
    expect(docZoomOf(tab)).toBe(0.9);
    await act(async () => useApp.getState().setPalette("commands"));
    await settle();
    await act(async () => row("Fit document to width")!.click());
    expect(docZoomOf(tab)).toBe("fit-width");
    await act(async () => useApp.getState().setPalette("commands"));
    await settle();
    await act(async () => row("Document actual size")!.click());
    expect(docZoomOf(tab)).toBe(1);
    expect(asked).not.toContain("ui_zoom_set");
  });
});
