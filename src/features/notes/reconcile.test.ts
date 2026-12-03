// DOCF-1 (ALM backlog DOCF1A-C1): Living Memory's folder registry kept at least as strict as each notebook's own settings, now
// that Living Memory no longer reads `.hivemind/notebook.json`. The flag rule (tighten only, never register an unrestricted
// notebook), the capability gate, the domain rule, the record of what Living Memory holds, the folder lock shared with the
// user's reach changes, the bridge generation, the background scheduling and the points that ask for a reconcile.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { QueryClient } from "@tanstack/react-query";
import { docFolderSet, docProposals, setBridgeGeneration, setTransport, type Capabilities, type Invoke } from "../../lib/lm";
import { useConnection } from "../../lib/connection";
import type { Notebook, SidecarReach } from "../../lib/notebooks";
import { onFilesChanged } from "../../documents/sync";
import { announceAdded, registerFolder, setFolderReach } from "./reach";
import { sidecarRestriction } from "./reachRules";
import { reconcileCall, reconcileNotebooks, RECONCILE_DELAY_MS, resetReconcile, scheduleReconcile } from "./reconcile";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
const refresh = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../../documents/store", async (orig) => ({ ...(await orig<object>()), refresh }));

type Sidecar = Partial<SidecarReach>;
const nb = (id: string, over: Partial<Notebook> = {}): Notebook => ({ id, path: `C:\\Users\\me\\${id}`, title: id, added: "", ...over });
const docs = (folder_policy: number, version = 2): Capabilities => ({ docs: { version, max_page_bytes: 1, folder_policy, folder_proposals: 1 } });
const connect = (caps: Capabilities) => useConnection.setState({ commands: ["doc"], api: 4, capabilities: caps });

/** Hivemind's notebooks and their sidecars as the Tauri commands return them; every invoke is kept in `calls`. */
function notebooks(list: Notebook[], sidecars: Record<string, Sidecar> = {}) {
  const calls: [string, Record<string, unknown>][] = [];
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    calls.push([cmd, (args ?? {}) as Record<string, unknown>]);
    if (cmd === "notebooks_list") return list;
    if (cmd === "notebook_sidecar_reach") return { visibility: null, private: null, unreadable: false, ...sidecars[(args as { id: string }).id] };
    return null;
  });
  return calls;
}
/** Living Memory's replies; `fail` names folders it finds no domain for. Every request is kept, with its bridge generation. */
function memory(fail: string[] = [], held: { visibility?: string; private?: boolean } = {}) {
  const seen: string[][] = [];
  const generations: unknown[] = [];
  setTransport(async (_cmd, a) => {
    const argv = a.argv as string[];
    seen.push(argv);
    generations.push(a.generation);
    if (argv[0] === "doc" && fail.includes(argv[argv.length - 1])) {
      return { exit_code: 1, result: null, error: { code: "invalid", message: "unbound_project: no memory domain is bound to this folder" } };
    }
    const folder = { domain: "demo", visibility: argv.includes("hidden") ? "hidden" : "searchable", private: argv.includes("--private"), ...held };
    return { exit_code: 0, result: argv[0] === "domains" ? { domains: [{ name: "sandbox", prefixes: ["C:\\Users\\me"] }] } : { folder }, error: null };
  });
  return Object.assign(seen, { generations });
}
const folderSets = (seen: string[][]) => seen.filter((argv) => argv[0] === "doc" && argv[1] === "folder" && argv[2] === "set");
const last = (argv: string[]) => argv[argv.length - 1];

beforeEach(() => resetReconcile());
afterEach(() => {
  setTransport(invoke as Invoke);
  setBridgeGeneration(undefined);
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
  useConnection.setState({ commands: [], api: 0, capabilities: undefined });
  vi.useRealTimers();
  resetReconcile();
});

