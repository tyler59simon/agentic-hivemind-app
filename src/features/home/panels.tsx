// The panels Home's rail and "since you were last here" section share with what the Overview showed: what waits for the user, what
// agents did lately, the project's system, and the repositories' recent commits and pull requests.
import { useQuery } from "@tanstack/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Bot, Clock, Inbox, Layers } from "lucide-react";
import { useMemo } from "react";
import { sessionsQuery } from "../../lib/agent";
import { useSystemsEnabled } from "../../lib/connection";
import { classify } from "../../lib/errors";
import type { RepoActivity } from "../../lib/git";
import { driftQuery } from "../../lib/architecture";
import type { Project } from "../../lib/lm";
import { skillHistory } from "../../lib/skills";
import { automationsQuery } from "../../lib/automations";
import { ago } from "../../lib/text";
import { openAutomation, openPageEdits, openSession, openSettings, openSkills, openSystem, useApp } from "../../store";
import { ArrowLink, Row, Section } from "../../ui/Page";
import { agentActivity, agentNeeds, type Need } from "../projects/agentwork";
import { systemsForProject } from "../projects/scope";
import { MiniDiagram } from "../systems/MiniDiagram";
import { systemsQuery, useSystem } from "../systems/useSystem";
import { waitingNeeds, type WaitingRow } from "./home";
import { useWaiting } from "./useWaiting";

const folderName = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;

/** Recent commits and pull requests of the project's repositories. */
export function Commits({ repos }: { repos: RepoActivity[] }) {
  return (
    <>
      {repos.map((r) => (
        <div key={r.repo} className="repo-activity">
          <div className="repo-name"><code title={r.repo}>{folderName(r.repo)}</code></div>
          {r.error && <p className="muted small">{/not a git repository/i.test(r.error) ? "This folder is not a git repository." : r.error}</p>}
          {r.commits && !r.commits.length && !r.error && <p className="muted small">No commits in the last 30 days.</p>}
          <ul className="commit-list">
            {(r.commits ?? []).slice(0, 6).map((c) => (
              <li key={c.sha}>
                <code className="sha">{c.sha.slice(0, 7)}</code>
                <span className="commit-subject" title={c.subject}>{c.subject}</span>
                <span className="muted small">{c.author} · {ago(c.date)}</span>
              </li>
            ))}
          </ul>
          {!!r.prs?.length && (
            <div className="pr-list">
              {r.prs.map((pr) => (
                <a key={pr.number} className={`chip pr pr-${pr.state.toLowerCase()}`} href={pr.url} title={`${pr.title} (${pr.state})`}
                  onClick={(e) => { e.preventDefault(); if (/^https?:/i.test(pr.url)) openUrl(pr.url).catch(() => undefined); }}>
                  #{pr.number} {pr.title}
                </a>
              ))}
            </div>
          )}
        </div>
      ))}
    </>
  );
}

/** The system registered for the project's repositories, as a row of its containers. */
export function SystemContext({ project }: { project: Project }) {
  const systemsOn = useSystemsEnabled();
  const registry = useQuery({ ...systemsQuery(), enabled: systemsOn });
  const matched = useMemo(() => systemsForProject(project, (registry.data?.systems ?? []).filter((s) => s.status !== "retired")), [project, registry.data]);
  const system = matched[0];
  const { architecture } = useSystem(system?.slug);
  const go = useApp((s) => s.go);
  const arch = architecture.data;
  if (!systemsOn) return null;
  return (
    <Section title="System context" loading={registry.isLoading} error={registry.error}>
      {system ? (
        <>
          {arch?.model ? <MiniDiagram model={arch.model} />
            : <p className="muted">{architecture.isLoading ? "Loading…" : arch?.error ?? `${system.name} has no architecture output yet.`}</p>}
          <ArrowLink onClick={() => openSystem(system.slug)}>{arch?.model ? "Open diagram" : `Open ${system.name}`}</ArrowLink>
        </>
      ) : (
        <>
          <p className="muted">No system names this project or sits in its repositories.</p>
          <ArrowLink onClick={() => go({ page: "home", tab: "architecture" })}>Open Architecture</ArrowLink>
        </>
      )}
    </Section>
  );
}

/** What waits for the user before it takes effect, each opening where it is decided, and what agents and automations did that
 *  needs a look. */
