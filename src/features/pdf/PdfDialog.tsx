// Export PDF (PDF-1): memory printed as a PDF by Living Memory (`alm pdf`). The Template tab exports a project report, a decision
// log, a runbook handbook, notes picked by reference or search, or the whole wiki as a book. The Agent documents tab lists the saved
// documents an agent wrote from a request, builds new ones and rebuilds them (with the wiki's build dialog and progress strip), and
// exports them. The look (theme, paper, cover, contents) applies to both. Wiki > Export PDF, a note's menu and the palette open it.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { create } from "zustand";
import { useAgentWikiEnabled, useProjectsEnabled } from "../../lib/connection";
import { classify } from "../../lib/errors";
import { realProject } from "../../lib/folders";
import { domains } from "../../lib/lm";
import {
  DOC_NAME, EXPORT_CANCELLED, exportAgentPdf, exportPdf, PDF_PAPERS, PDF_TEMPLATES, pdfAgentDelete, pdfAgentList, pdfExportCancel, REQUEST_MAX,
  usePdfAgentCapable, usePdfCapable, writtenSections, type PdfDocumentRow, type PdfExportResult, type PdfLook, type PdfPaper, type PdfTemplate,
} from "../../lib/pdfExport";
import { currentTheme, THEMES, type Theme } from "../../lib/theme";
import { useApp } from "../../store";
import { Confirm, Modal } from "../../ui/Modal";
import { tabPanelProps, Tabs } from "../../ui/Page";
import { toast } from "../../ui/toast";
import { useShownEngines } from "../agents/engines";
import { domainOf } from "../executive/items";
import { projectsQuery } from "../projects/useProject";
import { cancelPdfBuild, startPdfBuild, usePdfBuild, useWikiBuild } from "../wiki/build";
import { BuildDialog, ProgressStrip, type DocTarget } from "../wiki/BuildUi";
import { usd } from "../wiki/wiki";

/** What an entry point fills in: the tab, the template, the domain and project, the notes picked by reference, the wiki edition, and
 *  whether retired notes are in (the wiki's Show retired). */
export interface PdfPreset { tab?: "template" | "agent"; template?: PdfTemplate; domain?: string; project?: string; refs?: string[]; agent?: boolean; archived?: boolean }

export const usePdfDialog = create<{ preset: PdfPreset | null; open: (preset?: PdfPreset) => void; close: () => void }>((set) => ({
  preset: null,
  open: (preset = {}) => set({ preset }),
  close: () => set({ preset: null }),
}));
export const openPdfDialog = (preset?: PdfPreset) => usePdfDialog.getState().open(preset);

/** Mounted once by the app: the dialog while it is asked for, and only when Living Memory can export PDFs. */
export function PdfDialogHost() {
  const preset = usePdfDialog((s) => s.preset);
  const close = usePdfDialog((s) => s.close);
  const on = usePdfCapable();
  return preset && on ? <PdfDialog preset={preset} onClose={close} /> : null;
}

const saved = (r: PdfExportResult) => `Saved the PDF to ${r.path}${r.pages ? ` (${r.pages} page${r.pages === 1 ? "" : "s"})` : ""}`;
/** References typed or pasted with new lines or commas between them. Not spaces: an exact title is a reference too (PDF1-H7). */
export const splitRefs = (text: string) => text.split(/[\n,]+/).map((r) => r.trim()).filter(Boolean);

/** The Template tab's choices and the new-document form. They live in the dialog, so switching tabs keeps them (PDF1-H4). */
interface TemplateForm { template: PdfTemplate; by: "refs" | "query"; refsText: string; query: string; agent: boolean; archived: boolean }
interface DocForm { name: string; request: string; query: string }
const NO_DOC: DocForm = { name: "", request: "", query: "" };
const TABS_ID = "pdf-export";

/** An export, or its Cancel, that fails. A cancelled export is told quietly. */
const failed = (e: unknown) => {
  const message = classify(e).message;
  toast(message, message === EXPORT_CANCELLED ? "info" : "error");
};

