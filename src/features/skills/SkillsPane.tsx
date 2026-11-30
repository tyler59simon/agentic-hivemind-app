// Notes > Skills (CON-22): what Hivemind has learned as procedures, where each is published, how sessions that used it went, its
// versions and history; and the post-session reviewer's recent runs. Its spending is in Settings, Spend.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { BookOpenCheck, History, RefreshCwOff, Sparkles } from "lucide-react";
import { useState } from "react";
import { classify } from "../../lib/errors";
import { learningQuery, skillAction, skillHistory, skillLink, skillProposalsQuery, skillsQuery, skillsUpkeep, skillUnlink, type Skill } from "../../lib/skills";
import { openSession, openSettings, replaceIfStill, useApp } from "../../store";
import { Markdown } from "../../ui/Markdown";
import { Confirm } from "../../ui/Modal";
import { useListKeys } from "../../ui/listKeys";
import { ArrowLink, Row, Section } from "../../ui/Page";
import { toast } from "../../ui/toast";
import { noteQuery } from "../viewer/NoteView";
import { useWorkspace } from "../../workspace/store";
import { SkillProposalCard } from "./LearnedCards";
import { SkillSyncCard } from "./SkillSyncCard";
import { COPY_WORDS, copyPlace, ledgerText, linkRef, linkState, proposalTitle, reliabilityText, runText, skillState } from "./skills";

const when = (ms: number) => new Date(ms).toLocaleString();

function NoteLink({ refId }: { refId: string }) {
  const note = useQuery(noteQuery(refId));
  const title = note.data?.title ?? refId;
  return <button className="link-row" onClick={() => useWorkspace.getState().openNote(refId, { title })}>{title}</button>;
}

/** "Link to note" for a note the skill came from, when that note is an active runbook (the only kind a skill can sync with). */
function LinkToNote({ skill, refId }: { skill: Skill; refId: string }) {
  const client = useQueryClient();
  const note = useQuery(noteQuery(refId));
  const [busy, setBusy] = useState(false);
  if (note.data?.type !== "runbook" || note.data.status !== "active") return null;
  const link = () => {
    setBusy(true);
    skillLink(skill.name, refId).then((linked) => {
      toast(linked.link?.paused ? "Linked, but the texts differ: choose which to keep below" : "Linked; it syncs from now on");
      client.invalidateQueries({ queryKey: ["skills"] });
    }, (e) => toast(classify(e).message, "error")).finally(() => setBusy(false));
  };
  return <button disabled={busy} onClick={link} title="Keep the skill and this note in step from now on">Link to note “{note.data.title}”</button>;
}

