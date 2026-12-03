// The parts of daily notes, periodic notes and templates that draw (NS-7A, OBS-2 Stage E): the dialog that starts a page from a
// template, the previous and next buttons on a daily, weekly or monthly page, and the rail's calendar. What they do is in `dailyActions.ts`.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import { treeQuery } from "../../documents/io";
import { INDEX_KEY, indexTasks } from "../../lib/noteindex";
import { useProjectsEnabled } from "../../lib/connection";
import { classify } from "../../lib/errors";
import { isMarkdown, pageTitle } from "../../lib/notebooks";
import { isLoose } from "../../lib/opens";
import { Modal } from "../../ui/Modal";
import { toast } from "../../ui/toast";
import { projectsQuery } from "../projects/useProject";
import { addDays, dailyDateOf, dailyPath, dailyPathLegacy, formatDate, type WeekStart } from "./daily";
import { listTemplates, newPageFromTemplate, openDay } from "./dailyActions";
import { dailyQuery } from "./dailyPages";
import { periodOfPage, periodPath, PERIOD_NAME, weekNumber } from "./periodic";
import { openPeriod, stepPeriodic } from "./periodicActions";
import { periodicQuery } from "./periodicPages";

/** Which notebook and folder a "New page from template" is asked for. The Notes page shows the dialog; the notebook's menu,
 *  a section's menu and the command palette open it. */
export const useTemplateIntent = create<{ target: { notebook: string; folder: string } | null; open: (notebook: string, folder?: string) => void; close: () => void }>((set) => ({
  target: null,
  open: (notebook, folder = "") => set({ target: { notebook, folder } }),
  close: () => set({ target: null }),
}));

/** Ask for a template and a title, then make the page and open it. */
export function NewFromTemplate() {
  const target = useTemplateIntent((s) => s.target);
  const close = useTemplateIntent((s) => s.close);
  const client = useQueryClient();
  const notebook = target?.notebook ?? "";
  const templates = useQuery({ queryKey: ["templates", notebook], queryFn: () => listTemplates(client, notebook), enabled: !!target, staleTime: 0 });
  const projectsOn = useProjectsEnabled();
  const registry = useQuery({ ...projectsQuery(), enabled: !!target && projectsOn });
  const [template, setTemplate] = useState("");
  const [title, setTitle] = useState("");
  const [project, setProject] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { setTemplate(""); setTitle(""); setProject(""); }, [target?.notebook, target?.folder]);
  if (!target) return null;
  const list = templates.data ?? [];
  const chosen = list.includes(template) ? template : list[0] ?? "";
  const active = (registry.data?.projects ?? []).filter((p) => p.status === "active");
  const make = async () => {
    setBusy(true);
    try {
      const made = await newPageFromTemplate(client, { notebook, folder: target.folder, template: chosen, title, project: active.find((p) => p.slug === project)?.name });
      // A cancelled question leaves the dialog open, with nothing made.
      if (made) close(); else setBusy(false);
    } catch (e) {
      toast(classify(e).message, "error");
      setBusy(false);
    }
  };
  return (
    <Modal title="New page from template" onClose={close} locked={busy}>
      <form className="form" onSubmit={(e) => { e.preventDefault(); if (chosen && !busy) void make(); }}>
        {templates.isLoading && <p className="muted">Looking for templates…</p>}
        {templates.error && <p className="error">{classify(templates.error).message}</p>}
        {templates.data && !list.length && <p className="muted">This notebook has no templates yet. A template is a page in its templates folder (set in Notebook settings); it can use {"{{title}}"}, {"{{date}}"}, {"{{time}}"}, {"{{notebook}}"}, {"{{project}}"} and {"{{cursor}}"}, and a few Templater calls such as <code>{"<% tp.date.now(\"YYYY-MM-DD\", 7) %>"}</code> and <code>{"<% tp.system.prompt(\"Question\") %>"}</code>.</p>}
        {list.length > 0 && (
          <>
            <label className="field"><span>Template</span>
              <select value={chosen} onChange={(e) => setTemplate(e.target.value)}>{list.map((t) => <option key={t} value={t}>{pageTitle(t)}</option>)}</select>
            </label>
            <label className="field"><span>Title</span><input autoFocus value={title} placeholder="Untitled" onChange={(e) => setTitle(e.target.value)} /></label>
            {projectsOn && active.length > 0 && (
              <label className="field"><span>Project</span>
                <select value={project} onChange={(e) => setProject(e.target.value)}>
                  <option value="">None</option>
                  {active.map((p) => <option key={p.slug} value={p.slug}>{p.name}</option>)}
                </select>
              </label>
            )}
          </>
        )}
        <div className="actions">
          <button type="button" onClick={close} disabled={busy}>Cancel</button>
          <button className="primary" disabled={!chosen || busy}>{busy ? "Creating…" : "Create page"}</button>
        </div>
      </form>
    </Modal>
  );
}

