// Export to HTML (DOCOS-1E). The page was drawn into `.print-root` and has finished drawing, so the export copies that
// DOM: math, diagrams, embeds and queries are already in it. The copy loses what makes no sense in a static file
// (scripts, event handlers, controls, links that lead into the app), pictures become data URLs read through Rust, and
// the styles it needs are taken from the live style sheets: only the rules that match something in the copy.
import { extOf, mimeOf, toBase64 } from "./exportImages";

export interface HtmlDeps {
  /** The bytes of a picture of the page's notebook, by its path from the notebook's root. */
  image: (path: string) => Promise<Uint8Array>;
  /** A KaTeX font as a data URL, by the URL its style sheet names it with; null when there is none. */
  font: (url: string) => Promise<string | null>;
}

export interface HtmlOptions {
  title: string;
  /** The URL prefix the page's pictures load from (`hmfile`); a picture under it is a file of the notebook. */
  base?: string;
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The path from the notebook's root a picture URL under `base` names, or null for any other URL. */
export function pictureFile(src: string, base?: string): string | null {
  if (!base || !src.startsWith(base)) return null;
  try {
    return src.slice(base.length).replace(/[?#].*$/, "").split("/").map(decodeURIComponent).join("/");
  } catch {
    return null;
  }
}

/** Live state that cloning drops: React sets `checked` as a property, so the copy would show every box empty. */
function keepChecks(from: Element, to: Element) {
  const live = from.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
  to.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach((box, i) => {
    box.toggleAttribute("checked", live[i]?.checked ?? false);
    box.setAttribute("disabled", "");
  });
}

const WEB_LINK = /^(https?:|mailto:)/i;

/** Remove what a static file cannot use. Returns how many links into the app became plain text. */
function strip(root: Element): number {
  root.querySelectorAll("script, iframe, object, embed, link, base, meta, select, textarea, input:not([type='checkbox'])").forEach((el) => el.remove());
  // A button or form that holds text is content (a query table's titles and property values are buttons): it stays as a
  // span or its children. One with no text is only a control.
  root.querySelectorAll("button").forEach((button) => {
    // A button around a picture (a gallery's) is content too.
    if (!button.textContent?.trim() && !button.querySelector("img")) { button.remove(); return; }
    const span = button.ownerDocument.createElement("span");
    if (button.className) span.className = button.className;
    span.append(...button.childNodes);
    button.replaceWith(span);
  });
  root.querySelectorAll("form").forEach((form) => form.replaceWith(...form.childNodes));
  for (const el of [root, ...root.querySelectorAll("*")]) {
    for (const name of el.getAttributeNames()) {
      if (/^on/i.test(name) || name === "contenteditable") el.removeAttribute(name);
      else if (/^(xlink:)?href$/i.test(name) && /^\s*javascript:/i.test(el.getAttribute(name) ?? "")) el.removeAttribute(name);
    }
  }
  let plain = 0;
  root.querySelectorAll("a").forEach((a) => {
    const href = a.getAttribute("href") ?? a.getAttribute("xlink:href");
    if (href && WEB_LINK.test(href)) {
      a.setAttribute("rel", "noopener noreferrer");
      a.removeAttribute("target");
      return;
    }
    if (a.closest("svg")) { a.removeAttribute("href"); a.removeAttribute("xlink:href"); return; }
    // A wiki link or a link to another page of the notebook leads nowhere in this file.
    const span = a.ownerDocument.createElement("span");
    if (a.className) span.className = a.className;
    span.append(...a.childNodes);
    a.replaceWith(span);
    if (href) plain++;
  });
  return plain;
}

/** Every picture of the copy as a data URL; one that cannot be read becomes its alt text. */
async function inlinePictures(root: Element, opts: HtmlOptions, deps: HtmlDeps, report: string[]) {
  // The page shows a picture it cannot load (a web address, a missing file) as its text already.
  root.querySelectorAll("span.muted[title]").forEach((el) => {
    if (el.textContent?.startsWith("[")) report.push(`Picture "${el.getAttribute("title")}" is shown as its text (${el.textContent.replace(/^\[[^\]]*\]\s*/, "") || "not found"})`);
  });
  const cache = new Map<string, Promise<string>>();
  const read = (path: string) => {
    let url = cache.get(path);
    if (!url) {
      const mime = mimeOf(path);
      url = mime ? deps.image(path).then((bytes) => `data:${mime};base64,${toBase64(bytes)}`) : Promise.reject(new Error(`.${extOf(path) || "?"} is not a picture type that can be inlined`));
      cache.set(path, url);
    }
    return url;
  };
  const results = await Promise.all([...root.querySelectorAll("img")].map(async (img) => {
    const src = img.getAttribute("src") ?? "";
    if (src.startsWith("data:")) return null;
    const path = pictureFile(src, opts.base);
    try {
      if (path === null) throw new Error("it is not a file of the notebook");
      img.setAttribute("src", await read(path));
      img.removeAttribute("loading");
      return null;
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      const text = img.ownerDocument.createElement("span");
      text.className = "muted";
      text.textContent = `[${img.getAttribute("alt") || "image"}]`;
      img.replaceWith(text);
      return `Picture "${path ?? src}" is shown as its text: ${why}`;
    }
  }));
  report.push(...results.filter((r): r is string => r !== null));
}

// Rules that style the page whatever it holds, and what a rule's selector may not need to match: states and pseudo-elements.
const ROOTISH = new Set([":root", "html", "body", "*"]);
const STATE = /:(hover|focus|focus-visible|focus-within|active|visited|target|checked)\b/g;
const PSEUDO_ELEMENT = /::?(before|after|first-line|first-letter|selection|placeholder|marker|backdrop|-webkit-[\w-]+|-moz-[\w-]+)/g;

function applies(root: Element, selector: string): boolean {
  const plain = selector.replace(STATE, "").replace(PSEUDO_ELEMENT, "");
  if (plain.split(",").every((s) => ROOTISH.has(s.trim()))) return true;
  try {
    return root.matches(plain) || !!root.querySelector(plain);
  } catch {
    return true;
  }
}

/** The rules of the document's style sheets that apply to something inside `root`, in their order. Print rules count as
 *  ordinary rules, since the copy is the page as it prints. Font faces come back separately. */
function matchingRules(root: Element, rules: CSSRuleList, out: string[], faces: CSSFontFaceRule[]) {
  for (const rule of Array.from(rules)) {
    if (rule.type === 1) {
      if (applies(root, (rule as CSSStyleRule).selectorText)) out.push(rule.cssText);
    } else if (rule.type === 5) {
      faces.push(rule as CSSFontFaceRule);
    } else if (rule.type === 4 || rule.type === 12) {
      const inner: string[] = [];
      matchingRules(root, (rule as CSSMediaRule).cssRules, inner, faces);
      if (!inner.length) continue;
      const head = rule.type === 4 ? `@media ${(rule as CSSMediaRule).media.mediaText}` : `@supports ${(rule as CSSSupportsRule).conditionText}`;
      if (/^@media (print|screen|all|)$/.test(head.trim())) out.push(...inner);
      else out.push(`${head} {\n${inner.join("\n")}\n}`);
    } else if (rule.cssText.startsWith("@container") && "cssRules" in rule) {
      // A container query (the columns of a multi-column callout stack in a narrow box) keeps its condition.
      const inner: string[] = [];
      matchingRules(root, (rule as CSSGroupingRule).cssRules, inner, faces);
      if (inner.length) out.push(`${rule.cssText.slice(0, rule.cssText.indexOf("{")).trim()} {\n${inner.join("\n")}\n}`);
    }
  }
}

/** The style sheet of the file: the matching rules of every sheet, then KaTeX's fonts the matching rules use. */
async function stylesheet(root: Element, deps: HtmlDeps, report: string[]): Promise<string> {
  const rules: string[] = [];
  const faces: CSSFontFaceRule[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    try { matchingRules(root, sheet.cssRules, rules, faces); } catch { /* a sheet from another origin cannot be read */ }
  }
  const css = rules.join("\n");
  const failed: string[] = [];
  const fonts: string[] = [];
  if (root.querySelector(".katex")) {
    for (const face of faces) {
      const family = face.style.getPropertyValue("font-family").replace(/["']/g, "").trim();
      if (!family.startsWith("KaTeX") || !css.includes(family)) continue;
      const url = /url\(\s*["']?([^"')]+\.woff2[^"')]*)["']?\s*\)/.exec(face.style.getPropertyValue("src"))?.[1];
      const data = url ? await deps.font(url).catch(() => null) : null;
      if (!data) { failed.push(`${family} ${face.style.getPropertyValue("font-weight") || "400"} ${face.style.getPropertyValue("font-style") || "normal"}`); continue; }
      const style = face.style.getPropertyValue("font-style") || "normal", weight = face.style.getPropertyValue("font-weight") || "400";
      fonts.push(`@font-face { font-family: "${family}"; font-style: ${style}; font-weight: ${weight}; src: url(${data}) format("woff2"); }`);
    }
  }
  if (failed.length) report.push(`Math fonts are not embedded (${failed.join(", ")}), so the math uses the reader's fonts`);
  return [...fonts, css].join("\n");
}

/** The page as one self-contained HTML file, and what it could not carry over. `drawn` is the finished `.print-root`. */
export async function buildHtml(drawn: HTMLElement, opts: HtmlOptions, deps: HtmlDeps): Promise<{ bytes: Uint8Array; report: string[] }> {
  const report: string[] = [];
  const copy = drawn.cloneNode(true) as HTMLElement;
  keepChecks(drawn, copy);
  const plain = strip(copy);
  if (plain) report.push(`Links to other pages (${plain}) are plain text`);
  await inlinePictures(copy, opts, deps, report);
  const css = await stylesheet(copy, deps, report);
  // The page is the one thing the file shows: a column on white, whatever the window.
  const base = "body { margin: 0; background: #fff; }\n.print-root { display: block; box-sizing: border-box; max-width: 52rem; margin: 0 auto; padding: 1.5rem; background: #fff; color: #000; }";
  // No script runs in the file, whatever was left in it.
  const policy = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:";
  const html = `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<meta http-equiv="Content-Security-Policy" content="${policy}">\n<title>${escapeHtml(opts.title)}</title>\n<style>\n${css}\n${base}\n</style>\n</head>\n<body>\n${copy.outerHTML}\n</body>\n</html>\n`;
  return { bytes: new TextEncoder().encode(html), report };
}
