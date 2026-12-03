// A `tasks` fence of a page (OBS-2 stage D), drawn in Reading and in Live: the Obsidian Tasks plugin's query language over the task
// index. The index narrows the rows where it can (`indexConds`), the webview checks every filter again, sorts, groups and limits,
// and the answer is read through react-query under the index's key, so it is read again when a page is saved or a task ticked.
// A task's box writes its source line through `tickTask`, the same write as the Tasks view, a recurring task included.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { classify } from "../../lib/errors";
import { INDEX_KEY, indexTasks } from "../../lib/noteindex";
import { toastWriteFailure } from "../../lib/stale";
import { openPage } from "./actions";
import { refreshLists } from "./pageWrite";
import { TaskChips } from "./TaskChips";
import { itemOf } from "./taskList";
import { displayText, isoDate, type StatusType } from "./tasks";
import { explainQuery, indexConds, parseTasksQuery, runTasksQuery, TASKS_CAP, type HideKey, type QTask, type TaskGroup } from "./tasksQuery";
import { tickTask } from "./useTaskItems";

const baseName = (path: string) => (path.split("/").pop() ?? path).replace(/\.md$/i, "");

/** The chips of the other dates and the recurrence that a `hide` did not turn off, as the keys `TaskChips` skips. */
const SKIPS: [HideKey, string][] = [["recurrence rule", "repeat"], ["start date", "start"], ["scheduled date", "scheduled"], ["created date", "created"], ["done date", "completion"], ["cancelled date", "cancelled"]];

function Row({ task, hidden, short }: { task: QTask; hidden: HideKey[]; short: boolean }) {
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const shows = (key: HideKey) => !hidden.includes(key);
  const done = task.statusType === "DONE";
  const text = displayText(task.text);
  const tick = async (next: boolean) => {
    setBusy(true);
    try {
      await tickTask(itemOf({
        id: `${task.notebook}:${task.path}:${task.line}`, kind: "line", notebook: task.notebook, notebookTitle: "", path: task.path, title: task.title,
        line: task.line, done, text: task.text, sha256: task.sha256, status: task.status,
      }, task.due), next);
    } catch (e) {
      await toastWriteFailure(client, e);
    } finally {
      setBusy(false);
      refreshLists(client);
    }
  };
  const open = () => openPage({ notebook: task.notebook, path: task.path });
  return (
    <li className={done ? "done" : task.statusType === "CANCELLED" ? "cancelled" : ""}>
      <input type="checkbox" checked={done} disabled={busy} aria-label={`${done ? "Reopen" : "Tick"} ${text}`} onChange={(e) => void tick(e.target.checked)} />
      <span className="task-text">{text}</span>
      {task.priority && shows("priority") && <span className="chip small" title="Priority">{task.priority}</span>}
      {task.due && shows("due date") && <span className="chip small" title="Due date">{task.due}</span>}
      <TaskChips marks={{ ...task, statusType: task.statusType as StatusType }} skip={SKIPS.filter(([key]) => !shows(key)).map(([, skip]) => skip)} />
      {shows("backlink") && <button type="button" className="link task-page muted" title={task.path} onClick={open}>{short || !task.heading ? baseName(task.path) : `${baseName(task.path)} > ${task.heading}`}</button>}
      {shows("edit button") && <button type="button" className="link small" title="Open the page this task is in" onClick={open}>Edit</button>}
    </li>
  );
}

function Groups({ groups, depth, hidden, short }: { groups: TaskGroup[]; depth: number; hidden: HideKey[]; short: boolean }) {
  const Heading = (depth === 0 ? "h3" : "h4") as "h3" | "h4";
  return (
    <>
      {groups.map((g) => (
        <div key={g.label} className="task-group">
          <Heading>{g.label}</Heading>
          {g.tasks.length > 0 && <ul className="task-list">{g.tasks.map((t) => <Row key={`${t.notebook}:${t.path}:${t.line}`} task={t} hidden={hidden} short={short} />)}</ul>}
          <Groups groups={g.groups} depth={depth + 1} hidden={hidden} short={short} />
        </div>
      ))}
    </>
  );
}

/** Today's local date, read again at local midnight and when the window is shown or focused again, so a `due today` block left
 *  open overnight (or through a sleep) moves on. */
export function useToday(): string {
  const [today, setToday] = useState(() => isoDate(new Date()));
  useEffect(() => {
    const refresh = () => setToday(isoDate(new Date()));
    const midnight = () => { const now = new Date(); return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime() - now.getTime() + 50; };
    let timer = setTimeout(function tick() { refresh(); timer = setTimeout(tick, midnight()); }, midnight());
    const visible = () => { if (document.visibilityState === "visible") refresh(); };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", visible);
    return () => { clearTimeout(timer); window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", visible); };
  }, []);
  return today;
}

/** A `tasks` block: its source, read and run. A line the query language does not read is named, and nothing runs. */
export function TasksBlock({ source }: { source: string }) {
  const today = useToday();
  const parsed = useMemo(() => parseTasksQuery(source, today), [source, today]);
  const query = parsed.ok ? parsed.query : null;
  const conds = useMemo(() => (query ? indexConds(query.filters) : []), [query]);
  const result = useQuery({ queryKey: [INDEX_KEY, "tasks-block", conds], queryFn: () => indexTasks({ conds, limit: TASKS_CAP }), enabled: query !== null });
  const answer = useMemo(() => (query && result.data ? runTasksQuery(query, result.data) : null), [query, result.data]);
  if (!parsed.ok) {
    return <div className="query-block dataview tasks-block"><p className="error small">This tasks query cannot run: line {parsed.line}, "{parsed.text}": {parsed.error}.</p></div>;
  }
  const hidden = parsed.query.hidden;
  return (
    <div className="query-block dataview tasks-block">
      {parsed.query.explain && <pre className="tasks-explain">{explainQuery(parsed.query)}</pre>}
      {result.isLoading && <p className="muted pad">Running the query…</p>}
      {result.error && <p className="error pad">{classify(result.error).message}</p>}
      {answer && (answer.tasks.length === 0 ? <p className="muted pad">No task matches this query.</p>
        : answer.groups.length ? <Groups groups={answer.groups} depth={0} hidden={hidden} short={parsed.query.short} />
        : <ul className="task-list">{answer.tasks.map((t) => <Row key={`${t.notebook}:${t.path}:${t.line}`} task={t} hidden={hidden} short={parsed.query.short} />)}</ul>)}
      {answer && answer.tasks.length > 0 && !hidden.includes("task count") && (
        <p className="muted small pad">{answer.tasks.length < answer.matched ? `Showing ${answer.tasks.length} of ${answer.matched} tasks.` : `${answer.tasks.length} task${answer.tasks.length === 1 ? "" : "s"}`}</p>
      )}
      {result.data && result.data.length >= TASKS_CAP && <p className="muted small pad">The index holds more tasks than a block reads ({TASKS_CAP}), so this answer may be short.</p>}
    </div>
  );
}