/** Previous and next day, on a page that is a daily page of its notebook. They open the neighbouring day's page, making it
 *  from the daily template when it is not there yet. */
export function DayNav({ file }: { file: { notebook: string; path: string } }) {
  const client = useQueryClient();
  const info = useQuery({ ...dailyQuery(file.notebook), enabled: !isLoose(file) && isMarkdown(file.path) });
  const date = info.data ? dailyDateOf(info.data.settings, file.path) : null;
  if (!date) return null;
  const go = (step: number) => openDay(client, file.notebook, addDays(date, step)).catch((e) => toast(classify(e).message, "error"));
  return (
    <span className="day-nav" role="group" aria-label="Daily notes">
      <button className="icon-button" title="Previous day" aria-label="Previous day" onClick={() => void go(-1)}><ChevronLeft size="1.2em" aria-hidden /></button>
      <button className="icon-button" title="Next day" aria-label="Next day" onClick={() => void go(1)}><ChevronRight size="1.2em" aria-hidden /></button>
    </span>
  );
}

/** Previous and next week or month, on a page that is a weekly or monthly note of its notebook (a kind that is on). They open the
 *  neighbouring period's page, making it from the period's template when it is not there yet. */
export function PeriodNav({ file }: { file: { notebook: string; path: string } }) {
  const client = useQueryClient();
  const info = useQuery({ ...periodicQuery(file.notebook), enabled: !isLoose(file) && isMarkdown(file.path) });
  const at = info.data ? periodOfPage(info.data.settings, file.path) : null;
  if (!at) return null;
  const noun = PERIOD_NAME[at.period].noun;
  const go = (step: number) => stepPeriodic(client, file.notebook, file.path, step).catch((e) => toast(classify(e).message, "error"));
  return (
    <span className="day-nav" role="group" aria-label={`${PERIOD_NAME[at.period].title} notes`}>
      <button className="icon-button" title={`Previous ${noun}`} aria-label={`Previous ${noun}`} onClick={() => void go(-1)}><ChevronLeft size="1.2em" aria-hidden /></button>
      <button className="icon-button" title={`Next ${noun}`} aria-label={`Next ${noun}`} onClick={() => void go(1)}><ChevronRight size="1.2em" aria-hidden /></button>
    </span>
  );
}

const DOW = ["S", "M", "T", "W", "T", "F", "S"];
const ymd = (d: Date) => formatDate(d, "YYYY-MM-DD");

/** The weeks of the month holding `first`, with the days outside the month as null. A week starts on Sunday unless `weekStart`
 *  is 1 (Monday). */
export function monthGrid(first: Date, weekStart: WeekStart = 0): (Date | null)[][] {
  const days = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  const lead = (first.getDay() - weekStart + 7) % 7;
  const cells: (Date | null)[] = [...Array(lead).fill(null), ...Array.from({ length: days }, (_, i) => new Date(first.getFullYear(), first.getMonth(), i + 1))];
  while (cells.length % 7) cells.push(null);
  return Array.from({ length: cells.length / 7 }, (_, w) => cells.slice(w * 7, w * 7 + 7));
}

