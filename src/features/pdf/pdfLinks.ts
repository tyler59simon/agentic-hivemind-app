// Links in a PDF (PDF-1 Stage D): what a link points at, which addresses may be opened, where a destination lies on its page, and the
// back and forward stacks. The viewer draws the link rectangles with pdf.js's `AnnotationLayer` and decides what a click does here.
import type { PDFDocumentProxy } from "pdfjs-dist";
import { PDFDict, PDFDocument, PDFName, PDFRef } from "pdf-lib";

/** What a link in the file asks for, from the annotation data pdf.js reads. */
export type LinkAction =
  | { kind: "dest"; dest: unknown }
  | { kind: "url"; url: string }
  | { kind: "named"; action: string }
  /** An address pdf.js reports that the file did not ask for with a URI action (a Launch or GoToR action, a script): it is never opened. */
  | { kind: "blocked"; text: string; reason: string }
  | { kind: "none" };

const UNCHECKED = "Hivemind could not check what this link does, so it does not open it.";
const loaded = new WeakMap<Uint8Array, Promise<PDFDocument | null>>();

/** The action type (`URI`, `Launch`, `GoToR`, `JavaScript`...) in the `/A` of the link annotation `id` (`12R`), read from the file itself:
 *  pdf.js gives a Launch, GoToR or script address the same `url` and `unsafeUrl` as a URI action. Null when it cannot be read. */
export async function linkActionType(bytes: Uint8Array, id: string): Promise<string | null> {
  const m = /^(\d+)R(\d*)$/.exec(id);
  if (!m) return null;
  let p = loaded.get(bytes);
  if (!p) {
    p = PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false }).catch(() => null);
    loaded.set(bytes, p);
  }
  const pdf = await p;
  if (!pdf) return null;
  try {
    const annot = pdf.context.lookup(PDFRef.of(Number(m[1]), Number(m[2] || 0)));
    const action = annot instanceof PDFDict ? annot.lookup(PDFName.of("A")) : null;
    const type = action instanceof PDFDict ? action.lookup(PDFName.of("S")) : null;
    return type instanceof PDFName ? type.asString().slice(1) : null;
  } catch {
    return null;
  }
}

/** An address action stays one only when the file's own action is a URI action; any other type is blocked, with the reason. */
export function checkedAddress(action: Extract<LinkAction, { kind: "url" }>, type: string | null): LinkAction {
  if (type === "URI") return action;
  const reason = type === null ? UNCHECKED
    : type === "JavaScript" ? "Links that run a script are not opened."
    : "This link opens a file or program, which Hivemind does not do.";
  return { kind: "blocked", text: action.url, reason };
}

/** The parts of a pdf.js link annotation the viewer reads. `unsafeUrl` is the address as the file wrote it: pdf.js leaves `url` empty for
 *  a scheme it does not allow (`javascript:`, `file:`), and puts a Launch action's file and a GoToR action's file in `unsafeUrl` as well. */
export interface LinkData {
  id: string;
  dest?: unknown;
  url?: string | null;
  unsafeUrl?: string | null;
  action?: string | null;
  rect?: number[];
}

export function linkActionOf(a: LinkData): LinkAction {
  const dest = a.dest;
  if (typeof dest === "string" ? dest !== "" : Array.isArray(dest) && dest.length > 0) return { kind: "dest", dest };
  if (a.action) return { kind: "named", action: a.action };
  const url = a.url || a.unsafeUrl;
  if (url) return { kind: "url", url };
  return { kind: "none" };
}

export type UrlVerdict =
  | { verdict: "open"; url: string }
  | { verdict: "ask"; url: string }
  | { verdict: "refuse"; url: string; reason: string };

/** http and https open at once; mailto asks first; everything else is refused: `javascript:`, `file:`, `data:`, a Launch action's program
 *  or file (it arrives as an address with no scheme) and a link into another PDF file. */
export function classifyUrl(raw: string): UrlVerdict {
  const url = raw.trim();
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]?.toLowerCase();
  if (scheme === "http" || scheme === "https") return { verdict: "open", url };
  if (scheme === "mailto") return { verdict: "ask", url };
  // A Windows path such as `C:\x` has a one-letter "scheme": it is a file, not an address.
  if (!scheme || scheme.length === 1) return { verdict: "refuse", url, reason: "This link opens a file or program, which Hivemind does not do." };
  return { verdict: "refuse", url, reason: `Links that start with ${scheme}: are not opened.` };
}

/** Where a destination lies: the 0-based page of the document and, when the destination says so, the point on it (user space). */
export interface ResolvedDest {
  pageIndex: number;
  x?: number;
  y?: number;
}

