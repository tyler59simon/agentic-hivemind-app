// @vitest-environment jsdom
// OBS-2 Stage F: inserting a template into an open editor (one undo step, caret, cancel), a new page from its folder's template,
// the settings fallbacks from the vault's files, and the dialogs that ask a template's questions.
import { history, undo } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { invoke } from "@tauri-apps/api/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useToasts } from "../../ui/toast";
import { QueryClient } from "@tanstack/react-query";
import { createNamedPage, newPage } from "./actions";
import { newPageFromTemplate } from "./dailyActions";
import { ensureDaily, loadNotebookInfo } from "./dailyPages";
import { TemplatePrompts } from "./TemplateDialogs";
import { folderStart, insertTemplate } from "./templateActions";
import { askAll, askPrompt, useTemplatePrompts } from "./templatePrompts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
Range.prototype.getClientRects = function () { return [] as unknown as DOMRectList; };
Range.prototype.getBoundingClientRect = function () { return new DOMRect(); };

type Handler = (args: Record<string, unknown>) => unknown;
let rust: Record<string, Handler>;
let pages: Record<string, string>;
let vault: Record<string, unknown>;
let sidecar: Record<string, unknown>;
const loaded = (text: string) => ({ text, sha256: "s", size: text.length, mtimeMs: 1, format: { encoding: "UTF-8", bom: false, eol: "lf" }, readOnly: null, binary: false });

beforeEach(() => {
  pages = {};
  vault = {};
  sidecar = {};
  rust = {
    notebooks_list: () => [{ id: "nb", title: "Work", path: "C:\\work", added: "" }],
    notebook_meta_get: () => sidecar,
    obsidian_setting: ({ name }) => vault[name as string] ?? null,
    file_read: ({ path }) => { if (!(path as string in pages)) throw new Error(`${path} was not found`); return loaded(pages[path as string]); },
  };
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    const handler = rust[cmd];
    if (!handler) throw new Error(`no Rust command ${cmd} in this test`);
    return handler((args ?? {}) as Record<string, unknown>);
  });
  useToasts.setState({ items: [] });
  useTemplatePrompts.setState({ queue: [] });
});

let views: EditorView[] = [];
afterEach(() => { views.forEach((v) => v.destroy()); views = []; document.body.innerHTML = ""; });

function editor(doc: string, from = doc.length, to = from) {
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({ parent, state: EditorState.create({ doc, selection: { anchor: from, head: to }, extensions: [history()] }) });
  views.push(view);
  return view;
}
const toastTexts = () => useToasts.getState().items.map((t) => t.text);
/** Answer every question that is asked, in order, with the next reply (null cancels). */
function answering(replies: (string | null)[]) {
  const asked: string[] = [];
  const stop = useTemplatePrompts.subscribe((s) => {
    const first = s.queue[0];
    if (!first) return;
    asked.push(first.spec.kind === "prompt" ? first.spec.question : "pick");
    queueMicrotask(() => first.answer(replies.shift() ?? null));
  });
  return { asked, stop };
}
const ref = { notebook: "nb", path: "Projects/Plan.md" };

