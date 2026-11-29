// The link style of an Obsidian vault (NS-9A): wiki or Markdown links, written with the shortest, a relative or an absolute
// path, as the vault's `.obsidian/app.json` says. A notebook that is not a vault has no style (null) and keeps the links
// Hivemind has always written.
import { attachmentLink, isPicture, relativePath } from "../editor/rich/parse";
import { fileName, folderOf, type VaultInfo } from "../../lib/notebooks";

export interface LinkStyle { markdown: boolean; format: VaultInfo["newLinkFormat"] }

const PAGE = /\.(md|markdown)$/i;
const low = (s: string) => s.toLowerCase();
/** What a wiki link calls a file: its name, without the extension of a Markdown page. */
const nameOf = (path: string) => low(fileName(path).replace(PAGE, ""));

/** The style of a vault, or null for a notebook that is not one. */
export function linkStyleOf(info: Pick<VaultInfo, "vault" | "useMarkdownLinks" | "newLinkFormat"> | null | undefined): LinkStyle | null {
  if (!info?.vault) return null;
  const { newLinkFormat: format } = info;
  return { markdown: info.useMarkdownLinks === true, format: format === "relative" || format === "absolute" ? format : "shortest" };
}

/** The link to the file at `path` (from the notebook's root), written in the page at `from`. `files` lists the notebook's files:
 *  the shortest path is the bare name unless another file has it. Without a style the link is the Markdown one relative to the
 *  page's folder, as attachments have always been linked. */
export function linkTo(style: LinkStyle | null, path: string, from: string, files: string[]): string {
  if (!style) return attachmentLink(relativePath(folderOf(from), path), fileName(path));
  const shown = style.format === "absolute" ? path
    : style.format === "relative" ? relativePath(folderOf(from), path)
    : files.some((f) => low(f) !== low(path) && nameOf(f) === nameOf(path)) ? path : fileName(path);
  // `[ ] | # ^` end or split a wiki link, so a name holding one is written as the Markdown link, which escapes them.
  if (style.markdown || /[[\]|#^]/.test(shown)) return attachmentLink(shown, fileName(path).replace(PAGE, ""));
  return `${isPicture(path) ? "!" : ""}[[${shown.replace(PAGE, "")}]]`;
}
