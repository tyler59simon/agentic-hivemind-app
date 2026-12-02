// @vitest-environment jsdom
// MD-1 stage C: the embeds of a Markdown page in Live: each draws at top level and inside a list item and a quote, shows
// its source under the cursor, writes a dialog's pick back with the container marks, and has a slash menu entry.
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const picks = vi.hoisted(() => ({
  next: {} as Record<string, unknown>, drawing: null as null | { scene: string; preview: string },
  seen: null as null | { ctx: { attachPath?: (b: Uint8Array, n: string) => Promise<string> }; stillUsed: (p: string) => boolean; markdown?: boolean },
  dialogProps: [] as Record<string, unknown>[],
}));
const readNote = vi.hoisted(() => vi.fn());
const systemDiagram = vi.hoisted(() => vi.fn());
const drawPage = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("../../../lib/lm", () => ({ read: (...a: unknown[]) => readNote(...a) }));
vi.mock("../../../lib/architecture", () => ({ systemDiagram: (...a: unknown[]) => systemDiagram(...a) }));
vi.mock("../../../workspace/store", () => ({ useWorkspace: { getState: () => ({ openNote: vi.fn() }) } }));
vi.mock("../../embeds/pdf", () => ({ drawPage: (...a: unknown[]) => drawPage(...a) }));
vi.mock("../../review/language", () => ({ loadLanguage: vi.fn(async () => null) }));
// A dialog hands back the pick of the test at once.
vi.mock("../../embeds/EmbedDialogs", async () => {
  const { useEffect } = await import("react");
  const dialog = () => (props: { onPick: (a: Record<string, unknown>) => void }) => { useEffect(() => { picks.dialogProps.push(props); props.onPick(picks.next); }, []); return null; };
  return { NoteCardDialog: dialog(), DiagramDialog: dialog(), CodeRangeDialog: dialog(), PdfDialog: dialog(), GalleryDialog: dialog() };
});
vi.mock("../../embeds/DrawingDialog", async () => {
  const { useEffect } = await import("react");
  return {
    DrawingDialog: ({ ctx, stillUsed, existing, apply, onClose }: { ctx: never; stillUsed: (p: string) => boolean; existing: { scene: string } | null; apply: (n: { scene: string; preview: string }, r: string | null) => boolean; onClose: () => void }) => {
      useEffect(() => { picks.seen = { ctx, stillUsed }; if (picks.drawing) apply(picks.drawing, existing?.scene ?? null); onClose(); }, []);
      return null;
    },
  };
});

import { hashLines } from "../../embeds/codeRange";
import type { RichContext } from "./context";
import { richEditing, richLanguage, richPreview } from "./index";
import { SLASH_ITEMS } from "./slash";
import { latestRich } from "../CodeEditor";
import { richRefresh } from "./context";
import { rememberDrawing, resolveFile } from "../../embeds/markdown";

Range.prototype.getClientRects = function () { return [] as unknown as DOMRectList; };
Range.prototype.getBoundingClientRect = function () { return new DOMRect(); };

const FILE = "one\ntwo\nthree\nfour\n";
const files = ["x.pdf", "Drawing 1.excalidraw", "Drawing 1.png", "a.png", "b.png", "src/app.ts"];

function ctx(): RichContext {
  const url = (p: string) => `http://hmfile.localhost/g/${p.split("/").map(encodeURIComponent).join("/")}`;
  return {
    pictureUrl: (src) => url(src), readEmbed: async () => null, renderEmbed: () => () => {}, openPage: vi.fn(), openHref: vi.fn(), fail: vi.fn(),
    folder: "",
    attachNear: vi.fn(async (_near: string, _b: Uint8Array, name: string) => `beside/${name}`),
    notebook: {
      id: "nb1",
      files, url, create: vi.fn(), save: vi.fn(), trash: vi.fn(),
      read: vi.fn(async (path: string) => {
        if (path !== "src/app.ts") throw new Error("no file");
        return { binary: false, text: FILE, sha256: "s", size: FILE.length, mtimeMs: 0, format: { lineEnding: "lf", bom: false } };
      }) as never,
    },
  };
}

