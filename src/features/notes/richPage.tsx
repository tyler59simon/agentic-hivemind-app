// The rich editor's view of one notebook page (NS-3A): where its pictures load from, which page an `![[embed]]` names
// and how it draws, where a link leads, and how a pasted or dropped picture becomes an attachment.
import { openUrl } from "@tauri-apps/plugin-opener";
import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { useMemo } from "react";
import { attachBytes, attachDropped, readDoc } from "../../documents/io";
import type { FileRef } from "../../documents/keys";
import { keyOf, useDocuments } from "../../documents/store";
import { watchPage } from "../../documents/watch";
import { classify } from "../../lib/errors";
import { createFile, deleteFile, folderOf, isMarkdown, isNotebookPath, pageTitle, readFile, revealFile, saveFile } from "../../lib/notebooks";
import { queryClient } from "../../lib/queryClient";
import { toast } from "../../ui/toast";
import type { RichContext } from "../editor/rich/context";
import { linkTo, type LinkStyle } from "../links/linkStyle";
import { resolvePage } from "../links/resolve";
import { openPage } from "./actions";
import { BaseEmbed } from "./BaseEmbed";
import { DataviewBlock } from "./DataviewBlock";
import { TasksBlock } from "./TasksBlock";
import { PageView } from "./PageView";
import { findFile, linkedFile, pictureUrl } from "./pictures";

let embeds = 0;

export interface RichPage {
  ref: FileRef;
  /** The notebook's files, from its tree. */
  files: string[];
  /** The page's picture grant prefix, once known. */
  base?: string;
  loose: boolean;
  /** Follow a `[[link]]` as the page does; `from` is an embedded page's path. */
  follow: (target: string, split: boolean, from?: string, notebook?: string) => void;
  /** Whether the page can take a link now (not read-only or loading). */
  takesLink: () => boolean;
  /** The notebook's vault link style (NS-9A); none for a notebook that is not a vault. */
  linkStyle?: LinkStyle | null;
}

export function useRichPage(page: RichPage): RichContext {
  const { ref, files, base, loose, follow, takesLink, linkStyle } = page;
  return useMemo<RichContext>(() => {
    const folder = loose ? "" : folderOf(ref.path);
    /** The link to an attachment saved at `path` (from the notebook's root). */
    const linkAttachment = (path: string) => linkTo(linkStyle ?? null, path, ref.path, files);
    const checked = () => { if (!takesLink()) throw new Error("this page cannot take a link now"); };
    return {
      pictureUrl: (src, wiki) => {
        if (!wiki) return pictureUrl(src, base, folder, loose ? undefined : files);
        const found = loose ? null : findFile(src, files, folder);
        // The file the notebook lists is a literal name: `100% complete.png` must not be read as an escape (R1-18).
        return found ? pictureUrl(found.split("/").map(encodeURIComponent).join("/"), base, "") : null;
      },
      readEmbed: async (target) => {
        if (loose) return null;
        const hit = resolvePage(target, ref, files.filter(isMarkdown));
        if (!("ref" in hit)) return null;
        // A page open in a tab shows as it is there, unsaved edits included.
        const open = useDocuments.getState().docs[keyOf(hit.ref)];
        const text = open && open.status !== "loading" && open.status !== "error" ? open.text : (await readDoc(hit.ref)).text;
        return { title: pageTitle(hit.ref.path), text, path: hit.ref.path };
      },
      watchEmbed: (target, onChange) => {
        if (loose) return () => undefined;
        const hit = resolvePage(target, ref, files.filter(isMarkdown));
        // A page that embeds itself would redraw as it is typed in.
        if (!("ref" in hit) || (hit.ref.notebook === ref.notebook && hit.ref.path === ref.path)) return () => undefined;
        return watchPage(hit.ref, onChange);
      },
      renderEmbed: (el, embedded) => {
        const root = createRoot(el);
        root.render(<QueryClientProvider client={queryClient}><PageView text={embedded.text} tabId={`embed-${++embeds}`} onLink={(target, split) => follow(target, split, embedded.path)}
          pictures={{ base, folder: folderOf(embedded.path), files, notebook: loose ? undefined : ref.notebook }} nested /></QueryClientProvider>);
        // Unmounted after the editor's own update, never in the middle of a render.
        return () => queueMicrotask(() => root.unmount());
      },
      renderQuery: (el, source, lang) => {
        const root = createRoot(el);
        const notebook = loose ? undefined : ref.notebook;
        root.render(<QueryClientProvider client={queryClient}>{lang === "tasks" ? <TasksBlock source={source} />
          : lang === "base" ? <BaseEmbed notebook={notebook} files={files} folder={folder} yaml={source} />
          : lang === "baseEmbed" ? <BaseEmbed notebook={notebook} files={files} folder={folder} target={source} />
          : <DataviewBlock source={source} />}</QueryClientProvider>);
        return () => queueMicrotask(() => root.unmount());
      },
      openPage: follow,
      openHref: (href, split) => {
        if (/^https?:/i.test(href) || /^mailto:/i.test(href)) { openUrl(href).catch(() => undefined); return; }
        const path = loose ? null : linkedFile(href, folder, files);
        if (!path) { toast(`Hivemind does not open ${href} from here.`, "warn"); return; }
        if (isMarkdown(path)) { openPage({ notebook: ref.notebook, path }, { split }); return; }
        revealFile(ref.notebook, path, true).catch((e) => toast(classify(e).message, "error"));
      },
      attach: loose ? undefined : async (bytes, name) => {
        checked();
        return linkAttachment(await attachBytes(ref.notebook, ref.path, name, bytes));
      },
      attachDropped: loose ? undefined : async (token, index) => {
        checked();
        return linkAttachment(await attachDropped(token, index, ref.notebook, ref.path));
      },
      attachPath: loose ? undefined : async (bytes, name) => {
        checked();
        return attachBytes(ref.notebook, ref.path, name, bytes);
      },
      attachNear: loose ? undefined : async (near, bytes, name) => {
        checked();
        return attachBytes(ref.notebook, near, name, bytes);
      },
      attachDroppedPath: loose ? undefined : async (token, index) => {
        checked();
        return attachDropped(token, index, ref.notebook, ref.path);
      },
      folder,
      // The page's own notebook, for the embeds of a rich page (NS-3D).
      notebook: loose ? undefined : {
        id: ref.notebook,
        files,
        url: (path) => (base && isNotebookPath(path) ? pictureUrl(path.split("/").map(encodeURIComponent).join("/"), base, "") : null),
        read: (path) => readFile(ref.notebook, path),
        create: (path, text) => { checked(); return createFile(ref.notebook, path, text); },
        save: (path, text, pre, format) => { checked(); return saveFile(ref.notebook, path, text, pre, format); },
        trash: (path) => { checked(); return deleteFile(ref.notebook, path); },
      },
      fail: (message) => toast(message, "error"),
    };
  }, [ref, files, base, loose, follow, takesLink, linkStyle]);
}
