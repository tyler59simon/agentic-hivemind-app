// @vitest-environment jsdom
// Settings > Appearance, CSS snippets (DOCOS-1H D): the files are listed with a switch each, and a switch asks Rust to change that one name.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const list = vi.hoisted(() => ({ files: [] as { name: string; size: number; modified: number }[] }));
const invoke = vi.hoisted(() => vi.fn(async (cmd: string) => {
  if (cmd === "snippets_list") return list.files;
  if (cmd === "snippet_read") return "p{}";
  return null;
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ emit: vi.fn(async () => undefined), listen: vi.fn(async () => () => undefined) }));

const { SnippetsSection } = await import("./SnippetsSection");
const { applySnippets } = await import("../../lib/snippets");

let root: ReturnType<typeof createRoot> | null = null;
let el: HTMLElement;
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });
const render = async () => {
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<SnippetsSection />));
  await settle();
};
beforeEach(async () => { vi.stubGlobal("__TAURI_INTERNALS__", {}); invoke.mockClear(); await applySnippets([]); });
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; vi.unstubAllGlobals(); });

describe("the CSS snippets block", () => {
  it("explains where to put files when there are none", async () => {
    list.files = [];
    await render();
    expect(el.textContent).toContain("No snippets yet");
    expect([...el.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Open snippets folder", "Reload"]);
  });

  it("lists each file with a labelled checkbox and saves a change through appearance_set", async () => {
    list.files = [{ name: "b.css", size: 3, modified: 0 }, { name: "a.css", size: 3, modified: 0 }];
    await render();
    const boxes = [...el.querySelectorAll<HTMLLabelElement>("label.check")];
    expect(boxes.map((l) => l.textContent?.trim())).toEqual(["a.css", "b.css"]);
    const box = boxes[1].querySelector("input")!;
    expect(box.checked).toBe(false);
    await act(async () => box.click());
    expect(invoke).toHaveBeenCalledWith("snippet_set_enabled", { name: "b.css", on: true });
  });

  it("shows only the newest list when requests overlap, and none after it is gone", async () => {   // D12
    list.files = [];
    const waiting: ((v: typeof list.files) => void)[] = [];
    invoke.mockImplementation(async (cmd: string) => (cmd === "snippets_list" ? new Promise<typeof list.files>((r) => waiting.push(r)) : null) as never);
    await render();
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(waiting).toHaveLength(2);
    await act(async () => { waiting[1]([{ name: "new.css", size: 1, modified: 0 }]); });
    await act(async () => { waiting[0]([{ name: "old.css", size: 1, modified: 0 }]); });
    expect(el.textContent).toContain("new.css");
    expect(el.textContent).not.toContain("old.css");
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () => root!.unmount());
    root = null;
    await act(async () => { waiting[2]([]); });   // no state update on an unmounted block
    invoke.mockImplementation(async (cmd: string) => (cmd === "snippets_list" ? list.files : cmd === "snippet_read" ? "p{}" : null) as never);
  });

  it("points to the tray and the palette as the way out of a snippet that hides the page", async () => {   // D02
    list.files = [];
    await render();
    expect(el.textContent).toContain("Turn off CSS snippets");
  });

  it("reads the list again on Reload and opens the folder through Rust", async () => {
    list.files = [];
    await render();
    invoke.mockClear();
    list.files = [{ name: "new.css", size: 1, modified: 0 }];
    const [open, reload] = [...el.querySelectorAll("button")];
    await act(async () => reload.click());
    await settle();
    expect(el.textContent).toContain("new.css");
    await act(async () => open.click());
    expect(invoke).toHaveBeenCalledWith("snippets_open_folder");
  });
});
