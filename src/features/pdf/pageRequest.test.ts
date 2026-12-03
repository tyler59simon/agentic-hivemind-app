// @vitest-environment jsdom
// A link to a page of a PDF that is already open: the tab is brought to View (History and Hex draw no pages) and asked for the
// page, whether the link was followed in this window or in another one that sent `focus-tab` (MD-0).
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emitTo: vi.fn(async () => undefined) }));

const { useWorkspace } = await import("../../workspace/store");
const { usePdfStore, pdfKey } = await import("./store");
const { openPage } = await import("../notes/actions");
const { focusTab } = await import("../../lib/transfer");

const ref = { notebook: "nb", path: "Scan.pdf" };
const tabIn = (mode: "preview" | "history" | "hex") => {
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [{ id: "t1", kind: "file", file: ref, mode }], active: "t1" }], focused: "p0", dirty: {} });
};
const tab = () => useWorkspace.getState().panes[0].tabs[0];

beforeEach(() => { usePdfStore.setState({ goto: {} }); });

describe("asking an open PDF tab for a page", () => {
  it.each(["history", "hex"] as const)("openPage brings a tab in %s mode back to View and asks for the page", (mode) => {
    tabIn(mode);
    openPage(ref, { place: { page: 4, annotation: "12R" } });
    expect(tab().mode).toBe("preview");
    expect(usePdfStore.getState().goto).toEqual({ [pdfKey(ref)]: { page: 4, annotation: "12R" } });
  });

  it("openPage leaves a tab that is showing pages where it is", () => {
    tabIn("preview");
    openPage(ref, { place: { page: 2 } });
    expect(tab().mode).toBe("preview");
    expect(usePdfStore.getState().goto).toEqual({ [pdfKey(ref)]: { page: 2 } });
  });

  it("a page link followed in another window reaches this window's tab through focus-tab", () => {
    tabIn("history");
    focusTab(["file:nb:Scan.pdf"], { page: 5, selection: [3, 1, 4, 9] });
    expect(tab().mode).toBe("preview");
    expect(usePdfStore.getState().goto).toEqual({ [pdfKey(ref)]: { page: 5, selection: [3, 1, 4, 9] } });
  });

  it("without a page, nothing is requested", () => {
    tabIn("history");
    focusTab(["file:nb:Scan.pdf"]);
    openPage(ref);
    expect(usePdfStore.getState().goto).toEqual({});
  });
});
