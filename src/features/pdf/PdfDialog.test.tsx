// @vitest-environment jsdom
// PDF-1: Export PDF over a fake Rust and a fake Living Memory. The dialog shows only with the pdf capability; each template sends
// its own arguments to `pdf_export`; the Agent documents tab lists saved documents, exports, deletes after a confirm, and builds a
// new one through the build dialog's dry run.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const plan = { ok: true, dry_run: true, domain: "demo", scope: "hm-brief", model: "sonnet", notes: 12, calls: { outline: 1, place: 0, pages: null }, packet_chars: { outline: 1, place: 0, page_max: 1 }, budget_usd: 3, name: "hm-brief" };
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(() => Promise.resolve(() => undefined)) }));

const { setTransport } = await import("../../lib/lm");
const { useConnection } = await import("../../lib/connection");
const { useApp } = await import("../../store");
const { PdfDialogHost, usePdfDialog } = await import("./PdfDialog");
const { usePdfBuild } = await import("../wiki/build");

const project = (slug: string, name: string, charter: string | null) => ({ slug, name, status: "active", repos: [], aliases: [], description: "", charter, created: "", updated: "", tag: `project/${slug}`, tag_registered: true });
const doc = { name: "hm-brief", title: "Hivemind brief", request: "A two-page brief on the wiki work", project: "core", sections: 4, stale: 1, updated: "2026-11-29", cost_usd: 1.25 };
let asked: string[][] = [];
const reply = (result: unknown) => ({ exit_code: 0, result, error: null });

beforeEach(() => {
  asked = [];
  setTransport(async (_cmd, a) => {
    const argv = (a.argv ?? []) as string[];
    asked.push(argv);
    if (argv[0] === "domains") return reply({ ok: true, domains: [{ name: "demo", active: 7 }, { name: "other", active: 1 }] });
    if (argv[0] === "projects") return reply({ ok: true, projects: [project("core", "Core", "demo:aaaa"), project("pay", "Pay", "other:bbbb")], warnings: [] });
    if (argv[0] === "pdf" && argv[2] === "list") return reply({ ok: true, documents: [doc] });
    if (argv[0] === "pdf" && argv[2] === "delete") return reply({ ok: true, name: argv[3] });
    return null;
  });
  invoke.mockReset();
  invoke.mockImplementation(async (cmd: string, args?: { dryRun?: boolean }) => {
    if (cmd === "pdf_export" || cmd === "pdf_agent_export") return { ok: true, path: "C:/x/out.pdf", pages: 3 };
    if (cmd === "pdf_agent_build") return args?.dryRun ? plan : { ok: true, name: "hm-brief", written: ["s1"], failed: [], pending: [], stopped: null, cost_usd: 0.5, placed: [] };
    return null; // get_settings: Claude Code is shown
  });
  useConnection.setState({ commands: ["wiki", "projects", "pdf"], api: 2, capabilities: { wiki_agent: { version: 1 }, pdf: { version: 1, agent: 1 } } });
  useApp.setState({ project: null, domain: "demo" });
  usePdfBuild.setState({ running: null, progress: null, cancelling: false });
  usePdfDialog.setState({ preset: null });
});

let root: Root | null = null;
const settle = async () => { for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)); }); };
async function mount() {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><PdfDialogHost /></QueryClientProvider>));
  await settle();
}
async function open(preset = {}) {
  await mount();
  await act(async () => usePdfDialog.getState().open(preset));
  await settle();
}
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });

const dialog = () => document.querySelector<HTMLElement>("[role=dialog]");
const button = (label: string, within: ParentNode = document) => [...within.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === label)!;
const click = async (el: HTMLElement) => { await act(async () => el.click()); await settle(); };
const radio = (label: string) => [...document.querySelectorAll<HTMLLabelElement>("label.check")].find((l) => l.textContent?.startsWith(label))!.querySelector("input")!;
async function type(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  await act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
  await settle();
}
const sent = (cmd: string) => invoke.mock.calls.filter((c) => c[0] === cmd).map((c) => c[1]);
const look = { theme: "purple", paper: "letter", cover: false, contents: false };

