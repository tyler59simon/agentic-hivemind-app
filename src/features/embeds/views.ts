// How the embeds are drawn (NS-3D, MD-1 stage C): DOM, never React and never an iframe. Each embed draws as
// `(box, attrs, env) => cleanup`, so the same drawing serves a `.hmdoc` node view, a Live widget and Reading. A view reads
// what it shows (a note, a diagram, a file, a PDF page) and never writes the page by itself: it calls `env.update` or
// `env.edit` and the page decides. A source that is missing draws a placeholder with the stored title, not an error page.
import { EditorState, Compartment } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { syntaxHighlighting } from "@codemirror/language";
import { systemDiagram } from "../../lib/architecture";
import { read as readNote } from "../../lib/lm";
import type { Loaded } from "../../lib/notebooks";
import { documentIsDark, onDocumentLook } from "../../lib/paper";
import { useWorkspace } from "../../workspace/store";
import { code, darkTheme, lightTheme } from "../review/CodeDiff";
import { loadLanguage } from "../review/language";
import { rangeLabel, rangeState, type Captured, type RangeState } from "./codeRange";
import { highlightCode } from "../editor/highlight";
import { drawPage, type PdfRect } from "./pdf";

export type EmbedKind = "noteCard" | "diagram" | "codeRange" | "pdfPage" | "gallery" | "excalidraw";
/** What each kind is called in menus and placeholders. */
export const EMBED_LABELS: Record<EmbedKind, string> = {
  noteCard: "Memory note", diagram: "Architecture diagram", codeRange: "Code range", pdfPage: "PDF page", gallery: "Gallery", excalidraw: "Drawing",
};

/** The files of the page's notebook an embed reads. */
export interface ReadFiles {
  /** The notebook's id: drawings made in this session are remembered per notebook. */
  id?: string;
  files: string[];
  /** The `hmfile` URL of a file under the page's grant, or null before the grant is known. */
  url(path: string): string | null;
  read(path: string): Promise<Loaded>;
}

/** What the page offers an embed that is drawing. */
export interface EmbedEnv {
  notebook?: ReadFiles;
  /** Whether the page can be changed: without it the embed shows no control that writes. */
  editable: boolean;
  /** The URL a gallery picture loads from, when the page resolves names itself (Markdown); else `notebook.url`. */
  pictureUrl?(src: string): string | null;
  /** A drawing asks to be edited. */
  edit?(): void;
  /** A click on a drawing's picture edits it (Live); without it only the button does. */
  editOnClick?: boolean;
  /** A code range asks to store the lines the file has now. */
  update?(current: Captured): void;
  /** A copy drawn to print or export: everything draws at once, and nothing that is only a control is added. */
  eager?: boolean;
}

export type Draw<A> = (box: HTMLElement, attrs: A, env: EmbedEnv) => (() => void) | void;

/** An embed that has not finished drawing carries this attribute, so an export waits for it. */
export const DRAWING_ATTR = "data-embed-state";
function pending(box: HTMLElement): () => void {
  box.setAttribute(DRAWING_ATTR, "drawing");
  return () => box.removeAttribute(DRAWING_ATTR);
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

const baseName = (path: string) => path.split("/").pop() ?? path;
const extOf = (path: string) => /\.([A-Za-z0-9]+)$/.exec(path)?.[1].toLowerCase() ?? "";

/** A box that says what could not be drawn, naming it. */
export function placeholder(box: HTMLElement, kind: EmbedKind, text: string, extra?: string) {
  box.classList.add("hm-embed-missing");
  box.append(el("div", "hm-embed-kind", EMBED_LABELS[kind]), el("div", "rich-missing", text));
  if (extra) box.append(el("div", "muted small", extra));
}

const caption = (box: HTMLElement, title: string) => { if (title) box.append(el("div", "hm-embed-caption muted", title)); };

/** The first lines of a note's body for its card: no headings and no fenced code, at most four lines of at most 220
 *  characters. */
export function cardLines(body: string): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("```")) { fenced = !fenced; continue; }
    if (fenced || !line || line.startsWith("#")) continue;
    out.push(line.length > 220 ? `${line.slice(0, 219)}…` : line);
    if (out.length === 4) break;
  }
  return out;
}

// ---- Memory note card ----

