// @vitest-environment jsdom
// OBS-2 stage A: a `dataview` block drawn as a list or as tasks, refreshed when the index changes, with task checkboxes that write
// the source line; inline fields drawn in Reading.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const calls: { cmd: string; args: Record<string, unknown> }[] = [];
const files = new Map<string, string>();
const sha = (raw: string) => `sha-${raw}`;
type Page = { notebook: string; path: string; title: string; sha256: string; mtimeMs: number; tags: string[]; props: Record<string, string | string[]>; fields: { line: number; item: boolean; key: string; value: string }[]; tasks: { line: number; done: boolean; text: string; due: string | null; owner: string | null; priority: string | null }[] };
let pages: Page[] = [];
const make = (path: string, text: string, extra: Partial<Page> = {}): Page => {
  files.set(path, text);
  return { notebook: "nb-1", path, title: path.replace(/\.md$/, ""), sha256: sha(text), mtimeMs: 1, tags: [], props: {}, fields: [], tasks: [], ...extra };
};

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown>) => {
    calls.push({ cmd, args });
    switch (cmd) {
      case "notebooks_list": return [{ id: "nb-1", path: "C:\\one", title: "Main", added: "" }];
      case "index_dql": return { pages, truncated: false };
      case "file_read": {
        const raw = files.get(args.path as string);
        if (raw === undefined) throw new Error("not found");
        return { text: raw, sha256: sha(raw), size: raw.length, mtimeMs: 1, format: { encoding: "UTF-8", bom: false, eol: "lf" }, readOnly: null, binary: false };
      }
      case "file_save": {
        const raw = files.get(args.path as string)!;
        if (sha(raw) !== (args.pre as { sha256: string }).sha256) return { status: "stale", sha256: sha(raw) };
        files.set(args.path as string, args.text as string);
        return { status: "saved", sha256: sha(args.text as string), size: 1, mtimeMs: 2 };
      }
    }
    return null;
  }),
}));

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { DataviewBlock } = await import("./DataviewBlock");
const { PageView } = await import("./PageView");
const { useConnection } = await import("../../lib/connection");
const { useWorkspace } = await import("../../workspace/store");
const { useApp } = await import("../../store");
const docs = await import("../../documents/store");
const { INDEX_KEY } = await import("../../lib/noteindex");

let root: Root | null = null;
let client: InstanceType<typeof QueryClient>;
const settle = async () => { for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 30)); }); };

async function render(node: React.ReactNode) {
  useConnection.setState({ commands: [], api: 2, capabilities: undefined });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>));
  await settle();
}

beforeEach(() => {
  calls.length = 0;
  files.clear();
  pages = [];
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
  useApp.setState({ route: { page: "notes" }, back: [] });
  docs.useDocuments.setState({ docs: {}, refs: {} });
});
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });

const names = () => [...document.querySelectorAll(".dv-list li")].map((li) => li.textContent);

describe("a LIST block", () => {
  beforeEach(() => {
    pages = [
      make("Books/Dune.md", "author:: Herbert\n", { fields: [{ line: 1, item: false, key: "author", value: "Herbert" }], props: { status: "read" } }),
      make("Books/Emma.md", "author:: Austen\n", { fields: [{ line: 1, item: false, key: "author", value: "Austen" }], props: { status: "reading" } }),
      make("Notes/Idea.md", "# Idea\n"),
    ];
  });

  it("lists the pages that match, with the value of the expression after each link", async () => {
    await render(<DataviewBlock source={'LIST author FROM "Books" WHERE status = "read"'} />);
    expect(names()).toEqual(["Books/Dune: Herbert"]);
    expect(calls.find((c) => c.cmd === "index_dql")!.args).toEqual({ query: { from: { notebooks: [], folder: "Books", tag: null }, tasks: false } });
  });

  it("asks the index for the tag as well as the folder, before it cuts", async () => {
    await render(<DataviewBlock source={'LIST FROM #book and "Books"'} />);
    expect(calls.find((c) => c.cmd === "index_dql")!.args).toEqual({ query: { from: { notebooks: [], folder: "Books", tag: "book" }, tasks: false } });
  });

  it("opens the page a link names", async () => {
    await render(<DataviewBlock source={'LIST FROM "Books" SORT file.name'} />);
    await act(async () => document.querySelector<HTMLButtonElement>(".dv-list .dv-link")!.click());
    const tab = useWorkspace.getState().panes[0].tabs[0];
    expect(tab).toBeDefined();
  });

  it("says when nothing matches", async () => {
    await render(<DataviewBlock source={'LIST WHERE status = "none"'} />);
    expect(document.querySelector(".dataview")!.textContent).toContain("No page matches this query.");
  });

  it("is read again when the index changes: a page that starts to match appears", async () => {
    await render(<DataviewBlock source={'LIST WHERE status = "read"'} />);
    expect(names()).toHaveLength(1);
    pages = pages.map((p) => (p.path === "Books/Emma.md" ? { ...p, props: { status: "read" } } : p));
    await act(async () => { await client.invalidateQueries({ queryKey: [INDEX_KEY] }); });
    await settle();
    expect(names()).toHaveLength(2);
  });

  it("refuses what it does not run, shows the source and asks the index nothing", async () => {
    await render(<DataviewBlock source={"CALENDAR file.day"} />);
    expect(document.querySelector(".dataview")!.textContent).toContain("CALENDAR is not supported");
    expect(document.querySelector(".dataview pre")!.textContent).toContain("CALENDAR file.day");
    expect(calls.some((c) => c.cmd === "index_dql")).toBe(false);
  });

  it("says when the answer was cut at the limit", async () => {
    await render(<DataviewBlock source={"LIST SORT file.name LIMIT 1"} />);
    expect(names()).toHaveLength(1);
    expect(document.querySelector(".dataview")!.textContent).toContain("Showing the first 1.");
  });
});

