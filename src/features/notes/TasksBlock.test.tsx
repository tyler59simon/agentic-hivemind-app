// @vitest-environment jsdom
// OBS-2 Stage D: a `tasks` block drawn in Reading (through PageView) and on its own: the conditions it asks the index for, the filters it
// checks again, sorting and grouping, `hide`, `explain`, a plain error naming the bad line, the cut notes, refresh when the index
// changes, and ticking (a plain task and a recurring one) through the same write as the Tasks view.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const calls: { cmd: string; args: Record<string, unknown> }[] = [];
const files = new Map<string, string>();
const sha = (raw: string) => `sha-${raw}`;
type Row = Record<string, unknown>;
let rows: Row[] = [];
let fail: string | null = null;

const row = (path: string, line: number, text: string, over: Row = {}): Row => ({
  notebook: "nb-1", path, title: path.replace(/\.md$/, ""), line, done: false, text, due: null, owner: null, priority: null, sha256: sha(files.get(path) ?? ""),
  status: " ", statusType: "TODO", scheduled: null, start: null, created: null, doneDate: null, cancelled: null, recurrence: null, heading: null, ...over,
});

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown>) => {
    calls.push({ cmd, args });
    switch (cmd) {
      case "notebooks_list": return [{ id: "nb-1", path: "C:\\one", title: "Main", added: "" }];
      case "index_tasks": if (fail) throw new Error(fail); return rows;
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
const { TasksBlock, useToday } = await import("./TasksBlock");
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
  rows = [];
  fail = null;
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
  useApp.setState({ route: { page: "notes" }, back: [] });
  docs.useDocuments.setState({ docs: {}, refs: {} });
});
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });

const texts = () => [...document.querySelectorAll(".tasks-block .task-text")].map((e) => e.textContent);
const boxes = () => [...document.querySelectorAll<HTMLInputElement>(".tasks-block input[type=checkbox]")];
const asked = () => calls.filter((c) => c.cmd === "index_tasks").map((c) => c.args.filters as { conds: unknown[]; limit: number });