function SkillDetail({ skill }: { skill: Skill }) {
  const client = useQueryClient();
  const history = useQuery({ queryKey: ["skills", "history", skill.name], queryFn: () => skillHistory(skill.name) });
  const [asking, setAsking] = useState<null | "archive" | "unlink" | number>(null);
  const act = (action: "archive" | "restore" | "import" | "publish", version?: number) =>
    skillAction(skill.name, action, version).then(() => {
      toast(action === "archive" ? `Archived ${skill.name}` : action === "restore" ? `Restored version ${version} of ${skill.name}` : action === "import" ? "Imported the outside edit" : "Published again");
      client.invalidateQueries({ queryKey: ["skills"] });
    }, (e) => toast(classify(e).message, "error"));
  const unlink = () => skillUnlink(skill.name).then(() => {
    toast(`Unlinked ${skill.name} from its note`);
    client.invalidateQueries({ queryKey: ["skills"] });
  }, (e) => toast(classify(e).message, "error"));
  const edited = skill.copies.some((c) => c.state === "edited");
  const state = skillState(skill);
  const synced = linkState(skill);
  const paused = skill.link?.paused;
  return (
    <div className="review-pane">
      <h2>{skill.name} <span className={`status-chip ${state.tone}`}>{state.label}</span>
        {synced && <> <span className={`status-chip ${synced.tone}`}>{synced.label}</span></>}</h2>
      <p>{skill.description}</p>
      <p className="muted small">
        Version {skill.version} · {skill.uses} use{skill.uses === 1 ? "" : "s"}{skill.lastUsed ? `, last ${when(skill.lastUsed)}` : ""} · {reliabilityText(skill)}
      </p>
      <p className="muted small">Reliability counts the sessions that used this skill and finished without crashing; sessions you approved before also count. It shows a correlation, not that the skill caused the result.</p>
      {paused && !skill.archived && <SkillSyncCard skill={skill} onDone={() => {}} />}
      <div className="work-actions">
        {!skill.archived && <button onClick={() => setAsking("archive")}>Archive</button>}
        {!skill.archived && skill.link && <button onClick={() => setAsking("unlink")}>Unlink</button>}
        {!skill.archived && !skill.link && skill.notes.map((n) => <LinkToNote key={n} skill={skill} refId={n} />)}
        {!skill.archived && !edited && skill.copies.some((c) => c.state !== "current") && <button onClick={() => act("publish")}>Publish again</button>}
        {!skill.archived && !skill.copies.length && <button onClick={() => act("publish")}>Publish</button>}
        {edited && !skill.link && <button className="primary" onClick={() => act("import")}>Keep the outside edit as a new version</button>}
        {skill.archived && <button className="primary" onClick={() => act("restore", skill.version)}>Restore</button>}
      </div>
      <Section title="Published copies"
        empty={skill.copies.length ? undefined : skill.archived ? "Archived: not published." : "Not published. Claude Code and Codex folders are used only when that CLI is set up."}>
        {skill.copies.map((c) => (
          <Row key={c.dir} icon={<BookOpenCheck size="1.3em" aria-hidden />} meta={COPY_WORDS[c.state]} title={c.dir}>{copyPlace(c.dir)}</Row>
        ))}
        {edited && (skill.link
          ? <p className="muted small">Someone edited a published copy. Because the skill is linked, Hivemind writes the edit back to the note and keeps it as a new version on its own. If both changed, sync pauses and this page asks you.</p>
          : <p className="muted small">Someone changed a published copy. Hivemind will not overwrite it: keep the edit as a new version, or restore a version to replace it.</p>)}
      </Section>
      <Section title="SKILL.md"><div className="markdown"><Markdown>{skill.body}</Markdown></div></Section>
      {(!!skill.notes.length || !!skill.sessions.length || !!skill.link) && (
        <Section title="Where it came from">
          {skill.link && <><p className="muted small">Synced with</p><NoteLink refId={linkRef(skill.link)} /></>}
          {skill.notes.filter((n) => !skill.link || n !== linkRef(skill.link)).map((n) => <NoteLink key={n} refId={n} />)}
          {skill.sessions.map((s) => <ArrowLink key={s} onClick={() => openSession(s)}>Session {s.slice(0, 8)}</ArrowLink>)}
        </Section>
      )}
      <Section title="Versions">
        {[...skill.versions].reverse().map((v) => (
          <Row key={v} meta={v === skill.version ? "current" : undefined}>
            Version {v}{v !== skill.version && <> · <button className="link-row inline" onClick={() => setAsking(v)}>Restore</button></>}
          </Row>
        ))}
      </Section>
      <Section title="History" loading={history.isLoading} error={history.error} empty={history.data?.length === 0 ? "No changes recorded." : undefined}>
        {history.data?.map((e, i) => <Row key={i} icon={<History size="1.3em" aria-hidden />} meta={when(e.at)} title={e.detail ?? undefined}>{ledgerText(e)}</Row>)}
      </Section>
      {asking === "archive" && (
        <Confirm title={`Archive ${skill.name}?`} action="Archive" danger message="Hivemind removes it from the Claude Code and Codex skill folders and keeps every version, so you can restore it."
          onAnswer={(yes) => { setAsking(null); if (yes) act("archive"); }} />
      )}
      {asking === "unlink" && (
        <Confirm title={`Unlink ${skill.name}?`} action="Unlink" message="The skill and the note stop syncing. Both keep their current text. You can link them again here."
          onAnswer={(yes) => { setAsking(null); if (yes) unlink(); }} />
      )}
      {typeof asking === "number" && (
        <Confirm title={`Restore version ${asking}?`} action="Restore" message={`Version ${asking} becomes the current version (as a new version) and is published again.`}
          onAnswer={(yes) => { const v = asking; setAsking(null); if (yes) act("restore", v); }} />
      )}
    </div>
  );
}

