// Rename a tag of notebook pages in every notebook (OBS-1 stage D2): type the new name, see how many pages and occurrences change
// (and whether it merges into a tag that exists), then apply. Pages that are open change as unsaved edits; the others are written
// on disk, each only while it still has the bytes the preview read.
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { classify } from "../../lib/errors";
import { INDEX_KEY } from "../../lib/noteindex";
import { Modal } from "../../ui/Modal";
import { toast } from "../../ui/toast";
import { applyTagRename, planTagRename, refuseName, type TagPlan } from "../tags/rename";
import { appTagIo } from "../tags/renameIo";

const pages = (n: number) => `${n} page${n === 1 ? "" : "s"}`;
const times = (n: number) => `${n} time${n === 1 ? "" : "s"}`;

/** The one-line account of a finished rename, for a toast. */
export function summary(plan: Pick<TagPlan, "from" | "to">, done: { updated: unknown[]; edited: unknown[]; skipped: unknown[] }): string {
  const parts = [`Renamed #${plan.from} to #${plan.to} in ${pages(done.updated.length + done.edited.length)}`];
  if (done.edited.length) parts.push(`${done.edited.length} open ${done.edited.length === 1 ? "page is" : "pages are"} changed but not saved yet`);
  if (done.skipped.length) parts.push(`${pages(done.skipped.length)} left alone (changed since the preview or not ready)`);
  return `${parts.join("; ")}.`;
}

export function RenamePageTag({ tag, onClose }: { tag: string; onClose: () => void }) {
  const client = useQueryClient();
  const [name, setName] = useState(tag);
  const [plan, setPlan] = useState<TagPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refused = name.trim() ? refuseName(tag, name) : "Type the new name.";

  const preview = async () => {
    setBusy(true); setError(null);
    try { setPlan(await planTagRename(tag, name, appTagIo())); } catch (e) { setError(classify(e).message); } finally { setBusy(false); }
  };
  const apply = async () => {
    if (!plan) return;
    setBusy(true); setError(null);
    try {
      const done = await applyTagRename(plan, appTagIo());
      toast(summary(plan, done), done.skipped.length ? "warn" : "info");
      // The index reads the written pages a moment after they change.
      void client.invalidateQueries({ queryKey: [INDEX_KEY] });
      setTimeout(() => void client.invalidateQueries({ queryKey: [INDEX_KEY] }), 1500);
      onClose();
    } catch (e) { setError(classify(e).message); setBusy(false); }
  };

  return (
    <Modal title={`Rename #${tag}`} onClose={onClose} locked={busy}>
      {!plan ? (
        <>
          <p>Every page in every notebook that uses <code>#{tag}</code>, or a tag below it, gets the new name, in the text and in the front matter <code>tags</code>.</p>
          <label>New name <input autoFocus value={name} placeholder="new/name" onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !refused && !busy) void preview(); }} /></label>
          {name.trim() && refused && <p className="error small">{refused}</p>}
          {error && <p className="error small">{error}</p>}
          <div className="actions"><button onClick={onClose}>Cancel</button><button className="primary" disabled={!!refused || busy} onClick={() => void preview()}>Preview…</button></div>
        </>
      ) : (
        <>
          <p>
            <code>#{plan.from}</code> becomes <code>#{plan.to}</code> in {pages(plan.pages.length)}: {times(plan.inline)} in the text and {times(plan.front)} in front matter.
          </p>
          {plan.children.length > 0 && <p className="muted small">Tags below it follow: {plan.children.map((c) => `#${c}`).join(", ")}.</p>}
          {plan.merged > 0 && <p role="note"><strong>This merges:</strong> <code>#{plan.to}</code> is already used by {pages(plan.merged)}, and the renamed pages join them.</p>}
          {plan.pages.some((p) => p.open) && <p className="muted small">Open pages change as unsaved edits. Save them to keep the change.</p>}
          {plan.unchanged > 0 && <p className="muted small">{pages(plan.unchanged)} show the tag only where it is not a tag (in code, say) and stay as they are.</p>}
          {plan.skipped.length > 0 && (
            <div className="warn-box">
              <p>{pages(plan.skipped.length)} cannot be changed:</p>
              <ul>{plan.skipped.map((s) => <li key={`${s.notebook}:${s.path}`}>{s.path}: {s.why}</li>)}</ul>
            </div>
          )}
          {plan.pages.length > 0 && (
            <ul className="small">{plan.pages.slice(0, 8).map((p) => <li key={`${p.notebook}:${p.path}`}>{p.path} <span className="muted">({p.inline + p.front})</span></li>)}{plan.pages.length > 8 && <li className="muted">and {plan.pages.length - 8} more</li>}</ul>
          )}
          {error && <p className="error small">{error}</p>}
          <div className="actions">
            <button onClick={() => setPlan(null)} disabled={busy}>Back</button>
            <button className="primary" disabled={busy || plan.pages.length === 0} onClick={() => void apply()}>{busy ? "Renaming…" : `Rename in ${pages(plan.pages.length)}`}</button>
          </div>
        </>
      )}
    </Modal>
  );
}
