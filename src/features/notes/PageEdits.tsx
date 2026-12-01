// Notes > Agent edits (INBOX-1): the page edits agents proposed to folder notebooks (`alm doc propose --file`, CON-9), grouped
// by notebook, with edits to folders Hivemind does not have (or Living Memory no longer registers) under "Other folders".
import { useQuery } from "@tanstack/react-query";
import { NotebookPen } from "lucide-react";
import { useMemo } from "react";
import { useDocsEnabled } from "../../lib/connection";
import { classify } from "../../lib/errors";
import { allProposalsQuery, type DocProposalRow } from "../../lib/lm";
import { isMarkdown, notebooksQuery, type Notebook } from "../../lib/notebooks";
import { replaceIfStill, useApp } from "../../store";
import { useListKeys } from "../../ui/listKeys";
import { age, ProposalDetail, proposalWhere } from "./ProposalInbox";
import { notebookForFolder } from "./reach";

export interface EditGroup { key: string; title: string; rows: DocProposalRow[] }

/** Pending proposals as groups: one per notebook that has some, in the notebooks' order, then "Other folders". */
export function editGroups(rows: DocProposalRow[], notebooks: Pick<Notebook, "id" | "path" | "title">[]): EditGroup[] {
  const pending = rows.filter((r) => r.status === "pending");
  const groups: EditGroup[] = [];
  const placed = new Set<string>();
  for (const nb of notebooks) {
    const mine = pending.filter((r) => !r.orphaned && notebookForFolder([nb], r.folder));
    for (const r of mine) placed.add(r.id);
    if (mine.length) groups.push({ key: nb.id, title: nb.title, rows: mine });
  }
  const other = pending.filter((r) => !placed.has(r.id));
  if (other.length) groups.push({ key: "other", title: "Other folders", rows: other });
  return groups;
}

export function PageEdits() {
  const enabled = useDocsEnabled();
  const route = useApp((s) => s.route);
  const go = useApp((s) => s.go);
  const edits = useQuery({ ...allProposalsQuery(), enabled, retry: false, refetchOnMount: "always" });
  const notebooks = useQuery(notebooksQuery());
  const groups = useMemo(() => editGroups(edits.data ?? [], notebooks.data ?? []), [edits.data, notebooks.data]);
  const all = groups.flatMap((g) => g.rows);
  const picked = route.page === "notes" ? route.proposal : undefined;
  const from = route.page === "notes" ? route.notebook : undefined;
  // The picked proposal, else the first of the notebook the user came from, else the first of all.
  const selected = all.find((r) => r.id === picked) ?? groups.find((g) => g.key === from)?.rows[0] ?? all[0];
  const pick = (id: string) => go({ page: "notes", view: "edits", proposal: id }, { replace: true });
  // After a decision the list moves to the next edit, of the same notebook first.
  const settled = () => replaceIfStill(route, { page: "notes", view: "edits", ...(from ? { notebook: from } : {}) });
  const where = (row: DocProposalRow) => proposalWhere(row, notebooks.data ?? []);
  const keys = useListKeys<HTMLElement>(all.map((r) => r.id), selected?.id, pick);

  return (
    <div className="skills-pane">
      <div className="section-head"><h1>Agent edits</h1></div>
      <p className="muted small">Edits agents proposed to notebook pages. Nothing changes on a page until you accept or merge an edit.</p>
      {!enabled ? <p className="muted">Page edits need a newer Living Memory (with the <code>doc</code> command).</p>
        : edits.isLoading ? <p className="muted">Loading…</p>
        : edits.error ? <p className="error">{classify(edits.error).message}</p>
        : !all.length ? <p className="muted">No page edits are waiting.</p>
        : (
          <div className="review">
            <nav className="review-list" aria-label="Page edits" ref={keys.ref} onKeyDown={keys.onKeyDown}>
              {groups.map((g) => (
                <div key={g.key} role="group" aria-label={g.title}>
                  <h2 className="review-group">{g.title}</h2>
                  {g.rows.map((r) => (
                    <button key={r.id} data-key={r.id} className={`review-item ${selected?.id === r.id ? "on" : ""}`} aria-current={selected?.id === r.id} onClick={() => pick(r.id)}>
                      <NotebookPen size="1.3em" aria-hidden />
                      <span className="grow">{r.path}<br /><span className="muted small">{g.key === "other" ? where(r).short : age(r.created)}{r.orphaned ? " · folder gone" : ""}</span></span>
                    </button>
                  ))}
                </div>
              ))}
            </nav>
            {selected && (
              <div className="review-pane">
                <h2>{selected.path}</h2>
                <p className="muted small">In {where(selected).long} · {selected.base_revision ? "edit" : isMarkdown(selected.path) ? "new page" : "new file"} · {age(selected.created)}{selected.orphaned ? " · its folder is no longer registered" : ""}</p>
                {selected.note && <p>{selected.note}</p>}
                <ProposalDetail key={selected.id} row={selected} onSettled={settled} />
              </div>
            )}
          </div>
        )}
    </div>
  );
}
