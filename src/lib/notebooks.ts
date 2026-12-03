// Folder notebooks: the Tauri commands of src-tauri/src/studio.rs. The webview names a notebook by id and a page by a
// relative, forward-slash path; Rust resolves both, so nothing here ever holds an absolute path it could misuse.
import { invoke } from "@tauri-apps/api/core";
import type { Visibility } from "./lm";

/** `domain`, `visibility` and `private` copy what Living Memory holds for the folder (NS-2C); absent until it was registered there. */
export interface Notebook { id: string; path: string; title: string; added: string; domain?: string; visibility?: Visibility; private?: boolean }
export type EntryKind = "dir" | "page" | "text" | "other";
export interface Entry { path: string; kind: EntryKind; size: number; mtimeMs: number }
export interface Tree { entries: Entry[]; truncated: boolean }

export type Eol = "lf" | "crlf" | "cr" | "mixed" | "none";
/** `encoding` is an encoding_rs name ("UTF-8", "UTF-16LE", "windows-1252", ...); `confidence` says how it was found. */
export interface FileFormat { encoding: string; bom: boolean; eol: Eol; confidence?: "bom" | "valid" | "guess" }
export interface Stamp { sha256: string; size: number; mtimeMs: number }
export interface Loaded extends Stamp { text: string; format: FileFormat; readOnly: string | null; binary: boolean; convertible?: boolean; chooseEol?: boolean }
export type SaveOutcome = ({ status: "saved" } & Stamp) | { status: "stale"; sha256: string } | { status: "gone" };

/** Settings kept in the notebook's `.hivemind/notebook.json` (README 5.4). Unknown keys are kept by Rust. */
export interface NotebookMeta {
  version?: number;
  order?: Record<string, string[]>;
  icons?: Record<string, string>;
  pinned?: string[];
  // null in a patch removes the key.
  attachments?: string | null;
  templates?: string | null;
  inbox?: string | null;
  /** Daily notes and templates (NS-7A): `{ folder, format, template, templates, inbox }`, see features/notes/daily.ts. */
  daily?: Record<string, unknown> | null;
  /** Weekly and monthly notes (OBS-2 Stage E): `{ weekStart, weekly: {...}, monthly: {...} }`, see features/notes/periodic.ts. */
  periodic?: Record<string, unknown> | null;
  /** Template settings (OBS-2 Stage F): `{ dateFormat, timeFormat, folders: [{ folder, template }] }`, see features/notes/templates.ts. */
  templating?: Record<string, unknown> | null;
  /** Property types (OBS-2 Stage G): `{ name: type }`, see features/notes/propertyTypes.ts. A vault's `.obsidian/types.json` is read under it. */
  propertyTypes?: Record<string, string> | null;
  [key: string]: unknown;
}

/** The `files-changed` event. */
export interface FilesChanged { notebook: string; paths: string[] }

export const listNotebooks = () => invoke<Notebook[]>("notebooks_list");
/** Opens the native folder dialog; null when the user cancelled. */
export const addNotebook = () => invoke<Notebook | null>("notebook_add");
export const removeNotebook = (id: string) => invoke<void>("notebook_remove", { id });
export const renameNotebook = (id: string, title: string) => invoke<Notebook>("notebook_rename", { id, title });
export const notebookTree = (id: string) => invoke<Tree>("notebook_tree", { id });
export const notebookMeta = (id: string) => invoke<NotebookMeta>("notebook_meta_get", { id });
export const setNotebookMeta = (id: string, patch: NotebookMeta) => invoke<NotebookMeta>("notebook_meta_set", { id, patch });
/** A notebook's own agent reach from its sidecar, for Living Memory's registry (DOCF-1): `visibility` and `private` as the
 *  sidecar holds them, and `unreadable` when it is there but not a JSON object (Living Memory counted that as hidden). */
export interface SidecarReach { visibility: unknown; private: unknown; unreadable: boolean }
export const sidecarReach = (id: string) => invoke<SidecarReach | null>("notebook_sidecar_reach", { id });

/** One of the Obsidian settings files at a notebook's root, read-only (NS-7A, NS-9A): `daily-notes.json`, `templates.json` or
 *  `app.json`. Null when the notebook has none; Rust refuses any other name. */
export const obsidianSetting = (notebook: string, name: "daily-notes.json" | "templates.json" | "app.json" | "periodic-notes.json" | "calendar.json" | "templater.json" | "types.json") => invoke<unknown | null>("obsidian_setting", { notebook, name });

/** What a notebook takes from an Obsidian vault (NS-9A), read now by Rust. `vault` is false unless `.obsidian` is a real folder
 *  at the root; the rest hold Obsidian's own values and defaults. `attachmentFolderPath` is `/`, `./`, `./sub` or a folder. */