let views: EditorView[] = [];
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
beforeEach(() => {
  readNote.mockReset().mockResolvedValue({ title: "Plan note", type: "decision", status: "active", body: "The decision." });
  systemDiagram.mockReset().mockResolvedValue("data:image/png;base64,AAAA");
  drawPage.mockReset().mockResolvedValue({ ok: true, pages: 9 });
  picks.drawing = null;
});
afterEach(() => { views.forEach((v) => v.destroy()); views = []; document.body.innerHTML = ""; });

function editor(doc: string, cursor = 0, c: RichContext = ctx()) {
  if (cursor < 0) cursor = doc.length;
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({ parent, state: EditorState.create({ doc, selection: { anchor: cursor }, extensions: [richLanguage(), ...richEditing(c), richPreview] }) });
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  view.dispatch({ effects: [] });
  views.push(view);
  return { view, ctx: c };
}

const quoted = (text: string) => text.split("\n").map((l) => `> ${l}`).join("\n");
const itemed = (text: string) => text.split("\n").map((l, i) => (i === 0 ? `- ${l}` : `  ${l}`)).join("\n");
const plain = (text: string) => text;

const SHA = "a".repeat(64);
const EMBEDS: [string, string, string][] = [
  ["a PDF page", "![[x.pdf#page=3&rect=10,20,300,120]]", ".hm-pdf"],
  ["a drawing", "![[Drawing 1.excalidraw]]", ".hm-drawing-block img"],
  ["a gallery", "> [!gallery] Trip\n> ![[a.png]]\n> ![[b.png]]", ".hm-gallery-grid img"],
  ["a note card", "```note\nref: sandbox:ab12cd34\n```", ".hm-notecard"],
  ["a code range", `\`\`\`code\nfile: src/app.ts\nlines: 2-3\nsha256: ${SHA}\n\`\`\``, ".hm-code-range"],
  ["a diagram", "```diagram\nsystem: my-app\nview: diagrams/context.png\n```", ".hm-diagram img"],
];

describe("embeds in Live", () => {
  for (const [label, block, selector] of EMBEDS) {
    it(`draws ${label} at top level, in a list item and in a quote`, async () => {
      for (const wrap of [plain, itemed, quoted]) {
        // A gallery is a quote itself: inside a quote it sits in a second one.
        const text = wrap(block);
        const doc = `Intro\n\n${text}\n\nEnd`;
        const { view } = editor(doc);
        await settle();
        const box = view.dom.querySelector(".cm-rich-mdembed");
        expect(box, `${label} / ${wrap.name}`).not.toBeNull();
        expect(box!.querySelector(selector), `${label} / ${wrap.name}`).not.toBeNull();
        // The cursor in its lines shows the source instead.
        const inside = editor(doc, 8).view;
        expect(inside.dom.querySelector(".cm-rich-mdembed"), `${label} / ${wrap.name} with the cursor in it`).toBeNull();
        views.forEach((v) => v.destroy()); views = []; document.body.innerHTML = "";
      }
    });
  }

  it("asks pdf.js for the page and the region", async () => {
    editor("![[x.pdf#page=3&rect=10,20,300,120]]\n\nEnd", -1);
    await settle();
    const [url, page, , , , rect] = drawPage.mock.calls[0];
    expect(url).toBe("http://hmfile.localhost/g/x.pdf");
    expect(page).toBe(3);
    expect(rect).toEqual({ x: 10, y: 20, w: 300, h: 120 });
    drawPage.mockClear();
    editor("![[x.pdf]]\n\nEnd", -1);
    await settle();
    expect(drawPage.mock.calls[0][1]).toBe(1);
    expect(drawPage.mock.calls[0]).toHaveLength(5);
  });

  it("shows a short error in the block for a bad key, a missing file and a bad page, and does not crash", async () => {
    const { view } = editor("```code\nfile: src/app.ts\n```\n\n![[nowhere.pdf]]\n\nEnd", -1);
    await settle();
    const text = [...view.dom.querySelectorAll(".cm-rich-mdembed .rich-missing")].map((e) => e.textContent);
    expect(text).toEqual([
      expect.stringContaining("lines"), "No file is named nowhere.pdf.",
    ]);
    const bad = editor("![[x.pdf#page=zero]]\n\nEnd", -1).view;
    await settle();
    expect(bad.dom.querySelector(".cm-rich-mdembed .rich-missing")!.textContent).toContain("whole number");
  });

  it("shows the gallery as ordinary callout when it holds more than pictures", async () => {
    const { view } = editor("> [!gallery]\n> ![[a.png]]\n> some words\n\nEnd", 8);
    await settle();
    expect(view.dom.querySelector(".cm-rich-mdembed")).toBeNull();
  });

  it("shows a note's card, a diagram and a code range's changed badge", async () => {
    const { view } = editor(`\`\`\`note\nref: sandbox:ab12cd34\n\`\`\`\n\n\`\`\`code\nfile: src/app.ts\nlines: 2-3\nsha256: ${SHA}\n\`\`\`\n\nEnd`, -1);
    await settle();
    expect(view.dom.querySelector(".hm-card-title")!.textContent).toBe("Plan note");
    expect(readNote).toHaveBeenCalledWith("sandbox:ab12cd34");
    expect(view.dom.querySelector(".hm-range-label")!.textContent).toBe("src/app.ts:2-3");
    expect(view.dom.querySelector<HTMLElement>(".hm-range-badge")!.hidden).toBe(false);
    expect(view.dom.querySelector(".hm-range-code")!.textContent).toContain("two");
  });
});

