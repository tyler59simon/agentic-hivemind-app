// @vitest-environment jsdom
// NS-7B: the properties panel edits the page's frontmatter through its document session: typed fields, one key changes and
// every other byte of the page stays as it was, and a block that is not YAML is left alone.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const files = new Map<string, string>();
const drafts = new Map<string, unknown>();
// The notebook's sidecar types and a vault's `.obsidian/types.json`, and what was written to the sidecar.
let sidecar: Record<string, string> = {};
let vault: unknown = null;
const metaWrites: unknown[] = [];
let gate: Promise<void> | null = null;
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, a: Record<string, unknown>) => {
    switch (cmd) {
      case "file_read": {
        const raw = files.get(a.path as string)!;
        return { text: raw.replace(/\r\n/g, "\n"), sha256: `sha-${raw}`, size: raw.length, mtimeMs: 1, format: { encoding: "UTF-8", bom: false, eol: raw.includes("\r\n") ? "crlf" : "lf" }, readOnly: null, binary: false };
      }
      case "draft_put": drafts.set(a.key as string, a.value); return null;
      case "draft_get": return drafts.get(a.key as string) ?? null;
      case "draft_delete": drafts.delete(a.key as string); return null;
      case "notebook_meta_get": if (gate) await gate; return { propertyTypes: sidecar };
      case "notebook_property_type_set": metaWrites.push({ [a.name as string]: a.kind }); sidecar = { ...sidecar, [a.name as string]: a.kind as string }; return {};
      case "obsidian_setting": return a.name === "types.json" ? vault : null;
    }
    return null;
  }),
}));

const docs = await import("../../documents/store");
const { useWorkspace } = await import("../../workspace/store");
const { useToasts } = await import("../../ui/toast");
const { PropertiesPanel } = await import("./PropertiesPanel");

let root: Root | null = null;
let client: QueryClient;
const ref = (path: string) => ({ notebook: "nb-1", path });
const text = (path: string) => docs.useDocuments.getState().docs[docs.keyOf(ref(path))].text;
const settle = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 10)); }); };
const field = (name: string) => document.querySelector<HTMLInputElement>(`[aria-label='Property ${name}']`)!;
const typeInto = async (el: HTMLInputElement, value: string) => {
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => { el.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); el.blur(); });
};

async function show(path: string, raw: string, readOnly = false) {
  files.set(path, raw);
  useWorkspace.getState().openTab({ kind: "file", file: ref(path) });
  await docs.open(ref(path));
  await settle();
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root!.render(<QueryClientProvider client={client}><PropertiesPanel docKey={docs.keyOf(ref(path))} readOnly={readOnly} onOpenLink={(t) => linked.push(t)} /></QueryClientProvider>));
  await settle();
}
const linked: string[] = [];

const PAGE = "---\n# keep me\ntitle: \"Plan: Q4\"\nstatus:   active\ndone: false\ncount: 3\nwhen: 2026-12-01\ntags: [a, b]\nowner: \"[[Ana Diaz]]\"\nnested:\n  inner: x\n---\n# Body\n";

beforeEach(() => {
  files.clear(); drafts.clear(); linked.length = 0; sidecar = {}; vault = null; metaWrites.length = 0; gate = null;
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
  docs.useDocuments.setState({ docs: {}, refs: {} });
  useToasts.setState({ items: [] });
});
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });
const change = async (el: HTMLSelectElement, value: string) => { await act(async () => { Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(el, value); el.dispatchEvent(new Event("change", { bubbles: true })); }); await settle(); };

