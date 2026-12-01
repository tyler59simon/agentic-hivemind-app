// DOCF-1 (ALM backlog DOCF1A-C1): Living Memory's folder registry kept at least as strict as each notebook's own settings, now
// that Living Memory no longer reads `.hivemind/notebook.json`. The flag rule, the capability gate, the domain rule, the
// background scheduling and the points that ask for a reconcile.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { QueryClient } from "@tanstack/react-query";
import { docFolderSet, docProposals, setTransport, type Capabilities, type Invoke } from "../../lib/lm";
import { useConnection } from "../../lib/connection";
import type { Notebook, NotebookMeta } from "../../lib/notebooks";
import { onFilesChanged } from "../../documents/sync";
import { announceAdded } from "./reach";
import { reconcileCall, reconcileNotebooks, RECONCILE_DELAY_MS, resetReconcile, scheduleReconcile } from "./reconcile";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
const refresh = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../../documents/store", async (orig) => ({ ...(await orig<object>()), refresh }));

const nb = (id: string, over: Partial<Notebook> = {}): Notebook => ({ id, path: `C:\\Users\\me\\${id}`, title: id, added: "", ...over });
const docs = (folder_policy: number, version = 2): Capabilities => ({ docs: { version, max_page_bytes: 1, folder_policy, folder_proposals: 1 } });
const connect = (caps: Capabilities) => useConnection.setState({ commands: ["doc"], api: 4, capabilities: caps });

/** Hivemind's notebooks and their sidecars, as the Tauri commands return them. */
function notebooks(list: Notebook[], metas: Record<string, NotebookMeta> = {}) {
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    if (cmd === "notebooks_list") return list;
    if (cmd === "notebook_meta_get") return metas[(args as { id: string }).id] ?? {};
    return null;
  });
}
/** Living Memory's replies; `fail` names folders it finds no domain for. */
function memory(fail: string[] = []) {
  const seen: string[][] = [];
  setTransport(async (_cmd, a) => {
    const argv = a.argv as string[];
    seen.push(argv);
    if (argv[0] === "doc" && fail.includes(argv[argv.length - 1])) {
      return { exit_code: 1, result: null, error: { code: "invalid", message: "unbound_project: no memory domain is bound to this folder" } };
    }
    return { exit_code: 0, result: argv[0] === "domains" ? { domains: [] } : { folder: { domain: "demo", visibility: "searchable", private: false } }, error: null };
  });
  return seen;
}
const folderSets = (seen: string[][]) => seen.filter((argv) => argv[0] === "doc" && argv[1] === "folder" && argv[2] === "set");

beforeEach(() => resetReconcile());
afterEach(() => {
  setTransport(invoke as Invoke);
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
  useConnection.setState({ commands: [], api: 0, capabilities: undefined });
  vi.useRealTimers();
  resetReconcile();
});

describe("the flags a notebook asks of the registry", () => {
  const book = { title: "Wiki", domain: undefined };

  it("pass --private only for a private notebook and --visibility hidden only for a hidden one", () => {
    expect(reconcileCall(book, { private: true }).change).toEqual({ private: true, title: "Wiki" });
    expect(reconcileCall(book, { visibility: "hidden" }).change).toEqual({ visibility: "hidden", title: "Wiki" });
    expect(reconcileCall(book, { visibility: "hidden", private: true }).change).toEqual({ visibility: "hidden", private: true, title: "Wiki" });
  });

  it("never loosen: a searchable, injectable, public or unset notebook names no visibility or private flag", () => {
    for (const meta of [{}, { visibility: "searchable" }, { visibility: "injectable" }, { private: false }, { visibility: "injectable", private: false }]) {
      const { change } = reconcileCall(book, meta);
      expect(change).toEqual({ title: "Wiki" });
    }
  });

  it("count a visibility Living Memory does not know as hidden, as it did when it read the sidecar", () => {
    expect(reconcileCall(book, { visibility: "public" }).change.visibility).toBe("hidden");
  });

  it("name the notebook's domain when Hivemind recorded one, else leave it to Living Memory", () => {
    expect(reconcileCall({ title: "Wiki", domain: "sandbox" }, {}).domain).toBe("sandbox");
    expect(reconcileCall({ title: "Wiki" }, {}).domain).toBeNull();
  });

  it("send the title only when there is one Living Memory accepts", () => {
    expect(reconcileCall({ title: "  " }, {}).change).toEqual({});
    expect(reconcileCall({ title: "x".repeat(201) }, {}).change).toEqual({});
  });
});

describe("doc folder set", () => {
  it("lets Living Memory find the domain from the folder when none is given, and sends --title only to folder_policy 3", async () => {
    const seen = memory();
    connect(docs(2, 1));
    await docFolderSet("C:/Wiki", null, { private: true, title: "Team" });
    connect(docs(3));
    await docFolderSet("C:/Wiki", "demo", { visibility: "hidden", title: "-Team" });
    expect(seen).toEqual([
      ["doc", "folder", "set", "--cwd=C:/Wiki", "--private", "--", "C:/Wiki"],
      ["doc", "folder", "set", "--domain", "demo", "--visibility", "hidden", "--title=-Team", "--", "C:/Wiki"],
    ]);
  });
});

describe("proposals of one folder", () => {
  it("use --folder-id with docs.version 2 and --notebook before it", async () => {
    const seen = memory();
    connect(docs(2, 1));
    await docProposals("demo", "nb-0123456789");
    connect(docs(3, 2));
    await docProposals("demo", "df-0123456789");
    expect(seen.map((argv) => argv.find((a) => a.startsWith("--notebook") || a.startsWith("--folder-id")))).toEqual(["--notebook=nb-0123456789", "--folder-id=df-0123456789"]);
  });
});

