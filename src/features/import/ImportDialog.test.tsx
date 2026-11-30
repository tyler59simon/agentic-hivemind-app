// @vitest-environment jsdom
// Import from OneNote walks from picking files to the report, and Undo import takes back what it made (DOCOS-1F).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
vi.mock("../../lib/importer", () => ({
  importPick: vi.fn(async () => ({
    session: "s1",
    sections: [{ name: "Meetings", html: [{ location: null, cid: null, html: "<p>Kickoff</p><br style='page-break-before:always'><p>Retro</p>" }], root: 0, parts: [], warnings: [], docx: null }],
  })),
  importDocx: vi.fn(),
  importAttach: vi.fn(),
  importClose: vi.fn(async (s: string) => { calls.push(`close ${s}`); }),
}));
vi.mock("../../lib/notebooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/notebooks")>()),
  listNotebooks: vi.fn(async () => [{ id: "nb", path: "C:/nb", title: "Work", added: "" }]),
  notebookTree: vi.fn(async () => ({ entries: [{ path: "Inbox", kind: "dir", size: 0, mtimeMs: 0 }], truncated: false })),
  notebookVaultInfo: vi.fn(async () => ({ vault: false })),
  deleteFile: vi.fn(async (_nb: string, path: string) => { calls.push(`trash ${path}`); return ""; }),
}));
vi.mock("../../documents/io", () => ({
  createDoc: vi.fn(async (_nb: string, path: string) => { calls.push(`create ${path}`); return { sha256: path, size: 1, mtimeMs: 1 }; }),
  createSection: vi.fn(async (_nb: string, path: string) => { calls.push(`mkdir ${path}`); }),
  attachBytes: vi.fn(),
}));

const { ImportDialog, useImportIntent } = await import("./ImportDialog");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; useImportIntent.getState().close(); });

const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === text)!;
const settle = () => act(async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); });

describe("Import from OneNote", () => {
  it("picks, previews, imports into the chosen folder and undoes", async () => {
    calls.length = 0;
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root!.render(<QueryClientProvider client={client}><ImportDialog /></QueryClientProvider>));
    expect(document.body.textContent).toBe("");
    await act(async () => useImportIntent.getState().open("nb", "Inbox"));
    expect(document.body.textContent).toContain("Single File Web Page (.mht)");

    await act(async () => button("Choose files…").click());
    await settle();
    expect(document.querySelector('[aria-label="Pages to import"]')?.textContent).toBe("Meetings: 2 pages (Kickoff, Retro)");
    expect((document.querySelectorAll("select")[1] as HTMLSelectElement).value).toBe("Inbox");
    expect(document.body.textContent).not.toContain("no page breaks");

    await act(async () => button("Import").click());
    await settle();
    expect(calls).toEqual(["mkdir Inbox/Meetings", "create Inbox/Meetings/Kickoff.md", "create Inbox/Meetings/Retro.md", "close s1"]);
    expect(document.body.textContent).toContain("2 pages imported into Inbox/Meetings.");

    await act(async () => button("Undo import").click());
    await settle();
    expect(calls.slice(4)).toEqual(["trash Inbox/Meetings/Retro.md", "trash Inbox/Meetings/Kickoff.md"]);
    expect(document.body.textContent).toContain("Undone: 2 files moved to the notebook's trash.");
    expect(button("Undo import")).toBeUndefined();
  });
});
