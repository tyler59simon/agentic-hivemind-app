import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

const handlers = new Map<string, (e: { payload: unknown }) => void>();
const listen = vi.fn((name: string, handler: (e: { payload: unknown }) => void) => { handlers.set(name, handler); return Promise.resolve(() => undefined); });
vi.mock("@tauri-apps/api/event", () => ({ listen }));
const wikiAgentBuild = vi.fn();
const wikiAgentCancel = vi.fn(() => Promise.resolve());
const wikiAgentRunning = vi.fn<() => Promise<{ domain: string; scope: string } | null>>(() => Promise.resolve(null));
vi.mock("../../lib/wiki", () => ({ wikiAgentBuild, wikiAgentCancel, wikiAgentRunning }));
const automationList = vi.fn();
const automationAct = vi.fn(() => Promise.resolve(null));
vi.mock("../../lib/automations", () => ({ automationList, automationAct }));
const { cancelWikiBuild, listenOnce, startWikiBuild, useWikiBuild } = await import("./build");
const { useToasts } = await import("../../ui/toast");

// The listeners are set up once, with the first client, so every test uses this one.
const client = new QueryClient();

describe("cancelling a wiki build", () => {
  beforeEach(() => {
    useWikiBuild.setState({ running: null, progress: null, cancelling: false });
    useToasts.setState({ items: [] });
    wikiAgentBuild.mockReset();
    wikiAgentCancel.mockClear();
  });

  // W3: a cancel that did not reach Rust leaves Cancel usable.
  it("a cancel request that fails can be made again", async () => {
    let finishBuild: (v: unknown) => void = () => undefined;
    wikiAgentBuild.mockImplementation(() => new Promise((r) => { finishBuild = r; }));
    const started = startWikiBuild(client, "demo", "", false);
    await vi.waitFor(() => expect(wikiAgentBuild).toHaveBeenCalled());
    wikiAgentCancel.mockImplementationOnce(() => Promise.reject(new Error("no build")));
    cancelWikiBuild();
    await vi.waitFor(() => expect(useWikiBuild.getState().cancelling).toBe(false));
    finishBuild({ ok: true, written: [], failed: [], pending: [], stopped: null, cost_usd: 0 });
    await started;
    expect(useToasts.getState().items.map((t) => t.text)).toEqual(["no build", "Wiki build finished: 0 pages written for $0.00."]);
  });

  it("a Cancel before the build reaches Rust ends it without ever starting it", async () => {
    const started = startWikiBuild(client, "demo", "", false); // running is set at once; the listeners are still being set up
    expect(useWikiBuild.getState().running).toEqual({ domain: "demo", project: "" });
    cancelWikiBuild();
    await started;
    expect(wikiAgentBuild).not.toHaveBeenCalled();
    expect(useWikiBuild.getState()).toMatchObject({ running: null, cancelling: false });
    expect(useToasts.getState().items.map((t) => t.text)).toEqual(["Wiki build cancelled. The pages already written are kept."]);
  });

  it("a build nobody cancelled is handed to Rust", async () => {
    wikiAgentBuild.mockResolvedValue({ ok: true, written: ["pg000001"], failed: [], pending: [], stopped: null, cost_usd: 0.5 });
    await startWikiBuild(client, "demo", "core", true);
    expect(wikiAgentBuild).toHaveBeenCalledWith("demo", "core", true, false);
    expect(useWikiBuild.getState().running).toBeNull();
    expect(useToasts.getState().items[0].text).toBe("Wiki build finished: 1 page written for $0.50.");
  });

  // CON-14: a scheduled rebuild ends while the wiki is open; the view did not start it and still shows its pages.
  it("a done event from a build this view did not start refetches the agent edition, with no toast", async () => {
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await listenOnce(client);
    handlers.get("wiki-build-done")!({ payload: { domain: "demo", scope: "core", ok: true, result: { ok: true, written: ["pg000001"], failed: [], pending: [], stopped: null, cost_usd: 0.4 } } });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["wiki", "agent"] });
    expect(useToasts.getState().items).toEqual([]);
    expect(useWikiBuild.getState().running).toBeNull();
  });

  it("the end of a build the view started still toasts once, and refetches once", async () => {
    const invalidate = vi.spyOn(client, "invalidateQueries");
    useWikiBuild.setState({ running: { domain: "demo", project: "core" }, progress: null, cancelling: false });
    await listenOnce(client);
    handlers.get("wiki-build-done")!({ payload: { domain: "demo", scope: "core", ok: true, result: { ok: true, written: [], failed: [], pending: [], stopped: null, cost_usd: 0 } } });
    expect(useToasts.getState().items.map((t) => t.text)).toEqual(["Wiki build finished: 0 pages written for $0.00."]);
    expect(invalidate).toHaveBeenCalledTimes(1);
  });
});

