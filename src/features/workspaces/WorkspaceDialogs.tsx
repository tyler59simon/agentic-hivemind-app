// Named workspaces (DOCOS-1H C): the dialogs behind the palette commands and the Settings list. One host in the main window
// shows whichever is asked for. Save, rename and delete ask a name or a pick first; opening asks when it would lose text.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { create } from "zustand";
import { classify } from "../../lib/errors";
import { Confirm, Modal } from "../../ui/Modal";
import { toast } from "../../ui/toast";
import { NeedsApproval, WorkspaceExistsError, deleteWorkspace, lostOnOpen, openWorkspace, renameWorkspace, saveWorkspace, workspacesQuery } from "../../workspace/named";
import { useWorkspace } from "../../workspace/store";

type Ask =
  | { kind: "save" }
  | { kind: "pick"; then: "open" | "rename" | "delete" }
  | { kind: "rename"; name: string }
  | { kind: "delete"; name: string }
  | { kind: "open"; name: string; lost: string[] };

/** `opened` counts the workspaces opened, so a page that sits in front (Settings) can step aside. */
export const useWorkspaceDialog = create<{ ask: Ask | null; opened: number; show: (ask: Ask | null) => void }>((set) => ({ ask: null, opened: 0, show: (ask) => set({ ask }) }));
const show = (ask: Ask | null) => useWorkspaceDialog.getState().show(ask);

const fail = (e: unknown) => toast(classify(e).message, "error");

/** Open a workspace, after asking when that would lose text the workspace does not keep. */
export function startOpen(name: string) {
  const lost = lostOnOpen(useWorkspace.getState());
  if (lost.length) { show({ kind: "open", name, lost }); return; }
  void runOpen(name, []);
}

/** `approved` is what the user agreed to lose. If more would be lost by now, the question is asked again with the new list. */
async function runOpen(name: string, approved: string[]) {
  try {
    const { skipped } = await openWorkspace(name, approved);
    useWorkspaceDialog.setState((s) => ({ opened: s.opened + 1 }));
    toast(skipped ? `Opened ${name}. ${skipped} tab${skipped === 1 ? " is" : "s are"} open in another window and left out.` : `Opened ${name}.`, skipped ? "warn" : "info");
  } catch (e) {
    if (e instanceof NeedsApproval) show({ kind: "open", name, lost: e.lost });
    else fail(e);
  }
}

function SaveDialog() {
  const loading = useQuery(workspacesQuery()).isLoading;
  const [name, setName] = useState("");
  const [replace, setReplace] = useState(false);
  // The write checks the name against the list as it is then, so a list that was still loading cannot be written over.
  const save = async (over: boolean) => {
    try { await saveWorkspace(name, { replace: over }); toast(`Saved workspace ${name.trim()}.`); show(null); } catch (e) {
      if (e instanceof WorkspaceExistsError) setReplace(true); else fail(e);
    }
  };
  const submit = () => void save(false);
  if (replace) {
    return <Confirm title="Replace workspace?" message={<p>A workspace named {name.trim()} exists. Replace it with the layout now?</p>} action="Replace" danger
      onAnswer={(yes) => { setReplace(false); if (yes) void save(true); }} />;
  }
  return (
    <Modal title="Save workspace" onClose={() => show(null)}>
      <form onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <label className="field"><span>Name</span><input autoFocus value={name} maxLength={80} onChange={(e) => setName(e.target.value)} /></label>
        <p className="muted small">Saves the tabs and panes of this window, with the tabs in other windows added to it. Saving under an existing name replaces that workspace.</p>
        <div className="actions">
          <button type="button" onClick={() => show(null)}>Cancel</button>
          <button type="submit" className="primary" disabled={!name.trim() || loading}>Save</button>
        </div>
      </form>
    </Modal>
  );
}

const TITLES = { open: "Open workspace", rename: "Rename workspace", delete: "Delete workspace" };

