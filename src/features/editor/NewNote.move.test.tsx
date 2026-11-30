// @vitest-environment jsdom
// DOCOS-1G Stage B (Codex finding A07): a new note that moves to another window keeps its domain, type and tags, which live only in
// the editor's state, also when nothing was typed and no draft was written. The editor hands its whole state over when its tab is
// frozen for a move, and a tab opened again (here or in the other window) restores it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const invoked: { cmd: string; args: Record<string, unknown> }[] = [];

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async (cmd: string, args: Record<string, unknown>) => { invoked.push({ cmd, args }); return null; }) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("../../lib/lm", async (orig) => ({
  ...(await orig<typeof import("../../lib/lm")>()),
  domains: vi.fn(async () => ({ domains: [{ name: "d" }, { name: "e" }], aliases: {}, global_domains: [] })),
  taxonomy: vi.fn(async () => ({ tags: ["subject/project", "concern/knowledge"] })),
}));
vi.mock("../viewer/NoteView", () => ({ noteQuery: (ref: string) => ({ queryKey: ["note", ref], queryFn: async () => ({}) }) }));
vi.mock("./useTitles", () => ({ useTitles: () => () => [] }));
vi.mock("./PropertiesForm", () => ({
  TagPicker: (p: { tags: string[]; onChange: (t: string[]) => void }) => <button data-tags={p.tags.join(",")} onClick={() => p.onChange(["subject/project"])}>pick tags</button>,
}));
vi.mock("../plans/DirectDialog", () => ({ DirectDialog: () => null }));
const noteTypes = { def: () => undefined, active: [{ name: "knowledge" }, { name: "decision" }] };
vi.mock("../../lib/noteTypes", async (orig) => ({ ...(await orig<typeof import("../../lib/noteTypes")>()), useNoteTypes: () => noteTypes }));
vi.mock("../../store", () => ({ useApp: (sel: (s: { domain: string }) => unknown) => sel({ domain: "d" }) }));
const workspace = { updateTab: () => {}, setDirty: () => {}, openNote: () => {} };
vi.mock("../../workspace/store", () => ({ useWorkspace: () => workspace }));
vi.mock("./MarkdownEditor", () => ({
  MarkdownEditor: (p: { doc: string; onChange: (t: string) => void }) => <textarea aria-label="Body" value={p.doc} onChange={(e) => p.onChange(e.target.value)} />,
}));

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { NewNote } = await import("./NewNote");
const { doneMoving, snapshotNewNote, startMoving } = await import("./newNoteFlush");
const { forgetDrafts } = await import("../../lib/drafts");

let host: HTMLElement;
let root: Root;
const tab = { id: "w", kind: "new-note", title: "New note", init: { domain: "d" } } as never;
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const mount = async () => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<QueryClientProvider client={client}><NewNote tab={tab} /></QueryClientProvider>));
  await settle();
};
beforeEach(() => { invoked.length = 0; forgetDrafts(["new-w"]); });
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ""; doneMoving(["w"]); forgetDrafts(["new-w"]); });

const settle = () => act(async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); });
const choose = (el: HTMLSelectElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("change", { bubbles: true }));
});
const selects = () => [...host.querySelectorAll<HTMLSelectElement>("select")]; // domain, type
const draftWrites = () => invoked.filter((c) => c.cmd === "draft_put");

describe("a new note that moves to another window", () => {
  it("hands over its domain, type and tags with no text typed, and opens again with them", async () => {
    await mount();
    await choose(selects()[0], "e");
    await choose(selects()[1], "decision");
    await act(async () => { host.querySelector<HTMLButtonElement>("button[data-tags]")!.click(); });
    await settle();

    // The tab is frozen: the editor unmounts and hands its state over.
    startMoving(["w"]);
    await act(async () => root.unmount());
    const state = await snapshotNewNote("w");
    expect(state).toMatchObject({ key: "new-w", domain: "e", mine: { type: "decision", tags: ["subject/project"], title: "" }, tagsPicked: true });
    // Nothing was typed, so nothing was written: the state travels in the move.
    expect(draftWrites()).toEqual([]);

    // Opened again (the move failed, or the other window), it shows the same state, and the picked tags stay.
    doneMoving(["w"]);
    root = createRoot(document.body.appendChild(document.createElement("div")));
    host = document.body.lastElementChild as HTMLElement;
    await act(async () => root.render(<QueryClientProvider client={client}><NewNote tab={tab} /></QueryClientProvider>));
    await settle();
    expect(selects()[0].value).toBe("e");
    expect(selects()[1].value).toBe("decision");
    expect(host.querySelector("button[data-tags]")!.getAttribute("data-tags")).toBe("subject/project");
  });

  it("writes no draft for an untouched note unless it is moving", async () => {
    await mount();
    await act(async () => root.unmount());
    expect(draftWrites()).toEqual([]);
    expect(await snapshotNewNote("w")).toBeNull();
  });
});
