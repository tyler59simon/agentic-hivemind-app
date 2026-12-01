import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { discard, keyOf } from "../../documents/store";
import { useFolderPolicyEnabled, useLevelsEnabled } from "../../lib/connection";
import { classify } from "../../lib/errors";
import { domains, type Visibility } from "../../lib/lm";
import { dailyPatch, type StoredDaily } from "./daily";
import { metaQuery, removeNotebook, renameNotebook, setNotebookMeta, vaultQuery, type Notebook, type NotebookMeta, type VaultInfo } from "../../lib/notebooks";
import { indexRebuild, statusQuery } from "../../lib/noteindex";
import { useApp } from "../../store";
import { Modal } from "../../ui/Modal";
import { toast } from "../../ui/toast";
import { useWorkspace } from "../../workspace/store";
import { progressLine, useIndexState } from "../search/indexState";
import { domainForFolder, forgetFolder, REACH_TEXT, setFolderReach, stricter, type ReachChange } from "./reach";
import { scheduleReconcile } from "./reconcile";

interface Reach { visibility: Visibility; private: boolean }

/** Agent reach and Private (NS-2C). `onChange` gets only the field the user touched (R2-P1). With one level per folder
 *  (`levels`, `docs.folder_policy` 4) Private is the first of three levels and the Private checkbox goes. */
export function ReachFields({ value, onChange, levels = false }: { value: Reach; onChange: (v: Partial<Reach>) => void; levels?: boolean }) {
  const choices: Visibility[] = levels ? ["private", "searchable", "injectable"] : ["hidden", "searchable", "injectable"];
  return (
    <fieldset className="field reach">
      <legend>Agent reach</legend>
      {choices.map((v) => (
        <label key={v} className="check"><input type="radio" name="reach" checked={value.visibility === v} onChange={() => onChange({ visibility: v })} />
          <span><b>{REACH_TEXT[v].label}.</b> {REACH_TEXT[v].text}</span></label>
      ))}
      {!levels && <label className="check"><input type="checkbox" checked={value.private} onChange={(e) => onChange({ private: e.target.checked })} />
        <span><b>Private.</b> Hivemind's AI features and every Living Memory search and prompt leave this notebook out. It is not file
          protection: an agent whose working folder holds the files can still read them with its own tools.</span></label>}
    </fieldset>
  );
}

const unregistered = (nb: Notebook) => !nb.domain;

/** The search index of a folder notebook: how many pages it holds, how far a scan is, and Rebuild index (NS-4A). */
function IndexFields({ notebook }: { notebook: Notebook }) {
  const status = useQuery({ ...statusQuery(), refetchInterval: false });
  const progress = useIndexState((s) => s.progress) ?? status.data ?? null;
  const pages = status.data?.notebooks.find((n) => n.id === notebook.id)?.pages ?? 0;
  const running = progress?.state === "scanning";
  const rebuild = () => indexRebuild(notebook.id).catch((e) => toast(classify(e).message, "error"));
  return (
    <div className="field">
      <span>Search index</span>
      <p className="muted small">
        {status.isLoading ? "Reading the index…" : `${pages.toLocaleString()} ${pages === 1 ? "page is" : "pages are"} searchable.`}
        {running && ` ${progressLine(progress)}.`}
        {progress?.error && !running && <span className="error"> {progress.error}</span>}
      </p>
      <div className="actions"><button onClick={rebuild} disabled={running}>Rebuild index</button></div>
      <p className="muted small">The index is made from the files and can be rebuilt at any time. Deleting it loses nothing.</p>
    </div>
  );
}

/** Daily notes and templates (NS-7A): where daily pages live, how they are named and what they start from. A folder
 *  notebook's templates folder and inbox page are its own fields above. A blank field falls back to the vault's Obsidian
 *  setting, then to the default. */
export function DailyFields({ value, onChange }: { value: StoredDaily; onChange: (v: StoredDaily) => void }) {
  const field = (key: keyof StoredDaily, label: string, hint: string) => (
    <label className="field">
      <span>{label}</span>
      <input value={(value[key] as string | null | undefined) ?? ""} placeholder={hint} onChange={(e) => onChange({ ...value, [key]: e.target.value })} />
    </label>
  );
  return (
    <fieldset className="field daily-fields">
      <legend>Daily notes</legend>
      {field("folder", "Daily notes folder", "Daily")}
      {field("format", "Date format", "YYYY-MM-DD")}
      {field("template", "Daily template page", "Templates/Daily")}
      <p className="muted small">Formats use YYYY, MM, DD, ddd, ww and [text] as Obsidian does; a / makes folders. A folder notebook that is an Obsidian vault uses the vault's daily note settings until these are set.</p>
    </fieldset>
  );
}

