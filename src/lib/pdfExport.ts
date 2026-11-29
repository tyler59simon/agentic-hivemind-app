// PDF documents from memory (PDF-1): `alm pdf`. Exports and builds run in Rust as Living Memory processes of their own
// (`src-tauri/src/doc_export.rs`), since printing can take a minute and a build many; the saved agent documents are listed, read and
// deleted through the bridge. `src/lib/pdf.ts` is something else: the PDF viewer's file access.
import { invoke } from "@tauri-apps/api/core";
import { useConnection } from "./connection";
import { run, type Capabilities } from "./lm";
import type { Theme } from "./theme";
import type { WikiBuildDone, WikiBuildEvent, WikiBuildPlan, WikiBuildResult } from "./wiki";

export type PdfTemplate = "project" | "decisions" | "runbooks" | "notes" | "wiki";
export type PdfPaper = "letter" | "a4";

/** The templates in the order the dialog offers them. */
export const PDF_TEMPLATES: { id: PdfTemplate; label: string; detail: string }[] = [
  { id: "project", label: "Project report", detail: "a project's notes, with its open work" },
  { id: "decisions", label: "Decision log", detail: "decisions and preferences" },
  { id: "runbooks", label: "Runbook handbook", detail: "the runbooks" },
  { id: "notes", label: "Notes you pick", detail: "notes by reference or by a search" },
  { id: "wiki", label: "Whole wiki as a book", detail: "the structured or the agent-written edition" },
];
export const PDF_PAPERS: { id: PdfPaper; label: string }[] = [{ id: "letter", label: "Letter" }, { id: "a4", label: "A4" }];

/** Whether the connected Living Memory has `pdf` (the `pdf` capability, version 1 or later). Every PDF entry point hides without it. */
export const pdfCapable = (capabilities: Capabilities | undefined) => (capabilities?.pdf?.version ?? 0) >= 1;
export const usePdfCapable = () => useConnection((s) => pdfCapable(s.capabilities));
/** Whether it also builds saved agent documents (`pdf agent`). */
export const usePdfAgentCapable = () => useConnection((s) => pdfCapable(s.capabilities) && (s.capabilities?.pdf?.agent ?? 0) >= 1);

/** How the PDF looks. Rust checks the theme and the paper; the cover and contents pages are off unless asked for. */
export interface PdfLook { theme: Theme; paper: PdfPaper; cover: boolean; contents: boolean }

/** What both exports report (Contract 3). */
interface PdfExportFields {
  ok: true; domain: string; project?: string | null; path: string; format: "pdf";
  theme: Theme; paper: PdfPaper; chapters: number; sections: number; diagrams: number; pages?: number;
  browser?: { name: string; path: string };
}
/** What `pdf export` reports: the template it printed. */
export interface PdfTemplateExportResult extends PdfExportFields { template: PdfTemplate }
/** What `pdf agent export` reports: the saved document's name, and no template. */
export interface PdfAgentExportResult extends PdfExportFields { name: string }
export type PdfExportResult = PdfTemplateExportResult | PdfAgentExportResult;

export interface PdfExportRequest {
  domain: string; template: PdfTemplate; project?: string; refs?: string[]; query?: string;
  /** The agent-written wiki edition (the wiki template only). */
  agent?: boolean; archived?: boolean; look: PdfLook;
}

/** Export memory as a PDF from a template: Rust asks where with a native dialog, has Living Memory print it, and opens it.
 *  Resolves with Living Memory's result, or null when the dialog was cancelled. */
export const exportPdf = (r: PdfExportRequest) => invoke<PdfTemplateExportResult | null>("pdf_export", {
  domain: r.domain, template: r.template, project: r.project || null, refs: r.refs ?? [], query: r.query?.trim() || null,
  agent: !!r.agent, archived: !!r.archived, look: r.look,
});

/** Export a saved agent document as a PDF, as `exportPdf` does. */
export const exportAgentPdf = (domain: string, name: string, look: PdfLook) => invoke<PdfAgentExportResult | null>("pdf_agent_export", { domain, name, look });

