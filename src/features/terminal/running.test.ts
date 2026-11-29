import { describe, expect, it } from "vitest";
import type { SessionInfo } from "../../lib/agent";
import type { TermInfo } from "../../lib/term";
import { runningSummary } from "./running";

const session = (o: Partial<SessionInfo>): SessionInfo => ({
  id: "s1", adapter: "claude-code", cliVersion: null, task: { kind: "work", project: "p", repo: "C:/src/paystream" }, title: "Fix login",
  workspace: [], status: "running", startedAt: 1, endedAt: null, costUsd: null, error: null, structured: null,
  mode: "interactive", policy: "ask", project: "p", worktree: null, turns: 0, filesChanged: null, context: [], model: null, system: null,
  review: null, sourceSha: null, interface: "chat", name: null, cliTitle: null, direct: null, noTask: false, access: null, effort: null, engineSession: null, role: null, profile: null, summary: null, verdict: null, ...o,
});
const term = (o: Partial<TermInfo>): TermInfo => ({ id: "s1", sessionId: "s1", engine: "claude", running: true, exitCode: null, windowsBuild: null, label: null, cwd: null, attention: null, ...o });

describe("runningSummary", () => {
  it("is empty when nothing runs", () => {
    expect(runningSummary([], [])).toEqual([]);
    expect(runningSummary([term({ running: false })], [session({ interface: "terminal", status: "ended" }), session({ id: "c", status: "succeeded" })])).toEqual([]);
  });

  it("lists running terminals and chat turns", () => {
    const sessions = [session({ id: "t", interface: "terminal" }), session({ id: "c", title: "Explain billing" }), session({ id: "w", status: "waiting", title: "Ask" }), session({ id: "d", status: "succeeded" })];
    const lines = runningSummary([term({ id: "t", sessionId: "t" }), term({ id: "login-codex", sessionId: null, engine: "codex" })], sessions);
    expect(lines).toEqual(["Fix login (terminal)", "Codex sign-in (terminal)", "Chat turn · Explain billing", "Chat turn · Ask"]);
  });

  it("lists a running wiki build after the terminals and chat turns", () => {
    expect(runningSummary([], [], { domain: "demo", project: "" })).toEqual(["Wiki build · demo"]);
    expect(runningSummary([term({})], [session({ interface: "terminal" }), session({ id: "c", title: "Ask" })], { domain: "demo", project: "core" })).toEqual(["Fix login (terminal)", "Chat turn · Ask", "Wiki build · demo (core)"]);
    expect(runningSummary([], [], null)).toEqual([]);
  });

  it("lists a running PDF document build by its name, after a wiki build", () => {   // PDF1-H1
    expect(runningSummary([], [], null, { name: "hm-brief" })).toEqual(["PDF document build: hm-brief"]);
    expect(runningSummary([], [], { domain: "demo", project: "" }, { name: "hm-brief" })).toEqual(["Wiki build · demo", "PDF document build: hm-brief"]);
    expect(runningSummary([], [], null, null)).toEqual([]);
  });

  it("lists a running PowerShell tab by its label and folder", () => {
    const shell = term({ id: "shell-1", sessionId: null, label: "PowerShell", cwd: "C:/src/paystream" });
    expect(runningSummary([shell, { ...shell, id: "shell-2", running: false }], [])).toEqual(["PowerShell · paystream (terminal)"]);
  });

  it("names a terminal as its tab does, with the user's rename", () => {
    const named = session({ id: "t", interface: "terminal", name: "Mine" });
    expect(runningSummary([term({ id: "t", sessionId: "t" })], [named])).toEqual(["Mine (terminal)"]);
  });
});
