// @vitest-environment jsdom
// DOCOS-1E: the HTML export copies the drawn page, strips what a static file cannot use, inlines its pictures and keeps
// only the style rules that apply to it. Rust is faked: `image` stands for `page_inline_image`.
import { afterEach, describe, expect, it } from "vitest";
import { buildHtml, pictureFile, type HtmlDeps } from "./exportHtml";

const BASE = "http://hmfile.localhost/g1/";

const deps = (over: Partial<HtmlDeps> = {}): HtmlDeps => ({
  image: async () => new Uint8Array([1, 2, 3]),
  font: async () => null,
  ...over,
});

/** A drawn `.print-root` holding `html`, in the page as the real one is. */
function drawn(html: string) {
  const el = document.createElement("div");
  el.className = "print-root";
  el.setAttribute("data-paper", "");
  el.innerHTML = html;
  document.body.append(el);
  return el;
}

async function build(html: string, over: Partial<HtmlDeps> = {}) {
  const root = drawn(html);
  const { bytes, report } = await buildHtml(root, { title: "My page", base: BASE }, deps(over));
  const text = new TextDecoder().decode(bytes);
  return { text, report, body: new DOMParser().parseFromString(text, "text/html") };
}

const style = (css: string) => {
  const el = document.createElement("style");
  el.textContent = css;
  document.head.append(el);
};

/** jsdom drops the `src` of a font face, which browsers keep: give the style sheet's font face rules theirs back. */
const withSrc = (sources: Record<string, string>) => {
  for (const rule of Array.from(document.styleSheets[document.styleSheets.length - 1].cssRules)) {
    if (rule.type !== 5) continue;
    const { style } = rule as CSSFontFaceRule;
    const real = style.getPropertyValue.bind(style);
    style.getPropertyValue = (name: string) => (name === "src" ? sources[real("font-family")] ?? "" : real(name));
  }
};

afterEach(() => {
  document.body.innerHTML = "";
  document.head.innerHTML = "";
});

describe("the file", () => {
  it("is one HTML document with a doctype, charset and the page's title, and a policy that runs no script", async () => {
    const { text, body } = await build("<p>Hi</p>");
    expect(text.startsWith("<!doctype html>")).toBe(true);
    expect(body.querySelector("meta[charset]")?.getAttribute("charset")).toBe("utf-8");
    expect(body.title).toBe("My page");
    expect(body.querySelector("meta[http-equiv='Content-Security-Policy']")?.getAttribute("content")).toContain("default-src 'none'");
    expect(body.querySelector(".print-root p")?.textContent).toBe("Hi");
  });

  it("escapes the title", async () => {
    const root = drawn("<p>x</p>");
    const { bytes } = await buildHtml(root, { title: 'A <b>"quoted"</b> & page' }, deps());
    expect(new DOMParser().parseFromString(new TextDecoder().decode(bytes), "text/html").title).toBe('A <b>"quoted"</b> & page');
  });
});

