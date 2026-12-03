// NS-7B: ticking a task, setting a property from a board or a table and clearing one write one change to one page, against
// the hash the list showed. A page that moved on is refused; an open page keeps its unsaved edits.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Folder notebook `nb-1`: the raw bytes of each page (so Windows line endings can be seen), read as LF text with the format. */
const files = new Map<string, string>();
const drafts = new Map<string, unknown>();
const saves: string[] = [];
const sha = (raw: string) => `sha-${raw}`;
const format = (raw: string) => ({ encoding: "UTF-8", bom: false, eol: raw.includes("\r\n") ? "crlf" : "lf" });

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, a: Record<string, unknown>) => {
    const path = a.path as string;
    switch (cmd) {
      case "file_read": {
        const raw = files.get(path);
        if (raw === undefined) throw new Error(`${path} not found`);
        return { text: raw.replace(/\r\n/g, "\n"), sha256: sha(raw), size: raw.length, mtimeMs: 1, format: format(raw), readOnly: null, binary: false };
      }
      case "file_save": {
        const pre = a.pre as { sha256: string };
        const raw = files.get(path)!;
        if (sha(raw) !== pre.sha256) return { status: "stale", sha256: sha(raw) };
        const eol = (a.format as { eol: string }).eol;
        const next = eol === "crlf" ? (a.text as string).replace(/\n/g, "\r\n") : (a.text as string);
        files.set(path, next);
        saves.push(path);
        return { status: "saved", sha256: sha(next), size: next.length, mtimeMs: 2 };
      }
      case "draft_put": drafts.set(a.key as string, a.value); return null;
      case "draft_get": return drafts.get(a.key as string) ?? null;
      case "draft_delete": drafts.delete(a.key as string); return null;
    }
    throw new Error(`unexpected ${cmd}`);
  }),
}));

const { useWorkspace } = await import("../../workspace/store");
const { useApp } = await import("../../store");
const docs = await import("../../documents/store");
const { setTaskDone, setPageProperty, clearPageProperty, setPageCell, splitList } = await import("./writes");

const ref = (path: string) => ({ notebook: "nb-1", path });
const key = (path: string) => docs.keyOf(ref(path));
const state = (path: string) => docs.useDocuments.getState().docs[key(path)];
const task = (path: string, line: number, text: string, extra: Record<string, unknown> = {}) => ({ notebook: "nb-1", path, line, done: false, text, sha256: sha(files.get(path)!), ...extra });

beforeEach(() => {
  files.clear(); drafts.clear(); saves.length = 0; 
  useWorkspace.setState({ panes: [{ id: "p0", tabs: [], active: null }], focused: "p0", dirty: {}, reveal: null });
  useApp.setState({ route: { page: "notes" }, back: [] });
  docs.useDocuments.setState({ docs: {}, refs: {} });
});
afterEach(() => vi.clearAllMocks());

describe("ticking a task on a page that is not open", () => {
  it("changes that one line and keeps the page's Windows line endings", async () => {
    files.set("A.md", "# A\r\n- [ ] one\r\n- [ ] two 📅 2026-12-01\r\n- [ ] three\r\n");
    expect(await setTaskDone(task("A.md", 3, "two 📅 2026-12-01"), true)).toBe("saved");
    expect(files.get("A.md")).toBe("# A\r\n- [ ] one\r\n- [x] two 📅 2026-12-01\r\n- [ ] three\r\n");
    // And back: the box is cleared again.
    await setTaskDone(task("A.md", 3, "two 📅 2026-12-01", { done: true }), false);
    expect(files.get("A.md")).toBe("# A\r\n- [ ] one\r\n- [ ] two 📅 2026-12-01\r\n- [ ] three\r\n");
  });

  it("ticks a recurring task in one save: the next occurrence above, the done date on the ticked line", async () => {
    files.set("R.md", "# R\r\n- [ ] water 🔁 every month on the last 📅 2026-01-31 ⏳ 2026-01-29\r\n- [ ] after\r\n");
    expect(await setTaskDone(task("R.md", 2, "water 🔁 every month on the last 📅 2026-01-31 ⏳ 2026-01-29"), true, "2026-02-03")).toBe("saved");
    expect(saves).toHaveLength(1);
    expect(files.get("R.md")).toBe("# R\r\n- [ ] water 🔁 every month on the last 📅 2026-02-28 ⏳ 2026-02-26\r\n- [x] water 🔁 every month on the last 📅 2026-01-31 ⏳ 2026-01-29 ✅ 2026-02-03\r\n- [ ] after\r\n");
  });

  it("ticks a started task that the list described by its status", async () => {
    files.set("S.md", "# S\n- [/] working\n");
    expect(await setTaskDone(task("S.md", 2, "working"), true)).toBe("saved");
    expect(files.get("S.md")).toBe("# S\n- [x] working\n");
  });

  it("refuses a page whose hash is not the one the list was read from, and writes nothing", async () => {
    files.set("A.md", "# A\n- [ ] one\n");
    const listed = task("A.md", 2, "one");
    files.set("A.md", "# A\n\n- [ ] one\n");
    await expect(setTaskDone(listed, true)).rejects.toThrow(/changed since it was read, so nothing was written/);
    expect(files.get("A.md")).toBe("# A\n\n- [ ] one\n");
    expect(saves).toEqual([]);
  });

  it("refuses a line that is no longer the task that was listed, even when the page's hash matches", async () => {
    files.set("A.md", "# A\n- [ ] one\n- [ ] two\n");
    for (const listed of [task("A.md", 2, "two"), task("A.md", 2, "one", { done: true }), task("A.md", 9, "one"), task("A.md", 1, "A")]) {
      await expect(setTaskDone(listed, true)).rejects.toThrow(/no longer there/);
    }
    expect(files.get("A.md")).toBe("# A\n- [ ] one\n- [ ] two\n");
    expect(saves).toEqual([]);
  });

  it("is refused by the save too when the file changes between its read and its write", async () => {
    files.set("A.md", "# A\n- [ ] one\n");
    const listed = task("A.md", 2, "one");
    const { invoke } = await import("@tauri-apps/api/core");
    const real = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      const out = await real(cmd, args);
      if (cmd === "file_read") files.set("A.md", "# A\n- [ ] one\nsomeone else\n");
      return out;
    });
    await expect(setTaskDone(listed, true)).rejects.toThrow(/changed since it was read/);
    expect(files.get("A.md")).toBe("# A\n- [ ] one\nsomeone else\n");
    vi.mocked(invoke).mockImplementation(real);
  });
});

