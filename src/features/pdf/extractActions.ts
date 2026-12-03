// PDF-2 Stages E and F: the commands "Extract highlights to a note" and "Refresh the note".
//   Extract: reads the annotations of the saved PDF, writes `x highlights.md` next to it and opens the note. A note that already exists is
//   opened, with an offer to refresh it.
//   Refresh: brings the managed lines of the note up to date (`refreshExtract`) through the normal page write (`changePage`): a closed note
//   is saved against the hash it was read at, so history and the index see it; an open note is changed in its document session, so edits
//   that are not saved yet stay and the refresh lands on top of them as one more unsaved edit.
import { createDoc, readDoc } from "../../documents/io";
import type { FileRef } from "../../documents/keys";
import { isMissing, keyOf, useDocuments } from "../../documents/store";
import { classify } from "../../lib/errors";
import { openPdfJsDocument } from "../../lib/pdfjs";
import { pdfBytes, pdfMeta } from "../../lib/pdf";
import { treeQuery } from "../../lib/notebooks";
import { isLoose } from "../../lib/opens";
import { queryClient } from "../../lib/queryClient";
import { toast } from "../../ui/toast";
import { openPage } from "../notes/actions";
import { changePage, refreshLists } from "../notes/pageWrite";
import { describeRefresh, extractFilesOf, extractNotePath, extractNoteTitle, newNoteText, refreshExtract } from "./extract";
import { readExtractItems, type ExtractDoc } from "./extractRead";
import { linkableName, pdfLinkName } from "./pdfAnchor";
import { openRangeDocument } from "./pdfOpen";

/** Open the PDF `file` with a document of its own, run `use` on it and destroy it. A refresh that starts after the viewer closed (the
 *  Extract toast opens the note) or from a note cannot use the viewer's document. A file too large to hold is read by ranges, as the
 *  viewer reads it. */
async function withOpenPdf<T>(file: FileRef, use: (doc: ExtractDoc) => Promise<T>): Promise<T> {
  const meta = await pdfMeta(file.notebook, file.path);
  const task = meta.tooLarge && meta.size > 0
    ? await openRangeDocument(file.notebook, file.path, meta.size)
    : await openPdfJsDocument({ data: (await pdfBytes(file.notebook, file.path)).slice(), enableXfa: false });
  try {
    return await use(await task.promise);
  } finally {
    await task.destroy().catch(() => undefined);
  }
}

/** Refresh `note` from a document the PDF is read into anew. */
async function refreshFromFile(note: FileRef | undefined, file: FileRef, linkFiles: readonly string[] | undefined, pending: number): Promise<void> {
  try {
    await withOpenPdf(file, (doc) => refreshNote({ file, doc, linkFiles, pending, note }));
  } catch (e) {
    toast(`${file.path} could not be read, so ${shortName(note?.path ?? extractNotePath(file.path))} was not refreshed from it: ${classify(e).message}`, "error");
  }
}

export interface ExtractRequest {
  file: FileRef;
  /** The saved PDF as pdf.js holds it. */
  doc: ExtractDoc;
  /** The files of the notebook, so the link names the PDF as a copied link does. */
  linkFiles?: readonly string[];
  /** How many annotations wait to be saved in the viewer; they are not in the file, so they are not extracted. */
  pending: number;
}

/** The sentence that says unsaved markup is left out. Empty when there is none. */
export const pendingNote = (n: number): string =>
  n > 0 ? ` ${n} unsaved annotation ${n === 1 ? "change is" : "changes are"} not included. Save the PDF and extract again.` : "";

const shortName = (path: string) => path.split("/").pop() ?? path;

/** Why a PDF cannot be linked to from a note, or null when it can; and how the links name it. */
function linkNameOf(file: FileRef, linkFiles: readonly string[] | undefined, did: "extracted" | "refreshed"): { name: string; nearest: boolean } | string {
  if (isLoose(file)) return "This PDF is not in a notebook, so a note could not link back to it. Move it into a notebook first.";
  const link = pdfLinkName(file.path, linkFiles);
  if (!linkableName(link.name)) return `A link cannot hold the characters # | [ ] in a file name, so nothing was ${did}. Rename the file first.`;
  return link;
}