describe("a tasks block", () => {
  const PLAN = "# Plan\n- [ ] write it 📅 2000-01-01\n- [ ] later 📅 2099-01-01\n- [x] done thing ✅ 2000-01-02\n";
  beforeEach(() => {
    files.set("Plan.md", PLAN);
    rows = [
      row("Plan.md", 2, "write it 📅 2000-01-01", { due: "2000-01-01", heading: "Plan" }),
      row("Plan.md", 3, "later 📅 2099-01-01", { due: "2099-01-01", heading: "Plan" }),
      row("Plan.md", 4, "done thing ✅ 2000-01-02", { done: true, status: "x", statusType: "DONE", doneDate: "2000-01-02", heading: "Plan" }),
    ];
  });

  it("asks the index for the filters it can check and draws the tasks that pass every filter", async () => {
    await render(<TasksBlock source={"not done\ndue before today"} />);
    expect(asked()[0].limit).toBe(5000);
    expect(asked()[0].conds).toEqual([
      { field: "statusType", op: "isNot", value: "DONE" }, { field: "statusType", op: "isNot", value: "CANCELLED" },
      { field: "due", op: "before", value: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) },
    ]);
    // The mock index returns every row; the webview checks each filter again.
    expect(texts()).toEqual(["write it"]);
    expect(document.querySelector(".tasks-block")!.textContent).toContain("1 task");
  });

  it("draws the due date, the page and an Edit button, and the tick state of a done task", async () => {
    await render(<TasksBlock source={"path includes Plan"} />);
    expect(texts()).toEqual(["write it", "later", "done thing"]);
    const li = document.querySelectorAll(".task-list li");
    expect([...li[0].querySelectorAll(".chip")].map((c) => c.textContent)).toEqual(["2000-01-01"]);
    expect(li[0].querySelector(".task-page")!.textContent).toBe("Plan > Plan");
    expect(li[0].querySelector("button.link.small")!.textContent).toBe("Edit");
    expect(boxes().map((b) => b.checked)).toEqual([false, false, true]);
    expect([...li[2].querySelectorAll(".chip")].map((c) => c.textContent)).toEqual(["done 2000-01-02"]);
  });

  it("hides what hide names, and short mode shows the file name alone", async () => {
    await render(<TasksBlock source={"hide edit button\nhide due date\nhide backlink\nhide task count\nhide done date"} />);
    const li = document.querySelectorAll(".task-list li");
    expect(li[0].querySelector(".chip")).toBeNull();
    expect(li[0].querySelector(".task-page")).toBeNull();
    expect(li[0].querySelector("button.link.small")).toBeNull();
    expect(li[2].querySelector(".chip")).toBeNull();
    expect(document.querySelector(".tasks-block")!.textContent).not.toContain("3 tasks");
    await act(async () => root?.unmount());
    document.body.innerHTML = "";
    await render(<TasksBlock source={"short mode\nhide edit button\nshow edit button"} />);
    expect(document.querySelector(".task-page")!.textContent).toBe("Plan");
    expect(document.querySelector("button.link.small")).not.toBeNull();
  });

  it("sorts, groups and limits", async () => {
    await render(<TasksBlock source={"sort by due reverse\ngroup by due\nlimit 2"} />);
    expect([...document.querySelectorAll(".task-group h3")].map((h) => h.textContent)).toEqual(["2099-01-01 Thursday", "No due date"]);
    await act(async () => root?.unmount());
    document.body.innerHTML = "";
    await render(<TasksBlock source={"sort by due reverse\nlimit 2"} />);
    expect(texts()).toEqual(["done thing", "later"]);
    expect(document.querySelector(".tasks-block")!.textContent).toContain("Showing 2 of 3 tasks.");
  });

  it("nests groups with a smaller heading", async () => {
    await render(<TasksBlock source={"group by folder\ngroup by status.type"} />);
    expect(document.querySelector(".task-group > h3")!.textContent).toBe("/");
    expect([...document.querySelectorAll(".task-group .task-group > h4")].map((h) => h.textContent)).toEqual(["TODO", "DONE"]);
  });

  it("prints what explain read", async () => {
    await render(<TasksBlock source={"explain\nnot done\ndue before 2026-12-10\nsort by due"} />);
    expect(document.querySelector(".tasks-explain")!.textContent).toBe("not done\ndue before 2026-12-10\nsort by due");
  });

  it("says when nothing matches", async () => {
    await render(<TasksBlock source={"done\nnot done"} />);
    expect(document.querySelector(".tasks-block")!.textContent).toContain("No task matches this query.");
  });

  it("names the bad line in a plain error and asks the index nothing", async () => {
    await render(<TasksBlock source={"not done\nsparkle all the tasks\nlimit 2"} />);
    expect(document.querySelector(".tasks-block .error")!.textContent).toBe('This tasks query cannot run: line 2, "sparkle all the tasks": this is not an instruction the Tasks query reads here.');
    expect(asked()).toHaveLength(0);
    expect(document.querySelector(".tasks-block input")).toBeNull();
  });

  it("shows an index error", async () => {
    fail = "the index is busy";
    await render(<TasksBlock source={"not done"} />);
    expect(document.querySelector(".tasks-block .error")!.textContent).toContain("the index is busy");
  });

  it("says when the index gave as many tasks as one block reads", async () => {
    rows = Array.from({ length: 5000 }, (_, i) => row("Big.md", i + 1, `task ${i}`));
    await render(<TasksBlock source={"not done\nlimit 3"} />);
    expect(document.querySelector(".tasks-block")!.textContent).toContain("The index holds more tasks than a block reads (5000), so this answer may be short.");
    expect(texts()).toHaveLength(3);
  });

  it("is read again when the index changes: a task that starts to match appears", async () => {
    await render(<TasksBlock source={"not done"} />);
    expect(texts()).toEqual(["write it", "later"]);
    rows = [...rows, row("Plan.md", 5, "new one", { due: "2000-01-03" })];
    await act(async () => { await client.invalidateQueries({ queryKey: [INDEX_KEY] }); });
    await settle();
    expect(texts()).toEqual(["write it", "new one", "later"]);
  });

  it("ticking a box writes that source line against the hash the answer showed, and nothing else", async () => {
    await render(<TasksBlock source={"not done"} />);
    await act(async () => boxes()[0].click());
    await settle();
    expect(files.get("Plan.md")).toBe("# Plan\n- [x] write it 📅 2000-01-01\n- [ ] later 📅 2099-01-01\n- [x] done thing ✅ 2000-01-02\n");
    expect(calls.filter((c) => c.cmd === "file_save")).toHaveLength(1);
    expect(calls.find((c) => c.cmd === "file_save")!.args).toMatchObject({ path: "Plan.md", pre: { sha256: sha(PLAN) } });
  });

  it("clears a done task the same way", async () => {
    await render(<TasksBlock source={"done"} />);
    await act(async () => boxes()[0].click());
    await settle();
    expect(files.get("Plan.md")).toBe("# Plan\n- [ ] write it 📅 2000-01-01\n- [ ] later 📅 2099-01-01\n- [ ] done thing\n");
  });

  it("refuses a tick when the page changed since the answer", async () => {
    await render(<TasksBlock source={"not done"} />);
    files.set("Plan.md", `# Plan\nnew line\n${PLAN.slice(7)}`);
    await act(async () => boxes()[0].click());
    await settle();
    expect(calls.some((c) => c.cmd === "file_save")).toBe(false);
    expect(files.get("Plan.md")).toBe(`# Plan\nnew line\n${PLAN.slice(7)}`);
  });

  it("shows a tick after the index reports the change", async () => {
    await render(<TasksBlock source={"path includes Plan"} />);
    rows = rows.map((r) => (r.line === 2 ? { ...r, done: true, status: "x", statusType: "DONE" } : r));
    await act(async () => { await client.invalidateQueries({ queryKey: [INDEX_KEY] }); });
    await settle();
    expect(boxes().map((b) => b.checked)).toEqual([false, true, true]);
  });
});

