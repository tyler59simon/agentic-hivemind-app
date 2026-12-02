// @vitest-environment jsdom
// OBS-1 stage D2: the Rename dialog of the Tags view previews the pages and occurrences, says when it merges, refuses a bad name,
// and applies only after the preview.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const calls: { cmd: string; args: Record<string, unknown> }[] = [];
const disk: Record<string, string> = { "nb:A.md": "#plan/q1 and #plan", "nb:B.md": "---\ntags: [plan]\n---\n#keep" };
vi.mock("sigma", () => ({ default: class {} }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown>) => {
    calls.push({ cmd, args });
    if (cmd === "index_graph") {
      return { links: [], pages: [
        { notebook: "nb", path: "A.md", kind: "md", title: "A", tags: ["plan", "plan/q1"] },
        { notebook: "nb", path: "B.md", kind: "md", title: "B", tags: ["plan", "keep"] },
        { notebook: "nb", path: "C.md", kind: "md", title: "C", tags: ["keep"] },
      ] };
    }
    if (cmd === "file_read") return { text: disk[`${args.notebook}:${args.path}`], sha256: `sha-${args.path}`, size: 1, mtimeMs: 1, readOnly: null, binary: false, format: { encoding: "UTF-8", bom: false, eol: "lf", confidence: "valid" } };
    if (cmd === "file_save") return { status: "saved", sha256: "n", size: 1, mtimeMs: 2 };
    return null;
  }),
}));

const { RenamePageTag, summary } = await import("./RenamePageTag");
const { useToasts } = await import("../../ui/toast");

let root: Root | null = null;
const onClose = vi.fn();
beforeEach(() => { calls.length = 0; onClose.mockClear(); useToasts.setState({ items: [] }); });
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });

async function open() {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const client = new QueryClient();
  await act(async () => { root!.render(<QueryClientProvider client={client}><RenamePageTag tag="plan" onClose={onClose} /></QueryClientProvider>); });
}
const dialog = () => document.body.querySelector('[role="dialog"]')!;
const button = (label: string) => [...dialog().querySelectorAll("button")].find((b) => b.textContent?.startsWith(label))!;
async function type(value: string) {
  const input = dialog().querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const click = (label: string) => act(async () => { button(label).click(); });

describe("the Rename dialog for a page tag", () => {
  it("refuses the same name and a bad one, and does not preview them", async () => {
    await open();
    expect((button("Preview") as HTMLButtonElement).disabled).toBe(true);
    await type("two words");
    expect(dialog().textContent).toContain("A tag name has letters");
    expect((button("Preview") as HTMLButtonElement).disabled).toBe(true);
  });

  it("previews the pages and occurrences, says it merges into an existing tag, then writes", async () => {
    await open();
    await type("keep");
    await click("Preview");
    const text = dialog().textContent!;
    expect(text).toContain("in 2 pages: 2 times in the text and 1 time in front matter");
    expect(text).toContain("#plan/q1");
    expect(text).toContain("This merges");
    expect(text).toContain("already used by 2 pages");
    expect(calls.some((c) => c.cmd === "file_save")).toBe(false);
    await click("Rename in 2 pages");
    const saves = calls.filter((c) => c.cmd === "file_save").map((c) => [c.args.path, c.args.text, c.args.source]);
    expect(saves).toEqual([["A.md", "#keep/q1 and #keep", "tags"], ["B.md", "---\ntags: [keep]\n---\n#keep", "tags"]]);
    expect(useToasts.getState().items[0].text).toBe("Renamed #plan to #keep in 2 pages.");
    expect(onClose).toHaveBeenCalled();
  });

  it("goes back from the preview to the name", async () => {
    await open();
    await type("elsewhere");
    await click("Preview");
    expect(dialog().textContent).not.toContain("This merges");
    await click("Back");
    expect(dialog().querySelector("input")).not.toBeNull();
  });
});

describe("summary", () => {
  it("names the open pages left unsaved and the pages left alone", () => {
    expect(summary({ from: "a", to: "b" }, { updated: [1], edited: [1, 2], skipped: [1] })).toBe(
      "Renamed #a to #b in 3 pages; 2 open pages are changed but not saved yet; 1 page left alone (changed since the preview or not ready).");
  });
});
