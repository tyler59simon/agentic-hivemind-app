// Export PDF (PDF-1): memory printed as a PDF by Living Memory (`alm pdf`). The Template tab exports a project report, a decision
// log, a runbook handbook, notes picked by reference or search, or the whole wiki as a book. The Agent documents tab lists the saved
// documents an agent wrote from a request, builds new ones and rebuilds them (with the wiki's build dialog and progress strip), and
// exports them. The look (theme, paper, cover, contents) applies to both. Wiki > Export PDF, a note's menu and the palette open it.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { create } from "zustand";
import { useAgentWikiEnabled, useProjectsEnabled } from "../../lib/connection";
import { classify } from "../../lib/errors";
import { realProject } from "../../lib/folders";
import { domains } from "../../lib/lm";
import {
  DOC_NAME, exportAgentPdf, exportPdf, PDF_PAPERS, PDF_TEMPLATES, pdfAgentDelete, pdfAgentList, REQUEST_MAX, usePdfAgentCapable, usePdfCapable,
  type PdfDocumentRow, type PdfExportResult, type PdfLook, type PdfPaper, type PdfTemplate,
} from "../../lib/pdfExport";
import { currentTheme, THEMES, type Theme } from "../../lib/theme";
import { useApp } from "../../store";
import { Confirm, Modal } from "../../ui/Modal";
import { Tabs } from "../../ui/Page";
import { toast } from "../../ui/toast";
import { useShownEngines } from "../agents/engines";
import { domainOf } from "../executive/items";
import { projectsQuery } from "../projects/useProject";
import { cancelPdfBuild, startPdfBuild, usePdfBuild } from "../wiki/build";
import { BuildDialog, ProgressStrip, type DocTarget } from "../wiki/BuildUi";
import { usd } from "../wiki/wiki";

/** What an entry point fills in: the tab, the template, the domain and project, the notes picked by reference, the wiki edition. */
export interface PdfPreset { tab?: "template" | "agent"; template?: PdfTemplate; domain?: string; project?: string; refs?: string[]; agent?: boolean }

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
/** References typed or pasted with spaces, commas or new lines between them. */
const splitRefs = (text: string) => text.split(/[\s,]+/).filter(Boolean);