describe("the flags a notebook asks of the registry", () => {
  const registered = { title: "Wiki", domain: "sandbox" };
  const fresh = { title: "Wiki" };

  it("pass --private only for a private notebook and --visibility hidden only for a hidden one", () => {
    expect(reconcileCall(fresh, { private: true })?.change).toEqual({ private: true, title: "Wiki" });
    expect(reconcileCall(fresh, { visibility: "hidden" })?.change).toEqual({ visibility: "hidden", title: "Wiki" });
    expect(reconcileCall(fresh, { visibility: "hidden", private: true })?.change).toEqual({ visibility: "hidden", private: true, title: "Wiki" });
  });

  it("never loosen: a searchable, injectable or unset sidecar names no visibility or private flag", () => {
    for (const side of [{}, { visibility: "searchable" }, { visibility: "injectable" }, { private: false }, { visibility: "injectable", private: false }]) {
      expect(reconcileCall(registered, side)?.change).toEqual({ title: "Wiki" });
    }
  });

  it("Codex P1-b, P2-e: never register a notebook Hivemind has not registered unless its sidecar restricts something", () => {
    for (const side of [null, {}, { visibility: "searchable" }, { visibility: "injectable" }, { private: false }]) {
      expect(reconcileCall(fresh, side)).toBeNull();
    }
    expect(reconcileCall(registered, {})).toEqual({ domain: "sandbox", change: { title: "Wiki" } });
  });

  it("count a visibility Living Memory does not know as hidden, as it did when it read the sidecar", () => {
    expect(reconcileCall(fresh, { visibility: "public" })?.change.visibility).toBe("hidden");
    expect(reconcileCall(fresh, { visibility: 3 })?.change.visibility).toBe("hidden");
  });

  it("Codex P2: a sidecar that is there but cannot be read counts as hidden; an absent one restricts nothing", () => {
    expect(sidecarRestriction({ visibility: null, private: null, unreadable: true })).toEqual({ visibility: "hidden" });
    expect(sidecarRestriction({ visibility: null, private: null, unreadable: false })).toEqual({});
    expect(reconcileCall(fresh, { unreadable: true })?.change).toEqual({ visibility: "hidden", title: "Wiki" });
  });

  it("name the notebook's domain when Hivemind recorded one, else leave it to Living Memory", () => {
    expect(reconcileCall(registered, {})?.domain).toBe("sandbox");
    expect(reconcileCall(fresh, { private: true })?.domain).toBeNull();
  });

  it("PRIV-1: with one level per folder, the old hidden and private fields and the level private all ask for private", () => {
    for (const side of [{ visibility: "hidden" }, { private: true }, { visibility: "hidden", private: true }, { visibility: "private" }, { visibility: "public" }, { unreadable: true }]) {
      expect(sidecarRestriction(side, true)).toEqual({ visibility: "private" });
    }
    expect(sidecarRestriction({ visibility: "private" }, false)).toEqual({ visibility: "hidden" });
    for (const side of [{}, { visibility: "searchable" }, { visibility: "injectable", private: false }]) expect(sidecarRestriction(side, true)).toEqual({});
    connect(docs(4));
    expect(reconcileCall(fresh, { visibility: "hidden", private: true })?.change).toEqual({ visibility: "private", title: "Wiki" });
    expect(reconcileCall(registered, { visibility: "injectable" })?.change).toEqual({ title: "Wiki" });
  });

  it("send the title only when there is one Living Memory accepts", () => {
    expect(reconcileCall({ title: "  ", domain: "d" }, {})?.change).toEqual({});
    expect(reconcileCall({ title: "x".repeat(201), domain: "d" }, {})?.change).toEqual({});
  });
});