describe("inserting a template into the open page", () => {
  it("goes in at the cursor as one undo step, with the caret where tp.file.cursor() was", async () => {
    pages["Templates/Note.md"] = "## <% tp.file.title %>\nOn {{date:YYYY-MM-DD}} <% tp.file.cursor() %>due <% tp.date.now(\"YYYY-MM-DD\", 7) %>\n";
    const view = editor("Intro\nTail", 6);
    expect(await insertTemplate(view, ref, "Templates/Note.md")).toBe(true);
    const today = new Date();
    const fmt = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const week = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 7);
    expect(view.state.doc.toString()).toBe(`Intro\n## Plan\nOn ${fmt(today)} due ${fmt(week)}\nTail`);
    expect(view.state.selection.main.head).toBe("Intro\n## Plan\nOn 2026-01-01 ".length);
    undo(view);
    expect(view.state.doc.toString()).toBe("Intro\nTail");
  });

  it("replaces the selection and puts the caret after the text when the template has no cursor", async () => {
    pages["T.md"] = "NEW";
    const view = editor("a SEL b", 2, 5);
    await insertTemplate(view, ref, "T.md");
    expect(view.state.doc.toString()).toBe("a NEW b");
    expect(view.state.selection.main.head).toBe(5);
  });

  it("merges front matter with the page's in the same undo step", async () => {
    pages["T.md"] = "---\nstatus: open\ntags: [b]\n---\nBody {{cursor}}!";
    const view = editor("---\nstatus: done\ntags: [a]\n---\nText");
    await insertTemplate(view, ref, "T.md");
    expect(view.state.doc.toString()).toBe("---\nstatus: done\ntags: [a, b]\n---\nTextBody !");
    expect(view.state.selection.main.head).toBe(view.state.doc.toString().indexOf("!"));
    undo(view);
    expect(view.state.doc.toString()).toBe("---\nstatus: done\ntags: [a]\n---\nText");
  });

  it("asks a template's questions first and puts the replies in", async () => {
    pages["T.md"] = 'Hello <% tp.system.prompt("Name", "Ann") %>, a <% tp.system.suggester(["Big one", "Small one"], ["big", "small"]) %>.';
    const view = editor("");
    const { asked, stop } = answering(["Bo", "small"]);
    expect(await insertTemplate(view, ref, "T.md")).toBe(true);
    stop();
    expect(asked).toEqual(["Name", "pick"]);
    expect(view.state.doc.toString()).toBe("Hello Bo, a small.");
  });

  it("changes nothing when a question is cancelled, and asks no more", async () => {
    pages["T.md"] = 'A <% tp.system.prompt("One") %> B <% tp.system.prompt("Two") %>';
    const view = editor("keep", 2);
    const { asked, stop } = answering(["x", null]);
    expect(await insertTemplate(view, ref, "T.md")).toBe(false);
    stop();
    expect(asked).toEqual(["One", "Two"]);
    expect(view.state.doc.toString()).toBe("keep");
    expect(view.state.selection.main.head).toBe(2);
    undo(view);
    expect(view.state.doc.toString()).toBe("keep");
    expect(toastTexts()).toEqual([]);
  });

  it("says once which calls were left as written, and runs none of them", async () => {
    pages["T.md"] = '<% tp.user.x() %> and <%* tR += 1 %> and <% tp.user.x() %> <% tp.file.title %>';
    const view = editor("");
    await insertTemplate(view, ref, "T.md");
    expect(view.state.doc.toString()).toBe("<% tp.user.x() %> and <%* tR += 1 %> and <% tp.user.x() %> Plan");
    expect(toastTexts()).toHaveLength(1);
    expect(toastTexts()[0]).toContain("2 Templater calls are not supported");
    expect(toastTexts()[0]).toContain("nothing was run");
  });

  it("reads tp.frontmatter and tp.file.folder from the page it goes into, and the vault's date format for {{date}}", async () => {
    vault["templates.json"] = { dateFormat: "DD.MM.YYYY" };
    pages["T.md"] = "<% tp.frontmatter.status %>|<% tp.file.folder() %>|{{date}}";
    const view = editor("---\nstatus: draft\n---\n");
    await insertTemplate(view, ref, "T.md");
    const today = new Date();
    const d = `${String(today.getDate()).padStart(2, "0")}.${String(today.getMonth() + 1).padStart(2, "0")}.${today.getFullYear()}`;
    expect(view.state.doc.toString()).toBe(`---\nstatus: draft\n---\ndraft|Projects|${d}`);
  });

  it("refuses a read-only page and a template that is missing", async () => {
    pages["T.md"] = "x";
    const view = new EditorView({ parent: document.body, state: EditorState.create({ doc: "a", extensions: [EditorState.readOnly.of(true)] }) });
    views.push(view);
    expect(await insertTemplate(view, ref, "T.md")).toBe(false);
    expect(view.state.doc.toString()).toBe("a");
    await expect(insertTemplate(editor("a"), ref, "Nope.md")).rejects.toThrow(/not found/);
  });
});

