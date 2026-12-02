// @vitest-environment jsdom
// MD-1 A: a highlighted fence and a toggle drawn for export reach the HTML file with their colours and open state.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PageView } from "./PageView";
import { buildHtml } from "./exportHtml";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => {}) }));

let root: Root | null = null;
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });

describe("HTML export of Reading view", () => {
  it("carries the token colours and opens toggles", async () => {
    const paper = document.createElement("div");
    paper.className = "print-root";
    paper.setAttribute("data-paper", "");
    document.body.append(paper);
    root = createRoot(paper);
    const text = "```ts\nconst a = 1; // note\n```\n\n<details>\n<summary>More</summary>\n\nHidden **text**\n\n</details>";
    await act(async () => { root!.render(<PageView text={text} tabId="p" onLink={() => {}} eager />); });
    await act(async () => { await new Promise((r) => setTimeout(r, 300)); });
    expect(paper.querySelector('pre[data-highlight="pending"]')).toBeNull();
    const { bytes } = await buildHtml(paper, { title: "T" }, { image: async () => new Uint8Array(), font: async () => null });
    const page = new DOMParser().parseFromString(new TextDecoder().decode(bytes), "text/html");
    const spans = [...page.querySelectorAll<HTMLElement>("pre code span")];
    expect(spans.find((s) => s.textContent === "const")?.getAttribute("style")).toContain("color: var(--accent)");
    expect(spans.find((s) => s.textContent === "// note")?.getAttribute("style")).toContain("color: var(--muted)");
    expect(page.querySelector("details")?.hasAttribute("open")).toBe(true);
    expect(page.querySelector("details strong")?.textContent).toBe("text");
  });
});