const ATTACHMENT_PLACES: Record<string, string> = { "/": "the notebook's root folder", ".": "the page's own folder", "./": "the page's own folder" };

/** What Hivemind read from an Obsidian vault's `.obsidian` folder (NS-9A). Read-only: Hivemind never changes those files, and an
 *  attachments folder set above wins over the vault's. */
export function VaultFields({ info }: { info: VaultInfo }) {
  const place = ATTACHMENT_PLACES[info.attachmentFolderPath];
  const found = (yes: boolean) => (yes ? "found" : "not found");
  return (
    <fieldset className="field vault-fields">
      <legend>Read from Obsidian</legend>
      <ul className="plain-list">
        <li>Attachment folder: {place ? place : <code>{info.attachmentFolderPath}</code>}</li>
        <li>New links: {info.useMarkdownLinks ? "Markdown links" : "wiki links"}, {info.newLinkFormat} path</li>
        <li>Update links when a page moves: {info.alwaysUpdateLinks ? "always" : "ask first"}</li>
        <li>Daily notes settings: {found(info.dailyNotes)}</li>
        <li>Templates settings: {found(info.templates)}</li>
      </ul>
      <p className="muted small">This folder is an Obsidian vault. Hivemind follows these settings and never writes to <code>.obsidian</code>. Change them in Obsidian.</p>
    </fieldset>
  );
}

/** Close every tab of a notebook, dropping their documents and drafts. */
function closeNotebookTabs(id: string) {
  const ws = useWorkspace.getState();
  for (const pane of ws.panes) {
    for (const tab of pane.tabs) {
      if (tab.kind === "file" && tab.file?.notebook === id) { discard(keyOf(tab.file)); ws.closeTab(pane.id, tab.id); }
    }
  }
}

/** A folder notebook's name, folders and agent reach. Settings other than the name and reach are kept in the notebook's
 *  `.hivemind/notebook.json`; reach goes to Living Memory first (NS-2C). */