describe("reconciling the notebooks", () => {
  it("does nothing below docs.folder_policy 3, where Living Memory still reads the sidecar", async () => {
    const seen = memory();
    notebooks([nb("nb-1")], { "nb-1": { private: true } });
    connect(docs(2, 1));
    await reconcileNotebooks();
    expect(seen).toEqual([]);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("calls doc folder set for every notebook, as strict as its sidecar", async () => {
    const seen = memory();
    notebooks([nb("nb-1", { domain: "sandbox" }), nb("nb-2"), nb("nb-3")], { "nb-1": { private: true }, "nb-2": { visibility: "hidden" }, "nb-3": { visibility: "injectable" } });
    connect(docs(3));
    await reconcileNotebooks();
    expect(folderSets(seen)).toEqual([
      ["doc", "folder", "set", "--domain", "sandbox", "--private", "--title=nb-1", "--", "C:\\Users\\me\\nb-1"],
      ["doc", "folder", "set", "--cwd=C:\\Users\\me\\nb-2", "--visibility", "hidden", "--title=nb-2", "--", "C:\\Users\\me\\nb-2"],
      ["doc", "folder", "set", "--cwd=C:\\Users\\me\\nb-3", "--title=nb-3", "--", "C:\\Users\\me\\nb-3"],
    ]);
  });

  it("skips a notebook in no bound folder quietly and goes on; any other failure is logged and does not stop the rest", async () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const seen = memory(["C:\\Users\\me\\nb-1"]);
    notebooks([nb("nb-1"), nb("nb-2"), nb("nb-3")], { "nb-1": { private: true } });
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      if (cmd === "notebooks_list") return [nb("nb-1"), nb("nb-2"), nb("nb-3")];
      if (cmd === "notebook_meta_get" && (args as { id: string }).id === "nb-2") throw new Error("unreadable");
      return {};
    });
    connect(docs(3));
    await reconcileNotebooks();
    expect(folderSets(seen).map((argv) => argv[argv.length - 1])).toEqual(["C:\\Users\\me\\nb-1", "C:\\Users\\me\\nb-3"]);
    expect(debug).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === "log_client")).toBe(false);
    debug.mockRestore();
    warn.mockRestore();
  });

  it("only the notebooks asked for", async () => {
    const seen = memory();
    notebooks([nb("nb-1"), nb("nb-2")]);
    connect(docs(3));
    await reconcileNotebooks(["nb-2"]);
    expect(folderSets(seen).map((argv) => argv[argv.length - 1])).toEqual(["C:\\Users\\me\\nb-2"]);
  });
});

describe("scheduling", () => {
  it("coalesces requests into one background run after a short delay", async () => {
    vi.useFakeTimers();
    const seen = memory();
    notebooks([nb("nb-1"), nb("nb-2"), nb("nb-3")]);
    connect(docs(3));
    scheduleReconcile(["nb-1"]);
    scheduleReconcile(["nb-2"]);
    scheduleReconcile(["nb-1"]);
    expect(seen).toEqual([]);
    await vi.advanceTimersByTimeAsync(RECONCILE_DELAY_MS);
    expect(folderSets(seen).map((argv) => argv[argv.length - 1])).toEqual(["C:\\Users\\me\\nb-1", "C:\\Users\\me\\nb-2"]);
    expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "notebooks_list")).toHaveLength(1);
  });

  it("a request for all of them covers the ones asked for one by one", async () => {
    vi.useFakeTimers();
    const seen = memory();
    notebooks([nb("nb-1"), nb("nb-2")]);
    connect(docs(3));
    scheduleReconcile(["nb-1"]);
    scheduleReconcile();
    await vi.advanceTimersByTimeAsync(RECONCILE_DELAY_MS);
    expect(folderSets(seen)).toHaveLength(2);
  });
});

describe("what asks for a reconcile", () => {
  it("a notebook's sidecar changing on disk", async () => {
    vi.useFakeTimers();
    const seen = memory();
    notebooks([nb("nb-1"), nb("nb-2")], { "nb-1": { private: true } });
    connect(docs(3));
    onFilesChanged(new QueryClient(), { notebook: "nb-1", paths: [".hivemind/notebook.json"] });
    await vi.advanceTimersByTimeAsync(RECONCILE_DELAY_MS);
    expect(folderSets(seen)).toEqual([["doc", "folder", "set", "--cwd=C:\\Users\\me\\nb-1", "--private", "--title=nb-1", "--", "C:\\Users\\me\\nb-1"]]);
  });

  it("not another file of the notebook", async () => {
    vi.useFakeTimers();
    const seen = memory();
    notebooks([nb("nb-1")]);
    connect(docs(3));
    onFilesChanged(new QueryClient(), { notebook: "nb-1", paths: ["A.md"] });
    await vi.advanceTimersByTimeAsync(RECONCILE_DELAY_MS);
    expect(folderSets(seen)).toEqual([]);
  });

  it("a notebook being added, after Living Memory registered it", async () => {
    vi.useFakeTimers();
    const seen = memory();
    const added = nb("nb-9", { path: "C:\\Users\\me\\sandbox\\private" });
    notebooks([added], { "nb-9": { private: true } });
    connect(docs(3));
    await announceAdded(new QueryClient(), added);
    await vi.advanceTimersByTimeAsync(RECONCILE_DELAY_MS);
    // Registering names no private flag (P1); the reconcile that follows adds the notebook's own.
    const sets = folderSets(seen);
    expect(sets[sets.length - 1]).toContain("--private");
    expect(sets.slice(0, -1).flat()).not.toContain("--private");
  });
});