/** The destination array of `dest` (a name or an explicit destination), resolved to a page and a point. Null when it does not resolve. */
export async function resolveDest(doc: PDFDocumentProxy, dest: unknown): Promise<ResolvedDest | null> {
  try {
    let arr: unknown = dest;
    if (typeof dest === "string") arr = await doc.getDestination(dest);
    if (!Array.isArray(arr) || arr.length === 0) return null;
    const [ref, view, ...args] = arr as [unknown, { name?: string } | undefined, ...unknown[]];
    const pageIndex = typeof ref === "number" && Number.isInteger(ref) ? ref : await doc.getPageIndex(ref as Parameters<PDFDocumentProxy["getPageIndex"]>[0]);
    if (!Number.isInteger(pageIndex) || pageIndex < 0) return null;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
    switch (view?.name) {
      case "XYZ": return { pageIndex, x: num(args[0]), y: num(args[1]) };
      case "FitH": case "FitBH": return { pageIndex, y: num(args[0]) };
      case "FitV": case "FitBV": return { pageIndex, x: num(args[0]) };
      case "FitR": return { pageIndex, x: num(args[0]), y: num(args[3]) };
      default: return { pageIndex };
    }
  } catch {
    return null;
  }
}

/** How far down the page a point is, 0 at the top and 1 at the bottom, for the viewport it is drawn with (which holds the rotation). A
 *  destination with no point is the top of the page. */
export function destPoint(vp: { width?: number; height: number; convertToViewportPoint: (x: number, y: number) => number[] }, at: { x?: number; y?: number }): { fx?: number; fy: number } {
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  const fy = destFraction(vp, at);
  if (at.x === undefined || !vp.width) return { fy };
  return { fx: clamp(vp.convertToViewportPoint(at.x, at.y ?? 0)[0] / vp.width), fy };
}

export function destFraction(vp: { height: number; convertToViewportPoint: (x: number, y: number) => number[] }, at: { x?: number; y?: number }): number {
  if (at.y === undefined || !(vp.height > 0)) return 0;
  const [, vy] = vp.convertToViewportPoint(at.x ?? 0, at.y);
  return Math.min(1, Math.max(0, vy / vp.height));
}

/** A position in the document: a page and how far down it (0 to 1), with the sideways position of the middle of the view. */
export interface NavPos { page: number; frac: number; across: number; /** The page by its id in the session, which a move or insert does not change. */ pageId?: string }

/** Back and forward as in Acrobat: a jump pushes where the reader was and drops what was ahead; Back and Forward swap the current
 *  position onto the other stack. */
export class NavStack {
  private back: NavPos[] = [];
  private fwd: NavPos[] = [];
  get canBack() { return this.back.length > 0; }
  get canForward() { return this.fwd.length > 0; }
  /** The reader leaves `from` for somewhere else by a link. */
  push(from: NavPos) {
    const last = this.back[this.back.length - 1];
    if (!last || last.page !== from.page || Math.abs(last.frac - from.frac) > 0.001) this.back.push(from);
    this.fwd = [];
  }
  /** The latest position before this one that `ok` accepts (one whose page is gone is dropped); `now` goes on the other stack. */
  goBack(now: NavPos, ok: (p: NavPos) => boolean = () => true): NavPos | null {
    let to = this.back.pop();
    while (to && !ok(to)) to = this.back.pop();
    if (!to) return null;
    this.fwd.push(now);
    return to;
  }
  goForward(now: NavPos, ok: (p: NavPos) => boolean = () => true): NavPos | null {
    let to = this.fwd.pop();
    while (to && !ok(to)) to = this.fwd.pop();
    if (!to) return null;
    this.back.push(now);
    return to;
  }
}

export const NAMED_ACTIONS: Record<string, string> = { NextPage: "Go to the next page", PrevPage: "Go to the previous page", FirstPage: "Go to the first page", LastPage: "Go to the last page", GoBack: "Go back", GoForward: "Go forward" };

/** The tooltip of a link: where it leads, as the user would read it. */
export async function describeAction(doc: PDFDocumentProxy | null, a: LinkAction): Promise<string> {
  if (a.kind === "dest") {
    const at = doc ? await resolveDest(doc, a.dest) : null;
    return at ? `Go to page ${at.pageIndex + 1}` : "Go to a place that is not in this document";
  }
  if (a.kind === "url") {
    const v = classifyUrl(a.url);
    return v.verdict === "open" ? `Open ${v.url}` : v.verdict === "ask" ? `Write to ${v.url.replace(/^mailto:/i, "")}` : `${v.url} (Hivemind does not open this)`;
  }
  if (a.kind === "blocked") return `${a.text} (Hivemind does not open this)`;
  if (a.kind === "named") return NAMED_ACTIONS[a.action] ?? "";
  return "";
}