describe("ticking a task on a page that is open", () => {
  const PAGE = "# Day\n\n- [ ] a\n- [ ] b\n";

  async function opened(path: string) {
    useWorkspace.getState().openTab({ kind: "file", file: ref(path) });
    await docs.open(ref(path));
  }

  it("keeps the unsaved edits, adds the tick to them and leaves the page unsaved", async () => {
    files.set("Day.md", PAGE);
    await opened("Day.md");
    docs.edit(key("Day.md"), PAGE.replace("# Day", "# Day, my edit"));
    // The edit above does not move the task, so the list's line 4 is still its line.
    expect(await setTaskDone(task("Day.md", 4, "b"), true)).toBe("unsaved");
    expect(state("Day.md")).toMatchObject({ status: "dirty", text: "# Day, my edit\n\n- [ ] a\n- [x] b\n" });
    expect(files.get("Day.md")).toBe(PAGE);
    expect(saves).toEqual([]);
    // Saving writes both.
    await docs.save(key("Day.md"));
    expect(files.get("Day.md")).toBe("# Day, my edit\n\n- [ ] a\n- [x] b\n");
  });

  it("refuses a tick whose line the unsaved edits moved", async () => {
    files.set("Day.md", PAGE);
    await opened("Day.md");
    const mine = `new line\n${PAGE}`;
    docs.edit(key("Day.md"), mine);
    await expect(setTaskDone(task("Day.md", 4, "b"), true)).rejects.toThrow(/no longer there/);
    expect(state("Day.md").text).toBe(mine);
  });

  it("saves a page with no unsaved edits at once", async () => {
    files.set("Day.md", PAGE);
    await opened("Day.md");
    expect(await setTaskDone(task("Day.md", 3, "a"), true)).toBe("saved");
    expect(files.get("Day.md")).toBe("# Day\n\n- [x] a\n- [ ] b\n");
    expect(state("Day.md")).toMatchObject({ status: "clean", text: "# Day\n\n- [x] a\n- [ ] b\n" });
  });

  it("refuses a list that is older than the page the tab last saw", async () => {
    files.set("Day.md", PAGE);
    await opened("Day.md");
    await expect(setTaskDone({ ...task("Day.md", 3, "a"), sha256: "sha-an older page" }, true)).rejects.toThrow(/changed since it was read/);
    expect(state("Day.md").text).toBe(PAGE);
  });

  it("is refused while the page cannot take an edit", async () => {
    files.set("Day.md", PAGE);
    await opened("Day.md");
    docs.useDocuments.setState((st) => ({ docs: { ...st.docs, [key("Day.md")]: { ...st.docs[key("Day.md")], status: "saving" } } }));
    await expect(setTaskDone(task("Day.md", 3, "a"), true)).rejects.toThrow(/is open and is busy/);
  });
});

