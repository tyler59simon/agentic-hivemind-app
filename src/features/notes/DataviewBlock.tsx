// A `dataview` fence of a page (OBS-2 stages A and B), drawn in Reading and in Live: the query's answer as a list of page links (with
// the value of `LIST expression`), a table, or tasks grouped by page (or by the key of a GROUP BY). The answer is read through react-query under the index's key, so
// it is read again when the index changes (a page saved, edited elsewhere, or a task ticked here). A task's checkbox writes its
// source line (`tickTask`, the same write as the Tasks view, against the hash the answer showed).
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { classify } from "../../lib/errors";
import { INDEX_KEY } from "../../lib/noteindex";
import { toastWriteFailure } from "../../lib/stale";
import { openPage } from "./actions";
import { display, parseDql, runDql, type PageRef, type Resolve, type TaskOut, type Val } from "./dql";
import { refreshLists } from "./pageWrite";
import { TaskChips } from "./TaskChips";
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
      {task.due && !task.fields.some(([k]) => k.toLowerCase() === "due") && <span className="chip small" title="Due date">{task.due}</span>}
      <TaskChips marks={{ statusType: task.statusType, ...task.marks }} skip={task.fields.map(([k]) => k.toLowerCase())} />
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

/** A value in a table or list: a link opens its page when the answer knows it, a list is its items with commas, a date and a
 *  duration read as Dataview shows them, and nothing is a dash. */
export function Value({ v, resolve }: { v: Val; resolve: Resolve }) {
  if (v === null) return <span className="muted">-</span>;
  if (Array.isArray(v)) return <>{v.map((x, i) => <span key={i}>{i > 0 && ", "}<Value v={x} resolve={resolve} /></span>)}</>;
  if (typeof v === "object" && v.t === "link") {
    const page = resolve(v);
    return page ? <PageLink page={{ ...page, title: display(v) }} /> : <span>{display(v)}</span>;
  }
  return <>{display(v)}</>;
}

/** The first column of a row: the page's link, or the key of a group. */
function Head({ page, keyed, resolve }: { page: PageRef | null; keyed: Val | undefined; resolve: Resolve }) {
  if (page) return <PageLink page={page} />;
  return keyed === undefined ? null : <Value v={keyed} resolve={resolve} />;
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
          {out.rows.map((r, i) => (
            <li key={`${r.page ? `${r.page.notebook}:${r.page.path}` : "group"}:${i}`}>
              {!out.withoutId && <Head page={r.page} keyed={r.key} resolve={out.resolve} />}
              {r.value !== undefined && display(r.value) !== "" && <span className="dv-val">{out.withoutId ? "" : ": "}<Value v={r.value} resolve={out.resolve} /></span>}
            </li>
          ))}
        </ul>
      ) : <p className="muted pad">No page matches this query.</p>)}
      {out?.kind === "table" && (out.rows.length ? (
        <div className="query-scroll">
          <table className="query-table dv-table">
            <thead><tr>{out.idHeader && <th>{out.idHeader}</th>}{out.headers.map((h, i) => <th key={i}>{h}</th>)}</tr></thead>
            <tbody>
              {out.rows.map((r, i) => (
                <tr key={r.page ? `${r.page.notebook}:${r.page.path}:${i}` : i}>
                  {out.idHeader && <td><Head page={r.page} keyed={r.key} resolve={out.resolve} /></td>}
                  {r.cells.map((c, j) => <td key={j}><Value v={c} resolve={out.resolve} /></td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <p className="muted pad">No page matches this query.</p>)}
      {out?.kind === "task" && (out.groups.length ? out.groups.map((g, i) => (
        <div key={g.page ? `${g.page.notebook}:${g.page.path}` : `group-${i}`} className="task-group">
          <h3><Head page={g.page} keyed={g.key} resolve={out.resolve} /></h3>
          <ul className="task-list">{g.tasks.map((t) => <Task key={`${t.page.path}:${t.line}`} task={t} />)}</ul>
        </div>
      )) : <p className="muted pad">No task matches this query.</p>)}
      {(out?.kind === "list" || out?.kind === "table") && out.limit !== null && <p className="muted small pad">Showing the first {out.limit}.</p>}
      {out?.truncated && <p className="muted small pad">The source holds more pages or tasks than a block reads, so this answer may be short.</p>}
    </div>
  );
}