describe("the description of a task", () => {
  it("leaves the Dataview form of the marks out, as the chips show them", async () => {
    const text = "Pay rent [repeat:: every month on the 1st] [due:: 2026-12-01] (scheduled:: 2026-11-30)";
    files.set("Plan.md", `- [ ] ${text}\n`);
    rows = [row("Plan.md", 1, text, { due: "2026-12-01", scheduled: "2026-11-30", recurrence: "every month on the 1st" })];
    await render(<TasksBlock source={"not done"} />);
    expect(texts()).toEqual(["Pay rent"]);
    expect([...document.querySelectorAll(".task-list li .chip")].map((c) => c.textContent)).toEqual(["2026-12-01", "every month on the 1st", "scheduled 2026-11-30"]);
  });
});

describe("today in a block", () => {
  afterEach(() => { vi.useRealTimers(); });
  function Show() { return <span id="today">{useToday()}</span>; }
  const shown = () => document.getElementById("today")!.textContent;

  it("moves on at local midnight, and again the next midnight", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date(2026, 11, 2, 23, 59, 50));
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(<Show />));
    expect(shown()).toBe("2026-12-02");
    await act(async () => { vi.advanceTimersByTime(5_000); });
    expect(shown()).toBe("2026-12-02");
    await act(async () => { vi.advanceTimersByTime(6_000); });
    expect(shown()).toBe("2026-12-03");
    await act(async () => { vi.advanceTimersByTime(24 * 3600 * 1000); });
    expect(shown()).toBe("2026-12-04");
  });

  it("is read again when the window is focused or shown after a sleep", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 2, 12, 0, 0));
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(<Show />));
    expect(shown()).toBe("2026-12-02");
    vi.setSystemTime(new Date(2026, 11, 5, 8, 0, 0));
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(shown()).toBe("2026-12-05");
    vi.setSystemTime(new Date(2026, 11, 6, 8, 0, 0));
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(shown()).toBe("2026-12-06");
  });

  it("makes a due today block ask the index for the new day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 2, 12, 0, 0));
    files.set("Plan.md", "- [ ] a\n");
    rows = [row("Plan.md", 1, "a")];
    await render(<TasksBlock source={"due today"} />);
    vi.setSystemTime(new Date(2026, 11, 3, 8, 0, 0));
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await settle();
    expect(asked().map((f) => f.conds)).toEqual([[{ field: "due", op: "on", value: "2026-12-02" }], [{ field: "due", op: "on", value: "2026-12-03" }]]);
  });
});