describe("write-back through a dialog", () => {
  const edit = async (view: EditorView) => {
    view.dom.querySelector<HTMLButtonElement>(".md-embed-bar button")!.click();
    await settle(60);
  };

  it("rewrites a note fence in a quote with `> ` on every line and keeps unknown keys", async () => {
    picks.next = { ref: "sandbox:new", title: "A new note" };
    const { view } = editor("Intro\n\n> ```note\n> ref: Old\n> extra: 1\n> ```\n\nEnd");
    await settle();
    await edit(view);
    expect(view.state.doc.toString()).toBe("Intro\n\n> ```note\n> ref: sandbox:new\n> extra: 1\n> title: A new note\n> ```\n\nEnd");
  });

  it("rewrites a code fence in a list item with the item's indent", async () => {
    picks.next = { file: "src/app.ts", from: 2, to: 3, sha256: "h".repeat(64), text: "", language: "ts", title: "" };
    const { view } = editor("Intro\n\n- ```code\n  file: src/app.ts\n  lines: 1\n  ```\n\nEnd");
    await settle();
    await edit(view);
    expect(view.state.doc.toString()).toBe(`Intro\n\n- \`\`\`code\n  file: src/app.ts\n  lines: 2-3\n  sha256: ${"h".repeat(64)}\n  \`\`\`\n\nEnd`);
  });

  it("rewrites a diagram fence, a PDF embed (keeping its region) and a gallery", async () => {
    picks.next = { system: "other", path: "d/x.png", title: "" };
    let { view } = editor("```diagram\nsystem: my-app\nview: a.png\n```\n\nEnd", -1);
    await settle();
    await edit(view);
    expect(view.state.doc.toString()).toBe("```diagram\nsystem: other\nview: d/x.png\n```\n\nEnd");

    views.forEach((v) => v.destroy()); views = []; document.body.innerHTML = "";
    picks.next = { file: "x.pdf", page: 5, title: "" };
    ({ view } = editor("- ![[x.pdf#page=3&rect=1,2,3,4]]\n\nEnd", -1));
    await settle();
    await edit(view);
    expect(view.state.doc.toString()).toBe("- ![[x.pdf#page=5&rect=1,2,3,4]]\n\nEnd");

    views.forEach((v) => v.destroy()); views = []; document.body.innerHTML = "";
    picks.next = { images: ["b.png", "a.png"], columns: 3, title: "Two" };
    ({ view } = editor("> > [!gallery]\n> > ![[a.png]]\n\nEnd", -1));
    await settle();
    await edit(view);
    expect(view.state.doc.toString()).toBe("> > [!gallery] Two\n> > ![[b.png]]\n> > ![[a.png]]\n\nEnd");
  });

  it("stores the file's lines again when a code range's Update is pressed", async () => {
    const { view } = editor(`Intro\n\n- \`\`\`code\n  file: src/app.ts\n  lines: 2-3\n  sha256: ${SHA}\n  \`\`\`\n\nEnd`);
    await settle();
    view.dom.querySelector<HTMLButtonElement>(".hm-embed-head button.link")!.click();
    expect(view.state.doc.toString()).toContain(`  sha256: ${hashLines(["two", "three"])}\n`);
    expect(view.state.doc.toString()).toContain("- ```code\n  file: src/app.ts");
  });

  it("points a drawing at the preview the editor saved, and redraws it", async () => {
    picks.drawing = { scene: "Drawing 1.excalidraw", preview: "Drawing 2.png" };
    const { view } = editor("![[Drawing 1.excalidraw]]\n\nEnd", -1);
    await settle();
    expect(view.dom.querySelector<HTMLImageElement>(".hm-drawing-block img")!.src).toContain("Drawing%201.png");
    view.dom.querySelector<HTMLButtonElement>(".hm-drawing-edit")!.click();
    await settle(60);
    expect(view.dom.querySelector<HTMLImageElement>(".hm-drawing-block img")!.src).toContain("Drawing%202.png");
    // The page text is the same: the embed names the scene only.
    expect(view.state.doc.toString()).toBe("![[Drawing 1.excalidraw]]\n\nEnd");
  });
});