describe("doc folder set", () => {
  it("lets Living Memory find the domain from the folder when none is given, and sends --title only to folder_policy 3", async () => {
    const seen = memory();
    connect(docs(2, 1));
    await docFolderSet("C:/Wiki", null, { private: true, title: "Team" });
    connect(docs(3));
    await docFolderSet("C:/Wiki", "demo", { visibility: "hidden", title: "-Team" });
    expect([...seen]).toEqual([
      ["doc", "folder", "set", "--cwd=C:/Wiki", "--private", "--", "C:/Wiki"],
      ["doc", "folder", "set", "--domain", "demo", "--visibility", "hidden", "--title=-Team", "--", "C:/Wiki"],
    ]);
  });

  it("PRIV-1: names one level with folder_policy 4, and sends --no-private with the level only when the change opens a private folder", async () => {
    const seen = memory();
    connect(docs(4));
    await docFolderSet("C:/Wiki", "demo", { visibility: "private" });
    await docFolderSet("C:/Wiki", null, { private: true, title: "Team" });
    await docFolderSet("C:/Wiki", "demo", { visibility: "searchable" });
    await docFolderSet("C:/Wiki", "demo", { visibility: "injectable", private: false });
    await docFolderSet("C:/Wiki", "demo", { private: false });
    await docFolderSet("C:/Wiki", "demo", {});
    expect([...seen]).toEqual([
      ["doc", "folder", "set", "--domain", "demo", "--visibility", "private", "--", "C:/Wiki"],
      ["doc", "folder", "set", "--cwd=C:/Wiki", "--visibility", "private", "--title=Team", "--", "C:/Wiki"],
      ["doc", "folder", "set", "--domain", "demo", "--visibility", "searchable", "--", "C:/Wiki"],
      ["doc", "folder", "set", "--domain", "demo", "--no-private", "--visibility", "injectable", "--", "C:/Wiki"],
      ["doc", "folder", "set", "--domain", "demo", "--", "C:/Wiki"],
      ["doc", "folder", "set", "--domain", "demo", "--", "C:/Wiki"],
    ]);
  });

  it("PRIV-1: the reply's level is read with folder_policy 4, and the reply is as it was before", async () => {
    setTransport(async () => ({ exit_code: 0, result: { folder: { domain: "demo", level: "private", visibility: "hidden", private: true }, changed: false, note: "still private" }, error: null }));
    connect(docs(4));
    expect(await docFolderSet("C:/Wiki", "demo", { private: false })).toEqual({ folder: { domain: "demo", level: "private", visibility: "private", private: true }, changed: false, note: "still private" });
    setTransport(async () => ({ exit_code: 0, result: { folder: { domain: "demo", visibility: "hidden", private: false } }, error: null }));
    connect(docs(3));
    expect(await docFolderSet("C:/Wiki", "demo", {})).toEqual({ folder: { domain: "demo", visibility: "hidden", private: false } });
  });

  it("a reply from folder_policy 5, where Living Memory names the strict level hidden, is read as closed", async () => {
    setTransport(async () => ({ exit_code: 0, result: { folder: { domain: "demo", level: "hidden", visibility: "hidden", private: true }, changed: false, note: "still hidden" }, error: null }));
    connect(docs(5));
    expect(await docFolderSet("C:/Wiki", "demo", { private: false })).toEqual({ folder: { domain: "demo", level: "hidden", visibility: "private", private: true }, changed: false, note: "still hidden" });
    setTransport(async () => ({ exit_code: 0, result: { folder: { domain: "demo", level: "searchable", visibility: "searchable", private: false } }, error: null }));
    expect((await docFolderSet("C:/Wiki", "demo", { visibility: "searchable", private: false })).folder).toEqual({ domain: "demo", level: "searchable", visibility: "searchable", private: false });
  });
});