describe("a new page in a folder with a template", () => {
  it("starts from the template of the deepest folder, with the page's own name", async () => {
    sidecar = { templating: { folders: [{ folder: "Projects", template: "Templates/Project" }, { folder: "Projects/Alpha", template: "Templates/Alpha" }] } };
    pages["Templates/Project.md"] = "# {{title}} <% tp.file.folder(true) %>{{cursor}}";
    pages["Templates/Alpha.md"] = "Alpha {{title}}";
    const start = await folderStart("nb", "Projects/Beta");
    expect(start).not.toBeNull();
    expect(start).not.toBe("cancel");
    expect((start as Exclude<typeof start, "cancel" | null>).make("New idea")).toMatchObject({ text: "# New idea Projects/Beta", cursor: "# New idea Projects/Beta".length });
    const deeper = await folderStart("nb", "Projects/Alpha/Sub");
    expect((deeper as Exclude<typeof deeper, "cancel" | null>).make("X").text).toBe("Alpha X");
  });

  it("is none for a folder without one, and warns when the template page is missing", async () => {
    sidecar = { templating: { folders: [{ folder: "Projects", template: "Templates/Gone" }] } };
    expect(await folderStart("nb", "Elsewhere")).toBeNull();
    expect(toastTexts()).toEqual([]);
    expect(await folderStart("nb", "Projects")).toBeNull();
    expect(toastTexts()).toEqual(["The folder template Templates/Gone was not found, so the page is empty."]);
  });

  it("uses the Templater plugin's folder templates when Hivemind has none, and Hivemind's own when both name a folder", async () => {
    vault["templater.json"] = { folder_templates: [{ folder: "Projects", template: "Templates/Theirs.md" }, { folder: "Notes", template: "Templates/Notes.md" }] };
    pages["Templates/Theirs.md"] = "theirs";
    pages["Templates/Notes.md"] = "notes";
    pages["Templates/Mine.md"] = "mine";
    const text = async (folder: string) => { const s = await folderStart("nb", folder); return s && s !== "cancel" ? s.make("P").text : s; };
    expect(await text("Projects")).toBe("theirs");
    expect(await text("Notes/Sub")).toBe("notes");
    sidecar = { templating: { folders: [{ folder: "projects", template: "Templates/Mine" }] } };
    expect(await text("Projects")).toBe("mine");
    expect(await text("Notes")).toBe("notes");
  });

  it("asks the template's questions before the page is made, and cancel means no page", async () => {
    sidecar = { templating: { folders: [{ folder: "", template: "T" }] } };
    pages["T.md"] = 'Q: <% tp.system.prompt("What?") %> in {{title}}';
    const a = answering(["this"]);
    const start = await folderStart("nb", "Any");
    a.stop();
    expect((start as Exclude<typeof start, "cancel" | null>).make("Page").text).toBe("Q: this in Page");
    const b = answering([null]);
    expect(await folderStart("nb", "Any")).toBe("cancel");
    b.stop();
  });
});

describe("the settings a notebook's templates resolve to", () => {
  it("come from the sidecar, then .obsidian/templates.json and the Templater plugin's data", async () => {
    vault["templates.json"] = { folder: "Tpl", dateFormat: "YYYY/MM/DD", timeFormat: "HH:mm:ss" };
    vault["templater.json"] = { folder_templates: [{ folder: "A", template: "T/A.md" }] };
    sidecar = { templating: { timeFormat: "h A", folders: [{ folder: "B", template: "T/B" }] } };
    expect((await loadNotebookInfo("nb")).templating).toEqual({ dateFormat: "YYYY/MM/DD", timeFormat: "h A", folders: [{ folder: "B", template: "T/B" }, { folder: "A", template: "T/A.md" }] });
    expect(vi.mocked(invoke).mock.calls.filter((c) => c[0] === "obsidian_setting").map((c) => (c[1] as { name: string }).name)).toContain("templater.json");
  });

  it("are empty for a notebook with nothing, and a damaged vault file counts as none", async () => {
    expect((await loadNotebookInfo("nb")).templating).toEqual({ dateFormat: null, timeFormat: null, folders: [] });
    rust.obsidian_setting = () => { throw new Error("not valid JSON"); };
    expect((await loadNotebookInfo("nb")).templating.folders).toEqual([]);
  });
});