describe("slash menu entries", () => {
  const run = async (label: string, doc = "") => {
    const { view } = editor(doc, doc.length);
    SLASH_ITEMS.find((i) => i.label === label)!.open!(view);
    await settle(200);
    return view.state.doc.toString();
  };

  it("lists PDF page, Drawing, Gallery, Note card, Code range and Diagram", () => {
    const labels = SLASH_ITEMS.map((i) => i.label);
    for (const l of ["PDF page", "Drawing", "Gallery", "Note card", "Code range", "Diagram"]) expect(labels).toContain(l);
  });

  it("inserts the syntax of what the dialog picked", async () => {
    picks.next = { file: "x.pdf", page: 2, title: "" };
    expect(await run("PDF page")).toBe("![[x.pdf#page=2]]");
    picks.next = { images: ["a.png", "b.png"], columns: 3, title: "" };
    expect(await run("Gallery")).toBe("> [!gallery]\n> ![[a.png]]\n> ![[b.png]]");
    picks.next = { ref: "Plan", title: "Plan" };
    expect(await run("Note card")).toBe("```note\nref: Plan\n```");
    picks.next = { file: "src/app.ts", from: 1, to: 4, sha256: SHA, title: "" };
    expect(await run("Code range")).toBe(`\`\`\`code\nfile: src/app.ts\nlines: 1-4\nsha256: ${SHA}\n\`\`\``);
    picks.next = { system: "my-app", path: "d.png", title: "" };
    expect(await run("Diagram")).toBe("```diagram\nsystem: my-app\nview: d.png\n```");
  });

  it("inserts a new drawing as an embed of its scene file", async () => {
    picks.drawing = { scene: "Attachments/Drawing 20261202-101500.excalidraw", preview: "Attachments/Drawing 20261202-101500.png" };
    expect(await run("Drawing")).toBe("![[Drawing 20261202-101500.excalidraw]]");
  });
});

