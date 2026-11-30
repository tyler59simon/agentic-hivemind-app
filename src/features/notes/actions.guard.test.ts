// @vitest-environment jsdom
// A page open in a pop-out cannot be renamed, moved or deleted from another window (DOCOS-1G): the refusal names the window
// and nothing is changed.
import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as string[]);
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    calls.push(cmd);
    return cmd === "windows_list"
      ? [{ label: "main", title: "Hivemind", main: true, focused: true }, { label: "doc-1", title: "Plan - Hivemind", main: false, focused: false }]
      : null;
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emitTo: vi.fn(async () => undefined) }));

const { movePath, trashPath } = await import("./actions");
const { forgetRecent } = await import("./opening");
const { useOtherWindows } = await import("../../lib/windows");
const { useWorkspace } = await import("../../workspace/store");
const { useToasts } = await import("../../ui/toast");

const client = new QueryClient();
const changes = () => calls.filter((c) => c !== "windows_list");

beforeEach(() => {
  calls.length = 0;
  useToasts.setState({ items: [] });
  useOtherWindows.setState({ docs: { "doc-1": ["file:nb:Plans/Q1/A.md"] } });
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [{ id: "t", kind: "file", file: { notebook: "nb", path: "Plans/Q1/A.md" } }], active: "t" }], focused: "p0", dirty: {} });
});

describe("a page open in another window", () => {
  it("cannot be renamed, and the refusal names the window", async () => {
    await expect(movePath(client, "nb", "Plans/Q1/A.md", "Plans/Q1/B.md")).rejects.toThrow("A.md is open in Plan - Hivemind. Close it there before you rename or move it.");
    expect(changes()).toEqual([]);
  });

  it("cannot be moved with its folder, or onto", async () => {
    await expect(movePath(client, "nb", "Plans", "Archive")).rejects.toThrow("Plan - Hivemind");
    await expect(movePath(client, "nb", "Other.md", "Plans/Q1/A.md")).rejects.toThrow("Plan - Hivemind");
    expect(changes()).toEqual([]);
  });

  it("cannot be deleted, alone or in its folder, and keeps its tab", async () => {
    await expect(trashPath(client, "nb", "Plans/Q1/A.md")).rejects.toThrow("Close it there before you delete it");
    await expect(trashPath(client, "nb", "Plans")).rejects.toThrow("Plan - Hivemind");
    expect(changes()).toEqual([]);
    expect(useWorkspace.getState().panes[0].tabs).toHaveLength(1);
  });

  it("cannot be taken off the recent files", async () => {
    useOtherWindows.setState({ docs: { "doc-1": ["file:@abc:Notes.txt"] } });
    await forgetRecent({ notebook: "@abc", path: "Notes.txt" }, client);
    expect(changes()).toEqual([]);
    expect(useToasts.getState().items[0].text).toContain("Notes.txt is open in Plan - Hivemind");
  });

  it("is not in the way of a page that no other window holds", async () => {
    await expect(trashPath(client, "nb", "Plans/Q2/Z.md")).resolves.toBeUndefined();
    expect(changes()).toContain("file_delete");
  });
});
