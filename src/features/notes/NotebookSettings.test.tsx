// @vitest-environment jsdom
// Codex re-review of 75ce884, R2-P1: the reach fields report only the field the user touched, so a Private flag that
// changed while the dialog was open is never sent back as it was when the dialog opened.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { useConnection } from "../../lib/connection";
import { setTransport, type Invoke } from "../../lib/lm";
import type { VaultInfo } from "../../lib/notebooks";
import { useToasts } from "../../ui/toast";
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

  it("PRIV-1: with one level per folder there are three levels, Hidden first (the strict level, named hidden since 2026-12-03), and no Private checkbox", async () => {
    const changes: unknown[] = [];
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(<ReachFields levels value={{ visibility: "private", private: true }} onChange={(c) => changes.push(c)} />));
    const radios = [...el.querySelectorAll<HTMLInputElement>("input[type=radio]")];
    expect(radios.map((r) => r.parentElement!.querySelector("b")!.textContent)).toEqual(["Hidden.", "Searchable.", "Injectable."]);
    expect(radios.map((r) => r.checked)).toEqual([true, false, false]);
    expect(el.querySelector("input[type=checkbox]")).toBeNull();
    expect(el.textContent).toContain("Agents cannot read, search or receive the folder's files (best effort).");
    expect(el.textContent).not.toContain("Private");
    await act(async () => radios[2].click());
    expect(changes).toEqual([{ visibility: "injectable" }]);
  });

  it("PRIV-1: opening a private notebook sends --no-private with the level, in one doc folder set", async () => {
    const argvs: string[][] = [];
    setTransport(async (_cmd, a) => {
      const argv = a.argv as string[];
      argvs.push(argv);
      return { exit_code: 0, result: argv[0] === "domains" ? { domains: [] } : { folder: { domain: "demo", level: "searchable" } }, error: null };
    });
    useConnection.setState({ commands: ["doc"], capabilities: { docs: { version: 2, max_page_bytes: 1, folder_policy: 4 } } });
    try {
      root = createRoot(document.body.appendChild(document.createElement("div")));
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const notebook = { id: "nb-1", path: "C:\\Wiki", title: "Wiki", added: "", domain: "demo", visibility: "private" as const, private: true };
      await act(async () => root!.render(<QueryClientProvider client={client}><NotebookSettings notebook={notebook} onClose={() => {}} /></QueryClientProvider>));
      const radios = [...document.querySelectorAll<HTMLInputElement>("input[name=reach]")];
      expect(radios.map((r) => r.checked)).toEqual([true, false, false]);
      expect(document.querySelector(".reach input[type=checkbox]")).toBeNull();
      await act(async () => radios[1].click());
      const save = [...document.querySelectorAll("button")].find((b) => b.textContent === "Save")!;
      await act(async () => { save.click(); await new Promise((r) => setTimeout(r, 20)); });
      expect(argvs.filter((a) => a[0] === "doc")).toEqual([["doc", "folder", "set", "--domain", "demo", "--no-private", "--visibility", "searchable", "--", "C:\\Wiki"]]);
    } finally {
      setTransport(invoke as Invoke);
      useConnection.setState({ commands: [], capabilities: undefined });
    }
  });

  it("Codex review of stage D, P1: a level picked while the dialog showed the notebook open never reopens one made private since, and says it stayed private", async () => {
    const argvs: string[][] = [];
    setTransport(async (_cmd, a) => {
      const argv = a.argv as string[];
      argvs.push(argv);
      // Living Memory made the folder private after the dialog opened; without --no-private it keeps it private.
      const held = { folder: { domain: "demo", level: "private", visibility: "hidden", private: true }, changed: false, note: "still private" };
      return { exit_code: 0, result: argv[0] === "domains" ? { domains: [] } : held, error: null };
    });
    useConnection.setState({ commands: ["doc"], capabilities: { docs: { version: 2, max_page_bytes: 1, folder_policy: 4 } } });
    useToasts.setState({ items: [] });
    try {
      root = createRoot(document.body.appendChild(document.createElement("div")));
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const notebook = { id: "nb-1", path: "C:\\Wiki", title: "Wiki", added: "", domain: "demo", visibility: "searchable" as const, private: false };
      await act(async () => root!.render(<QueryClientProvider client={client}><NotebookSettings notebook={notebook} onClose={() => {}} /></QueryClientProvider>));
      const radios = [...document.querySelectorAll<HTMLInputElement>("input[name=reach]")];
      expect(radios.map((r) => r.checked)).toEqual([false, true, false]);
      await act(async () => radios[2].click());
      const save = [...document.querySelectorAll("button")].find((b) => b.textContent === "Save")!;
      await act(async () => { save.click(); await new Promise((r) => setTimeout(r, 20)); });
      expect(argvs.filter((a) => a[0] === "doc")).toEqual([["doc", "folder", "set", "--domain", "demo", "--visibility", "injectable", "--", "C:\\Wiki"]]);
      expect(useToasts.getState().items.map((t) => [t.kind, t.text])).toEqual([["warn", expect.stringContaining("Wiki stayed hidden")]]);
    } finally {
      setTransport(invoke as Invoke);
      useConnection.setState({ commands: [], capabilities: undefined });
    }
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