describe("the questions", () => {
  let root: Root;
  let host: HTMLDivElement;
  beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
  afterEach(() => { act(() => root.unmount()); });

  it("ask in order, and a null reply stops the rest", async () => {
    const seen: string[] = [];
    const got = await askAll([{ kind: "prompt", question: "a", initial: "", multiline: false }, { kind: "prompt", question: "b", initial: "", multiline: false }, { kind: "prompt", question: "c", initial: "", multiline: false }],
      async (s) => { seen.push(s.kind === "prompt" ? s.question : ""); return s.kind === "prompt" && s.question === "b" ? null : "ok"; });
    expect(got).toBeNull();
    expect(seen).toEqual(["a", "b"]);
    expect(await askAll([])).toEqual([]);
  });

  it("show a text question with its default, and Enter answers it", async () => {
    act(() => root.render(<TemplatePrompts />));
    let reply: Promise<string | null> | undefined;
    await act(async () => { reply = askPrompt({ kind: "prompt", question: "Your name", initial: "Ann", multiline: false }); });
    const input = document.querySelector<HTMLInputElement>("input")!;
    expect(input.value).toBe("Ann");
    expect(document.querySelector("[role=dialog]")?.getAttribute("aria-label")).toBe("Your name");
    await act(async () => { document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(await reply).toBe("Ann");
    expect(document.querySelector("[role=dialog]")).toBeNull();
  });

  it("answer a list question with the value of the picked label", async () => {
    act(() => root.render(<TemplatePrompts />));
    let reply: Promise<string | null> | undefined;
    await act(async () => { reply = askPrompt({ kind: "suggest", labels: ["Big", "Small"], values: ["big", "small"], placeholder: "Size" }); });
    const radios = [...document.querySelectorAll<HTMLInputElement>("input[type=radio]")];
    expect(radios).toHaveLength(2);
    await act(async () => { radios[1].click(); });
    await act(async () => { document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(await reply).toBe("small");
  });

  it("cancel on Escape, and on the Cancel button", async () => {
    act(() => root.render(<TemplatePrompts />));
    let reply: Promise<string | null> | undefined;
    await act(async () => { reply = askPrompt({ kind: "prompt", question: "Q", initial: "x", multiline: false }); });
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(await reply).toBeNull();
    await act(async () => { reply = askPrompt({ kind: "prompt", question: "Q2", initial: "", multiline: true }); });
    expect(document.querySelector("textarea")).not.toBeNull();
    await act(async () => { [...document.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!.click(); });
    expect(await reply).toBeNull();
    expect(useTemplatePrompts.getState().queue).toEqual([]);
  });
});

describe("making pages", () => {
  let created: { path: string; text: string }[];
  beforeEach(() => {
    created = [];
    rust.file_create = ({ path, text }) => {
      if (created.some((c) => c.path === path)) throw new Error("exists");
      created.push({ path: path as string, text: text as string });
      return {};
    };
  });
  const client = () => new QueryClient();

  it("a new page in a folder starts from the folder's template, and a second one gets the next free name", async () => {
    sidecar = { templating: { folders: [{ folder: "Projects", template: "Templates/Project" }] } };
    pages["Templates/Project.md"] = "# {{title}}\nIn <% tp.file.folder() %>";
    expect(await newPage(client(), "nb", "Projects", "Idea")).toBe("Projects/Idea.md");
    expect(await newPage(client(), "nb", "Projects", "Idea")).toBe("Projects/Idea 2.md");
    expect(created).toEqual([{ path: "Projects/Idea.md", text: "# Idea\nIn Projects" }, { path: "Projects/Idea 2.md", text: "# Idea 2\nIn Projects" }]);
  });

  it("a page named in the palette goes into its folder's template too, and a folder with none starts empty", async () => {
    sidecar = { templating: { folders: [{ folder: "Projects", template: "T" }] } };
    pages["T.md"] = "from T";
    await createNamedPage(client(), "Projects/Named");
    await createNamedPage(client(), "Other/Plain");
    expect(created).toEqual([{ path: "Projects/Named.md", text: "from T" }, { path: "Other/Plain.md", text: "" }]);
  });

  it("a cancelled question makes no page", async () => {
    sidecar = { templating: { folders: [{ folder: "", template: "T" }] } };
    pages["T.md"] = '<% tp.system.prompt("Why?") %>';
    const a = answering([null]);
    expect(await newPage(client(), "nb", "Any", "X")).toBeNull();
    a.stop();
    expect(created).toEqual([]);
  });

  it("an explicit template for a new page asks its questions and uses the vault's formats; cancel makes nothing", async () => {
    vault["templates.json"] = { dateFormat: "[D]D" };
    pages["Templates/T.md"] = '{{date}} <% tp.system.prompt("Who?", "me") %> {{title}}';
    const a = answering(["you"]);
    const ref = await newPageFromTemplate(client(), { notebook: "nb", folder: "Notes", template: "Templates/T.md", title: "Hello" });
    a.stop();
    expect(ref).toEqual({ notebook: "nb", path: "Notes/Hello.md" });
    expect(created[0].text).toMatch(/^D\d+ you Hello$/);
    const b = answering([null]);
    expect(await newPageFromTemplate(client(), { notebook: "nb", folder: "Notes", template: "Templates/T.md", title: "Two" })).toBeNull();
    b.stop();
    expect(created).toHaveLength(1);
  });
});

describe("review fixes", () => {
  afterEach(() => { vi.useRealTimers(); });
  const WEEKDAY = '<% tp.date.weekday("YYYY-MM-DD", 0) %>';
  const NOW = '<% tp.date.now("YYYY-MM-DD") %>';

  it("typing right after an insertion is its own undo step (R7)", async () => {
    pages["T.md"] = "TEMPLATE";
    const view = editor("");
    await insertTemplate(view, ref, "T.md");
    view.dispatch({ changes: { from: 8, insert: "x" }, selection: { anchor: 9 }, userEvent: "input.type" });
    undo(view);
    expect(view.state.doc.toString()).toBe("TEMPLATE");
    undo(view);
    expect(view.state.doc.toString()).toBe("");
  });

  it("an insertion into a daily, weekly or monthly note starts from that note's date, any other page from now (R4)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 10, 22, 9, 7));
    sidecar = { periodic: { weekStart: "monday", weekly: { enabled: true }, monthly: { enabled: true } } };
    pages["T.md"] = `${NOW}|<% tp.date.now("HH:mm") %>`;
    const into = async (path: string) => { const v = editor(""); await insertTemplate(v, { notebook: "nb", path }, "T.md"); return v.state.doc.toString(); };
    expect(await into("Daily/2026-03-05.md")).toMatch(/^2026-03-05\|\d\d:\d\d$/);
    expect(await into("Weekly/2026-W10.md")).toBe("2026-03-02|00:00");
    expect(await into("Monthly/2026-03.md")).toBe("2026-03-01|00:00");
    expect(await into("Projects/Plan.md")).toBe("2026-11-22|09:07");
  });

  it("the week start of Stage E reaches insertion, daily pages, folder templates and new pages from a template (R5)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 10, 22, 9, 7));   // a Sunday
    pages["T.md"] = WEEKDAY;
    const insert = async () => { const v = editor(""); await insertTemplate(v, ref, "T.md"); return v.state.doc.toString(); };
    const folder = async () => { sidecar = { ...sidecar, templating: { folders: [{ folder: "", template: "T" }] } }; const s = await folderStart("nb", "A"); return (s as Exclude<typeof s, "cancel" | null>).make("P").text; };
    const day = async () => { const made: string[] = []; rust.file_create = ({ text }) => { made.push(text as string); return {}; }; sidecar = { ...sidecar, daily: { template: "T" } }; await ensureDaily("nb", new Date(2026, 10, 22)); return made[0]; };
    const fromTemplate = async () => { const made: string[] = []; rust.file_create = ({ text }) => { made.push(text as string); return {}; }; await newPageFromTemplate(new QueryClient(), { notebook: "nb", folder: "A", template: "T.md", title: "N" }); return made[0]; };
    sidecar = {};
    expect([await insert(), await folder(), await day(), await fromTemplate()]).toEqual(Array(4).fill("2026-11-22"));
    sidecar = { periodic: { weekStart: "monday" } };
    expect([await insert(), await folder(), await day(), await fromTemplate()]).toEqual(Array(4).fill("2026-11-16"));
    vault["calendar.json"] = { weekStart: "monday" };
    sidecar = {};
    expect(await insert()).toBe("2026-11-16");
  });
});