// WIKI-R1: a scheduled rebuild shows in the view that did not start it, and its Cancel cancels the automation run.
describe("a scheduled rebuild", () => {
  const progress = (event: Record<string, unknown>) => handlers.get("wiki-build-progress")!({ payload: { domain: "demo", scope: "core", ...event } });
  beforeEach(async () => {
    useWikiBuild.setState({ running: null, progress: null, cancelling: false });
    useToasts.setState({ items: [] });
    automationAct.mockClear();
    wikiAgentCancel.mockClear();
    wikiAgentRunning.mockResolvedValue(null);
    await listenOnce(client);
  });

  it("is taken up from its progress events and ends with no toast", () => {
    progress({ event: "start", calls: 4 });
    expect(useWikiBuild.getState().running).toEqual({ domain: "demo", project: "core", scheduled: true });
    progress({ event: "call", kind: "page", page: "pg000001", title: "A", ok: true, done: 1, total: 4, cost_usd: 0.1 });
    expect(useWikiBuild.getState().progress).toMatchObject({ done: 1, total: 4 });
    handlers.get("wiki-build-done")!({ payload: { domain: "demo", scope: "core", ok: true, result: { ok: true, written: ["pg000001"], failed: [], pending: [], stopped: null, cost_usd: 0.1 } } });
    expect(useWikiBuild.getState().running).toBeNull();
    expect(useToasts.getState().items).toEqual([]);
  });

  it("is not taken up from its last line alone, and a whole-domain build has no project", () => {
    progress({ event: "end", ok: true, stopped: null, cost_usd: 0 });
    expect(useWikiBuild.getState().running).toBeNull();
    handlers.get("wiki-build-progress")!({ payload: { domain: "demo", scope: "domain", event: "start", calls: null } });
    expect(useWikiBuild.getState().running).toEqual({ domain: "demo", project: "", scheduled: true });
  });

  it("Cancel cancels the rebuild run of the shown domain and project, and its end toasts as cancelled", async () => {
    // W1: another project's rebuild run is never the one cancelled.
    automationList.mockResolvedValue({
      automations: [{ id: "a0", project: "other", action: { kind: "wiki_rebuild", domain: "demo" } }, { id: "a1", project: "core", action: { kind: "wiki_rebuild", domain: "demo" } },
        { id: "a2", project: "core", action: { kind: "skill_upkeep" } }],
      runs: [{ id: "r0", automation: "a0", state: "running" }, { id: "r2", automation: "a2", state: "running" }, { id: "r1", automation: "a1", state: "running" }], templates: [],
    });
    progress({ event: "start", calls: 2 });
    cancelWikiBuild();
    await vi.waitFor(() => expect(automationAct).toHaveBeenCalledWith("cancel", "r1"));
    expect(wikiAgentCancel).not.toHaveBeenCalled();
    handlers.get("wiki-build-done")!({ payload: { domain: "demo", scope: "core", ok: false, error: "Build cancelled." } });
    expect(useToasts.getState().items.map((t) => t.text)).toEqual(["Wiki build cancelled. The pages already written are kept."]);
  });

  // A rebuild run whose definition was edited meanwhile is still stopped while Rust runs that same build (re-review of 55cfab2).
  it("Cancel stops the build directly when Rust still runs it but no rebuild run matches", async () => {
    automationList.mockResolvedValue({ automations: [], runs: [], templates: [] });
    progress({ event: "start", calls: 2 });
    wikiAgentRunning.mockResolvedValue({ domain: "demo", scope: "core" });
    cancelWikiBuild();
    await vi.waitFor(() => expect(wikiAgentCancel).toHaveBeenCalled());
    expect(automationAct).not.toHaveBeenCalled();
  });

  // W1, W3: with no rebuild run left nothing is stopped (a build started since is not this one), and Cancel works again.
  it("Cancel stops nothing when the rebuild run has ended, and can be pressed again", async () => {
    automationList.mockResolvedValue({ automations: [], runs: [], templates: [] });
    progress({ event: "start", calls: 2 });
    cancelWikiBuild();
    await vi.waitFor(() => expect(useToasts.getState().items.map((t) => t.text)).toEqual(["The scheduled rebuild has already ended."]));
    expect(wikiAgentCancel).not.toHaveBeenCalled();
    expect(automationAct).not.toHaveBeenCalled();
    expect(useWikiBuild.getState().cancelling).toBe(false);
  });

  // W2: a lost done event does not leave the strip up once Rust no longer runs the build, whatever the automation says
  // (its definition may have been edited meanwhile; Codex re-review of 55cfab2).
  it("ends when Rust no longer runs the build, and not while it does", async () => {
    progress({ event: "start", calls: 2 });
    wikiAgentRunning.mockResolvedValue({ domain: "demo", scope: "core" });
    handlers.get("automations-changed")!({ payload: null });
    await new Promise((r) => setTimeout(r, 10));
    expect(useWikiBuild.getState().running).not.toBeNull();
    wikiAgentRunning.mockResolvedValue(null);
    handlers.get("automations-changed")!({ payload: null });
    await vi.waitFor(() => expect(useWikiBuild.getState().running).toBeNull());
    expect(useToasts.getState().items).toEqual([]);
  });
});