export function SkillsPane() {
  const client = useQueryClient();
  const picked = useApp((s) => (s.route.page === "notes" && s.route.view === "skills" ? s.route.skill : undefined));
  const go = useApp((s) => s.go);
  const skills = useQuery(skillsQuery());
  const proposals = useQuery(skillProposalsQuery());
  const learning = useQuery(learningQuery());
  const [showArchived, setShowArchived] = useState(false);
  const list = (skills.data ?? []).filter((s) => showArchived || !s.archived);
  const route = useApp((s) => s.route);
  const pickedProposal = route.page === "notes" && route.view === "skills" ? route.proposal : undefined;
  const waitingList = proposals.data ?? [];
  const proposal = waitingList.find((p) => p.id === pickedProposal);
  const selected = proposal ? undefined : list.find((s) => s.name === picked) ?? list[0];
  // Up and Down move through the proposals and the skills; Recent reviews open a session, so they are left out.
  const keys = useListKeys<HTMLElement>(
    [...waitingList.map((p) => `p:${p.id}`), ...list.map((s) => `s:${s.name}`)],
    proposal ? `p:${proposal.id}` : selected ? `s:${selected.name}` : undefined,
    (key) => go({ page: "notes", view: "skills", ...(key.startsWith("p:") ? { proposal: key.slice(2) } : { skill: key.slice(2) }) }, { replace: true }),
  );
  const upkeep = () => skillsUpkeep().then((made) => {
    toast(made.length ? `${made.length} archive proposal${made.length === 1 ? "" : "s"} added under Waiting for you` : "No skill is stale or flagged");
    client.invalidateQueries({ queryKey: ["skills"] });
  }, (e) => toast(classify(e).message, "error"));
  const status = learning.data;
  return (
    <div className="skills-pane">
      <div className="section-head">
        <h1>Skills</h1>
        <span className="fill" />
        <button onClick={upkeep} title="Propose archiving skills unused for 30 days, or with fewer than half of at least 4 sessions passed">Check for stale skills</button>
      </div>
      <p className="muted small">
        Procedures published to Claude Code and Codex. A skill made from a runbook note stays in sync with it.{" "}
        {status ? (status.enabled
          ? <>The reviewer reads finished sessions and proposes notes; skill proposals wait here for you.</>
          : <>The post-session reviewer is off.</>) : null}
        {status && <> <ArrowLink onClick={() => openSettings("learning")}>Learning settings</ArrowLink></>}
      </p>
      <div className="review">
        <nav className="review-list" aria-label="Skills" ref={keys.ref} onKeyDown={keys.onKeyDown}>
          {waitingList.length > 0 && (
            <div role="group" aria-label="Waiting for you">
              <h2 className="review-group">Waiting for you</h2>
              {waitingList.map((p) => (
                <button key={p.id} data-key={`p:${p.id}`} className={`review-item ${proposal?.id === p.id ? "on" : ""}`} aria-current={proposal?.id === p.id}
                  onClick={() => go({ page: "notes", view: "skills", proposal: p.id }, { replace: true })}>
                  <Sparkles size="1.3em" aria-hidden />
                  <span className="grow">{proposalTitle(p)}<br /><span className="muted small">proposal</span></span>
                </button>
              ))}
            </div>
          )}
          {waitingList.length > 0 && <h2 className="review-group">Skills</h2>}
          {skills.isLoading && <p className="muted pad">Loading…</p>}
          {skills.error && <p className="error pad">{classify(skills.error).message}</p>}
          {proposals.error && <p className="error pad">Skill proposals could not be read: {classify(proposals.error).message}</p>}
          {!skills.isLoading && !list.length && <p className="muted pad">No skills yet. Make one from a runbook note (Make a skill).</p>}
          {list.map((s) => {
            const state = skillState(s);
            return (
              <button key={s.name} data-key={`s:${s.name}`} className={`review-item ${selected?.name === s.name ? "on" : ""}`} aria-current={selected?.name === s.name}
                onClick={() => go({ page: "notes", view: "skills", skill: s.name }, { replace: true })}>
                {s.link?.paused && !s.archived ? <RefreshCwOff size="1.3em" aria-hidden /> : <Sparkles size="1.3em" aria-hidden />}
                <span className="grow">{s.name}<br /><span className={`small ${state.tone === "failed" ? "error" : "muted"}`}>{s.link?.paused && !s.archived ? "Sync paused: choose a text" : state.label}</span></span>
              </button>
            );
          })}
          {skills.data?.some((s) => s.archived) && (
            <label className="check pad"><input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> Show archived</label>
          )}
          <h2 className="review-group">Recent reviews</h2>
          {!status?.runs.length && <p className="muted small pad">No session has been reviewed yet.</p>}
          {status?.runs.slice(0, 12).map((r) => (
            <button key={`${r.session}-${r.at}`} className="review-item" title={`${when(r.at)}${r.costUsd != null ? ` · $${r.costUsd.toFixed(2)}` : ""}`} onClick={() => openSession(r.session)}>
              <span className="grow">{r.title}<br /><span className={`small ${r.state === "failed" ? "error" : "muted"}`}>{runText(r)}</span></span>
            </button>
          ))}
        </nav>
        {proposal ? <div className="review-pane"><SkillProposalCard key={proposal.id} proposal={proposal} onDone={() => replaceIfStill(route, { page: "notes", view: "skills" })} /></div>
          : selected ? <SkillDetail key={selected.name} skill={selected} /> : <div className="review-pane" />}
      </div>
    </div>
  );
}