export function NeedsReview({ project }: { project?: Project }) {
  const systemsOn = useSystemsEnabled();
  const waiting = useWaiting(project);
  const go = useApp((s) => s.go);
  const registry = useQuery({ ...systemsQuery(), enabled: systemsOn && !!project });
  const system = useMemo(() => (project ? systemsForProject(project, (registry.data?.systems ?? []).filter((s) => s.status !== "retired"))[0] : undefined), [project, registry.data]);
  // A capture batch with no project, or one for a project not picked, still waits; it is shown on the project it is for, or everywhere when it has none.
  const captures = waiting.captures;
  const rows = waitingNeeds({ archProposals: waiting.proposals.length, archBehind: waiting.behind.length, pages: waiting.pages.length, syncs: waiting.syncs.length });
  const automations = useQuery({ ...automationsQuery(), retry: false });
  const drift = useQuery({ ...driftQuery(system?.slug ?? ""), enabled: !!system, retry: false });
  const needs = agentNeeds({ skillDrafts: waiting.skills.length, runs: automations.data?.runs ?? [], drift: drift.data, behindShown: waiting.behind.length > 0, now: Date.now() });
  const open = (n: Need) => (n.target.page === "skills" ? openSkills()
    : n.target.page === "architecture" ? openSystem(n.target.system) : openSettings("schedules"));
  // Architecture rows open the one system they are about, or the Architecture tab when there are several.
  const openArchitecture = (key: WaitingRow["key"]) => {
    const slugs = [...new Set((key === "arch-proposals" ? waiting.proposals : waiting.behind).map((i) => i.system.slug))];
    if (slugs.length === 1) openSystem(slugs[0]);
    else go({ page: "home", tab: "architecture" });
  };
  const openRow = (r: WaitingRow) => (r.key === "pages" ? openPageEdits() : r.key === "syncs" ? openSkills(waiting.syncs[0]?.name) : openArchitecture(r.key));
  return (
    <Section title="Needs you" count={rows.length + needs.length + captures.length} loading={waiting.loading}
      empty={!waiting.loading && !waiting.error && !rows.length && !needs.length && !captures.length ? "Nothing is waiting for you." : undefined}>
      {!!waiting.error && <p className="error small">Some waiting items could not be read: {classify(waiting.error).message}</p>}
      {rows.map((r) => (
        <Row key={r.key} icon={r.key.startsWith("arch") ? <Layers size="1.3em" aria-hidden /> : <Clock size="1.3em" aria-hidden />} onClick={() => openRow(r)}>{r.text}</Row>
      ))}
      {captures.map((b) => (
        <Row key={b.id} icon={<Inbox size="1.3em" aria-hidden />} onClick={() => go({ page: "home", capture: b.id })} meta={b.items.filter((i) => i.state === "pending").length || undefined}>
          Capture to review: {b.source.label}
        </Row>
      ))}
      {needs.map((n) => (
        <Row key={n.key} icon={<Bot size="1.3em" aria-hidden />} onClick={() => open(n)}>{n.text}</Row>
      ))}
    </Section>
  );
}

/** What agent sessions, automations and the skills library did lately. */
export function AgentActivity({ project }: { project?: Project }) {
  const sessions = useQuery(sessionsQuery());
  const automations = useQuery({ ...automationsQuery(), retry: false });
  const ledger = useQuery({ queryKey: ["skills", "history", "*"], queryFn: () => skillHistory(), retry: false });
  const names = new Map((automations.data?.automations ?? []).map((a) => [a.id, a.name]));
  const items = agentActivity({
    sessions: (sessions.data ?? []).filter((s) => !project || s.project === project.slug),
    runs: (automations.data?.runs ?? []).filter((r) => {
      const a = automations.data?.automations.find((x) => x.id === r.automation);
      return !project || !a?.project || a.project === project.slug;
    }),
    ledger: ledger.data ?? [], automationName: (id) => names.get(id) ?? "A removed automation",
  });
  return (
    <Section title="Agent activity" loading={sessions.isLoading} empty={!items.length ? "No agent activity yet." : undefined}>
      {items.map((a) => (
        <Row key={a.key} meta={ago(new Date(a.at).toISOString())}
          onClick={() => ("session" in a.target ? openSession(a.target.session)
            : "skill" in a.target ? openSkills(a.target.skill) : openAutomation(a.target.automation))}>{a.text}</Row>
      ))}
    </Section>
  );
}