export function PdfDialog({ preset, onClose }: { preset: PdfPreset; onClose: () => void }) {
  const agentOn = usePdfAgentCapable();
  const [tab, setTab] = useState<"template" | "agent">(preset.tab === "agent" && agentOn ? "agent" : "template");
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
        <label className="field"><span>Project</span>
          <select value={project} onChange={(e) => setProjectPick(e.target.value)} aria-label="Project">
            <option value="">Whole domain</option>
            {projects.map((p) => <option key={p.slug} value={p.slug}>{p.name}</option>)}
            {project && !projects.some((p) => p.slug === project) && <option value={project}>{project}</option>}
          </select>
        </label>
      </div>
      {agentOn && (
        <Tabs label="What to export" value={tab} onChange={setTab}
          items={[{ id: "template", label: "From a template" }, { id: "agent", label: "Agent documents" }]} />
      )}
      {tab === "template"
        ? <TemplateTab preset={preset} domain={domain} project={project} look={look} busy={busy} setBusy={setBusy} onDone={onClose}>
          <LookFields look={look} onChange={setLook} />
        </TemplateTab>
        : <AgentTab domain={domain} project={project} look={look} busy={busy} setBusy={setBusy}>
          <LookFields look={look} onChange={setLook} />
        </AgentTab>}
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

interface TabProps { domain: string; project: string; look: PdfLook; busy: boolean; setBusy: (busy: boolean) => void; children: ReactNode }

function TemplateTab({ preset, domain, project, look, busy, setBusy, onDone, children }: TabProps & { preset: PdfPreset; onDone: () => void }) {
  const agentWikiOn = useAgentWikiEnabled();
  const [template, setTemplate] = useState<PdfTemplate>(preset.template ?? "project");
  const [by, setBy] = useState<"refs" | "query">(preset.refs?.length ? "refs" : "query");
  const [refsText, setRefsText] = useState((preset.refs ?? []).join("\n"));
  const [query, setQuery] = useState("");
  const [agent, setAgent] = useState(!!preset.agent);
  const [archived, setArchived] = useState(false);
  const notes = template === "notes";
  const byRefs = notes && by === "refs";
  const agentWiki = template === "wiki" && agent && agentWikiOn;
  const refs = splitRefs(refsText);
  const ready = !!domain && (!notes || (byRefs ? refs.length > 0 : !!query.trim()));

  const run = async () => {
    setBusy(true);
    try {
      const r = await exportPdf({
        domain, template, look,
        project: byRefs ? undefined : project || undefined,
        ...(byRefs ? { refs } : notes ? { query } : {}),
        agent: agentWiki,
        archived: !agentWiki && archived,
      });
      if (r) { toast(saved(r)); onDone(); }
    } catch (e) { toast(classify(e).message, "error"); }
    finally { setBusy(false); }
  };

  return (
    <>
      <fieldset className="pdf-group">
        <legend>Template</legend>
        {PDF_TEMPLATES.map((t) => (
          <label key={t.id} className="check">
            <input type="radio" name="pdf-template" checked={template === t.id} onChange={() => setTemplate(t.id)} />
            {t.label}<span className="muted small">{t.detail}</span>
          </label>
        ))}
      </fieldset>
      {notes && (
        <fieldset className="pdf-group">
          <legend>Notes</legend>
          <div className="segmented compact" role="radiogroup" aria-label="Pick notes">
            <button role="radio" aria-checked={by === "refs"} className={by === "refs" ? "on" : ""} onClick={() => setBy("refs")}>By reference</button>
            <button role="radio" aria-checked={by === "query"} className={by === "query" ? "on" : ""} onClick={() => setBy("query")}>By search</button>
          </div>
          {byRefs ? (
            <label className="field"><span>References, one per line or separated by spaces</span>
              <textarea rows={3} value={refsText} onChange={(e) => setRefsText(e.target.value)} placeholder="domain:1a2b3c4d" />
            </label>
          ) : (
            <label className="field"><span>Search</span>
              <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="What the notes are about" />
            </label>
          )}
        </fieldset>
      )}
      {template === "wiki" && agentWikiOn && (
        <div className="segmented compact" role="radiogroup" aria-label="Edition">
          <button role="radio" aria-checked={!agent} className={agent ? "" : "on"} onClick={() => setAgent(false)}>Structured</button>
          <button role="radio" aria-checked={agent} className={agent ? "on" : ""} onClick={() => setAgent(true)}>Agent-written</button>
        </div>
      )}
      {!agentWiki && <label className="check"><input type="checkbox" checked={archived} onChange={(e) => setArchived(e.target.checked)} />Include retired notes</label>}
      {children}
      <div className="actions">
        <button onClick={onDone} disabled={busy}>Cancel</button>
        <button className="primary" onClick={run} disabled={!ready || busy}>{busy ? "Exporting…" : "Export PDF…"}</button>
      </div>
    </>
  );
}

/** Why a document build cannot start, or null: it runs on Claude Code, so it is off while the user keeps that engine hidden. */
const docBuildBlocked = (claudeShown: boolean) => (claudeShown ? null : "Claude Code is hidden in Settings. Show it again to build PDF documents.");

interface Planning { doc: DocTarget; hasEdition: boolean; restructure: boolean; project: string }

function AgentTab({ domain, project, look, busy, setBusy, children }: TabProps) {
  const client = useQueryClient();
  const docs = useQuery({ queryKey: ["pdf-docs", domain], queryFn: () => pdfAgentList(domain), enabled: !!domain });
  const build = usePdfBuild();
  const blocked = docBuildBlocked(useShownEngines().shows("claude"));
  const [planning, setPlanning] = useState<Planning | null>(null);
  const [deleting, setDeleting] = useState<PdfDocumentRow | null>(null);
  const [name, setName] = useState("");
  const [request, setRequest] = useState("");
  const [query, setQuery] = useState("");
  const taken = !!docs.data?.some((d) => d.name === name);
  const nameProblem = !name ? null : !DOC_NAME.test(name) ? "Use lowercase letters, digits and hyphens (at most 48)." : taken ? "A document has this name; rebuild it from the list." : null;
  const canBuild = !build.running && !blocked;

  const exportDoc = async (d: PdfDocumentRow) => {
    setBusy(true);
    try {
      const r = await exportAgentPdf(domain, d.name, look);
      if (r) toast(saved(r));
    } catch (e) { toast(classify(e).message, "error"); }
    finally { setBusy(false); }
  };
  const remove = async (d: PdfDocumentRow) => {
    setDeleting(null);
    try {
      await pdfAgentDelete(domain, d.name);
      toast(`Deleted “${d.title}”.`);
    } catch (e) { toast(classify(e).message, "error"); }
    client.invalidateQueries({ queryKey: ["pdf-docs"] });
  };
  const start = (p: Planning, restructure: boolean) => {
    setPlanning(null);
    if (!p.hasEdition) { setName(""); setRequest(""); setQuery(""); }
    void startPdfBuild(client, domain, p.doc.name, { ...p.doc.request, restructure });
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
            {docs.data.map((d) => (
              <li key={d.name}>
                <b>{d.title || d.name}</b>
                <span className="muted small">{d.request}</span>
                <span className="small">
                  {d.sections} section{d.sections === 1 ? "" : "s"}{d.stale ? `, ${d.stale} stale` : ""}, {usd(d.cost_usd)} spent{d.project ? `, project ${d.project}` : ""}
                </span>
                <div className="actions">
                  <button onClick={() => setPlanning({ doc: { name: d.name, request: {} }, hasEdition: true, restructure: false, project: d.project ?? "" })} disabled={!canBuild}
                    title={blocked ?? "Rewrite the sections whose sources changed, and place new notes"}>Rebuild…</button>
                  <button onClick={() => setPlanning({ doc: { name: d.name, request: {} }, hasEdition: true, restructure: true, project: d.project ?? "" })} disabled={!canBuild}
                    title={blocked ?? "Plan the sections again"}>Restructure…</button>
                  <button onClick={() => void exportDoc(d)} disabled={busy || d.sections === 0}>Export PDF…</button>
                  <button className="danger-text" onClick={() => setDeleting(d)}>Delete…</button>
                </div>
              </li>
            ))}
          </ul>
        )}
      <fieldset className="pdf-group">
        <legend>New document</legend>
        <label className="field"><span>Name</span>
          <input value={name} onChange={(e) => setName(e.target.value.trim())} placeholder="project-brief" aria-invalid={!!nameProblem} />
        </label>
        {nameProblem && <p className="error small">{nameProblem}</p>}
        <label className="field"><span>What should the document say?</span>
          <textarea rows={4} maxLength={REQUEST_MAX} value={request} onChange={(e) => setRequest(e.target.value)}
            placeholder="A two-page brief on the wiki work for a new team member" />
        </label>
        <label className="field"><span>Search to draw notes from (optional)</span>
          <input value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        <p className="muted small">The agent reads notes that match the request{project ? <>, within the <b>{project}</b> project</> : ""}. Building is billed to your Claude account; the next step shows the calls and the budget first.</p>
        <div className="actions">
          <button className="primary" disabled={!name || !!nameProblem || !request.trim() || !canBuild}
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
