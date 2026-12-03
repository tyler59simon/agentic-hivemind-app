// @vitest-environment jsdom
// MD-1 C and OBS-2 A: the editor builds its `RichContext` by hand (`latestRich`), so a member that it does not forward is lost
// silently. Every member of the page's context must come through it.
import { describe, expect, it, vi } from "vitest";
import type { MutableRefObject } from "react";
import { latestRich, type CodeEditorProps } from "./CodeEditor";
import type { RichContext } from "./rich/context";

// A record over every key of `RichContext`: adding a member without listing it here does not compile.
const MEMBERS: Record<keyof RichContext, unknown> = {
  pictureUrl: () => "u", readEmbed: async () => null, watchEmbed: () => () => {}, renderEmbed: () => () => {}, renderQuery: () => () => {},
  openPage: () => {}, openHref: () => {}, attach: async () => "a", attachDropped: async () => "a", attachPath: async () => "a", attachNear: async () => "a",
  attachDroppedPath: async () => "a", notebook: { id: "nb", files: [] }, folder: "f", fail: () => {},
};

describe("latestRich", () => {
  it("forwards every member of the page's rich context", () => {
    const rich = Object.fromEntries(Object.entries(MEMBERS).map(([k, v]) => [k, typeof v === "function" ? vi.fn(v as () => unknown) : v])) as unknown as RichContext;
    const ctx = latestRich({ current: { rich } as CodeEditorProps } as MutableRefObject<CodeEditorProps>);
    for (const key of Object.keys(MEMBERS) as (keyof RichContext)[]) expect(ctx[key], key).toBeDefined();
    expect(ctx.folder).toBe("f");
    expect(ctx.notebook).toBe(rich.notebook);
  });

  it("calls the page's own renderQuery with the element, the source and the fence's language, and has none when the page has none", () => {
    const render = vi.fn(() => () => {});
    const latest = { current: { rich: { renderQuery: render } } } as unknown as MutableRefObject<CodeEditorProps>;
    const el = document.createElement("div");
    latestRich(latest).renderQuery!(el, "LIST");
    expect(render).toHaveBeenCalledWith(el, "LIST");
    latestRich(latest).renderQuery!(el, "not done", "tasks");
    expect(render).toHaveBeenLastCalledWith(el, "not done", "tasks");
    latest.current = { rich: {} } as unknown as CodeEditorProps;
    expect(latestRich(latest).renderQuery).toBeUndefined();
  });
});

describe("latestRich and bases", () => {
  it("passes a base fence's and a base embed's language through renderQuery", () => {
    const render = vi.fn(() => () => {});
    const latest = { current: { rich: { renderQuery: render } } } as unknown as MutableRefObject<CodeEditorProps>;
    const el = document.createElement("div");
    latestRich(latest).renderQuery!(el, "views: []", "base");
    expect(render).toHaveBeenLastCalledWith(el, "views: []", "base");
    latestRich(latest).renderQuery!(el, "Books.base#List", "baseEmbed");
    expect(render).toHaveBeenLastCalledWith(el, "Books.base#List", "baseEmbed");
  });
});