describe("a TASK block", () => {
  const TEXT = "# Plan\n- [ ] write it [due:: 2026-12-01]\n- [x] done thing\n";
  beforeEach(() => {
    pages = [make("Plan.md", TEXT, {
      fields: [{ line: 2, item: true, key: "due", value: "2026-12-01" }],
      tasks: [{ line: 2, done: false, text: "write it [due:: 2026-12-01]", due: "2026-12-01", owner: null, priority: null }, { line: 3, done: true, text: "done thing", due: null, owner: null, priority: null }],
    })];
  });
  const boxes = () => [...document.querySelectorAll<HTMLInputElement>(".dataview input[type=checkbox]")];

  it("shows the tasks grouped under their page, with their fields apart from the text", async () => {
    await render(<DataviewBlock source={"TASK"} />);
    expect(calls.find((c) => c.cmd === "index_dql")!.args).toEqual({ query: { from: { notebooks: [], folder: null, tag: null }, tasks: true } });
    expect(document.querySelector(".task-group h3")!.textContent).toBe("Plan");
    const items = [...document.querySelectorAll(".task-list li")];
    expect(items.map((li) => li.querySelector(".task-text")!.textContent)).toEqual(["write it", "done thing"]);
    expect(items[0].querySelector(".dv-field")!.textContent).toContain("due");
    expect(items[0].querySelector(".dv-field")!.textContent).toContain("2026-12-01");
    expect(boxes().map((b) => b.checked)).toEqual([false, true]);
  });

  it("filters the tasks by WHERE", async () => {
    await render(<DataviewBlock source={"TASK WHERE !completed"} />);
    expect(boxes()).toHaveLength(1);
  });

  it("ticking a checkbox writes that source line against the hash the answer showed, and nothing else", async () => {
    await render(<DataviewBlock source={"TASK"} />);
    await act(async () => boxes()[0].click());
    await settle();
    expect(files.get("Plan.md")).toBe("# Plan\n- [x] write it [due:: 2026-12-01]\n- [x] done thing\n");
    expect(calls.find((c) => c.cmd === "file_save")!.args).toMatchObject({ path: "Plan.md", pre: { sha256: sha(TEXT) } });
  });

  it("clears a done task the same way", async () => {
    await render(<DataviewBlock source={"TASK"} />);
    await act(async () => boxes()[1].click());
    await settle();
    expect(files.get("Plan.md")).toBe("# Plan\n- [ ] write it [due:: 2026-12-01]\n- [ ] done thing\n");
  });

  it("refuses a tick when the page changed since the answer, and writes nothing", async () => {
    await render(<DataviewBlock source={"TASK"} />);
    files.set("Plan.md", "# Plan\nsomething new\n- [ ] write it [due:: 2026-12-01]\n- [x] done thing\n");
    await act(async () => boxes()[0].click());
    await settle();
    expect(files.get("Plan.md")).toBe("# Plan\nsomething new\n- [ ] write it [due:: 2026-12-01]\n- [x] done thing\n");
    expect(calls.some((c) => c.cmd === "file_save")).toBe(false);
  });

  it("shows a tick after the index reports the change", async () => {
    await render(<DataviewBlock source={"TASK"} />);
    pages = [{ ...pages[0], tasks: [{ ...pages[0].tasks[0], done: true }, pages[0].tasks[1]] }];
    await act(async () => { await client.invalidateQueries({ queryKey: [INDEX_KEY] }); });
    await settle();
    expect(boxes().map((b) => b.checked)).toEqual([true, true]);
  });
});