// PDF1-H3: a document build that outlived a reload of the window is taken up again from Rust's own view, and its end shows.
describe("a PDF document build after a reload", () => {
  it("is taken up from Rust when the listeners start, and ends with its toast", async () => {
    const pdf = await import("../../lib/pdfExport");
    const running = vi.spyOn(pdf, "pdfAgentRunning").mockResolvedValue({ domain: "demo", scope: "hm-brief" });
    const { listenPdfOnce, usePdfBuild } = await import("./build");
    useToasts.setState({ items: [] });
    usePdfBuild.setState({ running: null, progress: null, cancelling: false });
    await listenPdfOnce(client);
    await vi.waitFor(() => expect(usePdfBuild.getState().running).toEqual({ domain: "demo", name: "hm-brief" }));
    handlers.get("pdf-build-progress")!({ payload: { domain: "demo", scope: "hm-brief", event: "call", kind: "section", page: "s1", title: "A", ok: true, done: 1, total: 3, cost_usd: 0.1 } });
    expect(usePdfBuild.getState().progress).toMatchObject({ done: 1, cost: 0.1 });
    handlers.get("pdf-build-done")!({ payload: { domain: "demo", scope: "hm-brief", ok: true, result: { ok: true, name: "hm-brief", written: ["s1"], failed: [], pending: [], stopped: null, cost_usd: 0.1, placed: [] } } });
    expect(usePdfBuild.getState().running).toBeNull();
    expect(useToasts.getState().items.map((t) => t.text)).toEqual(["Document build finished: 1 section written for $0.10."]);
    running.mockRestore();
  });

  it("is taken up from its progress lines too, but not from its last line alone", async () => {
    const { listenPdfOnce, usePdfBuild } = await import("./build");
    await listenPdfOnce(client);
    usePdfBuild.setState({ running: null, progress: null, cancelling: false });
    handlers.get("pdf-build-progress")!({ payload: { domain: "demo", scope: "hm-brief", event: "end", ok: true, stopped: null, cost_usd: 0 } });
    expect(usePdfBuild.getState().running).toBeNull();
    handlers.get("pdf-build-progress")!({ payload: { domain: "demo", scope: "q4-review", event: "start", calls: 4 } });
    expect(usePdfBuild.getState().running).toEqual({ domain: "demo", name: "q4-review" });
    usePdfBuild.setState({ running: null, progress: null, cancelling: false });
  });
});

