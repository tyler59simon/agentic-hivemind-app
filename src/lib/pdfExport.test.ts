// PDF-1: the capability gate, and what the PDF wrappers send to Rust (exports and builds) and to the bridge (saved documents).
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import type { PdfAgentExportResult, PdfDocumentRow, PdfTemplateExportResult } from "./pdfExport";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
const { exportAgentPdf, exportPdf, pdfAgentBuild, pdfAgentCancel, pdfAgentDelete, pdfAgentList, pdfAgentRunning, pdfAgentShow, pdfCapable, pdfExportCancel, writtenSections } = await import("./pdfExport");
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
    await pdfExportCancel();
    expect(invoke).toHaveBeenLastCalledWith("pdf_export_cancel");   // PDF1-H6
  });

  // PDF1-H5: a template export reports its template, a saved document's export its name (Living Memory's `_write` label).
  it("types each export's result as Living Memory reports it", () => {
    expectTypeOf(exportPdf).returns.resolves.toEqualTypeOf<PdfTemplateExportResult | null>();
    expectTypeOf(exportAgentPdf).returns.resolves.toEqualTypeOf<PdfAgentExportResult | null>();
    expectTypeOf<PdfAgentExportResult>().toHaveProperty("name").toEqualTypeOf<string>();
    expectTypeOf<PdfAgentExportResult>().not.toHaveProperty("template");
    expectTypeOf<PdfDocumentRow["title"]>().toEqualTypeOf<string | null>();
    expectTypeOf<PdfDocumentRow["error"]>().toEqualTypeOf<string | undefined>();
  });
});

describe("a saved document's written sections (PDF1-H10)", () => {
  const row = { name: "d", title: "D", request: "r", project: null, sections: 5, stale: 1, pending: 3, updated: null, cost_usd: 0 };
  it("are Living Memory's count when it reports one, else the sections not pending", () => {
    expect(writtenSections({ ...row, written: 4 })).toBe(4);
    expect(writtenSections(row)).toBe(2);
    expect(writtenSections({ ...row, sections: 2, pending: 2 })).toBe(0);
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
