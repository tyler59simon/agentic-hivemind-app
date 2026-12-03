// PDF-2 Stage E: the annotations of a saved PDF as extract items. Only what is in the file is read: markup waiting to be saved lives in the
// viewer's session, not in the document pdf.js holds, so it is never included.
import { buildEntries, isTextMarkup, markedText, type FileAnnot, type TextItemLike } from "./annotationEntries";
import { EXTRACT_KINDS, sortItems, type ExtractItem } from "./extract";
import { annotationsOf } from "./pageLayers";

/** The part of a pdf.js document that is read (a real `PDFDocumentProxy` fits). */
export interface ExtractDoc {
  numPages: number;
  getPage(n: number): Promise<{
    getAnnotations?: (o: { intent: string }) => Promise<unknown[]>;
    getTextContent?: () => Promise<{ items: unknown[] }>;
  }>;
}

const isText = (it: unknown): it is TextItemLike => !!it && typeof (it as { str?: unknown }).str === "string";

/** The extract items of every page of `doc`, in page order. */
export async function readExtractItems(doc: ExtractDoc): Promise<ExtractItem[]> {
  const out: ExtractItem[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n).catch(() => null);
    if (!page) continue;
    const annots = (await annotationsOf(page)) as FileAnnot[];
    const marked = new Map<string, string>();
    let items: TextItemLike[] | null = null;
    for (const a of annots) {
      if (!isTextMarkup(a.subtype) || !a.quadPoints?.length) continue;
      items ??= ((await page.getTextContent?.().catch(() => null))?.items ?? []).filter(isText);
      const text = markedText(a.quadPoints, items);
      if (text) marked.set(a.id, text);
    }
    // No markups and no changes are given: this is the file as it was saved.
    for (const e of buildEntries([{ pageId: String(n), pageIndex: n - 1, annots, marked }], [], [], () => -1)) {
      if (!(EXTRACT_KINDS as readonly string[]).includes(e.subtype)) continue;
      out.push({ key: e.key, page: n, rect: e.rect, subtype: e.subtype, marked: e.marked, text: e.text });
    }
  }
  return sortItems(out);
}
