// @vitest-environment jsdom
// A rich page's `![[embed]]` redraws when its page changes, and only the latest read may update it.
import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EmbedPage, RichContext } from "../editor/rich/context";

vi.mock("mermaid", () => ({ default: { initialize: vi.fn(), render: vi.fn(async () => ({ svg: "<svg></svg>" })) } }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("../../lib/lm", () => ({ read: vi.fn() }));
vi.mock("../../lib/architecture", () => ({ systemDiagram: vi.fn() }));
vi.mock("../../workspace/store", () => ({ useWorkspace: { getState: () => ({ openNote: vi.fn() }) } }));
vi.mock("../hmdoc/blocks/pdf", () => ({ drawPage: vi.fn() }));
vi.mock("../review/language", () => ({ loadLanguage: vi.fn(async () => null) }));

Range.prototype.getClientRects = function () { return [] as unknown as DOMRectList; };
Range.prototype.getBoundingClientRect = function () { return new DOMRect(); };

const { withViews } = await import("./views");
const { withEmbedViews } = await import("../hmdoc/blocks/embedViews");
const { hmdocExtensions } = await import("../hmdoc/schema");

const editors: Editor[] = [];
afterEach(() => { editors.splice(0).forEach((e) => e.destroy()); document.body.innerHTML = ""; });
const settle = () => new Promise<void>((r) => setTimeout(r, 10));

describe("an embed in the rich editor", () => {
  it("shows the page's latest text when reads finish out of order", async () => {
    const reads: ((p: EmbedPage) => void)[] = [];
    const shown: string[] = [];
    let changed = () => {};
    const ctx: RichContext = {
      pictureUrl: () => null, openPage: vi.fn(), openHref: vi.fn(), fail: vi.fn(),
      readEmbed: () => new Promise((resolve) => { reads.push(resolve); }),
      renderEmbed: (_el, page) => { shown.push(page.text); return () => {}; },
      watchEmbed: (_t, onChange) => { changed = onChange; return () => {}; },
    };
    const element = document.createElement("div");
    document.body.append(element);
    const env = { ctx: () => ctx, edit: vi.fn() };
    editors.push(new Editor({
      element, extensions: withEmbedViews(withViews(hmdocExtensions(), env), env),
      content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "embed", attrs: { value: "Q1" } }] }] } as never,
    }));
    await settle();
    changed();
    await settle();
    expect(reads.length).toBe(2);
    // The newer read finishes first; the older one must not draw over it.
    reads[1]({ title: "Q1", path: "Q1.md", text: "new" });
    await settle();
    reads[0]({ title: "Q1", path: "Q1.md", text: "old" });
    await settle();
    expect(shown).toEqual(["new"]);
  });
});
