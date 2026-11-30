// @vitest-environment jsdom
// INBOX-1: Notes > Agent edits groups pending page proposals by notebook, keeps orphaned and unregistered ones under
// "Other folders", opens on the notebook the user came from, and settling a proposal clears the selection.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DocProposalRow } from "../../lib/lm";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const row = (id: string, folder: string, over: Partial<DocProposalRow> = {}) =>
  ({ id, folder, path: `${id}.md`, status: "pending", created: new Date().toISOString(), base_revision: "r", ...over }) as DocProposalRow;
const notebooks = [
  { id: "nb-a", path: "C:\\Notes\\A", title: "Alpha" },
  { id: "nb-b", path: "C:\\Notes\\B", title: "Beta" },
];
let rows: DocProposalRow[] = [];
/** The onSettled each proposal's detail got when it was first drawn, as an accept in flight holds it. */
let settles: Record<string, () => void> = {};

vi.mock("../../lib/connection", () => ({ useDocsEnabled: () => true }));
vi.mock("../../lib/lm", () => ({ allProposalsQuery: () => ({ queryKey: ["lm-proposals", "*"], queryFn: async () => rows }) }));
vi.mock("../../lib/notebooks", () => ({ notebooksQuery: () => ({ queryKey: ["notebooks"], queryFn: async () => notebooks }) }));
vi.mock("./ProposalInbox", () => ({
  age: () => "now",
  proposalWhere: (r: DocProposalRow) => ({ short: r.folder, long: r.folder }),
  ProposalDetail: ({ row: r, onSettled }: { row: DocProposalRow; onSettled: () => void }) => {
    settles[r.id] ??= onSettled;
    return <button data-detail={r.id} onClick={onSettled}>settle</button>;
  },
}));

const { editGroups, PageEdits } = await import("./PageEdits");
const { useApp } = await import("../../store");

describe("editGroups", () => {
  it("groups pending edits by notebook in the notebooks' order, then Other folders", () => {
    const groups = editGroups([
      row("b1", "C:/Notes/B"), row("a1", "C:/Notes/A"), row("x1", "D:/Elsewhere"),
      row("a2", "C:/Notes/A", { orphaned: true }), row("a3", "C:/Notes/A", { status: "accepted" }),
    ], notebooks);
    expect(groups.map((g) => [g.title, g.rows.map((r) => r.id)])).toEqual([
      ["Alpha", ["a1"]], ["Beta", ["b1"]], ["Other folders", ["x1", "a2"]],
    ]);
  });

  it("is empty when nothing is pending", () => {
    expect(editGroups([row("a1", "C:/Notes/A", { status: "rejected" })], notebooks)).toEqual([]);
  });
});

let root: Root | null = null;
async function mount() {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient()}><PageEdits /></QueryClientProvider>));
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return el;
}
const shown = () => document.querySelector("[data-detail]")?.getAttribute("data-detail");

beforeEach(() => { rows = [row("a1", "C:/Notes/A"), row("b1", "C:/Notes/B")]; settles = {}; });
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });

describe("PageEdits", () => {
  it("lists each notebook's edits and opens on the notebook the user came from", async () => {
    useApp.setState({ route: { page: "notes", view: "edits", notebook: "nb-b" } });
    const el = await mount();
    expect([...el.querySelectorAll(".review-group")].map((h) => h.textContent)).toEqual(["Alpha", "Beta"]);
    expect(shown()).toBe("b1");
  });

  it("shows the picked edit, and settling it clears the pick", async () => {
    useApp.setState({ route: { page: "notes", view: "edits", proposal: "b1" } });
    await mount();
    expect(shown()).toBe("b1");
    await act(async () => (document.querySelector("[data-detail]") as HTMLButtonElement).click());
    expect(useApp.getState().route).toEqual({ page: "notes", view: "edits" });
  });

  // Codex review of INBOX-2, C2: a decision that settles after the user moved on leaves their route alone.
  it("does not take the user back when a decision settles after they moved on", async () => {
    useApp.setState({ route: { page: "notes", view: "edits", proposal: "b1" } });
    await mount();
    await act(async () => useApp.setState({ route: { page: "notes", view: "edits", proposal: "a1" } }));
    await act(async () => settles.b1());
    expect(useApp.getState().route).toEqual({ page: "notes", view: "edits", proposal: "a1" });
  });

  // INBOX-U2: the selected edit takes focus, and Up and Down move through every group's edits.
  it("moves through the edits with the arrow keys", async () => {
    useApp.setState({ route: { page: "notes", view: "edits" } });
    const el = await mount();
    const nav = el.querySelector("nav.review-list")!;
    expect((document.activeElement as HTMLElement).dataset.key).toBe("a1");
    await act(async () => { nav.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    expect(shown()).toBe("b1");
    expect((document.activeElement as HTMLElement).dataset.key).toBe("b1");
    await act(async () => { nav.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })); });
    expect(shown()).toBe("a1");
  });

  it("says so when no edit waits", async () => {
    rows = [];
    useApp.setState({ route: { page: "notes", view: "edits" } });
    const el = await mount();
    expect(el.textContent).toContain("No page edits are waiting.");
  });
});
