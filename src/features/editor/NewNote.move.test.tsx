// @vitest-environment jsdom
// DOCOS-1G Stage B (Codex finding A07): a new note that moves to another window keeps its domain, type and tags, which live only in
// the editor's state, also when nothing was typed and no draft was written. The editor hands its whole state over when its tab is
// frozen for a move, and a tab opened again (here or in the other window) restores it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const invoked: { cmd: string; args: Record<string, unknown> }[] = [];
const hold = vi.hoisted(() => ({ gate: null as Promise<void> | null, fail: false }));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown>) => {
    invoked.push({ cmd, args });
    if (cmd === "draft_put") { await hold.gate; if (hold.fail) throw new Error("The disk is full"); }
    return null;
  }),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("../../lib/lm", async (orig) => ({
  ...(await orig<typeof import("../../lib/lm")>()),
  domains: vi.fn(async () => ({ domains: [{ name: "d" }, { name: "e" }], aliases: {}, global_domains: [] })),
  taxonomy: vi.fn(async () => ({ tags: ["subject/project", "concern/knowledge"] })),
}));
vi.mock("../viewer/NoteView", () => ({ noteQuery: (ref: string) => ({ queryKey: ["note", ref], queryFn: async () => ({}) }) }));
vi.mock("./useTitles", () => ({ useTitles: () => () => [] }));
vi.mock("./PropertiesForm", () => ({
  TagPicker: (p: { tags: string[]; onChange: (t: string[]) => void }) => <button data-tags={p.tags.join(",")} onClick={() => p.onChange(["concern/knowledge"])}>pick tags</button>,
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
const { forgetForms, snapshotNewNote } = await import("./newNoteFlush");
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
beforeEach(() => { invoked.length = 0; hold.gate = null; hold.fail = false; forgetDrafts(["new-w"]); forgetForms(["w"]); });
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ""; forgetDrafts(["new-w"]); forgetForms(["w"]); });

const settle = () => act(async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); });
const choose = (el: HTMLSelectElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("change", { bubbles: true }));
});
const selects = () => [...host.querySelectorAll<HTMLSelectElement>("select")]; // domain, type
const draftWrites = () => invoked.filter((c) => c.cmd === "draft_put");

const remount = async () => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(<QueryClientProvider client={client}><NewNote tab={tab} /></QueryClientProvider>));
  await settle();
};
const type = (el: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});
const title = () => host.querySelector<HTMLInputElement>("input.title-input")!;
const later = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("a new note that leaves its tab or moves to another window", () => {
  // B06: a tab switch unmounts the editor with nothing typed, so no flush wrote a draft; the form must still be there.
  it("keeps its domain, type and picked tags with no text typed, when its editor unmounts, and opens again with them", async () => {
    await mount();
    await choose(selects()[0], "e");
    await choose(selects()[1], "decision");
    await act(async () => { host.querySelector<HTMLButtonElement>("button[data-tags]")!.click(); });
    await settle();
    await act(async () => root.unmount());

    const form = await snapshotNewNote("w");
    expect(form).toMatchObject({ unwritten: false, draft: { key: "new-w", domain: "e", mine: { type: "decision", tags: ["concern/knowledge"], title: "" }, tagsPicked: true } });
    // Nothing was typed, so nothing was written: the state travels in the move.
    expect(draftWrites()).toEqual([]);

    await remount();
    expect(selects()[0].value).toBe("e");
    expect(selects()[1].value).toBe("decision");
    expect(host.querySelector("button[data-tags]")!.getAttribute("data-tags")).toBe("concern/knowledge");
    // The picked tags stay when the type changes: the defaults of the new type do not replace them.
    await choose(selects()[1], "knowledge");
    expect(host.querySelector("button[data-tags]")!.getAttribute("data-tags")).toBe("concern/knowledge");
  });

  it("hands over the form of an editor that is still mounted", async () => {
    await mount();
    await choose(selects()[0], "e");
    const form = await snapshotNewNote("w");
    expect(form?.draft).toMatchObject({ domain: "e" });
  });

  it("has no form, and writes nothing, for a note nobody touched that was never opened", async () => {
    expect(await snapshotNewNote("w")).toBeNull();
    expect(draftWrites()).toEqual([]);
  });

  // B07: the debounced write is under way (the disk is slow) when the tab freezes; the form is back to the template by then.
  it("waits for a debounced draft write that is still under way, and then deletes what it wrote", async () => {
    await mount();
    let open!: () => void;
    hold.gate = new Promise<void>((r) => { open = r; });
    await type(title(), "Plan");
    await act(async () => { await later(1100); }); // the debounce fires and the write waits on the disk
    expect(draftWrites()).toHaveLength(1);
    await type(title(), "");
    await act(async () => root.unmount());
    let done = false;
    const snap = snapshotNewNote("w").then((f) => { done = true; return f; });
    await act(async () => { await later(50); });
    expect(done).toBe(false);
    open();
    expect((await snap)?.draft.mine.title).toBe("");
    // The write that landed is not left on the disk behind a form that no longer needs a draft.
    const order = invoked.filter((c) => c.cmd === "draft_put" || c.cmd === "draft_delete").map((c) => c.cmd);
    expect(order).toEqual(["draft_put", "draft_delete"]);
  });

  // B07
  it("deletes the draft written earlier when the form is back to the template", async () => {
    await mount();
    await type(title(), "Plan");
    await act(async () => { await later(1100); });
    expect(draftWrites()).toHaveLength(1);
    await type(title(), "");
    await act(async () => root.unmount());
    await snapshotNewNote("w");
    expect(invoked.filter((c) => c.cmd === "draft_delete").map((c) => c.args.key)).toEqual(["new-w"]);
    expect((await snapshotNewNote("w"))?.draft.mine.title).toBe("");
  });

  it("says the draft is unwritten when the disk refuses it", async () => {
    await mount();
    await type(title(), "Plan");
    hold.fail = true;
    await act(async () => root.unmount());
    expect(await snapshotNewNote("w")).toMatchObject({ unwritten: true, draft: { mine: { title: "Plan" } } });
  });
});
