// @vitest-environment jsdom
// The workspace dialogs (DOCOS-1H C): opening again asks when more would be lost, Settings steps aside after an open, and the host
// is mounted for Settings too.
import { readFileSync } from "node:fs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const open = vi.fn();
class NeedsApproval extends Error { constructor(public lost: string[]) { super("more"); } }
vi.mock("../../workspace/named", () => ({
  NeedsApproval, WorkspaceExistsError: class extends Error {},
  openWorkspace: (...a: unknown[]) => open(...a), lostOnOpen: () => [],
  deleteWorkspace: vi.fn(), renameWorkspace: vi.fn(), saveWorkspace: vi.fn(), workspacesQuery: () => ({ queryKey: ["workspaces"], queryFn: async () => [] }),
}));

const D = await import("./WorkspaceDialogs");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const host = () => { act(() => { createRoot(document.createElement("div")).render(<QueryClientProvider client={new QueryClient()}><D.WorkspaceDialogs /></QueryClientProvider>); }); };
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === name) as HTMLButtonElement;

beforeEach(() => { open.mockReset(); D.useWorkspaceDialog.setState({ ask: null, opened: 0 }); });

describe("opening", () => {
  it("shows the confirm again with the new list when more would be lost, and counts a successful open", async () => {
    open.mockRejectedValueOnce(new NeedsApproval(["Unsaved Word (.docx) and PDF edits are not kept as drafts and will be lost."])).mockResolvedValueOnce({ skipped: 0 });
    host();
    D.startOpen("W");
    await settle();
    expect(document.body.textContent).toMatch(/Unsaved Word/);
    expect(D.useWorkspaceDialog.getState().opened).toBe(0);
    act(() => { button("Open").click(); });
    await settle();
    expect(D.useWorkspaceDialog.getState().opened).toBe(1);
    expect(open).toHaveBeenLastCalledWith("W", ["Unsaved Word (.docx) and PDF edits are not kept as drafts and will be lost."]);
  });
});

describe("App", () => {
  it("mounts the dialog host in the Settings branch too", () => {
    const src = readFileSync("src/App.tsx", "utf8");
    expect(/const dialogs = <>[^\n]*<WorkspaceDialogs \/>/.test(src)).toBe(true);
  });
});