export function NotebookSettings({ notebook, onClose }: { notebook: Notebook; onClose: () => void }) {
  const client = useQueryClient();
  const meta = useQuery(metaQuery(notebook.id));
  const vault = useQuery(vaultQuery(notebook.id));
  // Agent reach needs Living Memory's folder policy, not only notebook pages (Codex review of 32fee20, C1).
  const docs = useFolderPolicyEnabled();
  const levels = useLevelsEnabled();
  const known = useQuery({ queryKey: ["domains"], queryFn: domains, enabled: docs });
  const fallback = useApp((s) => s.domain);
  const [title, setTitle] = useState(notebook.title);
  const [form, setForm] = useState<NotebookMeta | null>(null);
  const [dailyForm, setDailyForm] = useState<StoredDaily | null>(null);
  const [edits, setEdits] = useState<Partial<Reach>>({});
  const [domain, setDomain] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(false);
  const values = form ?? meta.data ?? {};
  // The stricter of Hivemind's copy and the sidecar, as Living Memory judges it.
  const current = stricter(notebook, (meta.data ?? {}) as Partial<Reach>, levels);
  const shown = { ...current, ...edits };
  const memoryDomains = known.data?.domains ?? [];
  const chosenDomain = domain ?? notebook.domain ?? domainForFolder(notebook.path, memoryDomains, fallback) ?? "";
  const storedDaily = (meta.data?.daily && typeof meta.data.daily === "object" ? meta.data.daily : {}) as StoredDaily;
  const field = (key: "attachments" | "templates" | "inbox", label: string, hint: string) => (
    <label className="field">
      <span>{label}</span>
      <input value={(values[key] as string | undefined) ?? ""} placeholder={hint} onChange={(e) => setForm({ ...values, [key]: e.target.value })} />
    </label>
  );

  const save = async () => {
    setBusy(true);
    try {
      if (title.trim() && title.trim() !== notebook.title) {
        await renameNotebook(notebook.id, title.trim());
        scheduleReconcile([notebook.id], client);   // the title agents see follows (docs.folder_policy 3)
      }
      if (form) {
        const patch: NotebookMeta = {};
        for (const key of ["attachments", "templates", "inbox"] as const) {
          const v = (form[key] as string | undefined)?.trim().replace(/\\/g, "/");
          // An empty field removes the setting (null deletes the key in Rust's merge).
          if (v !== (meta.data?.[key] ?? undefined)) patch[key] = v ? v : null;
        }
        if (Object.keys(patch).length) await setNotebookMeta(notebook.id, patch);
      }
      // The daily settings are one object; the fields the dialog does not show are kept as they are.
      if (dailyForm) {
        const next = dailyPatch(meta.data?.daily, dailyForm);
        await setNotebookMeta(notebook.id, { daily: Object.keys(next).length ? next : null });
      }
      // Only what the user changed goes to Living Memory, so a privacy decision made elsewhere while this dialog was open
      // stays (Codex review of 32fee20, P3). A folder never registered keeps what Living Memory holds for it, or becomes
      // searchable.
      // Every field the user touched is sent, even one set back to what the dialog showed: what Living Memory holds may
      // have changed since (Codex review of dd4c1b0, R3-P1). Untouched fields are never sent (R2-P1).
      // With one level per folder (docs.folder_policy 4) a folder opens only with `--no-private`, sent when this dialog showed
      // it as private. A level picked while it showed the folder open leaves a folder made private since then private.
      const opening = levels && (edits.visibility === "searchable" || edits.visibility === "injectable");
      const change: ReachChange = opening && current.private ? { ...edits, private: false } : edits;
      if (docs && (Object.keys(change).length || domain !== null || unregistered(notebook))) {
        if (!chosenDomain) throw new Error("Pick the memory domain agents find this notebook from.");
        const policy = await setFolderReach(notebook, chosenDomain, change);
        if (opening && policy.private) toast(`${notebook.title} stayed private: it was made private after this dialog opened. Open its settings again to change that.`, "warn");
      }
      client.invalidateQueries({ queryKey: ["notebooks"] });
      client.invalidateQueries({ queryKey: ["notebook-meta", notebook.id] });
      client.invalidateQueries({ queryKey: ["daily-settings", notebook.id] });
      onClose();
    } catch (e) {
      toast(classify(e).message, "error");
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    try {
      await removeNotebook(notebook.id);
      closeNotebookTabs(notebook.id);
      client.invalidateQueries({ queryKey: ["notebooks"] });
      toast(`Removed ${notebook.title} from Hivemind. Its files are untouched.`);
      // Living Memory forgets it too; a hidden or private folder stays out of agents' reach (NS-2C).
      if (docs && !unregistered(notebook)) {
        await forgetFolder(notebook).catch((e) => toast(`Living Memory still lists ${notebook.title} for agent search: ${classify(e).message}`, "warn"));
      }
      onClose();
    } catch (e) {
      toast(classify(e).message, "error");
      setBusy(false);
    }
  };

  return (
    <Modal title="Notebook settings" onClose={onClose} locked={busy}>
      <div className="form">
        <label className="field"><span>Name</span><input value={title} onChange={(e) => setTitle(e.target.value)} /></label>
        <p className="muted small">Folder: <code>{notebook.path}</code></p>
        {field("attachments", "Attachments folder", "attachments")}
        {field("templates", "Templates folder", "Templates")}
        {field("inbox", "Inbox page", "Inbox.md")}
        <DailyFields value={dailyForm ?? storedDaily} onChange={setDailyForm} />
        <p className="muted small">These are kept in <code>.hivemind/notebook.json</code> inside the notebook, so they travel with the folder.</p>
        {vault.data?.vault && <VaultFields info={vault.data} />}
        <IndexFields notebook={notebook} />
        {docs ? (
          <>
            <ReachFields value={shown} levels={levels} onChange={(e) => setEdits((was) => ({ ...was, ...e }))} />
            <label className="field">
              <span>Agents find it from the domain</span>
              <select value={chosenDomain} onChange={(e) => setDomain(e.target.value)}>
                {!chosenDomain && <option value="">Pick a domain</option>}
                {memoryDomains.map((d) => <option key={d.name} value={d.name}>{d.name}</option>)}
              </select>
            </label>
            {unregistered(notebook) && <p className="muted small">Living Memory has not registered this folder yet, so agents do not search it. Save to register it.</p>}
          </>
        ) : <p className="muted small">Agent reach needs a newer Living Memory (with folder notebook policy).</p>}
      </div>
      {removing ? (
        <div className="banner warn">
          Remove this notebook from Hivemind? Its folder and files stay where they are; unsaved edits in its open pages are dropped.
          <div className="actions"><button onClick={() => setRemoving(false)}>Cancel</button><button className="danger" onClick={remove} disabled={busy}>Remove</button></div>
        </div>
      ) : (
        <div className="actions">
          <button className="danger-text ghost" onClick={() => setRemoving(true)}>Remove from Hivemind…</button>
          <span className="fill" />
          <button onClick={onClose} disabled={busy}>Cancel</button>
          <button className="primary" onClick={save} disabled={busy}>Save</button>
        </div>
      )}
    </Modal>
  );
}
