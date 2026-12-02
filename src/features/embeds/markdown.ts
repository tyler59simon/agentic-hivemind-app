// Drawing the embeds of a Markdown page (MD-1 stage C): what `![[x.pdf#page=3]]`, `![[x.excalidraw]]`, a `[!gallery]`
// callout and the `note`, `code` and `diagram` fences name is looked up in the page's notebook, then drawn with the
// shared views (`views.ts`). Live, Reading and the exports all come through `drawMarkdownEmbed`.
import { findFile } from "../notes/pictures";
import { isOwnPreview } from "./drawing";
import type { FenceSpec } from "./syntax";
import type { PdfRect } from "./pdf";
import {
  drawCodeRange, drawDiagram, drawDrawing, drawGallery, drawNoteCard, drawPdfPage, EMBED_LABELS, el,
  type EmbedEnv, type EmbedKind, type ReadFiles,
} from "./views";

/** What a Markdown page asks to have drawn. */
export type MdSpec =
  | { kind: "pdf"; file: string; page: number; rect?: PdfRect; problem?: string }
  | { kind: "drawing"; file: string }
  | { kind: "gallery"; pictures: { src: string; wiki: boolean }[]; title: string }
  | FenceSpec;

/** Where the page's names are looked up. */
export interface Resolver {
  /** The notebook's files, or none for a page that is not in a folder notebook. */
  notebook?: ReadFiles;
  /** The page's folder, from the notebook's root. */
  folder: string;
  /** The URL a picture source loads from; Live and Reading each have their own. */
  pictureUrl?(src: string, wiki: boolean): string | null;
}

/** Drawings made in this session: the notebook's file list does not show them until its tree is read again, so a drawing
 *  just made would not be found by name. Keyed by the scene's path from the notebook's root, in lower case. */
const made = new Map<string, { scene: string; preview: string }>();
const madeKey = (notebook: string | undefined, path: string) => `${notebook ?? ""}\n${path.toLowerCase()}`;
export const rememberDrawing = (notebook: string | undefined, scene: string, preview: string) => { made.set(madeKey(notebook, scene), { scene, preview }); };

const low = (s: string) => s.toLowerCase();

/** The file `name` (a file name, or a path from the notebook's root or the page's folder) names, or null. */
export function resolveFile(name: string, res: Pick<Resolver, "notebook" | "folder">): string | null {
  const files = res.notebook?.files ?? [];
  const found = findFile(name, files, res.folder);
  if (found) return found;
  const want = low(name.replace(/\\/g, "/").replace(/^\/+/, ""));
  const prefix = madeKey(res.notebook?.id, "");
  for (const [key, drawing] of made) {
    const path = key.slice(prefix.length);
    if (key.startsWith(prefix) && (path === want || path.endsWith(`/${want}`))) return drawing.scene;
  }
  return null;
}

/** The PNG that stands for the drawing `scene`: the one made this session, else the picture beside it that has its name. */
export function previewOf(notebook: string | undefined, scene: string, files: readonly string[]): string | null {
  const own = made.get(madeKey(notebook, scene));
  if (own) return own.preview;
  const found = files.filter((f) => isOwnPreview(scene, f));
  const exact = scene.replace(/\.excalidraw$/i, ".png");
  return found.find((f) => f === exact) ?? found.sort()[0] ?? null;
}

/** A box that says why an embed cannot be drawn. */
function failed(box: HTMLElement, label: string, message: string) {
  box.classList.add("hm-embed-missing");
  box.append(el("div", "hm-embed-kind", label), el("div", "rich-missing", message));
}

const FENCE_LABEL: Record<string, string> = { note: EMBED_LABELS.noteCard, code: EMBED_LABELS.codeRange, diagram: EMBED_LABELS.diagram };

/** Draw `spec` into `box`; returns what stops it. */
export function drawMarkdownEmbed(box: HTMLElement, spec: MdSpec, res: Resolver, env: Omit<EmbedEnv, "notebook" | "pictureUrl"> = { editable: false }): (() => void) | void {
  const full: EmbedEnv = { ...env, notebook: res.notebook };
  const kindOf = (k: EmbedKind) => EMBED_LABELS[k];
  switch (spec.kind) {
    case "error":
      return failed(box, FENCE_LABEL[spec.fence], spec.message);
    case "note":
      return drawNoteCard(box, { ref: spec.ref, title: spec.title }, full);
    case "diagram":
      return drawDiagram(box, { system: spec.system, path: spec.view, title: spec.title }, full);
    case "code": {
      const file = resolveFile(spec.file, res) ?? spec.file;
      return drawCodeRange(box, { file, from: spec.from, to: spec.to, sha256: spec.sha256, text: "", title: spec.title }, full);
    }
    case "pdf": {
      if (spec.problem) return failed(box, kindOf("pdfPage"), spec.problem);
      const file = resolveFile(spec.file, res);
      if (!file) return failed(box, kindOf("pdfPage"), `No file is named ${spec.file}.`);
      return drawPdfPage(box, { file, page: spec.page, title: "", rect: spec.rect }, full);
    }
    case "drawing": {
      const scene = resolveFile(spec.file, res);
      if (!scene) return failed(box, kindOf("excalidraw"), `No file is named ${spec.file}.`);
      const preview = previewOf(res.notebook?.id, scene, res.notebook?.files ?? []) ?? scene.replace(/\.excalidraw$/i, ".png");
      return drawDrawing(box, { scene, preview, title: "" }, full);
    }
    case "gallery": {
      const wiki = new Map(spec.pictures.map((p) => [p.src, p.wiki]));
      return drawGallery(box, { images: spec.pictures.map((p) => p.src), columns: 3, title: spec.title }, {
        ...full, pictureUrl: (src) => res.pictureUrl?.(src, wiki.get(src) ?? false) ?? null,
      });
    }
  }
}

/** The `ReadFiles` of a page that has only the pieces Reading has: the picture grant's prefix, the notebook's files and
 *  how to read one. */
export function readFilesOf(base: string | undefined, files: string[], read: ReadFiles["read"], id?: string): ReadFiles {
  return {
    id,
    files,
    url: (path) => (base ? base + path.split("/").map(encodeURIComponent).join("/") : null),
    read,
  };
}

/** The picture sources of a gallery callout's lines (`![[a.png]]` and `![alt](a.png)`), each with whether it is a wiki
 *  embed. A line that is not a picture is left out. */
export function galleryPictures(lines: readonly string[], parse: (source: string) => { kind: string; src?: string; wiki?: boolean } | null) {
  const out: { src: string; wiki: boolean }[] = [];
  for (const line of lines) {
    const e = parse(line.trim());
    if (e?.kind === "picture" && e.src) out.push({ src: e.src, wiki: !!e.wiki });
  }
  return out;
}
