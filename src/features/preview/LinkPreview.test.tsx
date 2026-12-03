// @vitest-environment jsdom
// OBS-1: hovering a `[[link]]` shows the page it names after the hover delay, in Reading on a plain hover and in Live with the
// link modifier. The heading's section or the block is shown, a missing page says so, and Escape closes the card.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Range.prototype.getClientRects = function () { return [] as unknown as DOMRectList; };
Range.prototype.getBoundingClientRect = function () { return new DOMRect(); };

const TARGET = "# Target\nIntro line.\n\n## Part\nInside the part.\n\n## Later\nAfter the part.\n\nA block of text. ^b1\n";
const loaded = (text: string) => ({ text, format: { encoding: "utf-8", bom: false, eol: "lf" }, readOnly: null, binary: false, sha256: "s", size: text.length, mtimeMs: 1 });
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, a: Record<string, unknown>) => {
    switch (cmd) {
      case "notebooks_list": return [{ id: "nb-1", path: "C:\\one", title: "Main", added: "" }, { id: "nb-2", path: "C:\\two", title: "Work", added: "" }];
      case "index_pages": return [
        { notebook: "nb-1", path: "Here.md", kind: "md", title: "Here", mtimeMs: 1 },
        { notebook: "nb-1", path: "Target.md", kind: "md", title: "Target", mtimeMs: 1, aliases: ["The goal"] },
        { notebook: "nb-2", path: "Remote.md", kind: "md", title: "Remote", mtimeMs: 1 },
      ];
      case "file_read": return a.path === "Target.md" ? loaded(TARGET) : a.path === "Remote.md" ? loaded("# Remote\nGo to [[Sibling]].\n") : null;
      case "notebook_tree": return { entries: [{ path: "Here.md", kind: "page" }, { path: "Target.md", kind: "page" }], truncated: false };
      case "asset_base": return "http://hmfile.localhost/g1";
      case "lm": return { exit_code: 0, error: null, result: { notes: [] } };
    }
    return null;
  }),
}));

const { useLinkPreview, fragmentOf, cut } = await import("./LinkPreview");
const { PageView } = await import("../notes/PageView");
const { CodeEditor } = await import("../editor/CodeEditor");

const here = { notebook: "nb-1", path: "Here.md" };
const files = ["Here.md", "Target.md"];
const opened: string[] = [];
let root: Root | null = null;
let host: HTMLElement | null = null;

// The page's follow function keeps its identity between renders, as FileTab's does; a new one would draw every link again.
const followed: unknown[][] = [];
const follow = (...args: unknown[]) => { opened.push(args[0] as string); followed.push(args); };
function Reading({ text }: { text: string }) {
  const preview = useLinkPreview(here, files, follow);
  return <><PageView text={text} tabId="t" onLink={follow} onPreview={preview.request} />{preview.node}</>;
}
function Live({ text }: { text: string }) {
  const preview = useLinkPreview(here, files, follow);
  return <><CodeEditor doc={text} docVersion={0} language="markdown" live readOnly={false} lineNumbers={false} onChange={() => {}} onSave={() => {}}
    titles={() => []} onOpenLink={() => {}} onPreviewLink={preview.request} />{preview.node}</>;
}
async function mount(node: React.ReactNode) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{node}</QueryClientProvider>));
}
const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const card = () => document.querySelector<HTMLElement>(".page-preview");
const fire = (el: Element, type: string, ctrl = false) => act(async () => { el.dispatchEvent(new MouseEvent(type, { bubbles: true, ctrlKey: ctrl, metaKey: ctrl })); });
afterEach(async () => {
  followed.length = 0; await act(async () => root?.unmount()); root = null; host?.remove(); document.body.innerHTML = ""; opened.length = 0; });

describe("what a link names", () => {
  it("reads the heading or block part of a target", () => {
    expect(fragmentOf("Plan")).toEqual({});
    expect(fragmentOf("Plan#Part")).toEqual({ heading: "Part" });
    expect(fragmentOf("Plan#^b1")).toEqual({ blockId: "b1" });
    expect(fragmentOf("Scan.pdf#page=3")).toEqual({});
    expect(fragmentOf("Scan.pdf#page=3&selection=1,0,2,5|quote")).toEqual({});
    expect(fragmentOf("Scan.pdf#page=3&annotation=12R")).toEqual({});
    expect(fragmentOf("Scan.pdf#color=yellow&page=3&selection=1,0,2,5")).toEqual({});
  });
  it("cuts a page to its section or block, and says when the part is missing", () => {
    expect(cut(TARGET, "Target#Part").text).toContain("Inside the part.");
    expect(cut(TARGET, "Target#Part").text).not.toContain("After the part.");
    expect(cut(TARGET, "Target#^b1").text).toContain("A block of text.");
    expect(cut(TARGET, "Target#Nope")).toMatchObject({ note: expect.stringContaining("No heading Nope"), text: TARGET });
  });
});

