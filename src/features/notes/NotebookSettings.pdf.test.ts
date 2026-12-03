// @vitest-environment jsdom
// Removing a notebook closes its tabs: a PDF with unsaved changes loses them and its draft.
import { describe, expect, it, vi } from "vitest";

const invoked: string[] = [];
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async (cmd: string) => { invoked.push(cmd); return null; }) }));

const { closeNotebookTabs } = await import("./NotebookSettings");
const { useWorkspace } = await import("../../workspace/store");
const { usePdfStore, pdfKey } = await import("../pdf/store");

describe("removing a notebook", () => {
  it("deletes the draft of an unsaved PDF in it", async () => {
    const ref = { notebook: "nb-gone", path: "a.pdf" };
    useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
    useWorkspace.getState().openTab({ kind: "file", file: ref });
    usePdfStore.setState({ refs: { [pdfKey(ref)]: ref }, sessions: { [pdfKey(ref)]: { status: "dirty", rev: 1 } as never }, goto: {} });
    closeNotebookTabs("nb-gone");
    await new Promise((r) => setTimeout(r, 20));
    expect(invoked).toContain("draft_delete");
    expect(useWorkspace.getState().panes[0].tabs).toEqual([]);
    expect(usePdfStore.getState().sessions[pdfKey(ref)]).toBeUndefined();
  });
});