describe("a recurring task in a tasks block", () => {
  const TEXT = "# Plan\n- [ ] water 🔁 every week 📅 2026-12-07 ⏳ 2026-12-05\n";
  beforeEach(() => {
    files.set("Plan.md", TEXT);
    rows = [row("Plan.md", 2, "water 🔁 every week 📅 2026-12-07 ⏳ 2026-12-05", { due: "2026-12-07", scheduled: "2026-12-05", recurrence: "every week" })];
  });

  it("shows the recurrence and the scheduled date as chips", async () => {
    await render(<TasksBlock source={"is recurring"} />);
    expect([...document.querySelectorAll(".task-list li .chip")].map((c) => c.textContent)).toEqual(["2026-12-07", "every week", "scheduled 2026-12-05"]);
    expect(asked()[0].conds).toEqual([{ field: "recurrence", op: "has" }]);
  });

  it("hides the recurrence rule when asked", async () => {
    await render(<TasksBlock source={"is recurring\nhide recurrence rule\nhide scheduled date"} />);
    expect([...document.querySelectorAll(".task-list li .chip")].map((c) => c.textContent)).toEqual(["2026-12-07"]);
  });

  it("ticking writes the next occurrence and the done date in one save", async () => {
    await render(<TasksBlock source={"is recurring"} />);
    await act(async () => boxes()[0].click());
    await settle();
    const d = new Date();
    const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    expect(calls.filter((c) => c.cmd === "file_save")).toHaveLength(1);
    expect(files.get("Plan.md")).toBe(`# Plan\n- [ ] water 🔁 every week 📅 2026-12-14 ⏳ 2026-12-12\n- [x] water 🔁 every week 📅 2026-12-07 ⏳ 2026-12-05 ✅ ${stamp}\n`);
  });
});

describe("in a page's Reading view", () => {
  it("draws a tasks fence, leaves other fences alone, and keeps a bad query as an error", async () => {
    files.set("Plan.md", "- [ ] one\n");
    rows = [row("Plan.md", 1, "one")];
    await render(<PageView text={"# Page\n\n```tasks\nnot done\n```\n\n```js\nplain()\n```\n\n```tasks\nwhat\n```\n"} tabId="t" onLink={() => {}} />);
    const blocks = document.querySelectorAll(".tasks-block");
    expect(blocks).toHaveLength(2);
    expect(blocks[0].textContent).toContain("one");
    expect(blocks[1].querySelector(".error")!.textContent).toContain('line 1, "what"');
    expect(document.querySelector("pre code.language-js")).not.toBeNull();
  });

  it("ticks from the block inside a page", async () => {
    files.set("Plan.md", "- [ ] one\n");
    rows = [row("Plan.md", 1, "one")];
    await render(<PageView text={"```tasks\nnot done\n```\n"} tabId="t" onLink={() => {}} />);
    await act(async () => boxes()[0].click());
    await settle();
    expect(files.get("Plan.md")).toBe("- [x] one\n");
  });
});