describe("Export PDF", () => {
  it("shows only when Living Memory has the pdf capability", async () => {
    useConnection.setState({ capabilities: { wiki_agent: { version: 1 } } });
    await open();
    expect(dialog()).toBeNull();
    await act(async () => useConnection.setState({ capabilities: { pdf: { version: 1 } } }));
    expect(dialog()).not.toBeNull();
    // Without `agent` there is no Agent documents tab.
    expect(document.querySelector("[role=tab]")).toBeNull();
  });

  it("exports a project report of the top-bar project in its own domain, with the app's theme and Letter by default", async () => {
    useApp.setState({ project: "pay", domain: "demo" });
    await open();
    expect(radio("Project report").checked).toBe(true);
    await click(button("Export PDF…", dialog()!));
    expect(sent("pdf_export")).toEqual([{ domain: "other", template: "project", project: "pay", refs: [], query: null, agent: false, archived: false, look }]);
    expect(dialog()).toBeNull(); // closed once saved
  });

  it("sends each template's own arguments and the look the user set", async () => {
    await open({ domain: "demo", project: "core" });
    await act(async () => radio("Cover page").click());
    await type(document.querySelectorAll<HTMLSelectElement>(".pdf-group select")[1], "a4");
    for (const label of ["Decision log", "Runbook handbook"]) {
      await act(async () => radio(label).click());
      await click(button("Export PDF…", dialog()!));
      await act(async () => usePdfDialog.getState().open({ domain: "demo", project: "core" }));
      await settle();
    }
    expect(sent("pdf_export").map((a) => (a as { template: string }).template)).toEqual(["decisions", "runbooks"]);
    expect((sent("pdf_export")[0] as { look: object }).look).toEqual({ ...look, paper: "a4", cover: true });
    expect((sent("pdf_export")[0] as { project: string }).project).toBe("core");
  });

  it("exports notes picked by reference without a project, or by a search within one", async () => {
    useApp.setState({ project: "core" });
    await open({ template: "notes", domain: "demo", refs: ["demo:1a2b3c4d"] });
    expect(document.querySelector("textarea")!.value).toBe("demo:1a2b3c4d");
    await click(button("Export PDF…", dialog()!));
    expect(sent("pdf_export").pop()).toEqual({ domain: "demo", template: "notes", project: null, refs: ["demo:1a2b3c4d"], query: null, agent: false, archived: false, look });

    await act(async () => usePdfDialog.getState().open({ template: "notes" }));
    await settle();
    // By search, with nothing typed, cannot export yet.
    expect(button("Export PDF…", dialog()!).disabled).toBe(true);
    await type(dialog()!.querySelector<HTMLInputElement>(".pdf-group input:not([type])")!, "wiki work");
    await click(button("Export PDF…", dialog()!));
    expect(sent("pdf_export").pop()).toEqual({ domain: "demo", template: "notes", project: "core", refs: [], query: "wiki work", agent: false, archived: false, look });
  });

  it("exports the whole wiki in the edition it was opened with", async () => {
    await open({ template: "wiki", domain: "demo", project: "", agent: true });
    expect(button("Agent-written").getAttribute("aria-checked")).toBe("true");
    expect(document.body.textContent).not.toContain("Include retired notes"); // the agent edition has none
    await click(button("Export PDF…", dialog()!));
    expect(sent("pdf_export").pop()).toEqual({ domain: "demo", template: "wiki", project: null, refs: [], query: null, agent: true, archived: false, look });
  });
});

describe("Export PDF: agent documents", () => {
  const openAgent = async () => {
    await open({ tab: "agent", domain: "demo" });
    expect(document.querySelector("[role=tab][aria-selected=true]")!.textContent).toBe("Agent documents");
  };

  it("lists the saved documents with their request, sections, stale count and cost, and exports one", async () => {
    await openAgent();
    expect(asked).toContainEqual(["pdf", "agent", "list", "--domain", "demo", "--actor", "viewer"]);
    const row = document.querySelector(".pdf-docs li")!;
    expect(row.textContent).toContain("Hivemind brief");
    expect(row.textContent).toContain("A two-page brief on the wiki work");
    expect(row.textContent).toContain("4 sections, 1 stale, $1.25 spent");
    await click(button("Export PDF…", row));
    expect(sent("pdf_agent_export")).toEqual([{ domain: "demo", name: "hm-brief", look }]);
  });

  it("deletes a document only after the confirm", async () => {
    await openAgent();
    await click(button("Delete…", document.querySelector(".pdf-docs li")!));
    expect(asked.some((a) => a[2] === "delete")).toBe(false);
    await click(button("Delete", document.querySelectorAll("[role=dialog]")[1]));
    expect(asked).toContainEqual(["pdf", "agent", "delete", "hm-brief", "--domain", "demo"]);
  });

  it("rebuilds or restructures a saved document through the build dialog", async () => {
    await openAgent();
    await click(button("Restructure…", document.querySelector(".pdf-docs li")!));
    expect(sent("pdf_agent_build")).toEqual([{ domain: "demo", name: "hm-brief", request: null, project: null, refs: [], query: null, restructure: true, dryRun: true }]);
    const build = document.querySelectorAll<HTMLElement>("[role=dialog]")[1];
    expect(build.getAttribute("aria-label")).toBe("Rebuild the hm-brief document");
    expect(build.textContent).toContain("one call per section");
    await click(button("Rebuild", build));
    expect(sent("pdf_agent_build").pop()).toEqual({ domain: "demo", name: "hm-brief", request: null, project: null, refs: [], query: null, restructure: true, dryRun: false });
  });

  it("builds a new document from a name and a request, refusing a name Living Memory would not take", async () => {
    await openAgent();
    const form = [...document.querySelectorAll("fieldset")].find((f) => f.textContent?.startsWith("New document"))!;
    const [name, query] = form.querySelectorAll("input");
    await type(name, "Bad Name");
    expect(form.textContent).toContain("Use lowercase letters");
    await type(name, "hm-brief");
    expect(form.textContent).toContain("A document has this name");
    await type(name, "q4-review");
    await type(form.querySelector("textarea")!, "What changed this quarter");
    await type(query, "release");
    await click(button("Build…", form));
    expect(sent("pdf_agent_build")).toEqual([{ domain: "demo", name: "q4-review", request: "What changed this quarter", project: null, refs: [], query: "release", restructure: false, dryRun: true }]);
    const build = document.querySelectorAll<HTMLElement>("[role=dialog]")[1];
    expect(build.getAttribute("aria-label")).toBe("Build the q4-review document");
    await click(button("Build", build));
    expect(sent("pdf_agent_build").pop()).toMatchObject({ name: "q4-review", request: "What changed this quarter", restructure: false, dryRun: false });
  });

  it("shows a running build with Cancel, and no build can start meanwhile", async () => {
    usePdfBuild.setState({ running: { domain: "demo", name: "hm-brief" }, progress: { done: 2, total: 5, cost: 0.4, title: "Overview" }, cancelling: false });
    await openAgent();
    expect(document.querySelector(".wiki-build")!.textContent).toContain("Building the hm-brief document: 2 of 5 calls done, $0.40 so far");
    expect(button("Rebuild…", document.querySelector(".pdf-docs li")!).disabled).toBe(true);
    await click(button("Cancel", document.querySelector(".wiki-build")!));
    expect(sent("pdf_agent_cancel")).toHaveLength(1);
  });
});
