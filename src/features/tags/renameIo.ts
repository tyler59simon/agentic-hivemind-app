// The app's side of a tag rename: the indexed pages, the open document sessions, and the disk write with its stale check. The
// history source is `tags` (`history::SOURCES` in Rust), so a renamed page can be restored from its history.
import { edit, keyOf, refresh, useDocuments } from "../../documents/store";
import type { FileFormat, Stamp } from "../../lib/notebooks";
import { readFile, saveFile } from "../../lib/notebooks";
import { indexGraph } from "../../lib/noteindex";
import type { TagIo } from "./rename";

export const appTagIo = (): TagIo => ({
  pages: async () => (await indexGraph()).pages,
  open: (notebook, path) => {
    const doc = useDocuments.getState().docs[keyOf({ notebook, path })];
    if (!doc) return null;
    if ((doc.status !== "clean" && doc.status !== "dirty") || !doc.base) return "busy";
    return { text: doc.text, sha256: doc.base.stamp.sha256 };
  },
  read: readFile,
  save: async (notebook, path, text, pre, format) => {
    const done = await saveFile(notebook, path, text, pre as Stamp, format as FileFormat, false, "tags");
    return done.status;
  },
  edit: (notebook, path, text) => edit(keyOf({ notebook, path }), text, true),
  written: (notebook, path) => { void refresh(notebook, [path]); },
});