describe("stripping", () => {
  it("removes scripts, event handlers, buttons and form controls", async () => {
    const { body } = await build(
      '<h1 onclick="x()">T</h1><script>alert(1)</script><button>Open</button><input type="text" value="q"><select><option>a</option></select>'
      + '<textarea>t</textarea><iframe src="https://e.test"></iframe><svg onload="x()"><script>1</script><circle onmouseover="y()"/></svg><p contenteditable="true">p</p>',
    );
    expect(body.querySelector("script, button, input, select, textarea, iframe")).toBeNull();
    expect(body.querySelector("[onclick], [onload], [onmouseover], [contenteditable]")).toBeNull();
    expect(body.querySelector("h1")?.textContent).toBe("T");
    expect(body.querySelector("svg circle")).not.toBeNull();
  });

  it("keeps the text of a query's table and board, whose titles and values are buttons, and drops buttons with no text", async () => {
    const { body } = await build(
      '<table><tbody><tr><td><button type="button" class="link">Plan Q1</button></td><td class="muted">Plans/Q1.md</td>'
      + '<td><button type="button" class="cell" title="Edit">Done</button></td><td><button type="button" class="cell"><span class="muted">-</span></button></td></tr></tbody></table>'
      + '<div class="query-board"><div class="card"><button type="button" class="link">Card title</button></div></div>'
      + '<div class="page-embed-head"><span>Other</span><button type="button" aria-label="Open"><svg></svg></button></div><form><p>Inside a form</p><button type="submit"> </button></form>',
    );
    expect(body.querySelector("button, form")).toBeNull();
    expect([...body.querySelectorAll("td")].map((td) => td.textContent)).toEqual(["Plan Q1", "Plans/Q1.md", "Done", "-"]);
    expect(body.querySelector("td span.link")?.textContent).toBe("Plan Q1");
    expect(body.querySelector("td span.cell")?.hasAttribute("title")).toBe(false);
    expect(body.querySelector(".card")?.textContent).toBe("Card title");
    expect(body.querySelector(".page-embed-head")?.textContent).toBe("Other");
    expect(body.body.textContent).toContain("Inside a form");
  });

  it("keeps task checkboxes, disabled, with their state", async () => {
    const root = drawn('<ul><li><input type="checkbox"> open</li><li><input type="checkbox"> done</li></ul>');
    // React sets `checked` as a property, which a clone does not carry.
    root.querySelectorAll("input")[1].checked = true;
    const { bytes } = await buildHtml(root, { title: "t" }, deps());
    const boxes = [...new DOMParser().parseFromString(new TextDecoder().decode(bytes), "text/html").querySelectorAll("input")];
    expect(boxes.map((b) => [b.type, b.disabled, b.checked])).toEqual([["checkbox", true, false], ["checkbox", true, true]]);
  });

  it("keeps web and mail links and turns links into the app into text, counted in the report", async () => {
    const { body, report } = await build(
      '<p><a href="https://example.com" target="_blank">web</a> <a href="mailto:a@b.test">mail</a> <a href="#" class="wikilink">wiki</a> <a href="Plans/Q1.md">page</a> <a href="javascript:alert(1)">js</a></p>',
    );
    const links = [...body.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["https://example.com", "mailto:a@b.test"]);
    expect(links[0].getAttribute("rel")).toBe("noopener noreferrer");
    expect(links[0].hasAttribute("target")).toBe(false);
    expect(body.querySelector("span.wikilink")?.textContent).toBe("wiki");
    expect(body.querySelector("p")?.textContent).toBe("web mail wiki page js");
    // The `javascript:` link lost its address first, so it is not counted as a link to a page.
    expect(report).toEqual(["Links to other pages (2) are plain text"]);
  });
});

describe("pictures", () => {
  it("maps a picture's URL back to its path in the notebook", () => {
    expect(pictureFile(`${BASE}img/a%20b.png`, BASE)).toBe("img/a b.png");
    expect(pictureFile(`${BASE}a.png?v=2#x`, BASE)).toBe("a.png");
    expect(pictureFile("https://example.com/a.png", BASE)).toBeNull();
    expect(pictureFile(`${BASE}%E0%A4%A`, BASE)).toBeNull();
    expect(pictureFile(`${BASE}a.png`, undefined)).toBeNull();
  });

  it("inlines each picture as a data URL, reading one used twice once", async () => {
    const asked: string[] = [];
    const { body, report } = await build(
      `<img src="${BASE}img/a%20b.png" alt="a" loading="eager"><img src="${BASE}img/a%20b.png" alt="again"><img src="${BASE}pic.JPG"><img src="data:image/gif;base64,R0lG" alt="own">`,
      { image: async (p) => { asked.push(p); return new Uint8Array([1, 2, 3]); } },
    );
    expect(asked).toEqual(["img/a b.png", "pic.JPG"]);
    expect([...body.querySelectorAll("img")].map((i) => i.getAttribute("src"))).toEqual([
      "data:image/png;base64,AQID", "data:image/png;base64,AQID", "data:image/jpeg;base64,AQID", "data:image/gif;base64,R0lG",
    ]);
    expect(body.querySelector("img[loading]")).toBeNull();
    expect(report).toEqual([]);
  });

  it("leaves a picture that cannot be read as its alt text and lists it", async () => {
    const { body, report } = await build(
      `<p><img src="${BASE}gone.png" alt="Gone"><img src="${BASE}secret/x.png"><img src="https://example.com/x.png" alt="Web"><img src="${BASE}doc.pdf" alt="Pdf"></p>`,
      { image: async (p) => { if (p === "gone.png") throw new Error("Could not open gone.png"); if (p.startsWith("secret")) throw new Error("it is hidden"); return new Uint8Array([1]); } },
    );
    expect(body.querySelector("img")).toBeNull();
    expect([...body.querySelectorAll("span.muted")].map((s) => s.textContent)).toEqual(["[Gone]", "[image]", "[Web]", "[Pdf]"]);
    expect(report).toEqual([
      'Picture "gone.png" is shown as its text: Could not open gone.png',
      'Picture "secret/x.png" is shown as its text: it is hidden',
      'Picture "https://example.com/x.png" is shown as its text: it is not a file of the notebook',
      'Picture "doc.pdf" is shown as its text: .pdf is not a picture type that can be inlined',
    ]);
  });

  it("lists the pictures the page already shows as text", async () => {
    const { report } = await build('<p><span class="muted" title="https://example.com/x.png">[x] Web image not shown (example.com)</span><span class="muted" title="missing.png">[m]</span></p>');
    expect(report).toEqual([
      'Picture "https://example.com/x.png" is shown as its text (Web image not shown (example.com))',
      'Picture "missing.png" is shown as its text (not found)',
    ]);
  });
});

