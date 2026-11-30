// A OneNote section export as pages (DOCOS-1F). OneNote desktop exports a section as one `.mht` web page or one `.docx`;
// both hold every page of the section in a row. The pages are split at page breaks, each takes its title from its first
// heading or line, and each picture of a `.mht` is matched to the MIME part that holds its bytes. Nothing here writes.
//
// No real OneNote export was at hand when this was written: the page break and picture rules follow what Office HTML
// writes (`page-break-before:always`, VML `v:imagedata` with an `img` fallback, `Content-Location` file URLs). A section
// with no page break becomes one page, and the report says so.
import { pictureExt } from "../editor/rich/attach";
import type { HtmlPart, PartInfo } from "../../lib/importer";

/** The `src` a picture held in a `.mht` part gets, until it is attached. DOMPurify keeps `cid:` sources. */
export const partSrc = (index: number) => `cid:hivemind-part-${index}`;
export const PART_SRC = /^cid:hivemind-part-(\d+)$/i;
/** The sources `htmlToMarkdown` takes out as pictures: data URLs (a `.docx`) and held parts (a `.mht`). */
export const PICTURE_SRC = /^(?:data:|cid:hivemind-part-\d+$)/i;
/** The page break mammoth writes for a `.docx` page break (`docx.ts`). */
export const BREAK_CLASS = "hm-page-break";

export interface PageHtml { title: string; html: string }

