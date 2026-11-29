// @vitest-environment jsdom
// Codex re-review of 75ce884, R2-P1: the reach fields report only the field the user touched, so a Private flag that
// changed while the dialog was open is never sent back as it was when the dialog opened.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { VaultInfo } from "../../lib/notebooks";
import { NotebookSettings, ReachFields } from "./NotebookSettings";

let vault: VaultInfo | null = null;
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    if (cmd === "notebook_vault_info") return vault;
    if (cmd === "notebook_meta_get") return {};
    if (cmd === "lm") return { exit_code: 0, error: null, result: {} };
    return null;
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = "" });

describe("agent reach in notebook settings", () => {
  it("a click on a visibility reports the visibility alone", async () => {
    const changes: unknown[] = [];
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(<ReachFields value={{ visibility: "searchable", private: false }} onChange={(c) => changes.push(c)} />));
    const radios = el.querySelectorAll<HTMLInputElement>("input[type=radio]");
    await act(async () => radios[0].click());
    const box = el.querySelector<HTMLInputElement>("input[type=checkbox]")!;
    await act(async () => box.click());
    expect(changes).toEqual([{ visibility: "hidden" }, { private: true }]);
  });
});

// NS-9A: a vault notebook's settings list what Hivemind read from `.obsidian`; any other notebook shows no such section.
describe("Read from Obsidian in notebook settings", () => {
  const read: VaultInfo = { vault: true, attachmentFolderPath: "./assets", newLinkFormat: "relative", useMarkdownLinks: true, alwaysUpdateLinks: true, dailyNotes: true, templates: false };
  const show = async () => {
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root!.render(<QueryClientProvider client={client}><NotebookSettings notebook={{ id: "nb-1", path: "C:\vault", title: "Vault", added: "" }} onClose={() => {}} /></QueryClientProvider>));
    for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    return document.body.textContent ?? "";
  };

  it("lists the values found in a vault", async () => {
    vault = read;
    const text = await show();
    expect(text).toContain("Read from Obsidian");
    expect(text).toContain("Attachment folder: ./assets");
    expect(text).toContain("New links: Markdown links, relative path");
    expect(text).toContain("Update links when a page moves: always");
    expect(text).toContain("Daily notes settings: found");
    expect(text).toContain("Templates settings: not found");
  });

  it("names the root and shows Obsidian's defaults for a vault with nothing set", async () => {
    vault = { ...read, attachmentFolderPath: "/", newLinkFormat: "shortest", useMarkdownLinks: false, alwaysUpdateLinks: false, dailyNotes: false };
    const text = await show();
    expect(text).toContain("Attachment folder: the notebook's root folder");
    expect(text).toContain("New links: wiki links, shortest path");
    expect(text).toContain("Update links when a page moves: ask first");
  });

  it("is not there for a notebook that is not a vault", async () => {
    vault = { ...read, vault: false };
    expect(await show()).not.toContain("Read from Obsidian");
  });
});