describe("review fixes", () => {
  it("C1: the editor's context carries the notebook, and a widget drawn before the tree arrived draws once it has", async () => {
    const early = { ...ctx(), notebook: { ...ctx().notebook!, files: [] as string[] } };
    const ref = { current: { rich: early } } as never as Parameters<typeof latestRich>[0];
    const live = latestRich(ref);
    expect(live.notebook).toBe(early.notebook);
    const { view } = editor("![[x.pdf#page=2]]\n\nEnd", -1, live);
    await settle();
    expect(view.dom.querySelector(".rich-missing")!.textContent).toBe("No file is named x.pdf.");
    (ref.current as { rich: unknown }).rich = ctx();
    view.dispatch({ effects: richRefresh.of(null) });
    await settle();
    expect(view.dom.querySelector(".hm-pdf")).not.toBeNull();
    expect(drawPage).toHaveBeenCalled();
  });

  it("C2: a code or note fence with no key line is an ordinary code block, with an error only for a bad key", async () => {
    for (const doc of ["```code\nsome text\n```\n\nEnd", "- ```note\n  just words\n  ```\n\nEnd", "> ```code\n> a\n> ```\n\nEnd"]) {
      const { view } = editor(doc, -1);
      await settle();
      expect(view.dom.querySelector(".cm-rich-mdembed"), doc).toBeNull();
      views.forEach((v) => v.destroy()); views = []; document.body.innerHTML = "";
    }
    const { view } = editor("```code\nfile: src/app.ts\nlines: x\n```\n\nEnd", -1);
    await settle();
    expect(view.dom.querySelector(".cm-rich-mdembed .rich-missing")!.textContent).toContain("lines");
  });

  it("R2: a fence in a list item with an unindented blank line first writes back inside the item", async () => {
    picks.next = { file: "src/app.ts", from: 1, to: 2, sha256: "h".repeat(64), title: "" };
    const { view } = editor("- ```code\n\n  file: src/app.ts\n  lines: 1\n  ```\n\nEnd", -1);
    await settle();
    view.dom.querySelector<HTMLButtonElement>(".md-embed-bar button")!.click();
    await settle(60);
    const lines = view.state.doc.toString().split("\n");
    expect(lines.slice(2, 6)).toEqual(["  file: src/app.ts", "  lines: 1-2", `  sha256: ${"h".repeat(64)}`, "  ```"]);
  });

  it("R4 and R5: editing a drawing never trashes its preview and saves the new one beside the scene", async () => {
    picks.drawing = null;
    const { view, ctx: c } = editor("![[Drawing 1.excalidraw]]\n\nEnd", -1);
    await settle();
    view.dom.querySelector<HTMLButtonElement>(".hm-drawing-edit")!.click();
    await settle(60);
    expect(picks.seen!.stillUsed("Drawing 1.png")).toBe(true);
    await picks.seen!.ctx.attachPath!(new Uint8Array(), "Drawing 1.png");
    expect((c as unknown as { attachNear: ReturnType<typeof vi.fn> }).attachNear).toHaveBeenCalledWith("Drawing 1.excalidraw", expect.anything(), "Drawing 1.png");
  });

  it("R6: a drawing made in one notebook is not found in another", () => {
    rememberDrawing("nbA", "Fresh.excalidraw", "Fresh.png");
    const nb = (id: string) => ({ id, files: [], url: () => null, read: async () => { throw new Error("x"); } });
    expect(resolveFile("Fresh.excalidraw", { notebook: nb("nbA"), folder: "" })).toBe("Fresh.excalidraw");
    expect(resolveFile("Fresh.excalidraw", { notebook: nb("nbB"), folder: "" })).toBeNull();
  });

  it("R16: the dialogs of a Markdown page are told to hide the fields Markdown does not save", async () => {
    picks.dialogProps.length = 0;
    picks.next = { file: "x.pdf", page: 1, title: "" };
    const { view } = editor("![[x.pdf]]\n\nEnd", -1);
    await settle();
    view.dom.querySelector<HTMLButtonElement>(".md-embed-bar button")!.click();
    await settle(60);
    expect(picks.dialogProps[0].markdown).toBe(true);
  });

  it("R17: a click on a drawing's picture opens the drawing editor", async () => {
    picks.seen = null;
    const { view } = editor("![[Drawing 1.excalidraw]]\n\nEnd", -1);
    await settle();
    const img = view.dom.querySelector<HTMLImageElement>(".hm-drawing-block img")!;
    expect(img.style.cursor).toBe("pointer");
    img.click();
    await settle(60);
    expect(picks.seen).not.toBeNull();
  });
});