export const drawNoteCard: Draw<{ ref: string; title: string }> = (box, { ref, title }) => {
  box.classList.add("hm-notecard");
  const head = el("div", "hm-card-head");
  const name = el("button", "link hm-card-title", title || ref);
  name.type = "button";
  const kind = el("span", "hm-card-kind muted");
  head.append(name, kind);
  const body = el("div", "hm-card-body muted", "Loading…");
  box.append(head, body);
  name.title = "Open this note (Ctrl+click: in a split)";
  name.addEventListener("click", (e) => { e.preventDefault(); useWorkspace.getState().openNote(ref, { title: title || undefined, split: e.ctrlKey || e.metaKey }); });
  let gone = false;
  // A ref that starts with `-` would be an option to the command that reads the note: such a page is never asked about it.
  if (ref.trim().startsWith("-")) {
    box.classList.add("hm-embed-missing");
    body.textContent = "This note reference is not valid.";
    name.disabled = true;
    return;
  }
  const done = pending(box);
  readNote(ref).then((note) => {
    if (gone) return;
    name.textContent = note.title;
    kind.textContent = `${note.type} · ${note.status}`;
    body.textContent = "";
    for (const line of cardLines(note.body)) body.append(el("p", "", line));
    if (!body.childElementCount) body.textContent = "This note has no text yet.";
    done();
  }, () => {
    if (gone) return;
    box.classList.add("hm-embed-missing");
    body.textContent = "This note is not available: Living Memory is not connected, or the note was removed.";
    done();
  });
  return () => { gone = true; };
};

// ---- Architecture diagram ----

export const drawDiagram: Draw<{ system: string; path: string; title: string }> = (box, { system, path, title }) => {
  box.classList.add("hm-diagram");
  const holder = el("div", "hm-diagram-image muted", "Loading the diagram…");
  box.append(holder);
  caption(box, title);
  let gone = false;
  const done = pending(box);
  systemDiagram(system, path).then((url) => {
    if (gone) return;
    const img = el("img");
    img.alt = title || `Architecture diagram ${path}`;
    img.draggable = false;
    img.src = url;
    holder.className = "hm-diagram-image";
    holder.replaceChildren(img);
    done();
  }, (e) => {
    if (gone) return;
    holder.remove();
    // A diagram the system's manifest no longer lists (W3) is named, not hidden.
    placeholder(box, "diagram", `Diagram not found: ${path} (system ${system})`, e instanceof Error ? e.message : String(e));
    done();
  });
  return () => { gone = true; };
};

// ---- Code range ----

export interface CodeRangeAttrs { file: string; from: number; to: number; sha256: string; text: string; title: string }

export const drawCodeRange: Draw<CodeRangeAttrs> = (box, a, env) => {
  box.classList.add("hm-code-range");
  const head = el("div", "hm-embed-head");
  const label = rangeLabel(a.file, a.from, a.to);
  head.append(el("code", "hm-range-label", label));
  // A title that is the label (what an untitled range may be given) is not said twice.
  if (a.title && a.title !== label) head.append(el("span", "muted", a.title));
  const badge = el("span", "hm-range-badge");
  badge.hidden = true;
  const update = el("button", "link", "Update");
  update.type = "button";
  update.hidden = true;
  head.append(el("span", "fill"), badge, update);
  const note = el("div", "muted small");
  note.hidden = true;
  const host = el("div", "hm-range-code");
  box.append(head, note, host);

  const theme = new Compartment();
  // Light or dark follows the document (a white pane is light under any theme); the box is not in the page yet while it
  // is built, so the theme is set again once it is.
  const themeNow = () => (documentIsDark(box) ? darkTheme : lightTheme);
  const language = new Compartment();
  let view: EditorView | null = null;
  let gone = false;
  // The range is drawn when the file has been read and the language (if any) has coloured it; each wait holds the marker.
  const done = pending(box);
  let holds = 1;
  const release = () => { if (--holds === 0) done(); };
  const hold = () => { holds++; return release; };
  /** A copy for export or print: every line as plain, coloured text. A CodeMirror view draws only the lines on screen. */
  const showStatic = (text: string) => {
    const pre = el("pre", "hm-range-static");
    const codeEl = el("code", "", text);
    pre.append(codeEl);
    host.replaceChildren(pre);
    const free = hold();
    highlightCode(extOf(a.file), text).then((parts) => {
      if (gone || !parts) return;
      codeEl.replaceChildren(...parts.map((p) => {
        if (!p.style) return document.createTextNode(p.text);
        const span = el("span", "", p.text);
        span.style.color = p.style.color;
        if (p.style.fontWeight) span.style.fontWeight = p.style.fontWeight;
        return span;
      }));
    }).catch(() => undefined).finally(free);
  };
  const show = (text: string) => {
    if (env.eager) { showStatic(text); return; }
    view?.destroy();
    view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: text,
        extensions: [
          lineNumbers({ formatNumber: (n) => String(n + a.from - 1) }), EditorState.readOnly.of(true), EditorView.editable.of(false),
          language.of([]), syntaxHighlighting(code), theme.of(themeNow()),
        ],
      }),
    });
    const free = hold();
    loadLanguage(a.file).then((support) => { if (!gone && support) view?.dispatch({ effects: language.reconfigure(support) }); }).catch(() => undefined).finally(free);
  };
  show(a.text);
  const restyle = () => view?.dispatch({ effects: theme.reconfigure(themeNow()) });
  queueMicrotask(() => { if (!gone) restyle(); });
  const stop = onDocumentLook(restyle);

  const apply = (state: RangeState) => {
    if (gone) return;
    try { applyState(state); } finally { release(); }
  };
  const applyState = (state: RangeState) => {
    const stored = a.text ? ", so these are the lines stored in the page" : "";
    if (state.kind === "missing") {
      note.textContent = `${a.file} was not found${stored}.`;
      note.hidden = false;
    } else if (state.kind === "past-end") {
      note.textContent = `${a.file} now has ${state.lines} ${state.lines === 1 ? "line" : "lines"}, fewer than this range${stored}.`;
      note.hidden = false;
    } else {
      if (state.shown !== a.text) show(state.shown);
      if (state.kind === "changed") {
        badge.textContent = "Changed since embedded";
        badge.hidden = false;
        update.hidden = !env.editable || !env.update;
        update.title = "Store the file's current lines in the page";
        update.onclick = (e) => { e.preventDefault(); if (env.editable) env.update?.(state.current); };
      }
    }
  };
  const files = env.notebook;
  if (!files) apply({ kind: "missing" });
  else files.read(a.file).then((file) => apply(rangeState(a, file.binary ? null : file.text)), () => apply({ kind: "missing" }));
  return () => { gone = true; done(); stop(); view?.destroy(); };
};

