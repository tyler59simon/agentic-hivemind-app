// What waits for the user before it takes effect, for Home's "Needs you" (INBOX-1): page edits agents proposed, skill proposals and
// paused skill syncs, capture batches, architecture updates agents proposed, and architecture output behind its repository. Each
// is decided on its own page; the queries use those pages' keys, so their caches are shared.
import { useQueries, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { systemStaleness } from "../../lib/architecture";
import { useDocsEnabled, useSystemsEnabled } from "../../lib/connection";
import { allProposalsQuery, type Project } from "../../lib/lm";
import { skillProposalsQuery, skillsQuery } from "../../lib/skills";
import { useInbox as useCaptureInbox } from "../executive/useExecutive";
import { systemsForProject } from "../projects/scope";
import { pausedSkills } from "../skills/skills";
import { systemsQuery, useSystemProposals } from "../systems/useSystem";

/** Narrowed to `project` where an item has one: capture batches and systems. Page edits and skills are not per project. */
export function useWaiting(project?: Project) {
  const systemsOn = useSystemsEnabled();
  const docsOn = useDocsEnabled();

  const pageDrafts = useQuery({ ...allProposalsQuery(), enabled: docsOn, retry: false, refetchOnMount: "always" });
  const pages = useMemo(() => (pageDrafts.data ?? []).filter((p) => p.status === "pending"), [pageDrafts.data]);

  const skillDrafts = useQuery({ ...skillProposalsQuery(), refetchOnMount: "always" });
  const skills = skillDrafts.data ?? [];
  const skillList = useQuery({ ...skillsQuery(), refetchOnMount: "always" });
  const syncs = useMemo(() => pausedSkills(skillList.data ?? []), [skillList.data]);

  // A capture batch with no project still waits.
  const captureInbox = useCaptureInbox();
  const captures = useMemo(() => captureInbox.waiting.filter((b) => !project || !b.project || b.project === project.slug), [captureInbox.waiting, project]);

  const registry = useQuery({ ...systemsQuery(), enabled: systemsOn });
  const all = useMemo(() => registry.data?.systems ?? [], [registry.data]);
  const scoped = useMemo(() => (project ? systemsForProject(project, all) : all).filter((s) => s.status !== "retired"), [project, all]);
  const proposals = useSystemProposals(scoped, all).items.filter((i) => i.update && i.proposer);
  // Only systems with both a repository and an architecture folder can be behind.
  const tracked = useMemo(() => scoped.filter((s) => s.repos.length && s.architecture), [scoped]);
  const staleness = useQueries({
    queries: tracked.map((s) => ({ queryKey: ["architecture", s.slug, "staleness", "review"], queryFn: () => systemStaleness(s.slug), staleTime: 60_000, retry: false })),
  });
  const behind = useMemo(() => tracked.flatMap((system, i) => {
    const stale = staleness[i]?.data;
    return stale?.behind ? [{ system, stale }] : [];
  }), [tracked, staleness]);

  // Still reading, or a read that failed: Home must not call that an empty queue (Codex review of INBOX-2, C3). A failed read
  // still shows what the others found.
  const reads = [docsOn ? pageDrafts : null, skillDrafts, skillList, systemsOn ? registry : null].filter((q) => q !== null);
  const loading = reads.some((q) => q.isLoading);
  const error = reads.find((q) => q.error)?.error ?? null;

  return { pages, skills, syncs, captures, proposals, behind, loading, error };
}