/** A month of the notebook's days, marking the ones that have a daily page and how many open tasks are due. A click on a day
 *  opens it, making its page when it is missing. With weekly notes on, the week numbers open the week's note; with monthly
 *  notes on, the month's name opens the month's note. Arrow keys move between days (into the next or previous month at its
 *  edge, and Left from a row's first day to its week number), Page Up and Page Down change month. */
export function DailyCalendar({ notebook, page }: { notebook: string; page?: string }) {
  const client = useQueryClient();
  const info = useQuery(dailyQuery(notebook));
  const periodic = useQuery(periodicQuery(notebook));
  const tree = useQuery(treeQuery(notebook));
  const shown = info.data && page ? dailyDateOf(info.data.settings, page) : null;
  const [month, setMonth] = useState(() => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1); });
  const [focus, setFocus] = useState<number | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const refocus = useRef(false);
  // Showing a daily page brings its month into view.
  useEffect(() => { if (shown) setMonth(new Date(shown.getFullYear(), shown.getMonth(), 1)); }, [shown?.getTime()]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    gridRef.current?.querySelector<HTMLElement>(`[data-day="${focus}"]`)?.focus();
  }, [focus, month]);
  const existing = useMemo(() => new Set((tree.data?.entries ?? []).filter((e) => e.kind === "page").map((e) => e.path.toLowerCase())), [tree.data]);
  const from = ymd(month);
  const to = ymd(new Date(month.getFullYear(), month.getMonth() + 1, 0));
  const due = useQuery({
    queryKey: [INDEX_KEY, "calendar-due", notebook, from, to],
    queryFn: () => indexTasks({ notebook, done: false, conds: [{ field: "due", op: "onOrAfter", value: from }, { field: "due", op: "onOrBefore", value: to }] }),
  });
  const dueCount = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of due.data ?? []) if (t.due) counts.set(t.due, (counts.get(t.due) ?? 0) + 1);
    return counts;
  }, [due.data]);
  if (!info.data || !periodic.data) return <p className="muted pad">{info.error ?? periodic.error ? classify(info.error ?? periodic.error).message : "Loading…"}</p>;
  const settings = info.data.settings;
  const ps = periodic.data.settings;
  const weekStart: WeekStart = ps.weekStart;
  const weeksOn = ps.weekly.enabled;
  const monthsOn = ps.monthly.enabled;
  const today = new Date();
  const same = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  const step = (n: number) => setMonth(new Date(month.getFullYear(), month.getMonth() + n, 1));
  const fail = (e: unknown) => toast(classify(e).message, "error");
  const days = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const inMonth = today.getFullYear() === month.getFullYear() && today.getMonth() === month.getMonth();
  const stop = focus !== null && focus <= days ? focus : inMonth ? today.getDate() : 1;
  const go = (target: Date) => { refocus.current = true; setFocus(target.getDate()); setMonth(new Date(target.getFullYear(), target.getMonth(), 1)); };
  const rows = monthGrid(month, weekStart);
  const rowDays = (w: number) => rows[w].filter((d): d is Date => !!d);
  const focusIn = (selector: string) => gridRef.current?.querySelector<HTMLElement>(selector)?.focus();
  const onKey = (e: React.KeyboardEvent) => {
    const t = e.target as HTMLElement;
    // A week button is reached by the arrow keys, not by Tab: Right goes to the row's first day, Up and Down to the next week.
    if (t.dataset.week !== undefined) {
      const w = Number(t.dataset.week);
      const next = e.key === "ArrowRight" ? `[data-day="${rowDays(w)[0].getDate()}"]` : e.key === "ArrowDown" && w + 1 < rows.length ? `[data-week="${w + 1}"]` : e.key === "ArrowUp" && w > 0 ? `[data-week="${w - 1}"]` : null;
      if (next) { e.preventDefault(); focusIn(next); }
      return;
    }
    const day = t.dataset.day;
    if (!day) return;
    const at = new Date(month.getFullYear(), month.getMonth(), Number(day));
    const row = rows.findIndex((r) => r.some((d) => d?.getDate() === at.getDate()));
    if (e.key === "ArrowLeft" && weeksOn && rowDays(row)[0].getDate() === at.getDate()) { e.preventDefault(); focusIn(`[data-week="${row}"]`); return; }
    const moves: Record<string, Date> = {
      ArrowLeft: addDays(at, -1), ArrowRight: addDays(at, 1), ArrowUp: addDays(at, -7), ArrowDown: addDays(at, 7),
      PageUp: new Date(at.getFullYear(), at.getMonth() - 1, Math.min(at.getDate(), new Date(at.getFullYear(), at.getMonth(), 0).getDate())),
      PageDown: new Date(at.getFullYear(), at.getMonth() + 1, Math.min(at.getDate(), new Date(at.getFullYear(), at.getMonth() + 2, 0).getDate())),
    };
    if (moves[e.key]) { e.preventDefault(); go(moves[e.key]); }
  };
  const title = formatDate(month, "MMMM YYYY");
  return (
    <div className="calendar">
      <div className="calendar-head">
        <button className="icon-button" aria-label="Previous month" onClick={() => step(-1)}><ChevronLeft size="1.1em" aria-hidden /></button>
        {monthsOn && (
          <button className="calendar-month calendar-link" aria-label={`Open the monthly note for ${title}`} onClick={() => openPeriod(client, notebook, "monthly", month).catch(fail)}>{title}</button>
        )}
        {!monthsOn && <span className="calendar-month">{title}</span>}
        <button className="icon-button" aria-label="Next month" onClick={() => step(1)}><ChevronRight size="1.1em" aria-hidden /></button>
      </div>
      <div ref={gridRef} className={`calendar-grid${weeksOn ? " weeks" : ""}`} role="grid" aria-label={title} onKeyDown={onKey}>
        {weeksOn && <span className="calendar-dow" role="columnheader" aria-label="Week">Wk</span>}
        {Array.from({ length: 7 }, (_, i) => <span key={i} className="calendar-dow" role="columnheader">{DOW[(i + weekStart) % 7]}</span>)}
        {rows.map((week, w) => {
          const lead = week.find(Boolean) as Date;
          const hasWeek = weeksOn && existing.has(periodPath("weekly", ps, lead).toLowerCase());
          return [
            weeksOn && (
              <button key={`w${w}`} className={`calendar-week${hasWeek ? " has-page" : ""}`} data-week={w} tabIndex={-1} aria-label={`Week ${weekNumber(lead, weekStart)}${hasWeek ? ", has a note" : ""}, open the weekly note`}
                onClick={() => openPeriod(client, notebook, "weekly", lead).catch(fail)}>{weekNumber(lead, weekStart)}</button>
            ),
            ...week.map((day, i) => {
              if (!day) return <span key={`${w}-${i}`} />;
              const old = dailyPathLegacy(settings, day);
              const has = existing.has(dailyPath(settings, day).toLowerCase()) || (!!old && existing.has(old.toLowerCase()));
              const count = dueCount.get(ymd(day)) ?? 0;
              const cls = ["calendar-day", has ? "has-page" : "", same(day, today) ? "today" : "", shown && same(day, shown) ? "shown" : ""].filter(Boolean).join(" ");
              const label = `${formatDate(day, "D MMMM YYYY")}${has ? ", has a page" : ""}${count ? `, ${count} ${count === 1 ? "task" : "tasks"} due` : ""}`;
              return (
                <button key={`${w}-${i}`} className={cls} data-day={day.getDate()} tabIndex={day.getDate() === stop ? 0 : -1} aria-label={label} aria-current={same(day, today) ? "date" : undefined}
                  onFocus={() => setFocus(day.getDate())} onClick={() => openDay(client, notebook, day).catch(fail)}>
                  {day.getDate()}{count > 0 && <span className="calendar-due" aria-hidden>{count}</span>}
                </button>
              );
            }),
          ];
        })}
      </div>
    </div>
  );
}
