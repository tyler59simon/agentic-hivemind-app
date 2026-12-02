// @vitest-environment jsdom
// MD-1 A: fenced code in Reading is coloured with the language support and colours Live uses.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PageView } from "./PageView";
import { HIGHLIGHT_LIMIT } from "../editor/highlight";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => {}) }));

let root: Root | null = null;
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });

async function show(text: string) {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => { root!.render(<PageView text={text} tabId="t1" onLink={() => {}} />); });
  return el;
}
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 300)); });

describe("code highlighting in Reading", () => {
  it("colours a ts fence with Live's tokens and keeps the text", async () => {
    const el = await show('```ts\nconst a: string = "x"; // note\n```');
    expect(el.querySelector("pre")?.textContent).toBe('const a: string = "x"; // note' + String.fromCharCode(10));
    await settle();
    const spans = [...el.querySelectorAll<HTMLElement>("pre code span")];
    expect(spans.find((s) => s.textContent === "const")?.style.color).toBe("var(--accent)");
    expect(spans.find((s) => s.textContent === '"x"')?.style.color).toBe("var(--syntax-string)");
    expect(spans.find((s) => s.textContent === "// note")?.style.color).toBe("var(--muted)");
    expect(el.querySelector("pre")?.textContent).toBe('const a: string = "x"; // note' + String.fromCharCode(10));
    expect(el.querySelector("pre")?.hasAttribute("data-highlight")).toBe(false);
  });

  it("leaves an unknown language and a fence without one plain", async () => {
    const el = await show("```nosuchlang\nconst a = 1\n```\n\n```\nconst b = 2\n```");
    await settle();
    expect(el.querySelectorAll("pre code span")).toHaveLength(0);
    expect(el.querySelectorAll("pre")).toHaveLength(2);
    expect(el.querySelector("pre")?.textContent).toBe("const a = 1" + String.fromCharCode(10));
  });

  it("leaves a fence over the cap plain", async () => {
    const big = "const a = 1;\n".repeat(Math.ceil(HIGHLIGHT_LIMIT / 13) + 1);
    const el = await show("```ts\n" + big + "```");
    expect(el.querySelector("pre")?.hasAttribute("data-highlight")).toBe(false);
    await settle();
    expect(el.querySelectorAll("pre code span")).toHaveLength(0);
  });

  it("marks a fence pending until its language has loaded", async () => {
    const el = document.createElement("div");
    document.body.append(el);
    root = createRoot(el);
    // A synchronous act returns before the language's import resolves.
    act(() => { root!.render(<PageView text={"```ts\nconst a = 1\n```"} tabId="t1" onLink={() => {}} />); });
    expect(el.querySelector("pre")?.getAttribute("data-highlight")).toBe("pending");
    await settle();
    expect(el.querySelector("pre")?.hasAttribute("data-highlight")).toBe(false);
  });
});
