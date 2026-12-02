// Helpers for the two pdf.js layers drawn over a page canvas (PDF-1 Stage A): the text layer (`TextLayer`) and the annotation layer
// (`AnnotationLayer`). Annotations made by other apps are drawn into the canvas from their appearance streams by `page.render` with
// `annotationMode: ENABLE`; the annotation layer adds the HTML that cannot be drawn there, which for now is the link rectangles.

/** pdf.js `AnnotationMode.ENABLE`: draw annotations with an appearance stream into the canvas, without form widgets (the viewer has
 *  its own form fields). Written as a number so the page can render before the pdf.js module is asked for its constants. */
export const ANNOTATION_MODE_ENABLE = 1;

/** pdf.js `AnnotationType.LINK`. */
const ANNOTATION_TYPE_LINK = 2;

interface AnnotationData {
  annotationType?: number;
  hidden?: boolean;
}

/** The annotations handed to the annotation layer. Highlights, notes, ink and the rest are already in the canvas, form widgets are drawn
 *  by the viewer, and popups need the pdf.js event bus, so only links go through (Stage D makes them clickable). */
export function annotationsForLayer<T extends AnnotationData>(all: readonly T[]): T[] {
  return all.filter((a) => a.annotationType === ANNOTATION_TYPE_LINK && !a.hidden);
}

/** A link service that follows nothing: a link in the layer must never navigate the app's own webview. */
export const inertLinkService = {
  eventBus: { dispatch() {}, _on() {}, _off() {} },
  externalLinkEnabled: false,
  addLinkAttributes() {},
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
