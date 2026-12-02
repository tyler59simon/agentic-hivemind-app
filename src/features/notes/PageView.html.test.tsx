// @vitest-environment jsdom
// MD-1 A: raw HTML in Reading draws a small allowlist and shows every other tag as text.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PageView } from "./PageView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => {}) }));

let root: Root | null = null;
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });

async function show(text: string, eager = false) {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => { root!.render(<PageView text={text} tabId="t1" onLink={() => {}} eager={eager} />); });
  return el;
}

describe("safe HTML in Reading", () => {
  it.each(["kbd", "sub", "sup", "u", "mark", "ins", "del", "small"])("draws <%s>", async (tag) => {
    const el = await show(`a <${tag}>word</${tag}> b`);
    expect(el.querySelector(`.markdown p ${tag}`)?.textContent).toBe("word");
  });

  it("draws abbr with its title, span and div without attributes, and br", async () => {
    const el = await show('<abbr title="HyperText">HTML</abbr> and <span>s</span> line<br>two\n\n<div>block</div>');
    expect(el.querySelector("abbr")?.getAttribute("title")).toBe("HyperText");
    expect(el.querySelector("span")?.textContent).toBe("s");
    expect(el.querySelector("p br")).not.toBeNull();
    expect(el.querySelector(".markdown > div")?.textContent).toBe("block");
  });

  it("draws details with a summary and Markdown in the body", async () => {
    const el = await show("<details>\n<summary>More</summary>\n\nBody **bold**\n\n</details>");
    const details = el.querySelector("details")!;
    expect(details.querySelector("summary")?.textContent).toBe("More");
    expect(details.querySelector("strong")?.textContent).toBe("bold");
    expect(details.hasAttribute("open")).toBe(false);
  });

  it("opens details in a copy drawn for print or export", async () => {
    const el = await show("<details>\n<summary>More</summary>\n\nBody\n\n</details>", true);
    expect(el.querySelector("details")?.hasAttribute("open")).toBe(true);
  });

  it("shows script, iframe, img, links, event attributes and styles as text", async () => {
    const el = await show([
      "<script>alert(1)</script>",
      "",
      '<iframe src="https://example.com"></iframe>',
      "",
      'x <img src="a.png" onerror="alert(1)"> y',
      "",
      '<a href="https://example.com">link</a>',
      "",
      '<div onclick="alert(1)">c</div>',
      "",
      '<span style="color:red">s</span>',
      "",
      '<kbd class="x">k</kbd>',
    ].join("\n"));
    for (const tag of ["script", "iframe", "img", "a", "style"]) expect(el.querySelector(tag)).toBeNull();
    expect(el.querySelector("[onclick]")).toBeNull();
    expect(el.querySelector("[style]")).toBeNull();
    expect(el.querySelector("kbd")).toBeNull();
    expect(el.textContent).toContain("<script>");
    expect(el.textContent).toContain("alert(1)");
    expect(el.textContent).toContain("</script>");
    expect(el.textContent).toContain('<iframe src="https://example.com">');
    expect(el.textContent).toContain('<img src="a.png" onerror="alert(1)">');
    expect(el.textContent).toContain('<div onclick="alert(1)">');
  });

  it("shows an unclosed or unmatched tag as text and drops comments", async () => {
    const el = await show("a <kbd>x and </u> b <!-- hidden -->");
    expect(el.querySelector("kbd")).toBeNull();
    expect(el.textContent).toContain("<kbd>x");
    expect(el.textContent).toContain("</u>");
    expect(el.textContent).not.toContain("hidden");
  });
});

describe("safe HTML edge cases (Codex review of fb7f550)", () => {
  it("treats inherited property names as ordinary text, not tags", async () => {
    const el = await show("a <constructor x=\"1\"> b <toString a> c <hasOwnProperty>d</hasOwnProperty>");
    expect(el.textContent).toContain("<constructor x=\"1\">");
    expect(el.textContent).toContain("<toString a>");
    expect(el.textContent).toContain("</hasOwnProperty>");
  });

  it("keeps an outer toggle's body when an inner opener is rejected", async () => {
    const el = await show("<details>\n<summary>S</summary>\n\n<details class=\"x\">\n\ninner\n\n</details>\n\nafter\n\n</details>");
    expect(el.querySelectorAll("details")).toHaveLength(1);
    expect(el.querySelector("details")?.textContent).toContain("after");
    expect(el.querySelector("details")?.textContent).toContain("</details>");
  });

  it("does not close a tag with a closing token that has attributes or a slash", async () => {
    const el = await show("<div>\n<kbd>a</kbd note> and <kbd>b</kbd/>\n</div>");
    expect(el.querySelector("kbd")).toBeNull();
    expect(el.textContent).toContain("</kbd note>");
    expect(el.textContent).toContain("</kbd/>");
  });

  it("keeps one space between inline tags split by a line break", async () => {
    const el = await show("<div>\n<kbd>Ctrl</kbd>\n<kbd>C</kbd>\n</div>");
    expect(el.querySelector(".markdown > div")?.textContent).toBe("Ctrl C");
    const block = await show("<details>\n<summary>S</summary>\n</details>");
    expect(block.querySelector("details")?.textContent).toBe("S");
  });
});
