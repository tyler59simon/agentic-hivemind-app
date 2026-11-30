// The OneNote import itself (DOCOS-1F): plan the pages of the picked sections, then write them as Markdown pages into a
// folder notebook, one folder per section, pictures as attachments. Files are only ever created, never replaced, and
// each one's stamp is kept so Undo import can trash exactly what the import made, and only while it is unchanged.
import { attachBytes, createDoc, createSection } from "../../documents/io";
import { pictureExt } from "../editor/rich/attach";
import { htmlToMarkdown } from "../editor/rich/pasteHtml";
import { linkStyleOf, linkTo } from "../links/linkStyle";
import { importAttach, importDocx, type Picked } from "../../lib/importer";
import { deleteFile, notebookTree, notebookVaultInfo, type Stamp } from "../../lib/notebooks";
import { docxToHtml } from "./docx";
import { cleanName, htmlPages, mhtPages, PART_SRC, PICTURE_SRC, type PageHtml } from "./onenote";

/** The most pages one import writes (phase-9b). */
export const MAX_PAGES = 20_000;

export interface PlannedSection { name: string; pages: PageHtml[] }
/** `mimes`: the MIME type of each held `.mht` part, by index. */
export interface ImportPlan { session: string; sections: PlannedSection[]; warnings: string[]; mimes: Record<number, string> }

const join = (folder: string, name: string) => (folder ? `${folder}/${name}` : name);

/** The pages of each picked section. A `.docx` is converted here, so the preview can list its pages. */
export async function planImport(picked: Picked): Promise<ImportPlan> {
  const warnings: string[] = [];
  const sections: PlannedSection[] = [];
  const mimes: Record<number, string> = {};
  let total = 0;
  for (const s of picked.sections) {
    warnings.push(...s.warnings.map((w) => `${s.name}: ${w}`));
    for (const p of s.parts) mimes[p.index] = p.mime;
    let pages: PageHtml[];
    if (s.docx != null) {
      const { html, warnings: said } = await docxToHtml(await importDocx(picked.session, s.docx));
      warnings.push(...said.map((w) => `${s.name}: ${w}`));
      pages = htmlPages(s.name, html, warnings);
    } else {
      pages = mhtPages(s, warnings);
    }
    if (!pages.length) warnings.push(`${s.name}: the section has no pages with text or pictures`);
    total += pages.length;
    if (total > MAX_PAGES) throw new Error(`These sections hold more than ${MAX_PAGES.toLocaleString()} pages; import fewer at a time`);
    sections.push({ name: cleanName(s.name) || "Section", pages });
  }
  return { session: picked.session, sections, warnings, mimes };
}

/** A file the import made, with what it held when made. */
export interface Created { path: string; stamp: Stamp }
export interface ImportReport {
  notebook: string;
  /** Pages and attachments, in the order they were made. */
  created: Created[];
  pages: string[];
  folders: string[];
  warnings: string[];
  /** Why the import stopped early, when it did. */
  stopped?: string;
}