function PickDialog({ then }: { then: "open" | "rename" | "delete" }) {
  const list = useQuery(workspacesQuery());
  const choose = (name: string) => { if (then === "open") { show(null); startOpen(name); } else show({ kind: then, name }); };
  return (
    <Modal title={TITLES[then]} onClose={() => show(null)}>
      {list.isLoading ? <p className="muted">Loading…</p> : !list.data?.length ? <p className="muted">There are no saved workspaces. Use Save workspace first.</p> : (
        <ul className="workspace-pick">
          {list.data.map((w) => <li key={w.name}><button type="button" onClick={() => choose(w.name)}>{w.name}</button></li>)}
        </ul>
      )}
      <div className="actions"><button type="button" onClick={() => show(null)}>Cancel</button></div>
    </Modal>
  );
}

function RenameDialog({ name }: { name: string }) {
  const [to, setTo] = useState(name);
  const go = async () => { try { await renameWorkspace(name, to); show(null); } catch (e) { fail(e); } };
  return (
    <Modal title="Rename workspace" onClose={() => show(null)}>
      <form onSubmit={(e) => { e.preventDefault(); void go(); }}>
        <label className="field"><span>New name for {name}</span><input autoFocus value={to} maxLength={80} onChange={(e) => setTo(e.target.value)} onFocus={(e) => e.currentTarget.select()} /></label>
        <div className="actions">
          <button type="button" onClick={() => show(null)}>Cancel</button>
          <button type="submit" className="primary" disabled={!to.trim() || to.trim() === name}>Rename</button>
        </div>
      </form>
    </Modal>
  );
}

/** Mounted once in the main window. */
export function WorkspaceDialogs() {
  const ask = useWorkspaceDialog((s) => s.ask);
  const client = useQueryClient();
  if (!ask) return null;
  switch (ask.kind) {
    case "save": return <SaveDialog />;
    case "pick": return <PickDialog then={ask.then} />;
    case "rename": return <RenameDialog name={ask.name} />;
    case "delete":
      return <Confirm title="Delete workspace?" message={<p>Delete the workspace {ask.name}? The tabs it lists are not touched.</p>} action="Delete" danger
        onAnswer={(yes) => { show(null); if (yes) deleteWorkspace(ask.name).then(() => client.invalidateQueries({ queryKey: ["workspaces"] }), fail); }} />;
    case "open":
      return <Confirm title="Open workspace?" message={<><p>Opening {ask.name} replaces the tabs in this window.</p>{ask.lost.map((l) => <p key={l}>{l}</p>)}</>} action="Open" danger
        onAnswer={(yes) => { show(null); if (yes) void runOpen(ask.name, ask.lost); }} />;
  }
}

/** Settings: the saved workspaces, with Open, Rename and Delete for each. */
export function WorkspacesSection() {
  const list = useQuery(workspacesQuery());
  return (
    <section className="settings workspaces" aria-labelledby="workspaces-title">
      <h2 id="workspaces-title">Workspaces</h2>
      {!list.data?.length ? <p className="muted small">No saved workspaces. Run Save workspace from the palette (Ctrl+P) to keep the tabs and panes of this window under a name.</p> : (
        <ul>
          {list.data.map((w) => (
            <li key={w.name}>
              <strong>{w.name}</strong>{w.saved && <span className="muted small"> · saved {new Date(w.saved).toLocaleString()}</span>}{" "}
              <button type="button" onClick={() => startOpen(w.name)}>Open</button>{" "}
              <button type="button" onClick={() => show({ kind: "rename", name: w.name })}>Rename</button>{" "}
              <button type="button" className="danger-text" onClick={() => show({ kind: "delete", name: w.name })}>Delete</button>
            </li>
          ))}
        </ul>
      )}
      <p className="muted small">A workspace keeps the tabs and panes of the main window. Tabs open in other windows are saved with it, and opening a workspace never reopens those windows.</p>
    </section>
  );
}