export async function extractToNote({ file, doc, linkFiles, pending }: ExtractRequest): Promise<void> {
  const link = linkNameOf(file, linkFiles, "extracted");
  if (typeof link === "string") { toast(link, "warn"); return; }
  const { name, nearest } = link;
  try {
    const items = await readExtractItems(doc);
    if (!items.length) { toast(`This PDF has no saved highlights, underlines, strikeouts or notes to extract.${pendingNote(pending)}`, "warn"); return; }
    const path = extractNotePath(file.path);
    const note = { notebook: file.notebook, path };
    try {
      await createDoc(file.notebook, path, newNoteText(extractNoteTitle(file.path), file.path, name, items));
    } catch (e) {
      if (!/exists/i.test(String(e))) throw e;
      openPage(note);
      toast(`${shortName(path)} already exists, so it was opened.${pendingNote(pending)}`, "info", { label: "Refresh it", run: () => void refreshFromFile(note, file, linkFiles, pending) });
      return;
    }
    queryClient.invalidateQueries({ queryKey: ["notebook-tree", file.notebook] });
    openPage(note);
    const count = `${items.length} ${items.length === 1 ? "annotation" : "annotations"}`;
    const dup = nearest ? " Another PDF has the same name, so the links open the one nearest the note." : "";
    toast(`Extracted ${count} to ${shortName(path)}.${dup}${pendingNote(pending)}`, nearest || pending > 0 ? "warn" : "info");
  } catch (e) {
    toast(`Nothing was extracted: ${classify(e).message}`, "error");
  }
}

/** Raised inside the page change to stop it with nothing to write. */
class Stop extends Error {
  constructor(message: string, readonly kind: "same" | "skipped" | "damaged" | "empty") { super(message); }
}

export interface RefreshRequest extends ExtractRequest {
  /** The note to refresh; the default is `x highlights.md` next to the PDF. */
  note?: FileRef;
}

/** Refresh the extract of `file` in the note: the quote line of each item, new annotations at the end, annotations gone from the PDF
 *  tagged. The user's own lines are not touched. */
export async function refreshNote({ file, doc, linkFiles, pending, note }: RefreshRequest): Promise<void> {
  const link = linkNameOf(file, linkFiles, "refreshed");
  if (typeof link === "string") { toast(link, "warn"); return; }
  const target = note ?? { notebook: file.notebook, path: extractNotePath(file.path) };
  const label = shortName(target.path);
  try {
    const items = await readExtractItems(doc);
    let counts = "";
    const written = await changePage({
      ref: target,
      change: (text) => {
        if (!items.length && !extractFilesOf(text).files.includes(file.path)) throw new Stop(`This PDF has no saved highlights, underlines, strikeouts or notes, and ${label} has no extract of it, so nothing was added.`, "empty");
        const out = refreshExtract(text, file.path, link.name, items);
        if (out.kind === "damaged") throw new Stop(out.reason, "damaged");
        if (!out.changed) throw new Stop(out.counts.skipped ? `Nothing could be updated: ${describeRefresh({ added: 0, updated: 0, rekeyed: 0, removed: 0, skipped: out.counts.skipped })}.` : "", out.counts.skipped ? "skipped" : "same");
        counts = describeRefresh(out.counts);
        return out.text;
      },
    });
    refreshLists(queryClient);
    const dup = link.nearest ? " Another PDF has the same name, so the links open the one nearest the note." : "";
    const kept = written === "unsaved" ? " The note has unsaved edits, so the refresh is in the open note and not saved yet." : "";
    toast(`Refreshed ${label}: ${counts}.${kept}${dup}${pendingNote(pending)}`, written === "unsaved" || link.nearest || pending > 0 ? "warn" : "info");
  } catch (e) {
    if (e instanceof Stop) {
      if (e.kind === "same") toast(`${label} is already up to date with the saved PDF.${pendingNote(pending)}`, pending > 0 ? "warn" : "info");
      else toast(`${label} was not changed. ${e.message}`, "warn");
    } else if (isMissing(e)) toast(`${label} does not exist yet. Use Extract to make it.`, "warn");
    else toast(`${label} was not refreshed: ${classify(e).message}`, "error");
  }
}

/** Refresh every PDF extract of the open note: each region names its PDF, which is read from the notebook. */
export async function refreshFromNote(note: FileRef): Promise<void> {
  const label = shortName(note.path);
  let text: string;
  try {
    text = useDocuments.getState().docs[keyOf(note)]?.text ?? (await readDoc(note)).text;
  } catch (e) {
    toast(`${label} could not be read: ${classify(e).message}`, "error");
    return;
  }
  const { files, damaged } = extractFilesOf(text);
  if (damaged) { toast(`${label} was not changed. ${damaged}`, "warn"); return; }
  if (!files.length) { toast(`${label} has no PDF extract to refresh. Use Extract in the PDF to make one.`, "warn"); return; }
  let names: string[] | undefined;
  try {
    names = (await queryClient.fetchQuery({ ...treeQuery(note.notebook), staleTime: 30000 })).entries.filter((e) => e.kind !== "dir").map((e) => e.path);
  } catch { /* the whole path names the PDF while the tree cannot be read */ }
  for (const path of files) await refreshFromFile(note, { notebook: note.notebook, path }, names, 0);
}
