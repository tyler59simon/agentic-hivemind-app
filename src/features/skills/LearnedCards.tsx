// A skill proposal as Notes > Skills shows it under Waiting for you: approve (with edits) or reject it.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { classify } from "../../lib/errors";
import { skillDecide, skillVersion, type SkillProposal } from "../../lib/skills";
import { openSession, openSkills } from "../../store";
import { ArrowLink } from "../../ui/Page";
import { toast } from "../../ui/toast";
import { CodeDiff } from "../review/CodeDiff";
import { parse, proposalTitle } from "./skills";

export function SkillProposalCard({ proposal, onDone }: { proposal: SkillProposal; onDone: () => void }) {
  const client = useQueryClient();
  const [description, setDescription] = useState(proposal.description);
  const [body, setBody] = useState(proposal.body);
  const [why, setWhy] = useState("");
  const [busy, setBusy] = useState(false);
  const base = useQuery({
    queryKey: ["skills", "version", proposal.name, proposal.baseVersion],
    queryFn: () => skillVersion(proposal.name, proposal.baseVersion!),
    enabled: proposal.kind === "patch" && proposal.baseVersion != null,
  });
  const edited = description !== proposal.description || body !== proposal.body;
  const decide = (approve: boolean) => {
    setBusy(true);
    skillDecide(proposal.id, approve, { ...(approve && edited ? { description, body } : {}), reason: approve ? undefined : why.trim() || undefined })
      .then((decided) => {
        if (decided.warning) toast(decided.warning, "error");
        else toast(approve ? (proposal.kind === "archive" ? `Archived ${proposal.name}` : `Published ${proposal.name}`) : "Proposal rejected");
        client.invalidateQueries({ queryKey: ["skills"] });
        onDone();
      }, (e) => toast(classify(e).message, "error"))
      .finally(() => setBusy(false));
  };
  const before = base.data ? parse(base.data).body : "";
  return (
    <>
      <h2>{proposalTitle(proposal)}</h2>
      <p className="muted small">
        {proposal.by === "reviewer" ? "Hivemind's reviewer" : proposal.by === "upkeep" ? "Skill upkeep" : "You"} proposed this.{" "}
        {proposal.session && <ArrowLink onClick={() => openSession(proposal.session!)}>Open the session it came from</ArrowLink>}{" "}
        {proposal.kind !== "create" && <ArrowLink onClick={() => openSkills(proposal.name)}>Open {proposal.name}</ArrowLink>}
      </p>
      {proposal.reason && <p>{proposal.reason}</p>}
      {proposal.kind === "archive" ? (
        <p className="muted">Archiving removes the skill from the Claude Code and Codex skill folders. Hivemind keeps every version, so you can restore it.</p>
      ) : (
        <>
          <label className="field">
            <span>Description: when should an agent use it?</span>
            <input value={description} onChange={(e) => setDescription(e.target.value)} />
          </label>
          {proposal.kind === "patch" && base.data && <CodeDiff path="SKILL.md" base={before} head={body} />}
          <label className="field">
            <span>SKILL.md (needs When to use, When not to use and Steps)</span>
            <textarea rows={16} value={body} onChange={(e) => setBody(e.target.value)} />
          </label>
          <p className="muted small">Approving publishes it to your Claude Code and Codex skill folders, for Hivemind sessions and your own.</p>
        </>
      )}
      <div className="work-actions">
        <button className="primary" disabled={busy} onClick={() => decide(true)}>{proposal.kind === "archive" ? "Archive" : edited ? "Approve with edits" : "Approve and publish"}</button>
        <input aria-label="Why reject" placeholder="Why not (optional)" value={why} onChange={(e) => setWhy(e.target.value)} />
        <button disabled={busy} onClick={() => decide(false)}>Reject</button>
      </div>
    </>
  );
}
