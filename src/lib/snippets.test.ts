// @vitest-environment jsdom
// CSS snippets (DOCOS-1H D): one style element per enabled file, after the app's own styles.
import { beforeEach, describe, expect, it, vi } from "vitest";

const files = vi.hoisted(() => new Map<string, string>());
const invoke = vi.hoisted(() => vi.fn(async (cmd: string, args?: { name?: string; key?: string; value?: unknown }) => {
  if (cmd === "snippet_read") {
    const text = files.get(args!.name!);
    if (text === undefined) throw new Error("not found");
    return text;
  }
  return null;
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
const heard = vi.hoisted(() => new Map<string, (e: { payload: unknown }) => void>());
vi.mock("@tauri-apps/api/event", () => ({ emit: vi.fn(async () => undefined), listen: vi.fn(async (name: string, fn: (e: { payload: unknown }) => void) => { heard.set(name, fn); return () => undefined; }) }));
vi.mock("../ui/toast", () => ({ toast }));

const { applySnippets, setSnippetEnabled, turnOffSnippets, initSnippets } = await import("./snippets");

const snippets = () => [...document.head.querySelectorAll<HTMLStyleElement>("style[data-snippet]")].map((s) => [s.dataset.snippet, s.textContent]);

beforeEach(async () => {
  files.clear();
  toast.mockClear();
  invoke.mockClear();
  await applySnippets([]);
  document.head.innerHTML = "";
});

describe("applySnippets", () => {
  it("adds one style element per enabled file, in name order", async () => {
    files.set("b.css", "p{color:blue}");
    files.set("a.css", "p{color:red}");
    await applySnippets(["b.css", "a.css"]);
    expect(snippets()).toEqual([["a.css", "p{color:red}"], ["b.css", "p{color:blue}"]]);
  });

  it("keeps the snippets after the app's own styles, also ones added later", async () => {
    files.set("a.css", "p{}");
    await applySnippets(["a.css"]);
    const later = document.createElement("style");
    later.id = "app-chunk";
    document.head.append(later);
    await applySnippets(["a.css"]);
    expect(document.head.lastElementChild?.getAttribute("data-snippet")).toBe("a.css");
  });

  it("updates the text of a file that changed and removes a disabled one", async () => {
    files.set("a.css", "p{--x:1}"); files.set("b.css", "p{--x:2}");
    await applySnippets(["a.css", "b.css"]);
    files.set("a.css", "p{--x:3}");
    await applySnippets(["a.css"]);
    expect(snippets()).toEqual([["a.css", "p{--x:3}"]]);
    await applySnippets([]);
    expect(snippets()).toEqual([]);
  });

  it("skips a file that cannot be read, removes its old style and reports it once", async () => {
    files.set("a.css", "p{--x:4}"); files.set("gone.css", "p{}");
    await applySnippets(["a.css", "gone.css"]);
    files.delete("gone.css");
    await applySnippets(["a.css", "gone.css"]);
    await applySnippets(["a.css", "gone.css"]);
    expect(snippets()).toEqual([["a.css", "p{--x:4}"]]);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(String(toast.mock.calls[0][0])).toContain("gone.css");
  });

  it("lets a newer change win over a read still on its way", async () => {
    files.set("a.css", "p{--x:a}"); files.set("b.css", "p{--x:b}");
    const first = applySnippets(["a.css"]);
    await applySnippets(["b.css"]);
    await first;
    expect(snippets()).toEqual([["b.css", "p{--x:b}"]]);
  });
});

describe("keeping snippets last", () => {
  it("moves the snippets back to the end when an app style is added after them", async () => {   // D05
    files.set("a.css", "p{--x:1}");
    await applySnippets(["a.css"]);
    const late = document.createElement("style");
    late.textContent = "p{--y:1}";
    document.head.append(late);
    await vi.waitFor(() => expect(document.head.lastElementChild?.getAttribute("data-snippet")).toBe("a.css"));
    const link = document.createElement("link");
    link.rel = "stylesheet";
    document.head.append(link);
    await vi.waitFor(() => expect(document.head.lastElementChild?.getAttribute("data-snippet")).toBe("a.css"));
    expect(document.head.querySelectorAll("style[data-snippet]")).toHaveLength(1);
  });
});

describe("reporting", () => {
  it("leaves the reported set and the toasts to the newest apply", async () => {   // D07
    files.set("a.css", "p{}");
    const stale = applySnippets(["bad.css"]);
    await applySnippets(["a.css"]);
    await stale;
    expect(toast).not.toHaveBeenCalled();
    await applySnippets(["bad.css"]);
    expect(toast).toHaveBeenCalledTimes(1);
  });
});

describe("toggling", () => {
  it("asks Rust to change one name and shows what the broadcast says", async () => {   // D03
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    files.set("a.css", "p{--x:1}");
    initSnippets();
    setSnippetEnabled("a.css", true);
    expect(invoke).toHaveBeenCalledWith("snippet_set_enabled", { name: "a.css", on: true });
    expect(invoke).not.toHaveBeenCalledWith("appearance_set", expect.anything());
    expect(snippets()).toEqual([]);   // nothing is shown before the file holds it
    await vi.waitFor(() => expect(heard.has("appearance")).toBe(true));
    heard.get("appearance")!({ payload: { css_snippets: ["a.css"] } });
    await vi.waitFor(() => expect(snippets()).toEqual([["a.css", "p{--x:1}"]]));
    vi.unstubAllGlobals();
  });

  it("turns every snippet off through Rust", () => {   // D02
    turnOffSnippets();
    expect(invoke).toHaveBeenCalledWith("snippets_turn_off");
  });
});