describe("styles", () => {
  it("keeps the rules that apply to the page, in order, and leaves out the rest", async () => {
    style(`
      :root { --bg: #111; --fg: #eee; }
      .callout { border-left: 3px solid red; }
      .never-used { color: red; }
      a:hover { color: blue; }
      .callout::before { content: "!"; }
      .print-root { display: none; }
      @media print {
        body > :not(.print-root) { display: none !important; }
        .print-root { display: block; background: #fff; }
        .print-root pre { white-space: pre-wrap; }
      }
      @media (max-width: 600px) { .callout { padding: 0; } .never-used { margin: 0; } }
      @media (max-width: 300px) { .never-used { margin: 1px; } }
      [data-paper] { --bg: #fff; }
    `);
    const { text } = await build('<div class="callout">c</div><pre>p</pre><a href="https://a.test">a</a>');
    const css = text.slice(text.indexOf("<style>"), text.indexOf("</style>"));
    expect(css).toContain("--fg: #eee");
    expect(css).toContain("border-left");
    expect(css).toContain("a:hover");
    expect(css).toContain(".callout::before");
    expect(css).toContain(".print-root pre");
    expect(css).toContain("--bg: #fff");
    expect(css).toMatch(/@media \(max-width: 600px\)[\s\S]*padding: 0/);
    expect(css).not.toContain("never-used");
    expect(css).not.toContain("body > :not");
    expect(css).not.toContain("@media print");
    // The print rule that shows the copy comes after the one that hides it, so it shows.
    expect(css.indexOf("display: none")).toBeLessThan(css.indexOf("display: block"));
    expect(css.indexOf(":root")).toBeLessThan(css.indexOf(".callout"));
  });

  it("embeds the KaTeX fonts the page uses and no others", async () => {
    style(`
      @font-face { font-family: KaTeX_Main; font-style: normal; font-weight: 400; src: url(/assets/KaTeX_Main-Regular-abc.woff2) format("woff2"), url(/assets/KaTeX_Main-Regular-abc.ttf) format("truetype"); }
      @font-face { font-family: KaTeX_AMS; font-style: normal; font-weight: 400; src: url(/assets/KaTeX_AMS-Regular-abc.woff2) format("woff2"); }
      .katex { font-family: KaTeX_Main; }
    `);
    withSrc({ KaTeX_Main: 'url(/assets/KaTeX_Main-Regular-abc.woff2) format("woff2"), url(/assets/KaTeX_Main-Regular-abc.ttf) format("truetype")', KaTeX_AMS: 'url(/assets/KaTeX_AMS-Regular-abc.woff2) format("woff2")' });
    const asked: string[] = [];
    const { text, report } = await build('<span class="math-inline"><span class="katex">x</span></span>', { font: async (url) => { asked.push(url); return "data:font/woff2;base64,AAAA"; } });
    expect(asked).toEqual(["/assets/KaTeX_Main-Regular-abc.woff2"]);
    expect(text).toMatch(/@font-face \{ font-family: "KaTeX_Main"; font-style: normal; font-weight: 400; src: url\(data:font\/woff2;base64,AAAA\) format\("woff2"\); \}/);
    expect(text).not.toContain("KaTeX_AMS");
    expect(report).toEqual([]);
  });

  it("says when a math font could not be embedded", async () => {
    style('@font-face { font-family: KaTeX_Main; src: url(/a/KaTeX_Main-Regular.woff2) format("woff2"); } .katex { font-family: KaTeX_Main; }');
    withSrc({ KaTeX_Main: 'url(/a/KaTeX_Main-Regular.woff2) format("woff2")' });
    const { report } = await build('<span class="katex">x</span>');
    expect(report).toEqual(["Math fonts are not embedded (KaTeX_Main 400 normal), so the math uses the reader's fonts"]);
  });

  it("embeds no font for a page without math", async () => {
    style('@font-face { font-family: KaTeX_Main; src: url(/a/KaTeX_Main-Regular.woff2) format("woff2"); } .katex { font-family: KaTeX_Main; }');
    const asked: string[] = [];
    const { text, report } = await build("<p>plain</p>", { font: async (u) => { asked.push(u); return "data:x"; } });
    expect(asked).toEqual([]);
    expect(text).not.toContain("@font-face");
    expect(report).toEqual([]);
  });
});