export function PdfDialog({ preset, onClose }: { preset: PdfPreset; onClose: () => void }) {
  const agentOn = usePdfAgentCapable();
  // The tab shown follows the capability: without agent documents it is the Template tab, and the pick goes back to it (PDF1-H13).
  const [tabPick, setTabPick] = useState<"template" | "agent">(preset.tab === "agent" ? "agent" : "template");
  useEffect(() => { if (!agentOn) setTabPick("template"); }, [agentOn]);
  const tab = agentOn ? tabPick : "template";
  // The domain and project start from the entry point, else from the project picked in the top bar (in its own domain).
  const topSlug = useApp((s) => realProject(s.project));
  const appDomain = useApp((s) => s.domain);
  const registry = useQuery({ ...projectsQuery(), enabled: useProjectsEnabled() });
  const known = useQuery({ queryKey: ["domains"], queryFn: domains });
  const fallback = appDomain ?? known.data?.domains[0]?.name ?? "";
  const topProject = registry.data?.projects.find((p) => p.slug === topSlug);
  const [domainPick, setDomainPick] = useState<string | null>(preset.domain ?? null);
  const domain = domainPick ?? (topSlug ? domainOf(topProject, fallback) : fallback);
  // Notes picked by reference are not narrowed to a project.
  const [projectPick, setProjectPick] = useState<string | null>(preset.project ?? (preset.refs ? "" : null));
  const project = projectPick ?? topSlug ?? "";
  const projects = (registry.data?.projects ?? []).filter((p) => domainOf(p, domain) === domain);
  const [look, setLook] = useState<PdfLook>({ theme: currentTheme(), paper: "letter", cover: false, contents: false });
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  // A project report needs a project, so with none picked the dialog starts on the decision log (PDF1-H2).
  const [form, setForm] = useState<TemplateForm>(() => ({
    template: preset.template ?? (project ? "project" : "decisions"),
    by: preset.refs?.length ? "refs" : "query",
    refsText: (preset.refs ?? []).join("\n"),
    query: "",
    agent: !!preset.agent,
    archived: !!preset.archived,
  }));
  const [doc, setDoc] = useState<DocForm>(NO_DOC);
  // Notes picked by reference are not narrowed to a project, so the Project field goes away (PDF1-H15).
  const byRefs = tab === "template" && form.template === "notes" && form.by === "refs";
  /** Run one export: the dialog is busy until it ends, and its strip offers Cancel meanwhile (PDF1-H6). */
  const exporting = async (run: () => Promise<PdfExportResult | null>, then?: () => void) => {
    setBusy(true);
    setCancelling(false);
    try {
      const r = await run();
      if (r) { toast(saved(r)); then?.(); }
    } catch (e) { failed(e); }
    finally { setBusy(false); setCancelling(false); }
  };
  const cancelExport = () => {
    setCancelling(true);
    pdfExportCancel().catch((e: unknown) => { setCancelling(false); failed(e); });
  };
  const fields = <LookFields look={look} onChange={setLook} />;

  return (
    <Modal title="Export PDF" onClose={onClose} locked={busy}>
      <div className="pdf-fields">
        <label className="field"><span>Domain</span>
          <select value={domain} onChange={(e) => { setDomainPick(e.target.value); setProjectPick(""); }} aria-label="Domain">
            {!domain && <option value="">Choose a domain…</option>}
            {known.data?.domains.map((d) => <option key={d.name} value={d.name}>{d.name}</option>)}
            {domain && !known.data?.domains.some((d) => d.name === domain) && <option value={domain}>{domain}</option>}
          </select>
        </label>
        {!byRefs && (
          <label className="field"><span>Project</span>
            <select value={project} onChange={(e) => setProjectPick(e.target.value)} aria-label="Project">
              <option value="">Whole domain</option>
              {projects.map((p) => <option key={p.slug} value={p.slug}>{p.name}</option>)}
              {project && !projects.some((p) => p.slug === project) && <option value={project}>{project}</option>}
            </select>
          </label>
        )}
      </div>
      {busy && <ProgressStrip label="Exporting the PDF" progress={null} cancelling={cancelling} onCancel={cancelExport} />}
      {agentOn && (
        <Tabs label="What to export" value={tab} onChange={setTabPick} idBase={TABS_ID}
          items={[{ id: "template", label: "From a template" }, { id: "agent", label: "Agent documents" }]} />
      )}
      <div {...(agentOn ? tabPanelProps(TABS_ID, tab) : {})}>
        {tab === "template"
          ? <TemplateTab form={form} setForm={setForm} domain={domain} project={project} busy={busy} onClose={onClose}
            onExport={(r) => void exporting(() => exportPdf({ domain, look, ...r }), onClose)}>
            {fields}
          </TemplateTab>
          : <AgentTab form={doc} setForm={setDoc} domain={domain} project={project} busy={busy}
            onExport={(name) => void exporting(() => exportAgentPdf(domain, name, look))}>
            {fields}
          </AgentTab>}
      </div>
    </Modal>
  );
}