function hex(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A picture data URL's kind and bytes, or null for one Hivemind does not attach. */
function dataPicture(src: string): { ext: string; bytes: Uint8Array } | null {
  const comma = src.indexOf(",");
  if (comma < 0) return null;
  const [mime, encoding] = src.slice(5, comma).split(";");
  const ext = pictureExt(mime);
  if (!ext || encoding !== "base64") return null;
  try {
    return { ext, bytes: Uint8Array.from(atob(src.slice(comma + 1)), (c) => c.charCodeAt(0)) };
  } catch {
    return null;
  }
}

/** A folder named `name` (or `name 2`, ...) that did not exist, made in `parent`. */
async function newFolder(notebook: string, parent: string, name: string): Promise<string> {
  for (let n = 1; n < 100; n++) {
    const path = join(parent, n === 1 ? name : `${name} ${n}`);
    try {
      await createSection(notebook, path);
      return path;
    } catch (e) {
      if (!/exists/i.test(String(e))) throw e;
    }
  }
  throw new Error(`Too many folders named ${name} in this folder`);
}

/** A page named `title` (or `title 2`, ...) that did not exist. `text` gets the page's path, for relative links. Every
 *  page of an import may share one title, so the numbers run as far as the page cap (Codex review of DOCOS-1F, P2). */
async function newPage(notebook: string, folder: string, title: string, text: (path: string) => string): Promise<Created> {
  for (let n = 1; n <= MAX_PAGES + 100; n++) {
    const path = join(folder, `${n === 1 ? title : `${title} ${n}`}.md`);
    try {
      return { path, stamp: await createDoc(notebook, path, text(path)) };
    } catch (e) {
      if (!/exists/i.test(String(e))) throw e;
    }
  }
  throw new Error(`Too many pages named ${title} in ${folder || "this notebook"}`);
}

/** Write the planned pages into `folder` of `notebook`. `progress` is told after each page. A failure stops the import;
 *  what was made so far is in the report it throws with (`ImportStopped`), so it can still be undone. */
export async function runImport(plan: ImportPlan, notebook: string, folder: string, progress: (done: number, total: number) => void): Promise<ImportReport> {
  const report: ImportReport = { notebook, created: [], pages: [], folders: [], warnings: [...plan.warnings] };
  const total = plan.sections.reduce((n, s) => n + s.pages.length, 0);
  try {
    const [vault, tree] = await Promise.all([notebookVaultInfo(notebook).catch(() => null), notebookTree(notebook)]);
    const style = linkStyleOf(vault);
    const files = tree.entries.filter((e) => e.kind !== "dir").map((e) => e.path);
    let done = 0;
    for (const section of plan.sections) {
      if (!section.pages.length) continue;
      const into = await newFolder(notebook, folder, section.name);
      report.folders.push(into);
      for (const page of section.pages) {
        const { markdown, images } = await htmlToMarkdown(page.html, { pictures: PICTURE_SRC });
        // The attachments folder depends only on the page's folder, so the name the page ends up with does not matter here.
        const planned = join(into, `${page.title}.md`);
        const links = new Map<string, string>();
        for (const [n, image] of images.entries()) {
          try {
            const part = PART_SRC.exec(image.src);
            let made: Created;
            if (part) {
              const ext = pictureExt(plan.mimes[Number(part[1])] ?? "");
              if (!ext) throw new Error("it is a kind of picture Hivemind does not attach");
              made = await importAttach(plan.session, Number(part[1]), notebook, planned, `${page.title} ${n + 1}.${ext}`);
            } else {
              const pic = dataPicture(image.src);
              if (!pic) throw new Error("it is a kind of picture Hivemind does not attach");
              const path = await attachBytes(notebook, planned, `${page.title} ${n + 1}.${pic.ext}`, pic.bytes);
              made = { path, stamp: { sha256: hex(await crypto.subtle.digest("SHA-256", pic.bytes as Uint8Array<ArrayBuffer>)), size: pic.bytes.length, mtimeMs: 0 } };
            }
            report.created.push(made);
            files.push(made.path);
            links.set(image.token, made.path);
          } catch (e) {
            report.warnings.push(`${page.title}: picture ${n + 1} was left out (${e instanceof Error ? e.message : String(e)})`);
          }
        }
        const text = (path: string) => `${fillPictures(markdown, images.map((i) => i.token), (token) => {
          const target = links.get(token);
          return target ? linkTo(style, target, path, files) : null;
        })}\n`;
        const made = await newPage(notebook, into, page.title, text);
        report.created.push(made);
        report.pages.push(made.path);
        files.push(made.path);
        progress(++done, total);
      }
    }
  } catch (e) {
    report.stopped = e instanceof Error ? e.message : String(e);
    throw new ImportStopped(report.stopped, report);
  }
  return report;
}

/** The page's Markdown with each of this page's picture tokens replaced by its link. A picture left out takes its
 *  paragraph with it when it was alone there; the rest of the page stays as it was (Codex review of DOCOS-1F, P3). */
export function fillPictures(markdown: string, tokens: string[], link: (token: string) => string | null): string {
  let out = markdown;
  for (const token of tokens) {
    const target = link(token);
    if (target != null) { out = out.split(token).join(target); continue; }
    out = out.replace(new RegExp(`(^|\\n\\n)${token}(?:\\n\\n|$)`, "g"), (_m, before: string) => before).split(token).join("");
  }
  return out.trim();
}

export class ImportStopped extends Error {
  constructor(message: string, readonly report: ImportReport) { super(message); }
}

export interface UndoResult { removed: string[]; kept: { path: string; why: string }[] }

/** Trash what the import made, newest first, each only if it still holds what the import wrote. Folders stay. */
export async function undoImport(report: Pick<ImportReport, "notebook" | "created">): Promise<UndoResult> {
  const result: UndoResult = { removed: [], kept: [] };
  for (const { path, stamp } of [...report.created].reverse()) {
    try {
      await deleteFile(report.notebook, path, stamp);
      result.removed.push(path);
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      result.kept.push({ path, why: /changed on disk/i.test(text) ? "it was changed after the import" : text });
    }
  }
  return result;
}

/** The report as a Markdown page. */
export function reportText(report: ImportReport, undone?: UndoResult): string {
  const lines = ["# OneNote import", "", `${report.pages.length} pages imported into ${report.folders.map((f) => `\`${f}\``).join(", ") || "no folder"}.`, ""];
  if (report.stopped) lines.push(`The import stopped before the last page: ${report.stopped}`, "");
  if (report.warnings.length) lines.push("## Left out or changed", "", ...report.warnings.map((w) => `- ${w}`), "");
  lines.push("## Pages", "", ...report.pages.map((p) => `- \`${p}\``), "");
  if (undone) {
    lines.push("## Undone", "", `${undone.removed.length} files moved to the trash.`, ...undone.kept.map((k) => `- Kept \`${k.path}\`: ${k.why}`), "");
  }
  return lines.join("\n");
}
