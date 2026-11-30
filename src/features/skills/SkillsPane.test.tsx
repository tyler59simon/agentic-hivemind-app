// @vitest-environment jsdom
// The Skills pane's title is its one h1 (DESK-A11Y A2), with the skill's own name an h2 below it. Since INBOX-1 it also lists
// skill proposals under Waiting for you and shows a paused skill's sync choices in its detail.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let replies: Record<string, unknown> = {};
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async (cmd: string) => replies[cmd] ?? null) }));

const { SkillsPane } = await import("./SkillsPane");
const { useApp } = await import("../../store");

let root: Root | null = null;
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; replies = {}; });

async function mount() {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><SkillsPane /></QueryClientProvider>));
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  return el;
}

const skill = (name: string, over: Record<string, unknown> = {}) => ({
  name, description: "d", version: 1, archived: false, createdAt: 1, updatedAt: 1, notes: [], sessions: [], body: "b", versions: [1], copies: [],
  uses: 0, lastUsed: null, passed: 0, failed: 0, reliability: null, stale: false, flagged: false, link: null, ...over,
});
const proposal = { id: "p1", kind: "create", name: "deploy", description: "Use when deploying", body: "## When to use", reason: "", baseVersion: null,
  session: null, sessionTitle: null, note: null, by: "reviewer", state: "pending", createdAt: 1, decidedAt: null, decision: null };

it("has one h1, Skills", async () => {
  const el = await mount();
  expect([...el.querySelectorAll("h1")].map((h) => h.textContent)).toEqual(["Skills"]);
  expect(el.querySelector("h1")!.closest(".skills-pane > .section-head")).not.toBeNull();
});

it("lists proposals under Waiting for you and shows the picked one", async () => {
  replies = { skills_list: [skill("ingest")], skill_proposals: [proposal] };
  useApp.setState({ route: { page: "notes", view: "skills", proposal: "p1" } });
  const el = await mount();
  expect([...el.querySelectorAll(".review-group")].map((h) => h.textContent)).toEqual(["Waiting for you", "Skills", "Recent reviews"]);
  expect(el.querySelector(".review-pane h2")?.textContent).toBe("New skill: deploy");
  expect([...el.querySelectorAll("button")].some((b) => b.textContent === "Approve and publish")).toBe(true);
});

it("shows a paused skill's sync choices in its detail", async () => {
  const paused = { kind: "conflict", reason: "", at: 1, noteText: null, skillText: null };
  replies = { skills_list: [skill("ingest", { link: { note: "n1", domain: "demo", title: "Restart", revision: "r", noteDigest: "d", version: 1, paused } })], skill_proposals: [] };
  useApp.setState({ route: { page: "notes", view: "skills", skill: "ingest" } });
  const el = await mount();
  expect(el.textContent).toContain("Sync paused: ingest");
  expect([...el.querySelectorAll("button")].some((b) => b.textContent === "Keep the skill file")).toBe(true);
  expect(el.textContent).not.toContain("Inbox");
});

// INBOX-U2: Up and Down move through the proposals and then the skills, and focus follows.
it("moves through proposals and skills with the arrow keys", async () => {
  replies = { skills_list: [skill("ingest")], skill_proposals: [proposal] };
  useApp.setState({ route: { page: "notes", view: "skills", proposal: "p1" } });
  const el = await mount();
  const nav = el.querySelector("nav.review-list")!;
  expect((document.activeElement as HTMLElement).dataset.key).toBe("p:p1");
  await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
  expect(useApp.getState().route).toEqual({ page: "notes", view: "skills", skill: "ingest" });
  expect((document.activeElement as HTMLElement).dataset.key).toBe("s:ingest");
  await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
  expect(useApp.getState().route).toEqual({ page: "notes", view: "skills", skill: "ingest" });
  // Codex review F6: another control in the list keeps its arrow keys.
  await act(async () => { nav.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })); });
  expect(useApp.getState().route).toEqual({ page: "notes", view: "skills", skill: "ingest" });
});

// Codex review F7: the first selection does not take focus from a form field.
it("leaves focus in a form field when the list first shows a selection", async () => {
  replies = { skills_list: [skill("ingest")], skill_proposals: [] };
  useApp.setState({ route: { page: "notes", view: "skills" } });
  const field = document.createElement("input");
  document.body.append(field);
  field.focus();
  await mount();
  expect(document.activeElement).toBe(field);
});