describe("hover preview in Reading", () => {
  it("shows the page after the delay and not before", async () => {
    await mount(<Reading text={"See [[Target]] now."} />);
    const link = document.querySelector("a.wikilink")!;
    await act(async () => { link.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    await wait(100);
    expect(card()).toBeNull();
    await wait(600);
    expect(card()?.textContent).toContain("Intro line.");
    expect(card()?.querySelector("strong")?.textContent).toBe("Target");
  });

  it("shows only the section of [[Page#Heading]] and the block of [[Page#^block]]", async () => {
    await mount(<Reading text={"A [[Target#Part]] and B [[Target#^b1]]."} />);
    const [part, blockLink] = [...document.querySelectorAll("a.wikilink")];
    await act(async () => { part.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    await wait(700);
    expect(card()?.textContent).toContain("Inside the part.");
    expect(card()?.textContent).not.toContain("After the part.");
    await act(async () => { part.dispatchEvent(new MouseEvent("mouseout", { bubbles: true })); });
    await wait(400);
    expect(card()).toBeNull();
    await act(async () => { blockLink.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    await wait(700);
    expect(card()?.textContent).toContain("A block of text.");
    expect(card()?.textContent).not.toContain("Inside the part.");
  });

  it("resolves an alias to its page", async () => {
    await mount(<Reading text={"See [[The goal]]."} />);
    await act(async () => { document.querySelector("a.wikilink")!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    await wait(700);
    expect(card()?.textContent).toContain("Intro line.");
  });

  it("says when no page has the name, and does not open anything", async () => {
    await mount(<Reading text={"See [[Nowhere]]."} />);
    await act(async () => { document.querySelector("a.wikilink")!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    await wait(700);
    expect(card()?.textContent).toBe("No page named Nowhere");
    expect(opened).toEqual([]);
  });

  it("closes on Escape without taking the focus", async () => {
    await mount(<Reading text={"See [[Target]]."} />);
    const before = document.activeElement;
    await act(async () => { document.querySelector("a.wikilink")!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    await wait(700);
    expect(card()).not.toBeNull();
    expect(document.activeElement).toBe(before);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(card()).toBeNull();
  });

  it("stays while the pointer is on the card and closes after it leaves", async () => {
    await mount(<Reading text={"See [[Target]]."} />);
    const link = document.querySelector("a.wikilink")!;
    await act(async () => { link.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    await wait(700);
    await act(async () => { link.dispatchEvent(new MouseEvent("mouseout", { bubbles: true })); });
    await act(async () => { card()!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    await wait(400);
    expect(card()).not.toBeNull();
    await act(async () => { card()!.dispatchEvent(new MouseEvent("mouseout", { bubbles: true })); });
    await wait(400);
    expect(card()).toBeNull();
  });
});

describe("links inside a card", () => {
  it("resolve from the previewed page's own notebook, not the page they were hovered from", async () => {
    await mount(<Reading text={"See [[Work/Remote]]."} />);
    await act(async () => { document.querySelector("a.wikilink")!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    await wait(700);
    const inner = card()!.querySelector<HTMLElement>("a.wikilink")!;
    await act(async () => { inner.click(); });
    expect(followed).toEqual([["Sibling", false, "Remote.md", "nb-2"]]);
  });
});

describe("hover preview in Live", () => {
  it("shows the page only while the link modifier is held", async () => {
    await mount(<Live text={"Start\n\nSee [[Target#Part|the part]] here.\n"} />);
    const link = [...document.querySelectorAll<HTMLElement>("[data-wikilink]")].find((l) => !l.textContent!.startsWith("#"))!;
    await fire(link, "mouseover", false);
    await wait(700);
    expect(card()).toBeNull();
    await fire(link, "mouseover", true);
    await wait(100);
    expect(card()).toBeNull();
    await wait(600);
    expect(card()?.textContent).toContain("Inside the part.");
    expect(card()?.textContent).not.toContain("After the part.");
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(card()).toBeNull();
  });

  it("a link to a missing page shows the message", async () => {
    await mount(<Live text={"Start\n\nSee [[Ghost]] here.\n"} />);
    await fire(document.querySelector("[data-wikilink]")!, "mouseover", true);
    await wait(700);
    expect(card()?.textContent).toBe("No page named Ghost");
  });
});