export interface VaultInfo {
  vault: boolean;
  attachmentFolderPath: string;
  newLinkFormat: "shortest" | "relative" | "absolute";
  useMarkdownLinks: boolean;
  alwaysUpdateLinks: boolean;
  /** Whether `daily-notes.json` and `templates.json` were found. */
  dailyNotes: boolean;
  templates: boolean;
}
export const notebookVaultInfo = (notebook: string) => invoke<VaultInfo>("notebook_vault_info", { notebook });

export const readFile = (notebook: string, path: string) => invoke<Loaded>("file_read", { notebook, path });
/** Read the file again, decoded as `encoding` (an encoding_rs name from the editable list) instead of the detected one. */
export const reopenFile = (notebook: string, path: string, encoding: string) => invoke<Loaded>("file_reopen", { notebook, path, encoding });
/** `convert`: the user chose Convert to UTF-8, so text that does not decode may be replaced. `source` says what asks for
 *  the save, for the page's history (`links`, `tags`, `restore`, `replace`, `ai`, `agent`); it is the user's own save when left out. */
export const saveFile = (notebook: string, path: string, text: string, pre: Stamp, format: FileFormat, convert = false, source?: string) =>
  invoke<SaveOutcome>("file_save", { notebook, path, text, pre, format, convert, ...(source ? { source } : {}) });
export const createFile = (notebook: string, path: string, text: string) => invoke<Stamp>("file_create", { notebook, path, text });
export const makeFolder = (notebook: string, path: string) => invoke<void>("file_mkdir", { notebook, path });
export const renameFile = (notebook: string, from: string, to: string) => invoke<void>("file_rename", { notebook, from, to });
/** Moves to the notebook's trash; returns where it went. */
export const deleteFile = (notebook: string, path: string, pre?: Stamp) => invoke<string>("file_delete", { notebook, path, pre: pre ?? null });
/** Shows the file in Explorer (Finder on macOS), or with `open` opens it in the program Windows associates with it. */
export const revealFile = (notebook: string, path: string | null, open = false) => invoke<void>("file_reveal", { notebook, path, open });

export const notebooksQuery = () => ({ queryKey: ["notebooks"], queryFn: listNotebooks });
export const treeQuery = (id: string) => ({ queryKey: ["notebook-tree", id], queryFn: () => notebookTree(id) });
export const metaQuery = (id: string) => ({ queryKey: ["notebook-meta", id], queryFn: () => notebookMeta(id) });
/** A notebook's vault settings, read once and kept like its sidecar. */
export const vaultQuery = (id: string) => ({ queryKey: ["vault-info", id], queryFn: () => notebookVaultInfo(id) });

/** Markdown pages get Reading, Live and Source modes; other text files only Source. */
export const isMarkdown = (path: string) => /\.(md|markdown)$/i.test(path);
export const fileName = (path: string) => path.split("/").pop() ?? path;
export const folderOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
/** `path` read from `folder`, with its `.` and `..` parts resolved; null when it climbs above the notebook's root. */
export function fromFolder(path: string, folder: string): string | null {
  const parts = folder ? folder.split("/") : [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") { if (!parts.pop()) return null; } else parts.push(part);
  }
  return parts.join("/");
}
/** A canvas board (NS-7C): a JSON Canvas file, drawn as a board with its own editor and shown as source on request. */
export const isCanvas = (path: string) => /\.canvas$/i.test(path);
/** A Base (DOCOS-1H E): an Obsidian Bases YAML file, drawn as a table or cards over the notebook's pages. */
export const isBase = (path: string) => /\.base$/i.test(path);
/** An SVG image/XML file: rendered safely in Preview/Split and editable as XML source. */
export const isSvg = (path: string) => /\.svg$/i.test(path);
/** A standalone Mermaid diagram file: live Split/Preview editor backed by `mermaid`. */
export const isMermaid = (path: string) => /\.(mmd|mermaid)$/i.test(path);
/** A Draw.io diagram file: native offline multi-page XML canvas editor. */
export const isDrawio = (path: string) => /\.(drawio|dio)$/i.test(path);
/** A Word OpenXML document: shown read-only as a layout preview. */
export const isDocx = (path: string) => /\.docx$/i.test(path);
/** A PDF document: multi-page viewer and offline annotation/page/form editor. */
export const isPdf = (path: string) => /\.pdf$/i.test(path);
/** A page's title: its file name without the Markdown extension. */
export const pageTitle = (path: string) => fileName(path).replace(/\.(md|markdown)$/i, "");

/** A path from the root of the page's own notebook (NS-3D), checked as the file commands check one: forward slashes, no
 *  empty part, `.` or `..`, no hidden part (so `.git` and `.hivemind` stay out of reach), no character Windows refuses. A
 *  file outside the notebook is copied in first, so an embed never names one. */
export function isNotebookPath(v: unknown): v is string {
  if (typeof v !== "string" || v.length === 0 || v.length > 1024) return false;
  return v.split("/").every((part) =>
    part.length > 0 && part.length <= 240 && !part.startsWith(".") && !/[\\:*?"<>|\u0000-\u001f]/.test(part) && !/[. ]$/.test(part));
}
