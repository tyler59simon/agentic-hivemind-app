// PDF-2 Stage E: the command "Extract highlights to a note". It reads the annotations of the saved PDF, writes `x highlights.md` next to it
// and opens the note; a note that already exists is only opened.
import { createDoc } from "../../documents/io";
import type { FileRef } from "../../documents/keys";
import { queryClient } from "../../lib/queryClient";
import { isLoose } from "../../lib/opens";
import { classify } from "../../lib/errors";
import { toast } from "../../ui/toast";
import { openPage } from "../notes/actions";
import { extractNotePath, extractNoteTitle, newNoteText } from "./extract";
import { readExtractItems, type ExtractDoc } from "./extractRead";
import { linkableName, pdfLinkName } from "./pdfAnchor";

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

export async function extractToNote({ file, doc, linkFiles, pending }: ExtractRequest): Promise<void> {
  if (isLoose(file)) { toast("This PDF is not in a notebook, so a note could not link back to it. Move it into a notebook first.", "warn"); return; }
  const { name, nearest } = pdfLinkName(file.path, linkFiles);
  if (!linkableName(name)) { toast("A link cannot hold the characters # | [ ] in a file name, so nothing was extracted. Rename the file first.", "warn"); return; }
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
      toast(`${path.split("/").pop()} already exists, so it was opened.${pendingNote(pending)}`);
      return;
    }
    queryClient.invalidateQueries({ queryKey: ["notebook-tree", file.notebook] });
    openPage(note);
    const count = `${items.length} ${items.length === 1 ? "annotation" : "annotations"}`;
    const dup = nearest ? " Another PDF has the same name, so the links open the one nearest the note." : "";
    toast(`Extracted ${count} to ${path.split("/").pop()}.${dup}${pendingNote(pending)}`, nearest || pending > 0 ? "warn" : "info");
  } catch (e) {
    toast(`Nothing was extracted: ${classify(e).message}`, "error");
  }
}
