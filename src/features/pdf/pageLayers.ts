import { annotTarget } from "./markup";

// Helpers for the two pdf.js layers drawn over a page canvas (PDF-1 Stage A): the text layer (`TextLayer`) and the annotation layer
// (`AnnotationLayer`). Annotations made by other apps are drawn into the canvas from their appearance streams by `page.render` with
// `annotationMode: ENABLE`; the annotation layer adds the HTML that cannot be drawn there, which for now is the link rectangles.

/** pdf.js `AnnotationMode.ENABLE`: draw annotations with an appearance stream into the canvas, without form widgets (the viewer has
 *  its own form fields). Written as a number so the page can render before the pdf.js module is asked for its constants. */
export const ANNOTATION_MODE_ENABLE = 1;

/** pdf.js `AnnotationType.LINK`. */
const ANNOTATION_TYPE_LINK = 2;

const ANNOTATION_TYPE_TEXT = 1;

interface AnnotationData {
  annotationType?: number;
  hidden?: boolean;
}

/** The rest of what the viewer reads from pdf.js for an annotation it can select. */
export interface SelectableData extends AnnotationData {
  id: string;
  subtype?: string;
  rect: number[];
  color?: ArrayLike<number> | null;
  contentsObj?: { str?: string };
}

/** A sticky note (`/Text`) as pdf.js reports it. */
export interface NoteData extends SelectableData {
  hasAppearance?: boolean;
  titleObj?: { str?: string };
  modificationDate?: string | null;
}

const asked = new WeakMap<object, Promise<NoteData[]>>();
/** The annotations of a page, asked of pdf.js once: a redraw at a new zoom reuses the request. pdf.js hands out one page object per
 *  document and page, so the page is the key. */
export function annotationsOf(page: { getAnnotations?: (o: { intent: string }) => Promise<unknown[]> }): Promise<NoteData[]> {
  let p = asked.get(page);
  if (!p) {
    p = page.getAnnotations ? (page.getAnnotations({ intent: "display" }).catch(() => []) as Promise<NoteData[]>) : Promise.resolve([]);
    asked.set(page, p);
  }
  return p;
}

/** Sticky notes with no appearance stream: pdf.js draws nothing for them in the canvas, so the viewer draws an icon. */
export function noteAnnotations(all: readonly NoteData[]): NoteData[] {
  return all.filter((a) => a.annotationType === ANNOTATION_TYPE_TEXT && !a.hasAppearance && !a.hidden && a.rect);
}

/** Every sticky note the viewer shows a popover for, with or without an appearance stream. */
export function textNotes(all: readonly NoteData[]): NoteData[] {
  return all.filter((a) => a.annotationType === ANNOTATION_TYPE_TEXT && !a.hidden && a.rect?.length === 4);
}

export function noteTitle(n: NoteData): string {
  return [n.titleObj?.str, n.contentsObj?.str].filter(Boolean).join(": ") || "Note";
}

/** The annotations handed to the annotation layer. Highlights, notes, ink and the rest are already in the canvas, form widgets are drawn
 *  by the viewer, and popups need the pdf.js event bus, so only links go through (Stage D makes them clickable). */
export function annotationsForLayer<T extends AnnotationData>(all: readonly T[]): T[] {
  return all.filter((a) => a.annotationType === ANNOTATION_TYPE_LINK && !a.hidden);
}

/** The link service the annotation layer is given. It follows nothing itself: a link in the layer must never navigate the app's own
 *  webview, so every anchor gets `href="#"` (which keeps it a tab stop) and the viewer puts its own click handler on it (`linkActionOf`
 *  and `PdfViewer`'s `followLink` decide what the click does). */
export const pageLinkService = {
  eventBus: { dispatch() {}, _on() {}, _off() {} },
  externalLinkEnabled: false,
  addLinkAttributes(link: HTMLAnchorElement) { link.href = "#"; },
  getDestinationHash: () => "#",
  getAnchorUrl: () => "#",
  goToDestination() {},
  executeNamedAction() {},
  executeSetOCGState() {},
  getAttachmentContent: () => null,
};

/** Maps the index of an item with text (the numbering the search uses) to its element in the pdf.js text layer, whose `textDivs` also
 *  hold one element for every empty string. */
export function nonEmptyDivs(strings: readonly string[], divs: readonly HTMLElement[]): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (let i = 0; i < strings.length; i++) if (strings[i]) out.push(divs[i]);
  return out;
}

/** What the viewer lets the user select in Edit mode: every annotation that has an object of its own in the file (so it can be found again
 *  by its number) except links, form widgets and popups, which are not changed here. */
export function selectableAnnotations(all: readonly SelectableData[]): SelectableData[] {
  return all.filter((a) => !a.hidden && a.subtype !== "Link" && a.subtype !== "Widget" && a.subtype !== "Popup" && a.rect?.length === 4 && annotTarget(a.id) !== null);
}
