// PDF-1: the capability gate, and what the PDF wrappers send to Rust (exports and builds) and to the bridge (saved documents).
import { describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
const { exportAgentPdf, exportPdf, pdfAgentBuild, pdfAgentCancel, pdfAgentDelete, pdfAgentList, pdfAgentRunning, pdfAgentShow, pdfCapable } = await import("./pdfExport");
const { setTransport } = await import("./lm");

const look = { theme: "emerald" as const, paper: "a4" as const, cover: true, contents: false };

describe("the pdf capability", () => {
  it("is on only from version 1 of Living Memory's pdf capability", () => {
    expect(pdfCapable(undefined)).toBe(false);
    expect(pdfCapable({})).toBe(false);
    expect(pdfCapable({ wiki_agent: { version: 1 } })).toBe(false);
    expect(pdfCapable({ pdf: { version: 0 } })).toBe(false);
    expect(pdfCapable({ pdf: { version: 1, templates: ["project"], paper: ["letter", "a4"], agent: 1 } })).toBe(true);
    expect(pdfCapable({ pdf: { version: 2 } })).toBe(true);
  });
});

describe("exports and builds go to Rust", () => {
  it("sends a template export with nulls for what was left out and the look as given", async () => {
    invoke.mockResolvedValue(null);
    expect(await exportPdf({ domain: "demo", template: "project", look })).toBeNull();
    expect(invoke).toHaveBeenLastCalledWith("pdf_export", { domain: "demo", template: "project", project: null, refs: [], query: null, agent: false, archived: false, look });
    await exportPdf({ domain: "demo", template: "notes", project: "core", refs: ["demo:a", "demo:b"], query: "  wiki ", archived: true, look });
    expect(invoke).toHaveBeenLastCalledWith("pdf_export", { domain: "demo", template: "notes", project: "core", refs: ["demo:a", "demo:b"], query: "wiki", agent: false, archived: true, look });
    await exportAgentPdf("demo", "hm-brief", look);
    expect(invoke).toHaveBeenLastCalledWith("pdf_agent_export", { domain: "demo", name: "hm-brief", look });
  });

  it("sends a build or its dry run, and asks for the running one and a cancel", async () => {
    invoke.mockResolvedValue(null);
    await pdfAgentBuild("demo", "hm-brief", { request: " a brief ", project: "core", query: "", restructure: false }, true);
    expect(invoke).toHaveBeenLastCalledWith("pdf_agent_build", { domain: "demo", name: "hm-brief", request: "a brief", project: "core", refs: [], query: null, restructure: false, dryRun: true });
    await pdfAgentBuild("demo", "hm-brief", { restructure: true }, false);
    expect(invoke).toHaveBeenLastCalledWith("pdf_agent_build", { domain: "demo", name: "hm-brief", request: null, project: null, refs: [], query: null, restructure: true, dryRun: false });
    await pdfAgentRunning();
    expect(invoke).toHaveBeenLastCalledWith("pdf_agent_running");
    await pdfAgentCancel();
    expect(invoke).toHaveBeenLastCalledWith("pdf_agent_cancel");
  });
});

describe("saved documents go through the bridge", () => {
  it("lists and shows as a viewer, and deletes as the main actor", async () => {
    const asked: string[][] = [];
    setTransport(async (_cmd, a) => {
      const argv = a.argv as string[];
      asked.push(argv);
      const result = argv[2] === "list" ? { ok: true, documents: [{ name: "hm-brief" }] } : argv[2] === "show" ? { ok: true, document: { name: "hm-brief" } } : { ok: true, name: "hm-brief" };
      return { exit_code: 0, error: null, result };
    });
    expect(await pdfAgentList("demo")).toEqual([{ name: "hm-brief" }]);
    expect(await pdfAgentShow("demo", "hm-brief")).toEqual({ name: "hm-brief" });
    expect(await pdfAgentDelete("demo", "hm-brief")).toEqual({ ok: true, name: "hm-brief" });
    expect(asked).toEqual([
      ["pdf", "agent", "list", "--domain", "demo", "--actor", "viewer"],
      ["pdf", "agent", "show", "hm-brief", "--domain", "demo", "--actor", "viewer"],
      ["pdf", "agent", "delete", "hm-brief", "--domain", "demo"],
    ]);
  });
});