// ---- PDF page ----

export interface PdfAttrs { file: string; page: number; title: string; rect?: PdfRect }

export const drawPdfPage: Draw<PdfAttrs> = (box, { file, page, title, rect }, env) => {
  const shown = title || `${baseName(file)}, page ${page}`;
  const url = env.notebook?.url(file);
  if (!url) { placeholder(box, "pdfPage", `PDF page: ${shown}`, `${file} is not available here.`); return; }
  box.classList.add("hm-pdf");
  const head = el("div", "hm-embed-head", "");
  head.append(el("span", "", shown), el("span", "fill"), el("span", "muted small", file));
  const canvas = el("canvas", "hm-pdf-canvas");
  const status = el("div", "muted small", env.eager ? "Drawing the page…" : "The page draws when it scrolls into view.");
  box.append(head, canvas, status);
  let gone = false;
  let done = () => {};
  const draw = () => {
    done = pending(box);
    status.textContent = "Drawing the page…";
    const current = () => !gone;
    // A box that is not laid out (the hidden export container) measures 0: the fallback width.
    const measured = box.clientWidth - 2;
    const width = measured > 0 ? measured : 700;
    void (rect ? drawPage(url, page, canvas, width, current, rect) : drawPage(url, page, canvas, width, current)).then((r) => {
      if (gone) return;
      status.textContent = r.ok ? "" : r.reason;
      if (!r.ok) canvas.hidden = true;
      // A copy for export keeps the page as a picture: a canvas does not survive being copied.
      else if (env.eager) {
        try {
          const img = el("img", "hm-pdf-canvas");
          img.alt = shown;
          img.src = canvas.toDataURL("image/png");
          img.style.width = canvas.style.width;
          canvas.replaceWith(img);
        } catch { /* the canvas stays */ }
      }
      done();
    });
  };
  // A page draws when it scrolls into view, at the pane's width; a copy for export draws at once.
  let seen: IntersectionObserver | null = null;
  if (!env.eager && typeof IntersectionObserver === "function") {
    seen = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) { seen?.disconnect(); draw(); } });
    seen.observe(box);
  } else draw();
  return () => { gone = true; seen?.disconnect(); done(); };
};

// ---- Gallery ----

/** What a key does in the lightbox of `count` pictures at `index`: arrows move (and stop at the ends), Home and End jump,
 *  Escape closes. `null` when the key is not one the lightbox takes. */
export function lightboxKey(index: number, count: number, key: string): { index: number; open: boolean } | null {
  switch (key) {
    case "ArrowRight": case "ArrowDown": return { index: Math.min(count - 1, index + 1), open: true };
    case "ArrowLeft": case "ArrowUp": return { index: Math.max(0, index - 1), open: true };
    case "Home": return { index: 0, open: true };
    case "End": return { index: count - 1, open: true };
    case "Escape": return { index, open: false };
    default: return null;
  }
}