/** Stop the export that is printing; it then fails with `EXPORT_CANCELLED`. */
export const pdfExportCancel = () => invoke<void>("pdf_export_cancel");
/** Rust's error for a cancelled export. */
export const EXPORT_CANCELLED = "Export cancelled.";

/** One saved agent document, as `pdf agent list` reports it. `stale` counts written sections whose sources changed; `pending` counts
 *  the sections a build would write; `written` (newer Living Memory) the sections with text. A document Living Memory cannot read
 *  comes with `error` and no title, request or date. */
export interface PdfDocumentRow {
  name: string; title: string | null; request: string | null; project: string | null; sections: number; stale: number; pending: number;
  written?: number; updated: string | null; cost_usd: number; error?: string;
}
/** The sections with text, which an export prints. Without `written`, the sections not pending: a stale section counts as pending,
 *  so this can count too few, never too many. */
export const writtenSections = (d: PdfDocumentRow) => d.written ?? Math.max(0, d.sections - d.pending);

const domainArgs = (domain: string) => ["--domain", domain];
export const pdfAgentList = (domain: string) =>
  run<{ ok: true; documents: PdfDocumentRow[] }>(["pdf", "agent", "list", ...domainArgs(domain), "--actor", "viewer"]).then((r) => r.documents);
/** The saved document as Living Memory keeps it (its request, scope, outline, sections and revisions). */
export const pdfAgentShow = (domain: string, name: string) =>
  run<{ ok: true; document: Record<string, unknown> }>(["pdf", "agent", "show", name, ...domainArgs(domain), "--actor", "viewer"]).then((r) => r.document);
export const pdfAgentDelete = (domain: string, name: string) => run<{ ok: true; name: string }>(["pdf", "agent", "delete", name, ...domainArgs(domain)]);

/** A saved document's name: what Living Memory accepts. */
export const DOC_NAME = /^[a-z0-9][a-z0-9-]{0,47}$/;
/** The longest request Living Memory takes. */
export const REQUEST_MAX = 2000;

/** What a build reads: the request (needed the first time; a new one needs `restructure`), and what bounds the notes it searches. */
export interface PdfBuildRequest { request?: string; project?: string; refs?: string[]; query?: string; restructure: boolean }
/** A dry run's plan, as the wiki's: its calls are the outline, the placement and one per section (counted as `pages`). */
export type PdfBuildPlan = WikiBuildPlan & { name: string };
/** A finished build, as the wiki's, plus the document's name and the new notes it placed. */
export type PdfBuildResult = WikiBuildResult & { name: string; placed: string[] };
/** One progress line (`pdf-build-progress`); its `scope` is the document's name and `page` the section's id. */
export type PdfBuildEvent = WikiBuildEvent;
/** `pdf-build-done`. */
export type PdfBuildDone = Omit<WikiBuildDone, "result"> & { result?: PdfBuildResult };

/** Build or rebuild a saved agent document. A dry run returns the plan and spends nothing; a real build returns when it is over and
 *  reports `pdf-build-progress` and `pdf-build-done` meanwhile. One paid build (wiki or document) runs at a time. */
export function pdfAgentBuild(domain: string, name: string, r: PdfBuildRequest, dryRun: true): Promise<PdfBuildPlan>;
export function pdfAgentBuild(domain: string, name: string, r: PdfBuildRequest, dryRun: false): Promise<PdfBuildResult>;
export function pdfAgentBuild(domain: string, name: string, r: PdfBuildRequest, dryRun: boolean) {
  return invoke("pdf_agent_build", {
    domain, name, request: r.request?.trim() || null, project: r.project || null, refs: r.refs ?? [], query: r.query?.trim() || null,
    restructure: r.restructure, dryRun,
  });
}
/** Stop the running document build. The sections it already wrote are kept. */
export const pdfAgentCancel = () => invoke<void>("pdf_agent_cancel");
/** The document build running now (`scope` is its name), or null. */
export const pdfAgentRunning = () => invoke<{ domain: string; scope: string } | null>("pdf_agent_running");
