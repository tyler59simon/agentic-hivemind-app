// @vitest-environment jsdom
// A folder notebook with page edits from agents says "N agent edits" and opens Agent edits (CON-9, INBOX-1).
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

const { NotebookTree, reachLabel } = await import("./NotebookTree");

// Living Memory renamed its strict level hidden on 2026-12-03; with an older one (no levels) the private flag is its own setting.
describe("the reach badge beside a notebook's name", () => {
  it("says Hidden for the strict level, and Private for the separate flag of an older Living Memory", () => {
    expect(reachLabel({ visibility: "private", private: true }, true)).toBe("Hidden");
    expect(reachLabel({ visibility: "searchable", private: true }, false)).toBe("Private");
    expect(reachLabel({ visibility: "hidden", private: false }, false)).toBe("Hidden");
    expect(reachLabel({ visibility: "injectable", private: false }, true)).toBe("Injectable");
    expect(reachLabel({ visibility: "searchable", private: false }, true)).toBeNull();
  });
});

let root: Root | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

async function edits(count: number | undefined, onEdits = () => {}) {
  const notebook = { id: "nb-1", path: "C:\Users\me\Wiki", title: "Team wiki", added: "" };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["notebook-tree", notebook.id], { entries: [], truncated: false });
  client.setQueryData(["notebook-meta", notebook.id], {});
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<QueryClientProvider client={client}><NotebookTree notebook={notebook} onSettings={() => {}} edits={count} onEdits={onEdits} /></QueryClientProvider>));
  return document.querySelector(".proposals-badge");
}

describe("the agent edits badge of a folder notebook", () => {
  it("says how many page edits wait, in the singular and the plural, and opens Agent edits", async () => {
    const opened = vi.fn();
    expect((await edits(1, opened))?.textContent).toBe("1 agent edit");
    await act(async () => (document.querySelector(".proposals-badge") as HTMLButtonElement).click());
    expect(opened).toHaveBeenCalledTimes(1);
    await act(async () => root?.unmount());
    expect((await edits(3))?.textContent).toBe("3 agent edits");
  });

  it("is absent when no edit waits", async () => {
    expect(await edits(0)).toBeNull();
    await act(async () => root?.unmount());
    expect(await edits(undefined)).toBeNull();
  });
});


describe("the notebook actions menu", () => {
  it("offers no Word document and no rich page: Word files are only shown, and Markdown is the one page format", async () => {
    await edits(0);
    await act(async () => (document.querySelector('[aria-label="Notebook actions"]') as HTMLButtonElement).click());
    const items = [...document.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent);
    expect(items).toContain("New canvas");
    expect(items).toContain("New PDF document");
    expect(items.filter((t) => /Word|rich/i.test(t ?? ""))).toEqual([]);
  });
});
