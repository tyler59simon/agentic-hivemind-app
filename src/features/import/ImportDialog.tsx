// Import from OneNote (DOCOS-1F): pick section exports, see the pages they hold, pick where they go, import, then read
// the report, save it as a page or undo the import. Opened from the palette and the notebook menus (`useImportIntent`).
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { create } from "zustand";
import { Modal } from "../../ui/Modal";
import { toast } from "../../ui/toast";
import { classify } from "../../lib/errors";
import { importClose, importPick, type ImportKind } from "../../lib/importer";
import { notebooksQuery, treeQuery } from "../../lib/notebooks";
import { createUnique, openPage } from "../notes/actions";
import { ImportStopped, planImport, reportText, runImport, undoImport, type ImportPlan, type ImportReport, type UndoResult } from "./run";

export const useImportIntent = create<{ target: { notebook: string; folder: string } | null; open: (notebook: string, folder?: string) => void; close: () => void }>((set) => ({
  target: null,
  open: (notebook, folder = "") => set({ target: { notebook, folder } }),
  close: () => set({ target: null }),
}));

type Step =
  | { at: "choose"; reading?: boolean }
  | { at: "preview"; plan: ImportPlan }
  | { at: "running"; plan: ImportPlan; done: number; total: number }
  | { at: "report"; report: ImportReport; stopped?: string; undone?: UndoResult; busy?: boolean };

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

