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
const { PdfDialogHost, splitRefs, usePdfDialog } = await import("./PdfDialog");
const { usePdfBuild, useWikiBuild } = await import("../wiki/build");
const { useToasts } = await import("../../ui/toast");

const project = (slug: string, name: string, charter: string | null) => ({ slug, name, status: "active", repos: [], aliases: [], description: "", charter, created: "", updated: "", tag: `project/${slug}`, tag_registered: true });
const doc = { name: "hm-brief", title: "Hivemind brief", request: "A two-page brief on the wiki work", project: "core", sections: 4, stale: 1, pending: 1, updated: "2026-11-29", cost_usd: 1.25 };
let documents: object[] = [doc];
let asked: string[][] = [];
const reply = (result: unknown) => ({ exit_code: 0, result, error: null });

beforeEach(() => {
  asked = [];
  setTransport(async (_cmd, a) => {
    const argv = (a.argv ?? []) as string[];
    asked.push(argv);
    if (argv[0] === "domains") return reply({ ok: true, domains: [{ name: "demo", active: 7 }, { name: "other", active: 1 }] });
    if (argv[0] === "projects") return reply({ ok: true, projects: [project("core", "Core", "demo:aaaa"), project("pay", "Pay", "other:bbbb")], warnings: [] });
    if (argv[0] === "pdf" && argv[2] === "list") return reply({ ok: true, documents });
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
  useWikiBuild.setState({ running: null, progress: null, cancelling: false });
  usePdfDialog.setState({ preset: null });
  useToasts.setState({ items: [] });
  documents = [doc];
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
    expect(radio("Agent-written").checked).toBe(true);
    expect(document.body.textContent).not.toContain("Include retired notes"); // the agent edition has none
    await click(button("Export PDF…", dialog()!));
    expect(sent("pdf_export").pop()).toEqual({ domain: "demo", template: "wiki", project: null, refs: [], query: null, agent: true, archived: false, look });
  });

  it("starts on the decision log without a project, and exports a project report only once a project is picked", async () => {   // PDF1-H2
    await open({ domain: "demo" });
    expect(radio("Decision log").checked).toBe(true);
    await act(async () => radio("Project report").click());
    expect(button("Export PDF…", dialog()!).disabled).toBe(true);
    expect(dialog()!.textContent).toContain("A project report needs a project.");
    await type(dialog()!.querySelector<HTMLSelectElement>("select[aria-label=Project]")!, "core");
    expect(button("Export PDF…", dialog()!).disabled).toBe(false);
    expect(dialog()!.textContent).not.toContain("A project report needs a project.");
  });

  it("splits references on new lines and commas only, so an exact title keeps its spaces", async () => {   // PDF1-H7
    expect(splitRefs("demo:1a2b3c4d, Release checklist for 2.0\r\n  demo:5e6f ,,\n")).toEqual(["demo:1a2b3c4d", "Release checklist for 2.0", "demo:5e6f"]);
    await open({ template: "notes", domain: "demo", refs: ["demo:1a2b3c4d"] });
    expect(dialog()!.textContent).toContain("one per line or separated by commas");
    await type(document.querySelector("textarea")!, "Release checklist for 2.0\ndemo:5e6f");
    await click(button("Export PDF…", dialog()!));
    expect((sent("pdf_export").pop() as { refs: string[] }).refs).toEqual(["Release checklist for 2.0", "demo:5e6f"]);
  });

  it("sends Include retired notes for notes by search", async () => {   // PDF1-H11
    await open({ template: "notes", domain: "demo" });
    await type(dialog()!.querySelector<HTMLInputElement>(".pdf-group input:not([type])")!, "wiki work");
    await act(async () => radio("Include retired notes").click());
    await click(button("Export PDF…", dialog()!));
    expect(sent("pdf_export").pop()).toMatchObject({ template: "notes", query: "wiki work", archived: true });
  });

  it("carries the wiki's Show retired in as Include retired notes", async () => {   // PDF1-H14
    await open({ template: "wiki", domain: "demo", project: "", archived: true });
    expect(radio("Include retired notes").checked).toBe(true);
    await click(button("Export PDF…", dialog()!));
    expect(sent("pdf_export").pop()).toMatchObject({ template: "wiki", agent: false, archived: true });
  });

  it("hides the project when notes are picked by reference", async () => {   // PDF1-H15
    await open({ template: "notes", domain: "demo", project: "core" });
    expect(dialog()!.querySelector("select[aria-label=Project]")).not.toBeNull();
    await act(async () => radio("By reference").click());
    expect(dialog()!.querySelector("select[aria-label=Project]")).toBeNull();
  });

  it("offers Cancel while an export prints, and a cancelled export is told quietly", async () => {   // PDF1-H6
    let fail: (e: unknown) => void = () => undefined;
    invoke.mockImplementation(async (cmd: string) => (cmd === "pdf_export" ? new Promise((_, reject) => { fail = reject; }) : null));
    await open({ domain: "demo", project: "core" });
    await click(button("Export PDF…", dialog()!));
    const strip = dialog()!.querySelector<HTMLElement>(".wiki-build")!;
    expect(strip.textContent).toContain("Exporting the PDF");
    await click(button("Cancel", strip));
    expect(invoke).toHaveBeenCalledWith("pdf_export_cancel");
    expect(button("Cancelling…", strip).disabled).toBe(true);
    await act(async () => fail("Export cancelled."));
    await settle();
    expect(useToasts.getState().items.map((t) => [t.text, t.kind])).toEqual([["Export cancelled.", "info"]]);
    expect(dialog()!.querySelector(".wiki-build")).toBeNull();
    expect(dialog()).not.toBeNull(); // still open, to try again
  });

  it("links the tabs to their panel and moves between them with the arrow keys", async () => {   // PDF1-H12
    await open({ domain: "demo" });
    const tabs = [...document.querySelectorAll<HTMLElement>("[role=tab]")];
    const panel = document.querySelector<HTMLElement>("[role=tabpanel]")!;
    expect(tabs.map((t) => t.tabIndex)).toEqual([0, -1]);
    expect(tabs[0].getAttribute("aria-controls")).toBe(panel.id);
    expect(panel.getAttribute("aria-labelledby")).toBe(tabs[0].id);
    tabs[0].focus();
    await act(async () => { tabs[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    await settle();
    const now = [...document.querySelectorAll<HTMLElement>("[role=tab]")];
    expect(now[1].getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(now[1]);
    expect(document.querySelector("[role=tabpanel]")!.getAttribute("aria-labelledby")).toBe(now[1].id);
    // The option groups are native radios, which the arrow keys move through.
    await act(async () => now[0].click());
    await act(async () => radio("Notes you pick").click());
    expect(radio("By reference").type).toBe("radio");
    expect(radio("By reference").name).toBe(radio("By search").name);
  });

  it("keeps each tab's choices when switching tabs", async () => {   // PDF1-H4
    await open({ domain: "demo" });
    await act(async () => radio("Notes you pick").click());
    await type(dialog()!.querySelector<HTMLInputElement>(".pdf-group input:not([type])")!, "wiki work");
    await click(document.querySelectorAll<HTMLElement>("[role=tab]")[1]);
    const form = () => [...document.querySelectorAll("fieldset")].find((f) => f.textContent?.startsWith("New document"))!;
    await type(form().querySelector("input")!, "q4-review");
    await click(document.querySelectorAll<HTMLElement>("[role=tab]")[0]);
    expect(radio("Notes you pick").checked).toBe(true);
    expect(dialog()!.querySelector<HTMLInputElement>(".pdf-group input:not([type])")!.value).toBe("wiki work");
    await click(document.querySelectorAll<HTMLElement>("[role=tab]")[1]);
    expect(form().querySelector("input")!.value).toBe("q4-review");
  });

  it("goes back to the Template tab when agent documents go away, and stays there", async () => {   // PDF1-H13
    await open({ tab: "agent", domain: "demo" });
    expect(document.querySelector(".pdf-docs")).not.toBeNull();
    await act(async () => useConnection.setState({ capabilities: { pdf: { version: 1 } } }));
    await settle();
    expect(document.querySelector("[role=tab]")).toBeNull();
    expect(document.querySelector(".pdf-docs")).toBeNull();
    expect(radio("Decision log")).toBeTruthy();
    await act(async () => useConnection.setState({ capabilities: { pdf: { version: 1, agent: 1 } } }));
    await settle();
    expect(document.querySelector("[role=tab][aria-selected=true]")!.textContent).toBe("From a template");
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
    expect(row.textContent).toContain("4 sections, 1 stale, 1 pending, $1.25 spent");
    await click(button("Export PDF…", row));
    expect(sent("pdf_agent_export")).toEqual([{ domain: "demo", name: "hm-brief", look }]);
  });

  it("exports a document only once it has written sections, and shows a row's error", async () => {   // PDF1-H5, PDF1-H10
    documents = [
      { ...doc, name: "outline", title: "Outline only", sections: 3, stale: 0, pending: 3 },
      { ...doc, name: "newer", title: "Newer", sections: 3, stale: 2, pending: 3, written: 2 },
      { name: "broken", title: null, request: null, project: null, sections: 0, stale: 0, pending: 0, updated: null, cost_usd: 0, error: "the saved document is not valid JSON" },
    ];
    await openAgent();
    const rows = [...document.querySelectorAll(".pdf-docs li")];
    expect(button("Export PDF…", rows[0]).disabled).toBe(true);
    expect(button("Export PDF…", rows[0]).title).toContain("No section is written yet");
    expect(button("Export PDF…", rows[1]).disabled).toBe(false); // Living Memory's own count of written sections
    expect(rows[1].textContent).toContain("3 sections, 2 stale, 3 pending");
    expect(rows[2].textContent).toContain("broken");
    expect(rows[2].textContent).toContain("the saved document is not valid JSON");
    await click(button("Delete…", rows[2]));
    await click(button("Delete", document.querySelectorAll("[role=dialog]")[1]));
    expect(useToasts.getState().items.map((t) => t.text)).toContain("Deleted “broken”.");
  });

  it("holds every document build back while a wiki build runs", async () => {   // PDF1-H15
    useWikiBuild.setState({ running: { domain: "demo", project: "" }, progress: null, cancelling: false });
    await openAgent();
    const row = document.querySelector(".pdf-docs li")!;
    for (const b of [button("Rebuild…", row), button("Restructure…", row)]) {
      expect(b.disabled).toBe(true);
      expect(b.title).toBe("A wiki build is running. Wait for it to finish.");
    }
    const form = [...document.querySelectorAll("fieldset")].find((f) => f.textContent?.startsWith("New document"))!;
    await type(form.querySelector("input")!, "q4-review");
    await type(form.querySelector("textarea")!, "What changed");
    expect(button("Build…", form).disabled).toBe(true);
    expect(button("Build…", form).title).toBe("A wiki build is running. Wait for it to finish.");
  });

  it("keeps the new document's form when Rust refuses the build", async () => {   // PDF1-H4
    invoke.mockImplementation(async (cmd: string, args?: { dryRun?: boolean }) => {
      if (cmd === "pdf_agent_build") { if (args?.dryRun) return plan; throw "A wiki build is already running."; }
      return null;
    });
    await openAgent();
    const form = () => [...document.querySelectorAll("fieldset")].find((f) => f.textContent?.startsWith("New document"))!;
    await type(form().querySelector("input")!, "q4-review");
    await type(form().querySelector("textarea")!, "What changed this quarter");
    await click(button("Build…", form()));
    await click(button("Build", document.querySelectorAll<HTMLElement>("[role=dialog]")[1]));
    expect(useToasts.getState().items.map((t) => t.text)).toContain("Document build failed: A wiki build is already running.");
    expect(form().querySelector("input")!.value).toBe("q4-review");
    expect(form().querySelector("textarea")!.value).toBe("What changed this quarter");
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
    // Rust took the build, so the form is cleared for the next one.
    expect(form.querySelector("input")!.value).toBe("");
    expect(form.querySelector("textarea")!.value).toBe("");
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