describe("PRIV-1: the reconcile with folder_policy 4", () => {
  it("asks for the level private and records it with the private flag", async () => {
    const calls = notebooks([nb("nb-1", { domain: "demo" })], { "nb-1": { visibility: "hidden" } });
    const seen = memory([], { level: "private", visibility: "hidden", private: true } as never);
    connect(docs(4));
    expect(await reconcileNotebooks()).toBe(true);
    expect(folderSets(seen)).toEqual([["doc", "folder", "set", "--domain", "demo", "--visibility", "private", "--title=nb-1", "--", "C:\\Users\\me\\nb-1"]]);
    expect(calls.filter(([cmd]) => cmd === "notebook_reach_record")).toEqual([["notebook_reach_record", { id: "nb-1", domain: "demo", visibility: "private", private: true }]]);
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

describe("registering a notebook (Codex review of f63129e, P1)", () => {
  it("sends what its sidecar restricts with the first doc folder set, so it is never searchable for a moment", async () => {
    const seen = memory();
    notebooks([], { "nb-9": { private: true }, "nb-8": { unreadable: true } });
    connect(docs(3));
    await registerFolder(nb("nb-9"), null);
    await registerFolder(nb("nb-8"), null);
    expect(folderSets(seen)).toEqual([
      ["doc", "folder", "set", "--domain", "sandbox", "--private", "--", "C:\\Users\\me\\nb-9"],
      ["doc", "folder", "set", "--domain", "sandbox", "--visibility", "hidden", "--", "C:\\Users\\me\\nb-8"],
    ]);
  });

  it("does not write the sidecar for what it only read from it", async () => {
    memory();
    const calls = notebooks([], { "nb-9": { private: true } });
    connect(docs(3));
    await registerFolder(nb("nb-9"), null);
    expect(calls.map(([cmd]) => cmd)).toEqual(["notebook_sidecar_reach", "notebook_reach_record"]);
  });
});

describe("reconciling the notebooks", () => {
  it("does nothing below docs.folder_policy 3, where Living Memory still reads the sidecar", async () => {
    const seen = memory();
    notebooks([nb("nb-1")], { "nb-1": { private: true } });
    connect(docs(2, 1));
    await reconcileNotebooks();
    expect([...seen]).toEqual([]);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("calls doc folder set for every notebook that restricts something or is registered, as strict as its sidecar", async () => {
    const seen = memory();
    notebooks([nb("nb-1", { domain: "sandbox" }), nb("nb-2"), nb("nb-3"), nb("nb-4", { domain: "sandbox" })],
      { "nb-1": { private: true }, "nb-2": { visibility: "hidden" }, "nb-3": { visibility: "injectable" }, "nb-4": { visibility: "injectable" } });
    connect(docs(3));
    await reconcileNotebooks();
    expect(folderSets(seen)).toEqual([
      ["doc", "folder", "set", "--domain", "sandbox", "--private", "--title=nb-1", "--", "C:\\Users\\me\\nb-1"],
      ["doc", "folder", "set", "--cwd=C:\\Users\\me\\nb-2", "--visibility", "hidden", "--title=nb-2", "--", "C:\\Users\\me\\nb-2"],
      ["doc", "folder", "set", "--domain", "sandbox", "--title=nb-4", "--", "C:\\Users\\me\\nb-4"],
    ]);
  });

  it("Codex P2: records what Living Memory holds for a folder it registered, so Hivemind treats the notebook as registered", async () => {
    memory();
    const calls = notebooks([nb("nb-2")], { "nb-2": { visibility: "hidden" } });
    connect(docs(3));
    expect(await reconcileNotebooks()).toBe(true);
    expect(calls.filter(([cmd]) => cmd === "notebook_reach_record")).toEqual([
      ["notebook_reach_record", { id: "nb-2", domain: "demo", visibility: "hidden", private: false }],
    ]);
  });

  it("skips a notebook in no bound folder quietly and goes on; any other failure is logged and does not stop the rest", async () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const seen = memory(["C:\\Users\\me\\nb-1"]);
    const list = [nb("nb-1"), nb("nb-2"), nb("nb-3")];
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      if (cmd === "notebooks_list") return list;
      if (cmd === "notebook_sidecar_reach") {
        if ((args as { id: string }).id === "nb-2") throw new Error("unreadable");
        return { visibility: null, private: true, unreadable: false };
      }
      return null;
    });
    connect(docs(3));
    await reconcileNotebooks();
    expect(folderSets(seen).map(last)).toEqual(["C:\\Users\\me\\nb-1", "C:\\Users\\me\\nb-3"]);
    expect(debug).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === "log_client")).toBe(false);
    debug.mockRestore();
    warn.mockRestore();
  });

  it("only the notebooks asked for", async () => {
    const seen = memory();
    notebooks([nb("nb-1"), nb("nb-2")], { "nb-1": { private: true }, "nb-2": { private: true } });
    connect(docs(3));
    await reconcileNotebooks(["nb-2"]);
    expect(folderSets(seen).map(last)).toEqual(["C:\\Users\\me\\nb-2"]);
  });

  it("Codex P2: writes in the bridge generation the run began in, and stops when the bridge reconnects", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const seen = memory();
    notebooks([nb("nb-1"), nb("nb-2"), nb("nb-3")], { "nb-1": { private: true }, "nb-2": { private: true }, "nb-3": { private: true } });
    connect(docs(3));
    setBridgeGeneration(3);
    const transport = vi.fn();
    setTransport(async (_cmd, a) => {
      transport(a.generation);
      setBridgeGeneration(4);   // the bridge reconnects while the first write is answered
      seen.push(a.argv as string[]);
      return { exit_code: 0, result: { folder: { domain: "demo", visibility: "searchable", private: true } }, error: null };
    });
    await reconcileNotebooks();
    expect(transport.mock.calls).toEqual([[3]]);
    expect(folderSets(seen)).toHaveLength(1);
    warn.mockRestore();
  });

  it("Codex P2: waits for the user's reach change of the same folder, then reads the sidecar as that change left it", async () => {
    const seen = memory();
    const sidecar: Sidecar = { private: true };
    const book = nb("nb-1", { domain: "sandbox" });
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      if (cmd === "notebooks_list") return [book];
      if (cmd === "notebook_sidecar_reach") return { visibility: null, unreadable: false, ...sidecar };
      if (cmd === "notebook_meta_set") Object.assign(sidecar, (args as { patch: Sidecar }).patch);
      return null;
    });
    connect(docs(3));
    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    setTransport(async (_cmd, a) => {
      const argv = a.argv as string[];
      seen.push(argv);
      if (argv.includes("--no-private")) await held;   // Living Memory is slow to answer the user's change
      return { exit_code: 0, result: { folder: { domain: "sandbox", visibility: "searchable", private: argv.includes("--private") } }, error: null };
    });
    const user = setFolderReach(book, "sandbox", { private: false });
    await new Promise((r) => setTimeout(r, 0));
    const background = reconcileNotebooks();
    await new Promise((r) => setTimeout(r, 0));
    answer();
    await Promise.all([user, background]);
    const sets = folderSets(seen);
    expect(sets[0]).toContain("--no-private");
    expect(sets[1]).toEqual(["doc", "folder", "set", "--domain", "sandbox", "--title=nb-1", "--", "C:\\Users\\me\\nb-1"]);
  });
});

