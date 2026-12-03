// @vitest-environment jsdom
// PDF-3 Stage B: the quick switcher (Ctrl+O) lists a PDF with its extension, so it is not mistaken for the Markdown page of the same name.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const page = (path: string, kind: string) => ({ notebook: "nb-1", path, kind, title: path.replace(/\.(md|pdf)$/, ""), mtimeMs: 1 });
vi.mock("sigma", () => ({ default: class {} }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    switch (cmd) {
      case "notebooks_list": return [{ id: "nb-1", path: "C:\\one", title: "Main", added: "" }];
      case "index_pages": return [page("Roadmap.md", "md"), page("Reports/Roadmap.pdf", "pdf")];
      case "open_recent": return [];
      case "lm": return { exit_code: 0, error: null, result: { notes: [] } };
    }
    return null;
  }),
}));

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { Palette } = await import("./Palette");
const { useApp } = await import("../../store");

let root: Root | null = null;
const labels = () => [...document.querySelectorAll(".palette li button")].map((b) => b.querySelector("span")?.textContent);
const settle = async () => { for (let i = 0; i < 3; i++) await act(async () => { await new Promise((r) => setTimeout(r, 30)); }); };
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; useApp.getState().setPalette(null); });

describe("Ctrl+O and PDFs", () => {
  it("shows a PDF with .pdf and a Markdown page without an extension", async () => {
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    await act(async () => root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Palette onSettings={() => {}} onReconnect={() => {}} /></QueryClientProvider>));
    await act(async () => useApp.getState().setPalette("notes"));
    await settle();
    expect(labels().filter((l) => l?.startsWith("Roadmap")).sort()).toEqual(["Roadmap", "Roadmap.pdf"]);
  });
});