const low = (s: string) => {
  let out = s.replace(/\\/g, "/");
  try { out = decodeURI(out); } catch { /* keep it as written */ }
  return out.toLowerCase();
};
const baseName = (s: string) => low(s).split(/[?#]/)[0].split("/").pop() ?? "";
const absolute = (src: string, base: string | null) => {
  try { return low(new URL(src, base ?? undefined).href); } catch { return low(src); }
};

/** The part an `img src` names: by `cid:`, by its location (as written or resolved against the page's), else by a file
 *  name only one part has. */
export function findPart(src: string, base: string | null, parts: PartInfo[]): PartInfo | undefined {
  if (/^cid:/i.test(src)) {
    const id = low(src.slice(4));
    return parts.find((p) => p.cid && low(p.cid) === id);
  }
  const want = absolute(src, base);
  const exact = parts.find((p) => p.location && (low(p.location) === low(src) || absolute(p.location, base) === want));
  if (exact) return exact;
  const name = baseName(src);
  const named = parts.filter((p) => p.location && baseName(p.location) === name);
  return named.length === 1 ? named[0] : undefined;
}

const isTag = (el: Element, name: string) => el.tagName.toLowerCase() === name;

/** Point every picture of a `.mht` page at the part holding it. A VML picture with no `img` beside it becomes one first,
 *  since the paste pipeline drops every `v:` element. A picture that is not in the file, or is a kind Hivemind does not
 *  attach, is removed and reported. */
export function resolvePictures(body: Element, base: string | null, parts: PartInfo[], warnings: string[], where: string) {
  const doc = body.ownerDocument;
  for (const vml of [...body.querySelectorAll("*")].filter((e) => isTag(e, "v:imagedata"))) {
    const src = vml.getAttribute("src") ?? "";
    if (!src) continue;
    let outer: Element = vml;
    while (outer.parentElement && outer.parentElement !== body && outer.parentElement.tagName.includes(":")) outer = outer.parentElement;
    // The fallback Office writes sits beside the shape, so only an `img` there counts: the same picture elsewhere in the
    // section may be on another page (Codex review of DOCOS-1F, P2).
    const beside = outer.parentElement ?? body;
    if ([...beside.querySelectorAll("img")].some((i) => i.getAttribute("src") === src)) continue;
    const img = doc.createElement("img");
    img.setAttribute("src", src);
    const alt = vml.getAttribute("o:title") ?? outer.getAttribute("alt");
    if (alt) img.setAttribute("alt", alt);
    outer.before(img);
  }
  for (const img of [...body.querySelectorAll("img")]) {
    const src = img.getAttribute("src") ?? "";
    if (/^data:/i.test(src)) continue;
    const part = findPart(src, base, parts);
    const shown = baseName(src) || src;
    // A web address the file does not hold stays a link to the web; one it holds is attached (Codex review, P2).
    if (!part && /^https?:/i.test(src)) continue;
    if (!part) {
      warnings.push(`${where}: the picture ${shown} is not in the export, so it was left out`);
      img.remove();
    } else if (!pictureExt(part.mime)) {
      warnings.push(`${where}: the picture ${shown} is ${part.mime}, which Hivemind does not attach, so it was left out`);
      img.remove();
    } else {
      img.setAttribute("src", partSrc(part.index));
    }
  }
}

const BREAK_STYLE = /(?:page-break-before|break-before)\s*:\s*(?:always|page)/i;
const isBreak = (el: Element) => (isTag(el, "hr") && el.classList.contains(BREAK_CLASS)) || BREAK_STYLE.test(el.getAttribute("style") ?? "");

/** The section's pages, as HTML: split before each element that starts a new page (and at each `.docx` page break,
 *  which is dropped). Empty pages are skipped. Returns one page when there is no break. */
export function splitPages(body: Element): string[] {
  const doc = body.ownerDocument;
  const marks = [...body.querySelectorAll("*")].filter((el) => isBreak(el) && !hasBreakAbove(el, body));
  const pages: string[] = [];
  for (let i = 0; i <= marks.length; i++) {
    const range = doc.createRange();
    if (i === 0) range.setStart(body, 0);
    else if (isTag(marks[i - 1], "hr")) range.setStartAfter(marks[i - 1]);
    else range.setStartBefore(marks[i - 1]);
    if (i === marks.length) range.setEnd(body, body.childNodes.length);
    else range.setEndBefore(marks[i]);
    const box = doc.createElement("div");
    box.append(range.cloneContents());
    box.querySelectorAll(`hr.${BREAK_CLASS}`).forEach((hr) => hr.remove());
    if (box.textContent?.trim() || box.querySelector("img")) pages.push(box.innerHTML);
  }
  return pages;
}

function hasBreakAbove(el: Element, body: Element) {
  for (let up = el.parentElement; up && up !== body; up = up.parentElement) if (isBreak(up)) return true;
  return false;
}

/** Characters a page name cannot hold: Windows forbids some, and `# ^ [ ] |` break wiki links. */
const BAD_NAME = /[\\/:*?"<>|#^[\]\u0000-\u001f]/g;

/** Names Windows keeps for devices, which no file may have before its first dot (`files/contain.rs` `check_part`). */
const DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** A name for a file or folder from free text: one line, no forbidden characters, at most 80 characters. A device
 *  name gets a `_` in front, as `attach.rs` does (Codex review of DOCOS-1F, P2). */
export function cleanName(text: string): string {
  const one = text.replace(BAD_NAME, " ").replace(/\s+/g, " ").trim();
  const name = [...one].slice(0, 80).join("").replace(/[. ]+$/, "").replace(/^\.+/, "").trim();
  return DEVICE.test(name.split(".")[0].trimEnd()) ? `_${name}` : name;
}

/** The page's title: its first heading, else its first line of text, else `fallback`. */
export function pageTitle(html: string, fallback: string): string {
  const box = new DOMParser().parseFromString(html, "text/html").body;
  const heading = [...box.querySelectorAll("h1, h2, h3, h4, h5, h6")].map((h) => cleanName(h.textContent ?? "")).find(Boolean);
  if (heading) return heading;
  const walker = box.ownerDocument.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent?.trim()) continue;
    const block = node.parentElement?.closest("p, div, li, td, th, span") ?? node.parentElement;
    const name = cleanName(block?.textContent ?? node.textContent);
    if (name) return name;
  }
  return fallback;
}

/** The HTML parts a `.mht` shows: the frames its first page loads, in order, or else that page alone. */
export function shownParts(html: HtmlPart[], root: number): HtmlPart[] {
  const first = html[root] ?? html[0];
  if (!first) return [];
  const doc = new DOMParser().parseFromString(first.html, "text/html");
  const frames = [...doc.querySelectorAll("frame[src], iframe[src]")].map((f) => f.getAttribute("src") ?? "");
  const found = frames
    .map((src) => html.find((h) => h !== first && ((src.startsWith("cid:") && h.cid && low(h.cid) === low(src.slice(4))) || (h.location && absolute(h.location, first.location) === absolute(src, first.location)))))
    .filter((h): h is HtmlPart => !!h);
  return found.length ? found : [first];
}

/** The pages of a `.mht` section, with their pictures pointed at the parts that hold them. */
export function mhtPages(section: { name: string; html: HtmlPart[]; root: number; parts: PartInfo[] }, warnings: string[]): PageHtml[] {
  const pages: PageHtml[] = [];
  for (const part of shownParts(section.html, section.root)) {
    const doc = new DOMParser().parseFromString(part.html, "text/html");
    resolvePictures(doc.body, part.location, section.parts, warnings, section.name);
    for (const html of splitPages(doc.body)) pages.push({ html, title: pageTitle(html, `${section.name} ${pages.length + 1}`) });
  }
  if (pages.length === 1) warnings.push(`${section.name}: no page breaks were found, so the section became one page`);
  return pages;
}

/** The pages of a `.docx` section, from the HTML mammoth made of it. */
export function htmlPages(name: string, html: string, warnings: string[]): PageHtml[] {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const pages = splitPages(doc.body).map((h, i) => ({ html: h, title: pageTitle(h, `${name} ${i + 1}`) }));
  if (pages.length === 1) warnings.push(`${name}: no page breaks were found, so the section became one page`);
  return pages;
}