// PDF1-H4: the dialog clears its new-document form only once Rust has taken the build.
describe("a PDF document build's acceptance", () => {
  it("is told on the first progress line, once, and never for a build Rust refused", async () => {
    const pdf = await import("../../lib/pdfExport");
    const { listenPdfOnce, startPdfBuild, usePdfBuild } = await import("./build");
    await listenPdfOnce(client);
    usePdfBuild.setState({ running: null, progress: null, cancelling: false });
    const build = vi.spyOn(pdf, "pdfAgentBuild");
    const refused = vi.fn();
    build.mockRejectedValueOnce("A wiki build is already running.");
    await startPdfBuild(client, "demo", "q4-review", { request: "x", restructure: false }, refused);
    expect(refused).not.toHaveBeenCalled();

    let finishBuild: (v: unknown) => void = () => undefined;
    build.mockImplementationOnce(() => new Promise((r) => { finishBuild = r; }) as never);
    const taken = vi.fn();
    const started = startPdfBuild(client, "demo", "q4-review", { request: "x", restructure: false }, taken);
    await vi.waitFor(() => expect(build).toHaveBeenCalledTimes(2));
    expect(taken).not.toHaveBeenCalled();
    handlers.get("pdf-build-progress")!({ payload: { domain: "demo", scope: "q4-review", event: "start", calls: 2 } });
    handlers.get("pdf-build-progress")!({ payload: { domain: "demo", scope: "q4-review", event: "call", kind: "outline", page: null, title: null, ok: true, done: 1, total: 2, cost_usd: 0.1 } });
    expect(taken).toHaveBeenCalledTimes(1);
    finishBuild({ ok: true, name: "q4-review", written: ["s1"], failed: [], pending: [], stopped: null, cost_usd: 0.2, placed: [] });
    await started;
    expect(taken).toHaveBeenCalledTimes(1);
    build.mockRestore();
  });
});

describe("a PDF document build (PDF-1)", () => {
  it("shows while it runs and ends with its own words and a refetch of the saved documents", async () => {
    const { startPdfBuild, usePdfBuild } = await import("./build");
    const pdfAgentBuild = vi.spyOn(await import("../../lib/pdfExport"), "pdfAgentBuild");
    useToasts.setState({ items: [] });
    let finishBuild: (v: unknown) => void = () => undefined;
    pdfAgentBuild.mockImplementation(() => new Promise((r) => { finishBuild = r; }) as never);
    const refetch = vi.spyOn(client, "invalidateQueries");
    const started = startPdfBuild(client, "demo", "hm-brief", { request: "a brief", restructure: false });
    await vi.waitFor(() => expect(pdfAgentBuild).toHaveBeenCalledWith("demo", "hm-brief", { request: "a brief", restructure: false }, false));
    expect(usePdfBuild.getState().running).toEqual({ domain: "demo", name: "hm-brief" });
    // A wiki build's state is not touched.
    expect(useWikiBuild.getState().running).toBeNull();
    finishBuild({ ok: true, name: "hm-brief", written: ["s1", "s2"], failed: [], pending: [], stopped: null, cost_usd: 0.25, placed: [] });
    await started;
    expect(usePdfBuild.getState().running).toBeNull();
    expect(useToasts.getState().items.map((t) => t.text)).toEqual(["Document build finished: 2 sections written for $0.25."]);
    expect(refetch).toHaveBeenCalledWith({ queryKey: ["pdf-docs"] });
  });
});
