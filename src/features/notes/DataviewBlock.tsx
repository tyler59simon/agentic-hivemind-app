// A `dataview` fence of a page (OBS-2 stage A), drawn in Reading and in Live: the query's answer as a list of page links (with
// the value of `LIST expression`) or as tasks grouped by page. The answer is read through react-query under the index's key, so
// it is read again when the index changes (a page saved, edited elsewhere, or a task ticked here). A task's checkbox writes its
// source line (`tickTask`, the same write as the Tasks view, against the hash the answer showed).
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { classify } from "../../lib/errors";
import { INDEX_KEY } from "../../lib/noteindex";
import { toastWriteFailure } from "../../lib/stale";
import { openPage } from "./actions";
import { parseDql, runDql, show, type PageRef, type TaskOut } from "./dql";
import { refreshLists } from "./pageWrite";
import { tickTask } from "./useTaskItems";

function PageLink({ page }: { page: PageRef }) {
  return <button type="button" className="link dv-link" title={page.path} onClick={() => openPage({ notebook: page.notebook, path: page.path })}>{page.title || page.path}</button>;
}

function Task({ task }: { task: TaskOut }) {
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const tick = async (next: boolean) => {
    setBusy(true);
    try {
      await tickTask({
        id: `${task.page.notebook}:${task.page.path}:${task.line}`, kind: "line", notebook: task.page.notebook, notebookTitle: "", path: task.page.path, title: task.page.title,
        line: task.line, done: task.done, text: task.raw, due: null, priority: null, sha256: task.sha256,
      }, next);
    } catch (e) {
      await toastWriteFailure(client, e);
    } finally {
      setBusy(false);
      refreshLists(client);
    }
  };
  return (
    <li className={task.done ? "done" : ""}>
      <input type="checkbox" checked={task.done} disabled={busy} aria-label={`${task.done ? "Reopen" : "Tick"} ${task.text}`} onChange={(e) => void tick(e.target.checked)} />
      <span className="task-text">{task.text}</span>
      {task.fields.map(([k, v], i) => <span key={`${k}${i}`} className="dv-field"><span className="dv-key">{k}</span> <span className="dv-val">{v}</span></span>)}
    </li>
  );
}

/** A field's value as text: a `[[link]]` shows its name or alias. */
const plain = (value: string) => value.replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, (_, _alias: string | undefined, name: string) => name);

/** An inline field `key:: value` drawn in Reading: the key muted, then the value. `text` is the key, `sep`, then the value. */
export function InlineField({ text, sep }: { text: string; sep: string }) {
  const at = text.indexOf(sep);
  return <span className="dv-field"><span className="dv-key">{at < 0 ? "" : text.slice(0, at)}</span><span className="dv-val">{plain(at < 0 ? text : text.slice(at + sep.length))}</span></span>;
}

/** A `dataview` block: its source, parsed and run. A query this app does not run says so and shows its source. */
export function DataviewBlock({ source }: { source: string }) {
  const parsed = useMemo(() => parseDql(source), [source]);
  const query = parsed.ok ? parsed.query : null;
  const result = useQuery({ queryKey: [INDEX_KEY, "dql", source], queryFn: () => runDql(query!), enabled: query !== null });
  if (!parsed.ok) return <div className="query-block dataview"><p className="error small">This Dataview query cannot run here: {parsed.error}.</p><pre>{source}</pre></div>;
  const out = result.data;
  return (
    <div className="query-block dataview">
      {result.isLoading && <p className="muted pad">Running the query…</p>}
      {result.error && <p className="error pad">{classify(result.error).message}</p>}
      {out?.kind === "list" && (out.rows.length ? (
        <ul className="dv-list">
          {out.rows.map((r) => (
            <li key={`${r.page.notebook}:${r.page.path}`}>
              <PageLink page={r.page} />
              {r.value !== undefined && show(r.value) !== "" && <span className="dv-val">: {show(r.value)}</span>}
            </li>
          ))}
        </ul>
      ) : <p className="muted pad">No page matches this query.</p>)}
      {out?.kind === "task" && (out.groups.length ? out.groups.map((g) => (
        <div key={`${g.page.notebook}:${g.page.path}`} className="task-group">
          <h3><PageLink page={g.page} /></h3>
          <ul className="task-list">{g.tasks.map((t) => <Task key={t.line} task={t} />)}</ul>
        </div>
      )) : <p className="muted pad">No task matches this query.</p>)}
      {out?.kind === "list" && out.limit !== null && <p className="muted small pad">Showing the first {out.limit}.</p>}
      {out?.truncated && <p className="muted small pad">The source holds more pages or tasks than a block reads, so this answer may be short.</p>}
    </div>
  );
}
