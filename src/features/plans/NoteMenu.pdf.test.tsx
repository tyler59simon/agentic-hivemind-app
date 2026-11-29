// @vitest-environment jsdom
// PDF-1: a note's menu offers Export PDF when Living Memory can print PDFs, and opens Export PDF on the notes template with that note.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("../viewer/NoteView", () => ({
  noteQuery: (ref: string) => ({ queryKey: ["note", ref], queryFn: async () => ({ id: "1", domain: "d", title: "T", type: "knowledge", status: "active", revision: "rev1" }) }),
}));

const { NoteMenu } = await import("./NoteMenu");
const { useConnection } = await import("../../lib/connection");
const { usePdfDialog } = await import("../pdf/PdfDialog");

let root: ReturnType<typeof createRoot> | null = null;
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; usePdfDialog.setState({ preset: null }); });

async function menuItems() {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient()}><NoteMenu refId="d:1" /></QueryClientProvider>));
  for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  await act(async () => el.querySelector<HTMLButtonElement>('button[aria-label="Note actions"]')!.click());
  return [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
}

describe("Export PDF in a note's menu", () => {
  it("is hidden without the pdf capability", async () => {
    useConnection.setState({ capabilities: { history: 3 } });
    expect((await menuItems()).map((b) => b.textContent)).not.toContain("Export PDF…");
  });

  it("opens Export PDF on the notes template with the note's reference and domain", async () => {
    useConnection.setState({ capabilities: { pdf: { version: 1 } } });
    const item = (await menuItems()).find((b) => b.textContent === "Export PDF…")!;
    await act(async () => item.click());
    expect(usePdfDialog.getState().preset).toEqual({ template: "notes", domain: "d", refs: ["d:1"] });
  });
});