describe("in a page's Reading view", () => {
  it("draws a dataview fence and leaves other fences alone", async () => {
    pages = [make("A.md", "x")];
    await render(<PageView text={'# Page\n\n```dataview\nLIST\n```\n\n```js\nplain()\n```\n'} tabId="t" onLink={() => {}} />);
    expect(document.querySelectorAll(".dataview")).toHaveLength(1);
    expect(names()).toEqual(["A"]);
    expect(document.querySelector("pre code.language-js")).not.toBeNull();
  });

  it("draws inline fields as a key and a value, in text, lists, tasks and quotes", async () => {
    const text = [
      "author:: Ana Lee", "", "A line with (rating:: 5) and [mood:: fine] in it.", "", "- item [state:: open]", "- [ ] task [due:: 2026-12-01] and key:: not a field", "",
      "> quoted [q:: v]", "", "owner:: [[Bo|Bobby]]", "", "`[code:: no]` and plain a:: b mid-line", "",
    ].join("\n");
    await render(<PageView text={text} tabId="t" onLink={() => {}} />);
    const fields = [...document.querySelectorAll(".dv-field")].map((f) => `${f.querySelector(".dv-key")!.textContent}=${f.querySelector(".dv-val")!.textContent}`);
    expect(fields).toEqual(["author=Ana Lee", "rating=5", "mood=fine", "state=open", "due=2026-12-01", "q=v", "owner=Bobby"]);
    expect(document.body.textContent).toContain("[code:: no]");
    expect(document.body.textContent).toContain("a:: b mid-line");
  });

  it("leaves a Markdown link whose text holds `::` a link", async () => {
    await render(<PageView text={"See [Build:: Past runs](runs.md) now (rating:: 5).\n"} tabId="t" onLink={() => {}} />);
    expect([...document.querySelectorAll(".dv-field")].map((f) => f.textContent)).toEqual(["rating5"]);
    const link = document.querySelector("a");
    expect(link?.textContent).toBe("Build:: Past runs");
    expect(link?.getAttribute("href")).toBe("runs.md");
    expect(document.body.textContent).not.toContain("(runs.md)");
  });

  it("shows a long value whole", async () => {
    const long = "w".repeat(700);
    await render(<PageView text={`note:: ${long}\n\nand [more:: ${long}]\n`} tabId="t" onLink={() => {}} />);
    expect([...document.querySelectorAll(".dv-val")].map((v) => v.textContent!.length)).toEqual([700, 700]);
  });

  it("draws a field of a task line that starts with the key", async () => {
    await render(<PageView text={"- [ ] key:: value\n"} tabId="t" onLink={() => {}} />);
    expect([...document.querySelectorAll(".dv-field")].map((f) => f.textContent)).toEqual(["keyvalue"]);
  });
});