/** The lightbox over the app: the picture at `index` of `pictures`, with arrows to move and Escape to close. */
export function openLightbox(pictures: { url: string; name: string }[], start: number): () => void {
  let index = start;
  const opener = document.activeElement as HTMLElement | null;
  const root = el("div", "hm-lightbox");
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", "Picture viewer");
  root.tabIndex = -1;
  const img = el("img");
  const label = el("div", "hm-lightbox-label");
  const prev = el("button", "hm-lightbox-prev", "‹");
  const next = el("button", "hm-lightbox-next", "›");
  const close = el("button", "hm-lightbox-close", "×");
  for (const [b, text] of [[prev, "Previous picture"], [next, "Next picture"], [close, "Close"]] as const) { b.type = "button"; b.setAttribute("aria-label", text); b.title = text; }
  root.append(img, label, prev, next, close);
  const draw = () => {
    img.src = pictures[index].url;
    img.alt = pictures[index].name;
    label.textContent = `${index + 1} of ${pictures.length}: ${pictures[index].name}`;
    prev.disabled = index === 0;
    next.disabled = index === pictures.length - 1;
  };
  const shut = () => {
    document.removeEventListener("keydown", onKey, true);
    root.remove();
    opener?.focus?.();
  };
  const go = (key: string) => {
    const r = lightboxKey(index, pictures.length, key);
    if (!r) return false;
    if (!r.open) shut(); else { index = r.index; draw(); }
    return true;
  };
  function onKey(e: KeyboardEvent) {
    if (!go(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
  }
  prev.addEventListener("click", () => go("ArrowLeft"));
  next.addEventListener("click", () => go("ArrowRight"));
  close.addEventListener("click", shut);
  root.addEventListener("mousedown", (e) => { if (e.target === root) shut(); });
  document.addEventListener("keydown", onKey, true);
  document.body.append(root);
  draw();
  root.focus();
  return shut;
}

export interface GalleryAttrs { images: string[]; columns: number; title: string }

export const drawGallery: Draw<GalleryAttrs> = (box, { images, columns, title }, env) => {
  const files = env.notebook;
  const urlOf = env.pictureUrl ?? files?.url;
  if (!urlOf) { placeholder(box, "gallery", `Gallery: ${title || `${images.length} pictures`}`, "Its pictures are not available here."); return; }
  box.classList.add("hm-gallery");
  const grid = el("div", "hm-gallery-grid");
  grid.style.gridTemplateColumns = `repeat(${columns}, minmax(0, 1fr))`;
  const loaded = images.map((path) => ({ path, url: urlOf(path) }));
  const shown = loaded.filter((p): p is { path: string; url: string } => !!p.url).map((p) => ({ url: p.url, name: baseName(p.path) }));
  loaded.forEach((p) => {
    const cell = el("button", "hm-gallery-item");
    cell.type = "button";
    if (!p.url) { cell.append(el("span", "rich-missing", `Picture not found: ${p.path}`)); cell.disabled = true; grid.append(cell); return; }
    const img = el("img");
    img.src = p.url;
    img.alt = baseName(p.path);
    img.loading = env.eager ? "eager" : "lazy";
    img.draggable = false;
    img.addEventListener("error", () => { cell.replaceChildren(el("span", "rich-missing", `Picture not found: ${p.path}`)); cell.disabled = true; });
    cell.append(img);
    cell.title = `${baseName(p.path)} (click to enlarge)`;
    cell.addEventListener("click", (e) => { e.preventDefault(); openLightbox(shown, shown.findIndex((s) => s.url === p.url)); });
    grid.append(cell);
  });
  box.append(grid);
  caption(box, title);
};

// ---- Drawing ----

export interface DrawingAttrs { preview: string; scene: string; title: string }

export const drawDrawing: Draw<DrawingAttrs> = (box, { preview, scene, title }, env) => {
  box.classList.add("hm-drawing-block");
  const url = env.notebook?.url(preview);
  const edit = el("button", "hm-drawing-edit", "Edit drawing");
  edit.type = "button";
  edit.title = `Edit ${baseName(scene)}`;
  edit.addEventListener("click", (e) => {
    e.preventDefault();
    if (env.editable) env.edit?.();
  });
  if (!url) box.append(el("div", "rich-missing", `Drawing preview not found: ${preview}`));
  else {
    const img = el("img");
    img.src = url;
    img.alt = title || "Drawing";
    img.draggable = false;
    img.addEventListener("error", () => img.replaceWith(el("div", "rich-missing", `Drawing preview not found: ${preview}`)));
    if (env.editable && env.editOnClick && env.edit) {
      img.style.cursor = "pointer";
      img.addEventListener("click", (e) => { e.preventDefault(); env.edit?.(); });
    }
    box.append(img);
  }
  caption(box, title);
  if (env.editable && !env.eager) box.append(edit);
};