/** The look of the PDF: theme (the app's current one first), paper, and the optional cover and contents pages. */
function LookFields({ look, onChange }: { look: PdfLook; onChange: (look: PdfLook) => void }) {
  const set = (part: Partial<PdfLook>) => onChange({ ...look, ...part });
  return (
    <fieldset className="pdf-group">
      <legend>Look</legend>
      <div className="pdf-fields">
        <label className="field"><span>Theme</span>
          <select value={look.theme} onChange={(e) => set({ theme: e.target.value as Theme })}>
            {THEMES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
          </select>
        </label>
        <label className="field"><span>Paper</span>
          <select value={look.paper} onChange={(e) => set({ paper: e.target.value as PdfPaper })}>
            {PDF_PAPERS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
        </label>
      </div>
      <label className="check"><input type="checkbox" checked={look.cover} onChange={(e) => set({ cover: e.target.checked })} />Cover page</label>
      <label className="check"><input type="checkbox" checked={look.contents} onChange={(e) => set({ contents: e.target.checked })} />Contents page</label>
    </fieldset>
  );
}

type Export = Omit<Parameters<typeof exportPdf>[0], "domain" | "look">;

function TemplateTab({ form, setForm, domain, project, busy, onClose, onExport, children }: {
  form: TemplateForm; setForm: (update: (f: TemplateForm) => TemplateForm) => void; domain: string; project: string; busy: boolean;
  onClose: () => void; onExport: (r: Export) => void; children: ReactNode;
}) {
  const agentWikiOn = useAgentWikiEnabled();
  const set = (part: Partial<TemplateForm>) => setForm((f) => ({ ...f, ...part }));
  const { template, by, refsText, query, agent, archived } = form;
  const notes = template === "notes";
  const byRefs = notes && by === "refs";
  const agentWiki = template === "wiki" && agent && agentWikiOn;
  const refs = splitRefs(refsText);
  const needsProject = template === "project" && !project;
  const ready = !!domain && !needsProject && (!notes || (byRefs ? refs.length > 0 : !!query.trim()));

  const run = () => onExport({
    template,
    project: byRefs ? undefined : project || undefined,
    ...(byRefs ? { refs } : notes ? { query } : {}),
    agent: agentWiki,
    // Notes by search honour it too (PDF1-H11): Living Memory filters retired notes before it limits the results.
    archived: !agentWiki && archived,
  });

  return (
    <>
      <fieldset className="pdf-group">
        <legend>Template</legend>
        {PDF_TEMPLATES.map((t) => (
          <label key={t.id} className="check">
            <input type="radio" name="pdf-template" checked={template === t.id} onChange={() => set({ template: t.id })} />
            {t.label}<span className="muted small">{t.detail}</span>
          </label>
        ))}
      </fieldset>
      {needsProject && <p className="muted small">A project report needs a project. Pick one above.</p>}
      {notes && (
        <fieldset className="pdf-group">
          <legend>Notes</legend>
          <div className="pdf-choices">
            <label className="check"><input type="radio" name="pdf-notes-by" checked={by === "refs"} onChange={() => set({ by: "refs" })} />By reference</label>
            <label className="check"><input type="radio" name="pdf-notes-by" checked={by === "query"} onChange={() => set({ by: "query" })} />By search</label>
          </div>
          {byRefs ? (
            <label className="field"><span>References or exact titles, one per line or separated by commas</span>
              <textarea rows={3} value={refsText} onChange={(e) => set({ refsText: e.target.value })} placeholder="domain:1a2b3c4d" />
            </label>
          ) : (
            <label className="field"><span>Search</span>
              <input value={query} onChange={(e) => set({ query: e.target.value })} placeholder="What the notes are about" />
            </label>
          )}
        </fieldset>
      )}
      {template === "wiki" && agentWikiOn && (
        <fieldset className="pdf-group">
          <legend>Edition</legend>
          <div className="pdf-choices">
            <label className="check"><input type="radio" name="pdf-edition" checked={!agent} onChange={() => set({ agent: false })} />Structured</label>
            <label className="check"><input type="radio" name="pdf-edition" checked={agent} onChange={() => set({ agent: true })} />Agent-written</label>
          </div>
        </fieldset>
      )}
      {!agentWiki && <label className="check"><input type="checkbox" checked={archived} onChange={(e) => set({ archived: e.target.checked })} />Include retired notes</label>}
      {children}
      <div className="actions">
        <button onClick={onClose} disabled={busy}>Cancel</button>
        <button className="primary" onClick={run} disabled={!ready || busy}>{busy ? "Exporting…" : "Export PDF…"}</button>
      </div>
    </>
  );
}

/** Why a document build cannot start, or null: it runs on Claude Code, so it is off while the user keeps that engine hidden. */
const docBuildBlocked = (claudeShown: boolean) => (claudeShown ? null : "Claude Code is hidden in Settings. Show it again to build PDF documents.");

interface Planning { doc: DocTarget; hasEdition: boolean; restructure: boolean; project: string }

const WIKI_BUILDING = "A wiki build is running. Wait for it to finish.";

function AgentTab({ form, setForm, domain, project, busy, onExport, children }: {
  form: DocForm; setForm: (form: DocForm) => void; domain: string; project: string; busy: boolean; onExport: (name: string) => void; children: ReactNode;
}) {
  const client = useQueryClient();
  const docs = useQuery({ queryKey: ["pdf-docs", domain], queryFn: () => pdfAgentList(domain), enabled: !!domain });
  const build = usePdfBuild();
  // One paid build runs at a time, so a wiki build in the slot holds every document build back (PDF1-H15).
  const wikiBuilding = useWikiBuild((s) => !!s.running);
  const blocked = docBuildBlocked(useShownEngines().shows("claude")) ?? (wikiBuilding ? WIKI_BUILDING : null);
  const [planning, setPlanning] = useState<Planning | null>(null);
  const [deleting, setDeleting] = useState<PdfDocumentRow | null>(null);
  const { name, request, query } = form;
  const set = (part: Partial<DocForm>) => setForm({ ...form, ...part });
  const taken = !!docs.data?.some((d) => d.name === name);
  const nameProblem = !name ? null : !DOC_NAME.test(name) ? "Use lowercase letters, digits and hyphens (at most 48)." : taken ? "A document has this name; rebuild it from the list." : null;
  const canBuild = !build.running && !blocked;

  const remove = async (d: PdfDocumentRow) => {
    setDeleting(null);
    try {
      await pdfAgentDelete(domain, d.name);
      toast(`Deleted “${d.title || d.name}”.`);
    } catch (e) { toast(classify(e).message, "error"); }
    client.invalidateQueries({ queryKey: ["pdf-docs"] });
  };
  const start = (p: Planning, restructure: boolean) => {
    setPlanning(null);
    // The new-document form is cleared once Rust has taken the build; a refused build keeps it (PDF1-H4).
    void startPdfBuild(client, domain, p.doc.name, { ...p.doc.request, restructure }, p.hasEdition ? undefined : () => setForm(NO_DOC));
  };

  return (
    <>
      {build.running && (
        <ProgressStrip label={`Building the ${build.running.name} document`} progress={build.progress} cancelling={build.cancelling} onCancel={cancelPdfBuild} />
      )}
      {blocked && <p className="muted small">{blocked}</p>}
      {docs.isLoading ? <p className="muted">Loading the saved documents…</p>
        : docs.error ? <p className="error">{classify(docs.error).message}</p>
        : !docs.data?.length ? <p className="muted">No agent documents in {domain || "this domain"} yet.</p>
        : (
          <ul className="pdf-docs" aria-label="Agent documents">
            {docs.data.map((d) => {
              const written = writtenSections(d);
              return (
              <li key={d.name}>
                <b>{d.title || d.name}</b>
                {d.request && <span className="muted small">{d.request}</span>}
                {d.error && <span className="error small">{d.error}</span>}
                <span className="small">
                  {d.sections} section{d.sections === 1 ? "" : "s"}{d.stale ? `, ${d.stale} stale` : ""}{d.pending ? `, ${d.pending} pending` : ""}, {usd(d.cost_usd)} spent{d.project ? `, project ${d.project}` : ""}
                </span>
                <div className="actions">
                  <button onClick={() => setPlanning({ doc: { name: d.name, request: {} }, hasEdition: true, restructure: false, project: d.project ?? "" })} disabled={!canBuild}
                    title={blocked ?? "Rewrite the sections whose sources changed, and place new notes"}>Rebuild…</button>
                  <button onClick={() => setPlanning({ doc: { name: d.name, request: {} }, hasEdition: true, restructure: true, project: d.project ?? "" })} disabled={!canBuild}
                    title={blocked ?? "Plan the sections again"}>Restructure…</button>
                  {/* Only written sections print, so a document with none has nothing to export yet (PDF1-H10). */}
                  <button onClick={() => onExport(d.name)} disabled={busy || written === 0}
                    title={written === 0 ? "No section is written yet. Build the document first." : undefined}>Export PDF…</button>
                  <button className="danger-text" onClick={() => setDeleting(d)}>Delete…</button>
                </div>
              </li>
              );
            })}
          </ul>
        )}
      <fieldset className="pdf-group">
        <legend>New document</legend>
        <label className="field"><span>Name</span>
          <input value={name} onChange={(e) => set({ name: e.target.value.trim() })} placeholder="project-brief" aria-invalid={!!nameProblem} />
        </label>
        {nameProblem && <p className="error small">{nameProblem}</p>}
        <label className="field"><span>What should the document say?</span>
          <textarea rows={4} maxLength={REQUEST_MAX} value={request} onChange={(e) => set({ request: e.target.value })}
            placeholder="A two-page brief on the wiki work for a new team member" />
        </label>
        <label className="field"><span>Search to draw notes from (optional)</span>
          <input value={query} onChange={(e) => set({ query: e.target.value })} />
        </label>
        <p className="muted small">The agent reads notes that match the request{project ? <>, within the <b>{project}</b> project</> : ""}. Building is billed to your Claude account; the next step shows the calls and the budget first.</p>
        <div className="actions">
          <button className="primary" disabled={!name || !!nameProblem || !request.trim() || !canBuild} title={blocked ?? undefined}
            onClick={() => setPlanning({ doc: { name, request: { request, project: project || undefined, query: query || undefined } }, hasEdition: false, restructure: false, project })}>
            Build…
          </button>
        </div>
      </fieldset>
      {children}
      {planning && (
        <BuildDialog domain={domain} project={planning.project} hasEdition={planning.hasEdition} doc={planning.doc} restructure={planning.restructure}
          onClose={() => setPlanning(null)} onStart={(restructure) => start(planning, restructure)} />
      )}
      {deleting && (
        <Confirm title={`Delete “${deleting.title || deleting.name}”`} action="Delete" danger
          message={<p>The saved document and its sections are removed. PDFs you exported stay where you saved them.</p>}
          onAnswer={(yes) => (yes ? void remove(deleting) : setDeleting(null))} />
      )}
    </>
  );
}