describe("a TASK block with Tasks plugin marks (OBS-2 Stage C)", () => {
  const TEXT = "# Plan\n- [/] write 🛫 2026-12-01 ⏳ 2026-12-02\n- [-] drop ❌ 2026-12-03\n- [ ] water 🔁 every week 📅 2026-12-07 [scheduled:: 2026-12-05]\n- [x] paid ✅ 2026-12-02\n";
  const task = (line: number, done: boolean, status: string, text: string, extra: Record<string, unknown> = {}) => ({ line, done, text, due: null, owner: null, priority: null, status, ...extra });
  beforeEach(() => {
    pages = [make("Plan.md", TEXT, {
      fields: [{ line: 4, item: true, key: "scheduled", value: "2026-12-05" }],
      tasks: [
        task(2, false, "/", "write 🛫 2026-12-01 ⏳ 2026-12-02", { statusType: "IN_PROGRESS", start: "2026-12-01", scheduled: "2026-12-02" }),
        task(3, false, "-", "drop ❌ 2026-12-03", { statusType: "CANCELLED", cancelled: "2026-12-03" }),
        task(4, false, " ", "water 🔁 every week 📅 2026-12-07 [scheduled:: 2026-12-05]", { due: "2026-12-07", statusType: "TODO", recurrence: "every week", scheduled: "2026-12-05" }),
        task(5, true, "x", "paid ✅ 2026-12-02", { statusType: "DONE", doneDate: "2026-12-02" }),
      ],
    })];
  });
  const items = () => [...document.querySelectorAll(".task-list li")];
  const show = async (source: string) => { await act(async () => root?.unmount()); document.body.innerHTML = ""; await render(<DataviewBlock source={source} />); };
  const chips = (li: Element) => [...li.querySelectorAll(".chip")].map((c) => c.textContent);

  it("shows the status and the dates as chips, and a field the line spells in Dataview form only once", async () => {
    await render(<DataviewBlock source={"TASK"} />);
    expect(items().map((li) => li.querySelector(".task-text")!.textContent)).toEqual(["write", "drop", "water", "paid"]);
    expect(chips(items()[0])).toEqual(["in progress", "starts 2026-12-01", "scheduled 2026-12-02"]);
    expect(chips(items()[1])).toEqual(["cancelled", "cancelled 2026-12-03"]);
    expect(chips(items()[2])).toEqual(["2026-12-07", "every week"]);
    expect(items()[2].querySelector(".dv-field")!.textContent).toContain("2026-12-05");
    expect(chips(items()[3])).toEqual(["done 2026-12-02"]);
  });

  it("reads the status and the dates as task fields in WHERE", async () => {
    await show('TASK WHERE status = "/"'); expect(items().map((li) => li.querySelector(".task-text")!.textContent)).toEqual(["write"]);
    await show('TASK WHERE status = "-" OR scheduled = date(2026-12-05)'); expect(items().map((li) => li.querySelector(".task-text")!.textContent)).toEqual(["drop", "water"]);
    await show("TASK WHERE start && start < date(2026-12-02)"); expect(items().map((li) => li.querySelector(".task-text")!.textContent)).toEqual(["write"]);
    await show("TASK WHERE repeat"); expect(items().map((li) => li.querySelector(".task-text")!.textContent)).toEqual(["water"]);
    await show("TASK WHERE checked AND !completed"); expect(items().map((li) => li.querySelector(".task-text")!.textContent)).toEqual(["write", "drop"]);
  });

  it("ticking a recurring task writes the next occurrence and the done date in one save", async () => {
    await render(<DataviewBlock source={"TASK WHERE repeat"} />);
    await act(async () => document.querySelector<HTMLInputElement>(".dataview input[type=checkbox]")!.click());
    await settle();
    const today = new Date();
    const stamp = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    expect(calls.filter((c) => c.cmd === "file_save")).toHaveLength(1);
    expect(files.get("Plan.md")).toBe(`# Plan\n- [/] write 🛫 2026-12-01 ⏳ 2026-12-02\n- [-] drop ❌ 2026-12-03\n- [ ] water 🔁 every week 📅 2026-12-14 [scheduled:: 2026-12-12]\n- [x] water 🔁 every week 📅 2026-12-07 [scheduled:: 2026-12-05] ✅ ${stamp}\n- [x] paid ✅ 2026-12-02\n`);
  });
});

describe("the due date in a TASK block", () => {
  const TEXT = "# Plan\n- [ ] emoji 📅 2026-12-01\n- [ ] field [due:: 2026-12-01]\n";
  beforeEach(() => {
    pages = [make("Plan.md", TEXT, {
      fields: [{ line: 3, item: true, key: "due", value: "2026-12-01" }],
      tasks: [
        { line: 2, done: false, text: "emoji 📅 2026-12-01", due: "2026-12-01", owner: null, priority: null },
        { line: 3, done: false, text: "field [due:: 2026-12-01]", due: "2026-12-01", owner: null, priority: null },
      ],
    })];
  });

  it("shows it once for the emoji form and once, as the field, for the Dataview form", async () => {
    await render(<DataviewBlock source={"TASK"} />);
    const li = [...document.querySelectorAll(".task-list li")];
    expect([...li[0].querySelectorAll(".chip")].map((c) => c.textContent)).toEqual(["2026-12-01"]);
    expect(li[0].querySelectorAll(".dv-field")).toHaveLength(0);
    expect(li[1].querySelectorAll(".chip")).toHaveLength(0);
    expect(li[1].querySelector(".dv-field")!.textContent).toContain("2026-12-01");
  });
});