describe("the properties panel", () => {
  it("shows each key as a field of its kind, and a nested map as it is written", async () => {
    await show("P.md", PAGE);
    expect(document.querySelector("[aria-expanded]")!.getAttribute("aria-expanded")).toBe("true");
    expect(field("title").value).toBe("Plan: Q4");
    expect(field("count").type).toBe("number");
    expect(field("when").type).toBe("date");
    expect(field("done").type).toBe("checkbox");
    // `tags` has a fixed type, drawn as chips.
    expect(field("tags").getAttribute("role")).toBe("group");
    expect([...field("tags").querySelectorAll(".chip")].map((c) => c.textContent)).toEqual(["#a", "#b"]);
    expect(field("owner").className).toContain("props-link");
    expect(document.querySelector(".props-source")!.textContent).toBe("inner: x");
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>(".props-row button.link")].find((b) => b.textContent === "Open")!.click());
    expect(linked).toEqual(["Ana Diaz"]);
  });

  it("changes only the edited key of the page, whatever kind the field is", async () => {
    await show("P.md", PAGE);
    await typeInto(field("status"), "done");
    expect(text("P.md")).toBe(PAGE.replace("status:   active", "status:   done"));
    await act(async () => field("done").click());
    expect(text("P.md")).toBe(PAGE.replace("status:   active", "status:   done").replace("done: false", "done: true"));
    await typeInto(document.querySelector<HTMLInputElement>("[aria-label='Add to tags']")!, "#z");
    await typeInto(field("count"), "4");
    expect(text("P.md")).toBe(PAGE.replace("status:   active", "status:   done").replace("done: false", "done: true").replace("[a, b]", "[a, b, z]").replace("count: 3", "count: 4"));
    await act(async () => document.querySelector<HTMLButtonElement>("[aria-label='Remove a from tags']")!.click());
    expect(text("P.md")).toContain("tags: [b, z]");
    expect(docs.useDocuments.getState().docs[docs.keyOf(ref("P.md"))].status).toBe("dirty");
  });

  it("keeps Windows line endings: the editor's text is LF and the save writes the page's own", async () => {
    await show("W.md", PAGE.replace(/\n/g, "\r\n"));
    await typeInto(field("status"), "done");
    expect(text("W.md")).toBe(PAGE.replace("status:   active", "status:   done"));
    expect(docs.useDocuments.getState().docs[docs.keyOf(ref("W.md"))].base!.format.eol).toBe("crlf");
  });

  it("removes a property, and adds one of a chosen kind", async () => {
    await show("P.md", PAGE);
    await act(async () => document.querySelector<HTMLButtonElement>("[aria-label='Remove property count']")!.click());
    expect(text("P.md")).toBe(PAGE.replace("count: 3\n", ""));
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Add property")!.click());
    const name = document.querySelector<HTMLInputElement>("[aria-label='Property name']")!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "reviewed"); name.dispatchEvent(new Event("input", { bubbles: true })); });
    const kind = document.querySelector<HTMLSelectElement>("[aria-label='Property type']")!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(kind, "checkbox"); kind.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => document.querySelector<HTMLFormElement>(".props-add")!.requestSubmit());
    expect(text("P.md")).toBe(PAGE.replace("count: 3\n", "").replace("owner:", "reviewed: false\nowner:").replace("reviewed: false\nowner:", "owner:").replace("nested:\n  inner: x\n---", "nested:\n  inner: x\nreviewed: false\n---"));
  });

  it("makes a block for a page that has none", async () => {
    await show("N.md", "# Plain\n");
    expect(document.querySelector("[aria-expanded]")!.getAttribute("aria-expanded")).toBe("false");
    await act(async () => document.querySelector<HTMLButtonElement>("[aria-expanded]")!.click());
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Add property")!.click());
    const name = document.querySelector<HTMLInputElement>("[aria-label='Property name']")!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "status"); name.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => document.querySelector<HTMLFormElement>(".props-add")!.requestSubmit());
    expect(text("N.md")).toBe("---\nstatus: \"\"\n---\n# Plain\n");
  });

  it("leaves properties that are not YAML alone, and takes no edits on a page that cannot be changed", async () => {
    const bad = "---\nstatus: [1\n---\n# Body\n";
    await show("B.md", bad);
    await act(async () => document.querySelector<HTMLButtonElement>("[aria-expanded]")!.click());
    expect(document.querySelector(".props-body")!.textContent).toContain("not valid YAML");
    expect(document.querySelector("[aria-label='Property name']")).toBeNull();
    expect(text("B.md")).toBe(bad);
    await act(async () => root?.unmount());
    document.body.innerHTML = "";
    await show("R.md", PAGE, true);
    expect(field("status").disabled).toBe(true);
    expect(document.querySelector("[aria-label='Remove property status']")).toBeNull();
    expect([...document.querySelectorAll("button")].some((b) => b.textContent === "Add property")).toBe(false);
  });

  it("draws each key by its notebook type: the sidecar over a vault's types.json over the guess from the value", async () => {
    sidecar = { year: "number", mood: "checkbox" };
    vault = { types: { year: "text", when: "datetime", count: "text", due: "date", note: "multitext" } };
    await show("T.md", "---\nyear: 2026\nmood: true\nwhen: 2026-12-01T09:30\ncount: 3\ndue: 2026-12-02\nnote: [x]\nplain: hello\n---\n");
    expect(field("year").type).toBe("number");
    expect(field("mood").type).toBe("checkbox");
    expect(field("when").type).toBe("datetime-local");
    expect(field("when").value).toBe("2026-12-01T09:30");
    expect(field("count").type).toBe("text");
    expect(field("count").value).toBe("3");
    expect(field("due").type).toBe("date");
    expect(field("note").getAttribute("role")).toBe("group");
    expect(field("plain").type).toBe("text");
    expect(document.querySelectorAll(".props-warn").length).toBe(0);
    // A new date and time value is written as the box gives it.
    await typeInto(field("when"), "2026-12-03T10:15");
    expect(text("T.md")).toContain("when: 2026-12-03T10:15");
  });

  it("flags a value that does not fit its type, shows it as written and does not rewrite the page", async () => {
    sidecar = { year: "number", flag: "checkbox", day: "date", tags2: "multitext" };
    const page = "---\nyear: \"2026\"\nflag: yes please\nday: soon\ntags2: one\n---\n";
    await show("M.md", page);
    expect(field("year").type).toBe("text");
    expect(field("year").value).toBe("2026");
    const notes = [...document.querySelectorAll(".props-warn")].map((n) => n.textContent);
    expect(notes).toHaveLength(4);
    expect(notes[0]).toContain("not a number");
    expect(notes[1]).toContain("true or false");
    expect(notes[2]).toContain("not a date");
    expect(notes[3]).toContain("not a list");
    expect(text("M.md")).toBe(page);
    // Typing a number into the box that holds the stray text fits the type, and only then is the value written as a number.
    await typeInto(field("year"), "2027");
    expect(text("M.md")).toBe(page.replace('year: "2026"', "year: 2027"));
    expect(document.querySelectorAll(".props-warn").length).toBe(3);
  });

  it("changes a key's type for the whole notebook from the menu, writing the sidecar and no page", async () => {
    sidecar = { keep: "date" };
    await show("Y.md", "---\ncount: 3\n---\n");
    const menu = document.querySelector<HTMLSelectElement>("[aria-label='Property type of count']")!;
    // No type is set for `count`: the menu names the guess, and choosing the same type saves it.
    expect(menu.value).toBe("");
    expect([...menu.options].map((o) => o.textContent)).toEqual(["Number (guessed)", "Text", "List", "Number", "Checkbox", "Date", "Date and time"]);
    await change(menu, "number");
    expect(metaWrites).toEqual([{ count: "number" }]);
    expect(menu.value).toBe("number");
    expect([...menu.options].map((o) => o.textContent)).toEqual(["Text", "List", "Number", "Checkbox", "Date", "Date and time"]);
    await change(menu, "text");
    expect(metaWrites).toEqual([{ count: "number" }, { count: "text" }]);
    expect(sidecar).toEqual({ keep: "date", count: "text" });
    expect(field("count").type).toBe("text");
    expect(text("Y.md")).toBe("---\ncount: 3\n---\n");
  });

  it("keeps the fixed types of tags and aliases, and gives a new property its type for the notebook", async () => {
    await show("F.md", "---\ntags: [a]\naliases: [b]\n---\n");
    expect(document.querySelector<HTMLSelectElement>("[aria-label='Property type of tags']")!.disabled).toBe(true);
    expect(document.querySelector<HTMLSelectElement>("[aria-label='Property type of aliases']")!.value).toBe("aliases");
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Add property")!.click());
    const name = document.querySelector<HTMLInputElement>("[aria-label='Property name']")!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "stars"); name.dispatchEvent(new Event("input", { bubbles: true })); });
    await change(document.querySelector<HTMLSelectElement>("[aria-label='Property type']")!, "number");
    await act(async () => document.querySelector<HTMLFormElement>(".props-add")!.requestSubmit());
    await settle();
    expect(text("F.md")).toBe("---\ntags: [a]\naliases: [b]\nstars: 0\n---\n");
    expect(metaWrites).toEqual([{ stars: "number" }]);
    // A name the notebook has a type for keeps it: the add form follows it.
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Add property")!.click());
    const again = document.querySelector<HTMLInputElement>("[aria-label='Property name']")!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(again, "stars"); again.dispatchEvent(new Event("input", { bubbles: true })); });
    const kind = document.querySelector<HTMLSelectElement>("[aria-label='Property type']")!;
    expect(kind.value).toBe("number");
    expect(kind.disabled).toBe(true);
  });

  it("does not let a property be added before the notebook's types have arrived", async () => {
    let open!: () => void;
    gate = new Promise<void>((r) => { open = r; });
    sidecar = { stars: "number" };
    await show("L.md", "---\nx: 1\n---\n");
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Add property")!.click());
    const name = document.querySelector<HTMLInputElement>("[aria-label='Property name']")!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "stars"); name.dispatchEvent(new Event("input", { bubbles: true })); });
    expect(document.querySelector<HTMLButtonElement>(".props-add button[type=submit]")!.disabled).toBe(true);
    await act(async () => document.querySelector<HTMLFormElement>(".props-add")!.requestSubmit());
    expect(text("L.md")).toBe("---\nx: 1\n---\n");
    expect(metaWrites).toEqual([]);
    expect(document.querySelector<HTMLSelectElement>("[aria-label='Property type of x']")!.disabled).toBe(true);
    await act(async () => { open(); });
    await settle();
    expect(document.querySelector<HTMLButtonElement>(".props-add button[type=submit]")!.disabled).toBe(false);
    // Once it has, the typed name keeps its type.
    const kind = document.querySelector<HTMLSelectElement>("[aria-label='Property type']")!;
    expect(kind.value).toBe("number");
    await act(async () => document.querySelector<HTMLFormElement>(".props-add")!.requestSubmit());
    expect(text("L.md")).toBe("---\nx: 1\nstars: 0\n---\n");
    expect(metaWrites).toEqual([]);
  });

  it("changing a date and time with seconds to Text leaves the seconds alone, and leaving a box unedited writes nothing", async () => {
    sidecar = { when: "datetime" };
    const page = "---\nwhen: 2026-12-01T09:30:15\n---\n";
    await show("S.md", page);
    expect(field("when").type).toBe("datetime-local");
    await act(async () => { field("when").focus(); field("when").blur(); });
    expect(text("S.md")).toBe(page);
    await change(document.querySelector<HTMLSelectElement>("[aria-label='Property type of when']")!, "text");
    expect(field("when").type).toBe("text");
    expect(field("when").value).toBe("2026-12-01T09:30:15");
    await act(async () => { field("when").focus(); field("when").blur(); });
    expect(text("S.md")).toBe(page);
  });

  it("repairs a number stored as text when its value is entered again with Enter, and blur alone does not", async () => {
    sidecar = { year: "number" };
    const page = "---\nyear: \"2026\"\n---\n";
    await show("R.md", page);
    await act(async () => { field("year").focus(); field("year").blur(); });
    expect(text("R.md")).toBe(page);
    await act(async () => { field("year").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(text("R.md")).toBe("---\nyear: 2026\n---\n");
  });
});