export function ImportDialog() {
  const target = useImportIntent((s) => s.target);
  const closeIntent = useImportIntent((s) => s.close);
  const client = useQueryClient();
  const [kind, setKind] = useState<ImportKind>("mht");
  const [step, setStep] = useState<Step>({ at: "choose" });
  const [notebook, setNotebook] = useState("");
  const [folder, setFolder] = useState("");
  const notebooks = useQuery({ ...notebooksQuery(), enabled: !!target });
  const tree = useQuery({ ...treeQuery(notebook), enabled: !!target && !!notebook });
  const session = step.at === "preview" || step.at === "running" ? step.plan.session : null;

  useEffect(() => {
    setStep({ at: "choose" });
    setNotebook(target?.notebook ?? "");
    setFolder(target?.folder ?? "");
  }, [target?.notebook, target?.folder]);
  if (!target) return null;

  const close = () => {
    if (session) void importClose(session).catch(() => undefined);
    closeIntent();
  };
  const fail = (e: unknown) => toast(classify(e).message, "error");
  const refresh = () => client.invalidateQueries({ queryKey: ["notebook-tree", notebook] });

  const pick = async () => {
    setStep({ at: "choose", reading: true });
    try {
      const picked = await importPick(kind);
      if (!picked) { setStep({ at: "choose" }); return; }
      try {
        setStep({ at: "preview", plan: await planImport(picked) });
      } catch (e) {
        void importClose(picked.session).catch(() => undefined);
        throw e;
      }
    } catch (e) {
      setStep({ at: "choose" });
      fail(e);
    }
  };

  const run = async (plan: ImportPlan) => {
    const total = plan.sections.reduce((n, s) => n + s.pages.length, 0);
    setStep({ at: "running", plan, done: 0, total });
    try {
      const report = await runImport(plan, notebook, folder, (done) => setStep({ at: "running", plan, done, total }));
      setStep({ at: "report", report });
    } catch (e) {
      if (e instanceof ImportStopped) setStep({ at: "report", report: e.report, stopped: e.message });
      else { setStep({ at: "preview", plan }); fail(e); }
    } finally {
      void importClose(plan.session).catch(() => undefined);
      void refresh();
    }
  };

  const undo = async (report: ImportReport) => {
    setStep({ at: "report", report, busy: true });
    try {
      setStep({ at: "report", report, undone: await undoImport(report) });
    } catch (e) {
      setStep({ at: "report", report });
      fail(e);
    } finally {
      void refresh();
    }
  };

  const saveReport = async (report: ImportReport, undone?: UndoResult) => {
    try {
      const path = await createUnique(report.notebook, folder, "OneNote import report", reportText(report, undone));
      void refresh();
      openPage({ notebook: report.notebook, path });
      close();
    } catch (e) {
      fail(e);
    }
  };

  const folders = (tree.data?.entries ?? []).filter((e) => e.kind === "dir" && !e.path.split("/").some((p) => p.startsWith("."))).map((e) => e.path);
  const busy = step.at === "running" || (step.at === "choose" && !!step.reading) || (step.at === "report" && !!step.busy);

  return (
    <Modal title="Import from OneNote" onClose={close} locked={busy} wide>
      {step.at === "choose" && (
        <form className="form" onSubmit={(e) => { e.preventDefault(); if (!busy) void pick(); }}>
          <p>In OneNote for Windows, export a section with File, Export, Section, then pick Single File Web Page (.mht) or Word Document (.docx). Each OneNote page becomes a Markdown page; the export files are not changed.</p>
          <fieldset className="field">
            <legend>Export format</legend>
            <label><input type="radio" name="import-kind" checked={kind === "mht"} onChange={() => setKind("mht")} /> Single File Web Page (.mht)</label>
            <label><input type="radio" name="import-kind" checked={kind === "docx"} onChange={() => setKind("docx")} /> Word Document (.docx)</label>
          </fieldset>
          <div className="actions">
            <button type="button" onClick={close} disabled={busy}>Cancel</button>
            <button className="primary" disabled={busy}>{busy ? "Reading…" : "Choose files…"}</button>
          </div>
        </form>
      )}
      {step.at === "preview" && (
        <form className="form" onSubmit={(e) => { e.preventDefault(); if (notebook) void run(step.plan); }}>
          <label className="field"><span>Notebook</span>
            <select value={notebook} onChange={(e) => { setNotebook(e.target.value); setFolder(""); }}>
              {(notebooks.data ?? []).map((nb) => <option key={nb.id} value={nb.id}>{nb.title}</option>)}
            </select>
          </label>
          <label className="field"><span>Folder</span>
            <select value={folder} onChange={(e) => setFolder(e.target.value)}>
              <option value="">Top of the notebook</option>
              {folder && !folders.includes(folder) && <option value={folder}>{folder}</option>}
              {folders.map((f) => <option key={f} value={f}>{f}</option>)}
            </select>
          </label>
          <p>Each section becomes a folder. A name that is taken gets a number.</p>
          <ul className="plain-list" aria-label="Pages to import">
            {step.plan.sections.map((s) => (
              <li key={s.name}><strong>{s.name}</strong>: {plural(s.pages.length, "page")}{s.pages.length ? ` (${s.pages.slice(0, 8).map((p) => p.title).join(", ")}${s.pages.length > 8 ? ", …" : ""})` : ""}</li>
            ))}
          </ul>
          {step.plan.warnings.length > 0 && <Warnings lines={step.plan.warnings} />}
          <div className="actions">
            <button type="button" onClick={() => { void importClose(step.plan.session).catch(() => undefined); setStep({ at: "choose" }); }}>Back</button>
            <button className="primary" disabled={!notebook || !step.plan.sections.some((s) => s.pages.length)}>Import</button>
          </div>
        </form>
      )}
      {step.at === "running" && (
        <div className="form" role="status">
          <p>Importing page {Math.min(step.done + 1, step.total).toLocaleString()} of {step.total.toLocaleString()}…</p>
          <progress max={step.total} value={step.done} aria-label="Import progress" />
        </div>
      )}
      {step.at === "report" && (
        <div className="form">
          {step.stopped && <p className="error">The import stopped: {step.stopped}</p>}
          <p>{plural(step.report.pages.length, "page")} imported{step.report.folders.length ? ` into ${step.report.folders.join(", ")}` : ""}.</p>
          {step.report.warnings.length > 0 && <Warnings lines={step.report.warnings} />}
          {step.undone && (
            <>
              <p>Undone: {plural(step.undone.removed.length, "file")} moved to the notebook's trash.</p>
              {step.undone.kept.length > 0 && (
                <ul className="plain-list" aria-label="Kept">
                  {step.undone.kept.map((k) => <li key={k.path}>Kept <code>{k.path}</code>: {k.why}</li>)}
                </ul>
              )}
            </>
          )}
          <div className="actions">
            <button type="button" onClick={() => void saveReport(step.report, step.undone)} disabled={busy}>Save report as page</button>
            {!step.undone && step.report.created.length > 0 && <button type="button" className="danger-text" onClick={() => void undo(step.report)} disabled={busy}>{busy ? "Undoing…" : "Undo import"}</button>}
            <button className="primary" onClick={close} disabled={busy}>Close</button>
          </div>
        </div>
      )}
    </Modal>
  );
}

function Warnings({ lines }: { lines: string[] }) {
  return (
    <>
      <p>Left out or changed:</p>
      <ul className="plain-list" aria-label="Left out or changed">{lines.map((line, i) => <li key={`${i}:${line}`}>{line}</li>)}</ul>
    </>
  );
}