describe("scheduling", () => {
  it("coalesces requests into one background run after a short delay", async () => {
    vi.useFakeTimers();
    const seen = memory();
    notebooks([nb("nb-1"), nb("nb-2"), nb("nb-3")], { "nb-1": { private: true }, "nb-2": { private: true }, "nb-3": { private: true } });
    connect(docs(3));
    scheduleReconcile(["nb-1"]);
    scheduleReconcile(["nb-2"]);
    scheduleReconcile(["nb-1"]);
    expect([...seen]).toEqual([]);
    await vi.advanceTimersByTimeAsync(RECONCILE_DELAY_MS);
    expect(folderSets(seen).map(last)).toEqual(["C:\\Users\\me\\nb-1", "C:\\Users\\me\\nb-2"]);
    expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "notebooks_list")).toHaveLength(1);
  });

  it("a request for all of them covers the ones asked for one by one, and the notebook list is read again after a record", async () => {
    vi.useFakeTimers();
    const seen = memory();
    notebooks([nb("nb-1"), nb("nb-2")], { "nb-1": { private: true }, "nb-2": { private: true } });
    connect(docs(3));
    const client = new QueryClient();
    const spy = vi.spyOn(client, "invalidateQueries");
    scheduleReconcile(["nb-1"]);
    scheduleReconcile(undefined, client);
    await vi.advanceTimersByTimeAsync(RECONCILE_DELAY_MS);
    expect(folderSets(seen)).toHaveLength(2);
    expect(spy.mock.calls.map(([f]) => JSON.stringify((f as { queryKey: unknown }).queryKey))).toContain('["notebooks"]');
  });
});

describe("what asks for a reconcile", () => {
  it("a notebook's sidecar changing on disk", async () => {
    vi.useFakeTimers();
    const seen = memory();
    notebooks([nb("nb-1"), nb("nb-2")], { "nb-1": { private: true }, "nb-2": { private: true } });
    connect(docs(3));
    onFilesChanged(new QueryClient(), { notebook: "nb-1", paths: [".hivemind/notebook.json"] });
    await vi.advanceTimersByTimeAsync(RECONCILE_DELAY_MS);
    expect(folderSets(seen)).toEqual([["doc", "folder", "set", "--cwd=C:\\Users\\me\\nb-1", "--private", "--title=nb-1", "--", "C:\\Users\\me\\nb-1"]]);
  });

  it("not another file of the notebook", async () => {
    vi.useFakeTimers();
    const seen = memory();
    notebooks([nb("nb-1")], { "nb-1": { private: true } });
    connect(docs(3));
    onFilesChanged(new QueryClient(), { notebook: "nb-1", paths: ["A.md"] });
    await vi.advanceTimersByTimeAsync(RECONCILE_DELAY_MS);
    expect(folderSets(seen)).toEqual([]);
  });

  it("a notebook being added: registered with its restrictions, then reconciled", async () => {
    vi.useFakeTimers();
    const seen = memory();
    const added = nb("nb-9", { path: "C:\\Users\\me\\sandbox\\private" });
    notebooks([added], { "nb-9": { private: true } });
    connect(docs(3));
    await announceAdded(new QueryClient(), added);
    const registration = folderSets(seen);
    expect(registration).toHaveLength(1);
    expect(registration[0]).toContain("--private");
    await vi.advanceTimersByTimeAsync(RECONCILE_DELAY_MS);
    expect(folderSets(seen)).toHaveLength(2);
    expect(folderSets(seen)[1]).toContain("--private");
  });
});