describe("setting a property from a board or a table", () => {
  const PAGE = "---\nstatus: todo # keep\ntags: [a]\n---\n# B\n";

  it("writes the one value against the hash the board showed, and nothing else changes", async () => {
    files.set("B.md", PAGE);
    expect(await setPageProperty({ notebook: "nb-1", path: "B.md", hash: sha(PAGE) }, "status", "done")).toBe("saved");
    expect(files.get("B.md")).toBe("---\nstatus: done # keep\ntags: [a]\n---\n# B\n");
  });

  it("refuses a card whose page changed after the board was drawn", async () => {
    files.set("B.md", PAGE);
    await expect(setPageProperty({ notebook: "nb-1", path: "B.md", hash: "sha-an older page" }, "status", "done")).rejects.toThrow(/changed since it was read/);
    expect(files.get("B.md")).toBe(PAGE);
    expect(saves).toEqual([]);
  });

  it("clears a property (the column for no value) and refuses a page whose properties are not YAML", async () => {
    files.set("B.md", PAGE);
    await clearPageProperty({ notebook: "nb-1", path: "B.md", hash: sha(PAGE) }, "status");
    expect(files.get("B.md")).toBe("---\ntags: [a]\n---\n# B\n");
    const bad = "---\nstatus: [1\n---\n";
    files.set("C.md", bad);
    await expect(setPageProperty({ notebook: "nb-1", path: "C.md", hash: sha(bad) }, "status", "x")).rejects.toThrow(/not valid YAML/);
    expect(files.get("C.md")).toBe(bad);
  });

  it("goes through an open page's session, keeping its unsaved edits", async () => {
    files.set("B.md", PAGE);
    useWorkspace.getState().openTab({ kind: "file", file: ref("B.md") });
    await docs.open(ref("B.md"));
    docs.edit(key("B.md"), `${PAGE}more text\n`);
    expect(await setPageProperty({ notebook: "nb-1", path: "B.md", hash: sha(PAGE) }, "status", "done")).toBe("unsaved");
    expect(state("B.md").text).toBe("---\nstatus: done # keep\ntags: [a]\n---\n# B\nmore text\n");
    expect(files.get("B.md")).toBe(PAGE);
  });
});

describe("a table cell", () => {
  const page = (front: string) => `---\n${front}\n---\n# C\n`;
  const at = (path: string) => ({ notebook: "nb-1", path, hash: sha(files.get(path)!) });

  it("keeps a list a list when the index holds a one-item list as a scalar, and writes one item as a list", async () => {
    files.set("C.md", page("tags: [a]\nstatus: todo"));
    await setPageCell(at("C.md"), "tags", "a2", "a");
    expect(files.get("C.md")).toBe(page("tags: [a2]\nstatus: todo"));
    await setPageCell(at("C.md"), "tags", "x, y", "a2");
    expect(files.get("C.md")).toBe(page("tags: [x, y]\nstatus: todo"));
  });

  it("reads a cell by the notebook's type for the property: 1e3 is a number in a Number column, 12 stays text in a Text one", async () => {
    files.set("C.md", page("pages: 1\ncode: x\nflag: false"));
    await setPageCell(at("C.md"), "pages", "1e3", "1", "number");
    expect(files.get("C.md")).toBe(page("pages: 1000\ncode: x\nflag: false"));
    await setPageCell(at("C.md"), "code", "12", "x", "text");
    expect(files.get("C.md")).toBe(page('pages: 1000\ncode: "12"\nflag: false'));
    await setPageCell(at("C.md"), "flag", "TRUE", "false", "checkbox");
    expect(files.get("C.md")).toBe(page('pages: 1000\ncode: "12"\nflag: true'));
  });

  it("splits a list at commas outside quotes only, and a scalar with commas stays one text", async () => {
    expect(splitList('"a, b", c, \'d\', don\'t')).toEqual(["a, b", "c", "d", "don't"]);
    files.set("C.md", page('tags: [a, b]\ntitle: x'));
    await setPageCell(at("C.md"), "tags", '"one, two", three', "a, b");
    expect(files.get("C.md")).toBe(page('tags: ["one, two", three]\ntitle: x'));
    await setPageCell(at("C.md"), "title", "Hello, world", "x");
    expect(files.get("C.md")).toBe(page('tags: ["one, two", three]\ntitle: Hello, world'));
  });

  it("refuses to overwrite a newer unsaved value of the same key in an open page, and still merges other keys", async () => {
    files.set("D.md", page("status: todo\nowner: ana"));
    useWorkspace.getState().openTab({ kind: "file", file: ref("D.md") });
    await docs.open(ref("D.md"));
    docs.edit(key("D.md"), page("status: blocked\nowner: ana"));
    await expect(setPageCell(at("D.md"), "status", "done", "todo")).rejects.toThrow(/unsaved edits that changed status/);
    expect(state("D.md").text).toBe(page("status: blocked\nowner: ana"));
    expect(await setPageCell(at("D.md"), "owner", "bo", "ana")).toBe("unsaved");
    expect(state("D.md").text).toBe(page("status: blocked\nowner: bo"));
  });
});
