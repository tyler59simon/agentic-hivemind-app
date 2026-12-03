// Virtualized multi-page PDF viewer & offline interactive annotator/page-organizer built on `pdfjs-dist` (zero iframes).
// Annotations and form overlays use PDF.js viewport transforms (`convertToPdfPoint` / `convertToViewportPoint`) so
// coordinates stay exact across rotated pages, non-default crop boxes, and zoom levels.
import type { PDFDocumentProxy, PDFPageProxy, PageViewport, RenderTask } from "pdfjs-dist";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ChevronLeft, ChevronRight, Eraser, FilePlus, Files, Highlighter, ImagePlus,
  Layers, Link2, MessageSquare, Move, NotebookPen, PenTool, Redo2, RotateCcw, RotateCw, Search, ShieldX, Slash, Square, StickyNote, Strikethrough,
  Trash2, Type, Underline, Undo2,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FileRef } from "../../documents/keys";
import { DOC_ZOOM_STEPS, useDocZoom, useShownZoom } from "../../lib/docZoom";
import { classify } from "../../lib/errors";
import { scrollBehavior } from "../../lib/motion";
import { useLayout } from "../../shell/layout";
import { fileName, folderOf } from "../../lib/notebooks";
import { isLoose } from "../../lib/opens";
import { createPdfBytes, pickPdfForMerge } from "../../lib/pdf";
import { openRangeDocument } from "./pdfOpen";
import { loadPdfjs, openPdfJsDocument } from "../../lib/pdfjs";
import { Confirm } from "../../ui/Modal";
import { toast } from "../../ui/toast";
import { TabZoomControl } from "../../ui/ZoomControl";
import type { Tab } from "../../workspace/store";
import { extractPdfPageSpecs, type PdfAnnotEdit, type PdfAnnotation, type PdfFormFieldInfo, type PdfMarkup, type PdfPageSpec, type PdfPoint, type PdfRect } from "./pdfWriter";
import { annotKind, editLabel, markupLabel, markupOpacity, rectsToQuads, selectionInLayer, unsupportedChars } from "./markup";
import { clearViewedPage, setViewedPage } from "./printState";
import { ANNOTATION_MODE_ENABLE, annotationsForLayer, annotationsOf, noteAnnotations, nonEmptyDivs, noteTitle, pageLinkService, selectableAnnotations, textNotes, type NoteData } from "./pageLayers";
import { AnnotationList } from "./AnnotationList";
import { extractToNote, refreshNote } from "./extractActions";
import { buildPdfLink, linkableName, linkAlias, markSelection, pageAlias, pdfLinkName, selectionFits, selectionOfRange, type PdfPlace, type PdfSelection } from "./pdfAnchor";
import { buildEntries, isListed, isTextMarkup, markedText, parsePdfDate, rgbHex, type FileAnnot, type ListEntry, type PageAnnots } from "./annotationEntries";
import { checkedAddress, classifyUrl, describeAction, destPoint, linkActionOf, linkActionType, NavStack, resolveDest, type LinkAction, type LinkData } from "./pdfLinks";
import { clampPlace, getPlace, putPlace, type ReadingPlace } from "../../lib/pdfState";
import { SignatureModal } from "./SignatureModal";
import { RedactDialog } from "./RedactDialog";
import { liveMarks, quadRects } from "./redaction";
import { READING_MODES, SPREAD_GAP, SPREAD_MIN_WIDTH, SPREAD_MODES, parseMode, parseSpread, rowOfPage, spreadRows, usePdfView, type ReadingMode } from "./readingView";
import { PageThumb, THUMB_CONCURRENCY, createThumbQueue } from "./PageThumb";
import {
  addPdfAnnotation, addPdfMarkup, addRedactions, changePdfAnnotation, clearPdfPage, clearRedactions, deletePdfPage, removePdfMarkup, removeRedaction, updatePdfMarkup, insertBlankPdfPage, mergePdfBytes, pdfKey, redoPdf, removePdfAnnotation,
  CERTIFIED_REASON, forbidsMarkup, isPdfDirty, reorderPdfPages, rotatePdfPage, setPdfFormValue, SIGNED_REASON, undoPdf, updatePdfAnnotation, usePdfStore, type PdfSession, type RedactMark,
} from "./store";
import {
  annotationBounds, arrowHeadSvgPoints, centeredBoxOnPage, extractNestedOutline, findSpanMatches, notePopoverStyle,
  panelPlacement, resizeAnnotationBox, translateAnnotation, type OutlineItem, type SearchMatch,
} from "./viewerModel";

type Tool = "select" | "highlight" | "underline" | "strikeout" | "note" | "textbox" | "whiteout" | "redact" | "ink" | "rect" | "line" | "arrow";
type Corner = "nw" | "ne" | "sw" | "se";

type MarkupTool = "highlight" | "underline" | "strikeout";
const MARKUP_SUBTYPE: Record<MarkupTool, PdfMarkup["subtype"]> = { highlight: "Highlight", underline: "Underline", strikeout: "StrikeOut" };
const isMarkupTool = (t: Tool): t is MarkupTool => t === "highlight" || t === "underline" || t === "strikeout";
/** Selection to quads for one page: the viewer asks every page card that is drawn. */
type MarkupSource = (range: Range) => { quads: number[]; text: string };
/** The selection a range makes in one page card, or null when it is not in that card. */
type AnchorSource = (range: Range) => PdfSelection | null;

const COLORS = ["#fef08a", "#bbf7d0", "#bfdbfe", "#fecaca", "#dc2626", "#1a73e8", "#111827"];
/** Sliding window around `activePage`: canvases further than this are released to prevent unbounded RAM growth. */
const RENDER_WINDOW = 6;
/** 100% is real size, as in Acrobat: a point is 1/72 inch and CSS draws 96 pixels to the inch, so pdf.js scale = zoom x 96/72. */
const PX_PER_PT = 96 / 72;
/** Wait this long after the last zoom change before the canvases are drawn again; the cards take their new size at once. */
/** How long after the last scroll or zoom the reading place is kept. */
const PLACE_SAVE_MS = 1000;
const REDRAW_DELAY_MS = 120;
const ZOOM_MIN = DOC_ZOOM_STEPS[0], ZOOM_MAX = DOC_ZOOM_STEPS[DOC_ZOOM_STEPS.length - 1];

export interface PdfViewerProps {
  /** The tab, whose document keeps the zoom (DOC-ZOOM). */
  tab: Tab;
  file: FileRef;
  session: PdfSession;
  editing: boolean;
  /** The files of the PDF's notebook, so a copied link uses the file name when it is unique (`wikiName`). */
  linkFiles?: readonly string[];
}

interface CoordMapper {
  width: number;
  height: number;
  pageWidthPt: number;
  pageHeightPt: number;
  toPdf: (vx: number, vy: number) => PdfPoint;
  toView: (px: number, py: number) => { x: number; y: number };
}

function makeMapperFromViewport(vp: PageViewport, scale: number): CoordMapper {
  return {
    width: Math.floor(vp.width),
    height: Math.floor(vp.height),
    pageWidthPt: vp.width / Math.max(0.01, scale),
    pageHeightPt: vp.height / Math.max(0.01, scale),
    toPdf: (vx, vy) => {
      const [x, y] = vp.convertToPdfPoint(vx, vy);
      return { x, y };
    },
    toView: (px, py) => {
      const [x, y] = vp.convertToViewportPoint(px, py);
      return { x, y };
    },
  };
}

/** Synthetic coordinate mapper for an unsaved blank US Letter page (612 x 792 pt) at any rotation/scale. */
function makeBlankMapper(scale: number, rotation: 0 | 90 | 180 | 270): CoordMapper {
  const pw = 612, ph = 792;
  const rot = rotation % 180 !== 0;
  const width = Math.floor((rot ? ph : pw) * scale);
  const height = Math.floor((rot ? pw : ph) * scale);
  return {
    width,
    height,
    pageWidthPt: rot ? ph : pw,
    pageHeightPt: rot ? pw : ph,
    toPdf: (vx, vy) => {
      const ux = vx / scale, uy = vy / scale;
      switch (rotation) {
        case 90: return { x: uy, y: ux };
        case 180: return { x: pw - ux, y: uy };
        case 270: return { x: pw - uy, y: ph - ux };
        default: return { x: ux, y: ph - uy };
      }
    },
    toView: (px, py) => {
      switch (rotation) {
        case 90: return { x: py * scale, y: px * scale };
        case 180: return { x: (pw - px) * scale, y: py * scale };
        case 270: return { x: (ph - py) * scale, y: (pw - px) * scale };
        default: return { x: px * scale, y: (ph - py) * scale };
      }
    },
  };
}

function pdfRectToViewBox(rect: PdfRect, mapper: CoordMapper) {
  const a = mapper.toView(rect.x, rect.y);
  const b = mapper.toView(rect.x + rect.width, rect.y + rect.height);
  const left = Math.min(a.x, b.x);
  const top = Math.min(a.y, b.y);
  return { left, top, width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) };
}

function viewBoxToPdfRect(x1: number, y1: number, x2: number, y2: number, mapper: CoordMapper): PdfRect {
  const p1 = mapper.toPdf(x1, y1);
  const p2 = mapper.toPdf(x2, y2);
  return {
    x: Math.min(p1.x, p2.x),
    y: Math.min(p1.y, p2.y),
    width: Math.abs(p2.x - p1.x),
    height: Math.abs(p2.y - p1.y),
  };
}

function uid(prefix: string) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

/** Sample RGB hex from a rendered canvas at CSS pixel `(vx, vy)`, defaulting to `#ffffff`. */
function sampleCanvasBg(canvas: HTMLCanvasElement | null, vx: number, vy: number, cssW: number, cssH: number): string {
  if (!canvas || canvas.width < 2 || canvas.height < 2) return "#ffffff";
  try {
    const ctx = canvas.getContext("2d");
    if (!ctx) return "#ffffff";
    const x = Math.min(canvas.width - 1, Math.max(0, Math.round((vx / Math.max(1, cssW)) * canvas.width)));
    const y = Math.min(canvas.height - 1, Math.max(0, Math.round((vy / Math.max(1, cssH)) * canvas.height)));
    const d = ctx.getImageData(x, y, 1, 1).data;
    if (d[3] === 0) return "#ffffff";
    return `#${[d[0], d[1], d[2]].map((c) => c.toString(16).padStart(2, "0")).join("")}`;
  } catch {
    return "#ffffff";
  }
}

type AnnGesture =
  | { kind: "move"; ann: PdfAnnotation; startPdf: PdfPoint; last: PdfAnnotation }
  | { kind: "resize"; ann: PdfAnnotation; corner: Corner; startBox: { left: number; top: number; width: number; height: number }; sx: number; sy: number; last: PdfAnnotation }
  | { kind: "endpoint"; ann: Extract<PdfAnnotation, { kind: "shape" }>; end: "p1" | "p2"; last: PdfAnnotation };

/** An annotation the user can select on a page: one of ours not yet saved (`pending`), or one already in the file, ours or another app's. */
interface PageItem {
  key: string;
  pending: boolean;
  subtype: string;
  /** Box in user space, [x1, y1, x2, y2], with a pending move applied. */
  rect: number[];
  text: string;
  color: string | null;
  /** The change is a delete: the item is shown struck out and cannot be selected. */
  deleted: boolean;
  /** A change is waiting to be saved. */
  changed: boolean;
  movable: boolean;
  hasText: boolean;
  recolor: boolean;
}

const MOVABLE = ["Ink", "Text", "FreeText"];
const TEXTUAL = ["Text", "FreeText", "Highlight", "Underline", "StrikeOut"];
const RECOLOURABLE = ["Highlight", "Underline", "StrikeOut", "Ink", "Text", "FreeText"];
const NOTE_SIZE = 20;

function inkBounds(ink: number[][], width: number): number[] {
  const xs = ink.flatMap((s) => s.filter((_, i) => i % 2 === 0)), ys = ink.flatMap((s) => s.filter((_, i) => i % 2 === 1));
  const pad = width / 2;
  return [Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) + pad, Math.max(...ys) + pad];
}

const shiftRect = (r: number[], dx: number, dy: number) => [r[0] + dx, r[1] + dy, r[2] + dx, r[3] + dy];
const shiftInk = (ink: number[][], dx: number, dy: number) => ink.map((s) => s.map((v, i) => v + (i % 2 === 0 ? dx : dy)));

function pendingItem(m: PdfMarkup): PageItem | null {
  if (m.subtype !== "Ink" && m.subtype !== "Text" && m.subtype !== "FreeText") return null;
  const rect = m.subtype === "Ink" ? inkBounds(m.ink ?? [], m.width ?? 2.5) : m.rect ?? [0, 0, 0, 0];
  return { key: m.id, pending: true, subtype: m.subtype, rect, text: m.text, color: m.color, deleted: false, changed: false, movable: true, hasText: m.subtype !== "Ink", recolor: true };
}

function existingItem(a: NoteData, change: PdfAnnotEdit | undefined): PageItem {
  const subtype = a.subtype ?? "";
  return {
    key: a.id,
    pending: false,
    subtype,
    rect: change?.rect ?? a.rect,
    text: change?.contents ?? a.contentsObj?.str ?? "",
    color: change?.color ?? rgbHex(a.color),
    deleted: !!change?.delete,
    changed: !!change,
    movable: MOVABLE.includes(subtype),
    hasText: TEXTUAL.includes(subtype),
    recolor: RECOLOURABLE.includes(subtype),
  };
}

interface PageCardProps {
  spec: PdfPageSpec;
  index: number;
  inWindow: boolean;
  baseDoc: PDFDocumentProxy | null;
  mergedDocs: (PDFDocumentProxy | null)[];
  /** The scale the canvases are drawn at; it trails `displayScale` while zooming. */
  scale: number;
  /** The scale the card is laid out at now: the card has this size at once, and what is drawn is stretched until it is drawn again. */
  displayScale: number;
  editing: boolean;
  tool: Tool;
  color: string;
  selectedAnn: string | null;
  annotations: PdfAnnotation[];
  formFields: PdfFormFieldInfo[];
  formValues: Record<string, string | boolean | string[]>;
  matchedSpans: ReadonlySet<number>;
  activeMatchSpans: ReadonlySet<number>;
  /** Text markup not yet saved on this page: drawn as an overlay until the file's own appearance stream takes over. */
  markups: PdfMarkup[];
  /** Changes waiting to be saved to annotations already in the file, on this page. */
  changes: PdfAnnotEdit[];
  /** A save is in flight: pending annotations are read-only until it ends. */
  locked: boolean;
  /** The file's own annotations can be selected and changed (Edit mode, and the file allows annotations). */
  canEditExisting: boolean;
  /** A digital signature is on the file: form values would need a full rewrite. */
  formsLocked: boolean;
  /** Links are followed: always in View mode, in Edit mode with the Select tool while Ctrl or Cmd is held (so the editing frames still work). */
  linksLive: boolean;
  /** A link in the page was clicked; `doc` is the document the page came from, which its destinations name pages of. */
  onLink: (action: LinkAction, doc: PDFDocumentProxy | null, id: string) => void;
  /** Checks an address against the action the file has for it (see `PdfViewer`'s `resolveLink`). */
  resolveLink: (action: LinkAction, doc: PDFDocumentProxy | null, id: string) => Promise<LinkAction>;
  /** The annotation the sidebar just pointed at: it flashes briefly. */
  flash: { key: string; pageId: string; rect: number[]; rev: number } | null;
  registerMarkupSource: (pageId: string, source: MarkupSource | null) => void;
  /** Asks the card for the selection a DOM range makes in its text (for "Copy link to selection"). */
  registerAnchorSource: (pageId: string, source: AnchorSource | null) => void;
  /** A link named a selection on this page: its elements are marked for a moment; `onAnchorDone` says whether it still fits the text. */
  anchor: { selection: PdfSelection; rev: number } | null;
  onAnchorDone: (rev: number, found: boolean) => void;
  onSelectAnn: (id: string | null) => void;
  onAddMarkup: (m: PdfMarkup) => void;
  /** Areas marked for redaction on this page, drawn as red outlines (PDF-3 Stage D). */
  redactions: RedactMark[];
  onAddRedaction: (rect: [number, number, number, number]) => void;
  onRemoveRedaction: (id: string) => void;
  onUpdateMarkup: (id: string, patch: Partial<PdfMarkup>, typing?: string) => void;
  onRemoveMarkup: (id: string) => void;
  onChangeExisting: (change: Omit<PdfAnnotEdit, "eid" | "created">, typing?: string) => void;
  /** A one-shot tool (note, text box) has made its annotation: back to Select. */
  onToolDone: () => void;
  onPageSize: (pageId: string, w: number, h: number) => void;
  onAddAnn: (ann: PdfAnnotation) => void;
  onUpdateAnn: (id: string, patch: Partial<PdfAnnotation>) => void;
  onDeleteAnn: (id: string) => void;
  onFormChange: (name: string, val: string | boolean | string[]) => void;
}

function PdfPageCard({
  spec, index, inWindow, baseDoc, mergedDocs, scale, displayScale, editing, tool, color, selectedAnn,
  annotations, formFields, formValues, matchedSpans, activeMatchSpans, markups, changes, locked, canEditExisting, formsLocked, linksLive, onLink, resolveLink, flash, registerMarkupSource, registerAnchorSource, anchor, onAnchorDone,
  onSelectAnn, onAddMarkup, redactions, onAddRedaction, onRemoveRedaction, onUpdateMarkup, onRemoveMarkup, onChangeExisting, onToolDone, onPageSize, onAddAnn, onUpdateAnn, onDeleteAnn, onFormChange,
}: PageCardProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const renderTaskRef = useRef<RenderTask | null>(null);
  const renderChainRef = useRef<Promise<void>>(Promise.resolve());
  // The page's text does not change with the zoom: a redraw reuses the text request already made for the same page, even one still out,
  // instead of asking the worker again.
  const textRef = useRef<{ page: PDFPageProxy; text: ReturnType<PDFPageProxy["getTextContent"]> } | null>(null);
  const [mapper, setMapper] = useState<CoordMapper>(() => makeBlankMapper(scale, spec.rotation));
  // The scale `mapper` was made at: everything inside the card is in its coordinates, stretched to the display scale.
  const [drawnScale, setDrawnScale] = useState(scale);
  const stretch = displayScale / drawnScale;
  // What the pdf.js text layer is built from: the page, its text and the viewport (for its rotation and user unit).
  const [layerSrc, setLayerSrc] = useState<{ page: PDFPageProxy; text: Awaited<ReturnType<PDFPageProxy["getTextContent"]>>; vp: PageViewport } | null>(null);
  // The same for the annotation layer, which has its own request so the text does not wait for it.
  const [annotSrc, setAnnotSrc] = useState<{ page: PDFPageProxy; vp: PageViewport; links: ReturnType<typeof annotationsForLayer>; notes: ReturnType<typeof noteAnnotations>; all: NoteData[] } | null>(null);
  const textHostRef = useRef<HTMLDivElement>(null);
  const annotHostRef = useRef<HTMLDivElement>(null);
  /** The text layer's elements in the numbering of the search: one for each item with text. */
  const textDivsRef = useRef<HTMLElement[]>([]);
  /** Every element of the layer and its item text, empty items included: the numbering of `selection=` in a link. */
  const itemsRef = useRef<{ divs: HTMLElement[]; strings: string[] } | null>(null);
  const [textRev, setTextRev] = useState(0);
  const [draftInk, setDraftInk] = useState<{ x: number; y: number }[] | null>(null);
  const [draftBox, setDraftBox] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  const [dragPreview, setDragPreview] = useState<PdfAnnotation | null>(null);
  const annGesture = useRef<AnnGesture | null>(null);
  // Moving a pending annotation or one that is in the file: the offset, in user space, from where the pointer went down.
  const [itemDrag, setItemDrag] = useState<{ key: string; dx: number; dy: number } | null>(null);
  const itemGesture = useRef<{ key: string; start: PdfPoint; dx: number; dy: number } | null>(null);
  const latestRef = useRef({ mapper, onUpdateAnn, stretch, commitMove: (_k: string, _dx: number, _dy: number) => {} });
  latestRef.current.mapper = mapper;
  latestRef.current.onUpdateAnn = onUpdateAnn;
  latestRef.current.stretch = stretch;

  // The viewer turns a text selection into markup by asking each page card for the part of it that lies on the card.
  useEffect(() => {
    registerMarkupSource(spec.id, (range) => {
      const host = textHostRef.current, card = wrapRef.current;
      if (!host || !card) return { quads: [], text: "" };
      const { rects, text } = selectionInLayer(range, host);
      const { mapper: m, stretch: k } = latestRef.current;
      return { quads: rectsToQuads(rects, card.getBoundingClientRect(), k, m.toPdf), text };
    });
    return () => registerMarkupSource(spec.id, null);
  }, [spec.id, registerMarkupSource]);
  useEffect(() => {
    registerAnchorSource(spec.id, (range) => (itemsRef.current ? selectionOfRange(range, itemsRef.current.divs) : null));
    return () => registerAnchorSource(spec.id, null);
  }, [spec.id, registerAnchorSource]);

  const srcDoc = spec.source === "base" ? baseDoc : spec.source === "merged" && spec.mergedIndex !== undefined ? mergedDocs[spec.mergedIndex] ?? null : null;
  // What a click on a link needs to know, read when it happens.
  const linkRef = useRef({ onLink, resolveLink, editing, srcDoc });
  linkRef.current = { onLink, resolveLink, editing, srcDoc };
  const [openNote, setOpenNote] = useState<string | null>(null);

  useEffect(() => {
    // Sliding-window eviction: release canvas memory and text DOM spans when scrolled far off-screen.
    if (!inWindow) {
      renderTaskRef.current?.cancel();
      const c = canvasRef.current;
      if (c && (c.width > 0 || c.height > 0)) {
        c.width = 0;
        c.height = 0;
      }
      setLayerSrc(null);
      setAnnotSrc(null);
      textRef.current = null;
      return;
    }
    if (spec.source === "blank") {
      renderTaskRef.current?.cancel();
      const next = makeBlankMapper(scale, spec.rotation);
      setMapper(next);
      setDrawnScale(scale);
      onPageSize(spec.id, next.pageWidthPt, next.pageHeightPt);
      setLayerSrc(null);
      setAnnotSrc(null);
      const c = canvasRef.current;
      if (c) {
        c.width = next.width;
        c.height = next.height;
        c.style.width = `${next.width}px`;
        c.style.height = `${next.height}px`;
        const ctx = c.getContext("2d");
        if (ctx) { ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, next.width, next.height); }
      }
      return;
    }
    if (!srcDoc || spec.sourcePageIndex === undefined) return;
    let cancelled = false;
    // A call to a document whose worker was stopped never answers (PDFDRAW-1). A cancelled run stops waiting for it, so the runs queued
    // behind it in the chain still draw.
    let stop!: () => void;
    const stopped = new Promise<null>((resolve) => { stop = () => resolve(null); });
    renderTaskRef.current?.cancel();
    renderChainRef.current = renderChainRef.current.catch(() => {}).then(async () => {
      if (cancelled) return;
      try {
        const page = await Promise.race([srcDoc.getPage(spec.sourcePageIndex! + 1), stopped]);
        if (cancelled || !page) return;
        const totalRot = (page.rotate + spec.rotation) % 360;
        const vp = page.getViewport({ scale, rotation: totalRot });
        const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
        const renderVp = page.getViewport({ scale: scale * dpr, rotation: totalRot });
        const nextMapper = makeMapperFromViewport(vp, scale);
        setMapper(nextMapper);
        setDrawnScale(scale);
        onPageSize(spec.id, nextMapper.pageWidthPt, nextMapper.pageHeightPt);
        const c = canvasRef.current;
        if (c && !cancelled) {
          c.width = Math.floor(renderVp.width);
          c.height = Math.floor(renderVp.height);
          c.style.width = `${Math.floor(vp.width)}px`;
          c.style.height = `${Math.floor(vp.height)}px`;
          const task = page.render({ canvas: c, viewport: renderVp, annotationMode: ANNOTATION_MODE_ENABLE });
          renderTaskRef.current = task;
          try {
            await task.promise;
          } finally {
            if (renderTaskRef.current === task) renderTaskRef.current = null;
          }
        }
        if (cancelled) return;
        let text = textRef.current?.page === page ? textRef.current.text : null;
        if (!text) {
          const asked = page.getTextContent();
          textRef.current = { page, text: asked };
          asked.catch(() => { if (textRef.current?.text === asked) textRef.current = null; });
          text = asked;
        }
        const tc = await Promise.race([text, stopped]);
        if (cancelled || !tc) return;
        // A redraw at a new zoom keeps the layers it has: their sizes follow the zoom through CSS, so selection and links survive it.
        setLayerSrc((prev) => (prev && prev.page === page && prev.text === tc && prev.vp.rotation === vp.rotation ? prev : { page, text: tc, vp }));
        // The page's annotations are asked for once (`annotationsOf` keeps the request), and the text layer does not wait for them.
        void Promise.race([annotationsOf(page), stopped]).then((raw) => {
          if (cancelled || !raw) return;
          setAnnotSrc((prev) => (prev && prev.page === page && prev.vp.rotation === vp.rotation ? prev : { page, vp, links: annotationsForLayer(raw), notes: noteAnnotations(raw), all: raw }));
        });
      } catch {
        // Cancelled renders and transient page errors are handled cleanly.
      }
    });
    return () => {
      cancelled = true;
      stop();
      renderTaskRef.current?.cancel();
    };
  }, [inWindow, srcDoc, spec.id, spec.source, spec.sourcePageIndex, spec.rotation, scale, onPageSize]);

  // The text layer: pdf.js builds one element per text item, sized and placed with CSS from `--total-scale-factor`, so a zoom changes no
  // element. It is built again only for another page, text or rotation.
  useEffect(() => {
    const host = textHostRef.current;
    if (!host || !layerSrc) return;
    let cancelled = false;
    let layer: InstanceType<Awaited<ReturnType<typeof loadPdfjs>>["TextLayer"]> | null = null;
    void (async () => {
      const pdfjs = await loadPdfjs();
      if (cancelled || !pdfjs.TextLayer) return;
      layer = new pdfjs.TextLayer({ textContentSource: layerSrc.text, container: host, viewport: layerSrc.vp });
      try { await layer.render(); } catch { return; }
      if (cancelled) return;
      textDivsRef.current = nonEmptyDivs(layer.textContentItemsStr, layer.textDivs);
      itemsRef.current = { divs: layer.textDivs, strings: layer.textContentItemsStr };
      setTextRev((r) => r + 1);
    })();
    return () => {
      cancelled = true;
      layer?.cancel();
      host.replaceChildren();
      textDivsRef.current = [];
      itemsRef.current = null;
    };
  }, [layerSrc]);

  // A link named a selection: scroll to it and mark the selected characters for two seconds. The request is consumed at once (the viewer
  // drops it in `onAnchorDone`), so a text layer built again later does not replay it; the mark has its own timer. A selection that no
  // longer fits the page's text is a miss.
  const markRef = useRef<(() => void) | null>(null);
  useEffect(() => () => markRef.current?.(), []);
  useEffect(() => {
    const items = itemsRef.current;
    if (!anchor || !items) return;
    if (!selectionFits(anchor.selection, items.strings)) { onAnchorDone(anchor.rev, false); return; }
    markRef.current?.();
    markRef.current = markSelection(anchor.selection, items.divs);
    items.divs[anchor.selection[0]]?.scrollIntoView?.({ block: "center", inline: "nearest" });
    onAnchorDone(anchor.rev, true);
  }, [anchor, textRev]); // eslint-disable-line react-hooks/exhaustive-deps

  // Search hits are classes on the text layer's elements.
  useEffect(() => {
    textDivsRef.current.forEach((d, i) => {
      const active = activeMatchSpans.has(i);
      d.classList.toggle("hit", active || matchedSpans.has(i));
      d.classList.toggle("active", active);
    });
  }, [matchedSpans, activeMatchSpans, textRev]);

  // The annotation layer: the page's link rectangles. pdf.js binds each anchor to its own idea of the link; the viewer replaces that with
  // a click handler of its own (`linkActionOf`), which acts only when links are live: in View mode, or in Edit mode with Ctrl or Cmd held.
  useEffect(() => {
    const host = annotHostRef.current;
    if (!host || !annotSrc || !annotSrc.links.length) return;
    let cancelled = false;
    void (async () => {
      const pdfjs = await loadPdfjs();
      if (cancelled || !pdfjs.AnnotationLayer) return;
      const layer = new pdfjs.AnnotationLayer({
        div: host, page: annotSrc.page, viewport: annotSrc.vp.clone({ dontFlip: true }), linkService: pageLinkService,
      } as never);
      try { await layer.render({ annotations: annotSrc.links, renderForms: false } as never); } catch { return; }
      if (cancelled) return;
      const view = (annotSrc.page as unknown as { view?: number[] }).view ?? [0, 0, 612, 792];
      for (const data of annotSrc.links as unknown as LinkData[]) {
        const action = linkActionOf(data);
        if (action.kind === "none") continue;
        let a = host.querySelector<HTMLAnchorElement>(`section[data-annotation-id="${data.id}"] a`);
        if (!a && data.rect?.length === 4) {
          // pdf.js draws nothing for a link it will not follow (`javascript:`, `file:`, a Launch or GoToR address): the viewer gives it
          // an inert target of its own, so the reader is told why it does nothing.
          const w = view[2] - view[0], h = view[3] - view[1];
          const section = document.createElement("section");
          section.className = "linkAnnotation";
          section.setAttribute("data-annotation-id", data.id);
          Object.assign(section.style, {
            left: `${((data.rect[0] - view[0]) / w) * 100}%`, top: `${((view[3] - data.rect[3]) / h) * 100}%`,
            width: `${((data.rect[2] - data.rect[0]) / w) * 100}%`, height: `${((data.rect[3] - data.rect[1]) / h) * 100}%`,
          });
          a = document.createElement("a");
          section.append(a);
          host.append(section);
        }
        if (!a) continue;
        const anchor = a;
        anchor.href = "#";
        anchor.onclick = (ev) => {
          ev.preventDefault();
          const { onLink: follow, editing: ed, srcDoc: doc } = linkRef.current;
          if (!ed || ev.ctrlKey || ev.metaKey) follow(action, doc, data.id);
          return false;
        };
        void linkRef.current.resolveLink(action, linkRef.current.srcDoc, data.id)
          .then((checked) => describeAction(linkRef.current.srcDoc, checked))
          .then((t) => { if (!cancelled && t) anchor.title = t; });
      }
      host.querySelectorAll("a").forEach((a) => a.setAttribute("tabindex", linkRef.current.editing ? "-1" : "0"));
    })();
    return () => {
      cancelled = true;
      host.replaceChildren();
    };
  }, [annotSrc]);
  // Links are tab stops in View mode only; in Edit mode they would sit between the editing frames.
  useEffect(() => {
    annotHostRef.current?.querySelectorAll("a").forEach((a) => a.setAttribute("tabindex", editing ? "-1" : "0"));
  }, [editing, annotSrc]);

  // A note's popover closes on Escape and on a press anywhere else.
  useEffect(() => {
    if (!openNote) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setOpenNote(null);
      wrapRef.current?.querySelector<HTMLElement>(`[data-note-id="${openNote}"]`)?.focus();
    };
    const onDown = (e: PointerEvent) => { if (!(e.target as HTMLElement | null)?.closest?.(".pdf-note-popover, [data-note-id]")) setOpenNote(null); };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onDown, true);
    return () => { window.removeEventListener("keydown", onKey, true); window.removeEventListener("pointerdown", onDown, true); };
  }, [openNote]);
  // The popover belongs to View mode.
  useEffect(() => { if (editing) setOpenNote(null); }, [editing]);

  // pdf.js multiplies the scale by the page's /UserUnit, so the layers need the same factor as the canvas.
  const layerScale = drawnScale * (layerSrc?.vp.userUnit ?? annotSrc?.vp.userUnit ?? 1);

  const viewPosFromClient = (clientX: number, clientY: number) => {
    const r = wrapRef.current!.getBoundingClientRect();
    const { mapper: m, stretch: k } = latestRef.current;
    return {
      x: Math.min(m.width, Math.max(0, (clientX - r.left) / k)),
      y: Math.min(m.height, Math.max(0, (clientY - r.top) / k)),
    };
  };

  // Window-level pointer handling for dragging/resizing selected pre-save annotations.
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const ig = itemGesture.current;
      if (ig && wrapRef.current) {
        const at = viewPosFromClient(e.clientX, e.clientY);
        const cur = latestRef.current.mapper.toPdf(at.x, at.y);
        ig.dx = cur.x - ig.start.x;
        ig.dy = cur.y - ig.start.y;
        setItemDrag({ key: ig.key, dx: ig.dx, dy: ig.dy });
        return;
      }
      const g = annGesture.current;
      if (!g || !wrapRef.current) return;
      const curMapper = latestRef.current.mapper;
      const vp = viewPosFromClient(e.clientX, e.clientY);
      if (g.kind === "move") {
        const curPdf = curMapper.toPdf(vp.x, vp.y);
        const moved = translateAnnotation(g.ann, curPdf.x - g.startPdf.x, curPdf.y - g.startPdf.y);
        g.last = moved;
        setDragPreview(moved);
      } else if (g.kind === "resize") {
        const dx = e.clientX - g.sx;
        const dy = e.clientY - g.sy;
        let { left, top, width, height } = g.startBox;
        if (g.corner.includes("e")) width = Math.max(20, width + dx);
        if (g.corner.includes("s")) height = Math.max(16, height + dy);
        if (g.corner.includes("w")) {
          const nextW = Math.max(20, width - dx);
          left = left + (width - nextW);
          width = nextW;
        }
        if (g.corner.includes("n")) {
          const nextH = Math.max(16, height - dy);
          top = top + (height - nextH);
          height = nextH;
        }
        const pdfRect = viewBoxToPdfRect(left, top, left + width, top + height, curMapper);
        const resized = resizeAnnotationBox(g.ann, pdfRect);
        g.last = resized;
        setDragPreview(resized);
      } else if (g.kind === "endpoint") {
        const pt = curMapper.toPdf(vp.x, vp.y);
        const next: Extract<PdfAnnotation, { kind: "shape" }> = g.end === "p1"
          ? { ...g.ann, x1: pt.x, y1: pt.y }
          : { ...g.ann, x2: pt.x, y2: pt.y };
        g.last = next;
        setDragPreview(next);
      }
    };
    const onUp = () => {
      const ig = itemGesture.current;
      if (ig) {
        itemGesture.current = null;
        setItemDrag(null);
        // A click that did not move more than a couple of pixels only selects.
        if (Math.hypot(ig.dx, ig.dy) * latestRef.current.mapper.width / Math.max(1, latestRef.current.mapper.pageWidthPt) > 2) latestRef.current.commitMove(ig.key, ig.dx, ig.dy);
        return;
      }
      const g = annGesture.current;
      if (!g) return;
      annGesture.current = null;
      setDragPreview(null);
      if (g.last !== g.ann) {
        latestRef.current.onUpdateAnn(g.ann.id, g.last);
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, []);

  const startMoveAnn = (ann: PdfAnnotation, e: React.PointerEvent) => {
    if (!editing || e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    onSelectAnn(ann.id);
    const vp = viewPosFromClient(e.clientX, e.clientY);
    annGesture.current = { kind: "move", ann, startPdf: mapper.toPdf(vp.x, vp.y), last: ann };
  };

  const startResizeAnn = (ann: PdfAnnotation, corner: Corner, e: React.PointerEvent) => {
    if (!editing || e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    onSelectAnn(ann.id);
    const startBox = pdfRectToViewBox(annotationBounds(ann), mapper);
    annGesture.current = { kind: "resize", ann, corner, startBox, sx: e.clientX, sy: e.clientY, last: ann };
  };

  const startEndpointAnn = (ann: Extract<PdfAnnotation, { kind: "shape" }>, end: "p1" | "p2", e: React.PointerEvent) => {
    if (!editing || e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    onSelectAnn(ann.id);
    annGesture.current = { kind: "endpoint", ann, end, last: ann };
  };

  const onOverlayDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest(".pdf-ann-interactive, .pdf-ann-hit, .pdf-ann-handle, input, textarea, select, button")) return;
    if (editing && tool === "select") {
      onSelectAnn(null);
      return;
    }
    // A markup tool works on the text selection (the text layer takes the pointer), not on a dragged box.
    if (!editing || tool === "select" || isMarkupTool(tool)) return;
    e.preventDefault();
    const vp = viewPosFromClient(e.clientX, e.clientY);
    if (tool === "note") {
      // A sticky note is a /Text annotation: a 20 pt icon with its top-left corner at the click; its text is typed in the panel that opens.
      const pt = mapper.toPdf(vp.x, vp.y);
      const id = uid("note");
      onAddMarkup({ id, pageId: spec.id, subtype: "Text", quads: [], color: "#fef08a", opacity: 1, text: "", created: new Date().toISOString(), rect: [pt.x, pt.y - NOTE_SIZE, pt.x + NOTE_SIZE, pt.y] });
      onSelectAnn(id);
      onToolDone();
    } else if (tool === "textbox") {
      setDraftBox({ x1: vp.x, y1: vp.y, x2: vp.x, y2: vp.y });
    } else if (tool === "ink") {
      setDraftInk([vp]);
    } else {
      setDraftBox({ x1: vp.x, y1: vp.y, x2: vp.x, y2: vp.y });
    }
  };

  const onOverlayMove = (e: React.PointerEvent) => {
    if (draftInk) setDraftInk((pts) => (pts ? [...pts, viewPosFromClient(e.clientX, e.clientY)] : null));
    else if (draftBox) {
      const p = viewPosFromClient(e.clientX, e.clientY);
      setDraftBox((b) => (b ? { ...b, x2: p.x, y2: p.y } : null));
    }
  };

  const onOverlayUp = () => {
    if (draftInk) {
      if (draftInk.length >= 2) {
        // Freehand is an /Ink annotation: one stroke, in user space.
        const stroke = draftInk.flatMap((pt) => { const p = mapper.toPdf(pt.x, pt.y); return [Math.round(p.x * 1000) / 1000, Math.round(p.y * 1000) / 1000]; });
        onAddMarkup({ id: uid("ink"), pageId: spec.id, subtype: "Ink", quads: [], color: color === "#fef08a" ? "#dc2626" : color, opacity: 1, text: "", created: new Date().toISOString(), ink: [stroke], width: 2.5 });
      }
      setDraftInk(null);
    } else if (draftBox) {
      const vw = Math.abs(draftBox.x2 - draftBox.x1);
      const vh = Math.abs(draftBox.y2 - draftBox.y1);
      if (tool === "textbox") {
        // A text box is a /FreeText annotation: the dragged box (a click makes a default one), typed into in place.
        const dragged = vw > 4 || vh > 4;
        const r = viewBoxToPdfRect(draftBox.x1, draftBox.y1, dragged ? draftBox.x2 : draftBox.x1 + 170 * scale, dragged ? draftBox.y2 : draftBox.y1 + 40 * scale, mapper);
        const id = uid("txt");
        onAddMarkup({
          id, pageId: spec.id, subtype: "FreeText", quads: [], color: color === "#fef08a" ? "#111827" : color, opacity: 1, text: "", created: new Date().toISOString(),
          rect: [r.x, r.y, r.x + Math.max(40, r.width), r.y + Math.max(20, r.height)], fontSize: 13,
        });
        onSelectAnn(id);
        onToolDone();
      } else if (vw > 4 || vh > 4) {
        const pdfRect = viewBoxToPdfRect(draftBox.x1, draftBox.y1, draftBox.x2, draftBox.y2, mapper);
        if (tool === "redact") {
          // A mark only: nothing leaves the file until the redactions are applied.
          onAddRedaction([pdfRect.x, pdfRect.y, pdfRect.x + pdfRect.width, pdfRect.y + pdfRect.height]);
        } else if (tool === "whiteout") {
          const bgColor = sampleCanvasBg(canvasRef.current, Math.min(draftBox.x1, draftBox.x2), Math.min(draftBox.y1, draftBox.y2), mapper.width, mapper.height);
          const id = uid("wo");
          onAddAnn({
            id,
            pageId: spec.id,
            kind: "whiteout",
            x: pdfRect.x,
            y: pdfRect.y,
            width: Math.max(24, pdfRect.width),
            height: Math.max(14, pdfRect.height),
            bgColor,
            text: "",
            fontSize: 12,
            color: "#111827",
          });
          onSelectAnn(id);
        } else if (tool === "rect" || tool === "line" || tool === "arrow") {
          const p1 = mapper.toPdf(draftBox.x1, draftBox.y1);
          const p2 = mapper.toPdf(draftBox.x2, draftBox.y2);
          const id = uid("shp");
          onAddAnn({ id, pageId: spec.id, kind: "shape", shape: tool, x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, color: color === "#fef08a" ? "#dc2626" : color, width: 2 });
          onSelectAnn(id);
        }
      }
      setDraftBox(null);
    }
  };

  const renderedAnns = useMemo(
    () => (dragPreview ? annotations.map((a) => (a.id === dragPreview.id ? dragPreview : a)) : annotations),
    [annotations, dragPreview],
  );
  const canSelectVectors = editing && tool === "select";
  const selectedVectorAnn = canSelectVectors
    ? renderedAnns.find((a) => a.id === selectedAnn && (a.kind === "highlight" || a.kind === "underline" || a.kind === "strikeout" || a.kind === "ink" || a.kind === "shape")) ?? null
    : null;

  // The annotations the user can select here: ours not yet saved, and (in Edit mode, on a file that allows annotations) the file's own.
  const items = useMemo<PageItem[]>(() => {
    const out: PageItem[] = [];
    if (canEditExisting && spec.source === "base" && annotSrc) {
      for (const a of selectableAnnotations(annotSrc.all) as NoteData[]) out.push(existingItem(a, changes.find((c) => c.id === a.id)));
    }
    for (const m of markups) {
      const it = pendingItem(m);
      if (it) out.push(it);
    }
    return out;
  }, [annotSrc, markups, changes, canEditExisting, spec.source]);
  const shownItems = itemDrag ? items.map((it) => (it.key === itemDrag.key ? { ...it, rect: shiftRect(it.rect, itemDrag.dx, itemDrag.dy) } : it)) : items;
  const itemsLive = editing && tool === "select";
  const selItem = itemsLive ? shownItems.find((it) => it.key === selectedAnn && !it.deleted) : undefined;
  const round3 = (v: number) => Math.round(v * 1000) / 1000;
  latestRef.current.commitMove = (key, dx, dy) => {
    const it = items.find((x) => x.key === key);
    if (!it) return;
    const m = it.pending ? markups.find((x) => x.id === key) : undefined;
    if (m) onUpdateMarkup(key, m.subtype === "Ink" ? { ink: shiftInk(m.ink ?? [], dx, dy).map((st) => st.map(round3)) } : { rect: shiftRect(m.rect ?? it.rect, dx, dy).map(round3) });
    else if (!it.pending) onChangeExisting({ id: key, pageId: spec.id, subtype: it.subtype, rect: shiftRect(it.rect, dx, dy).map(round3) });
  };
  const itemBox = (it: PageItem) => {
    const b = pdfRectToViewBox({ x: it.rect[0], y: it.rect[1], width: it.rect[2] - it.rect[0], height: it.rect[3] - it.rect[1] }, mapper);
    return { left: b.left, top: b.top, width: Math.max(14, b.width), height: Math.max(14, b.height) };
  };
  const onItemDown = (it: PageItem, e: React.PointerEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("textarea, button, input")) return;
    e.stopPropagation();
    e.preventDefault();
    onSelectAnn(it.key);
    (e.currentTarget as HTMLElement).focus();
    if (!it.movable) return;
    const at = viewPosFromClient(e.clientX, e.clientY);
    itemGesture.current = { key: it.key, start: mapper.toPdf(at.x, at.y), dx: 0, dy: 0 };
  };
  const deleteItem = (it: PageItem) => {
    if (it.pending) onRemoveMarkup(it.key);
    else onChangeExisting({ id: it.key, pageId: spec.id, subtype: it.subtype, delete: true });
    onSelectAnn(null);
  };
  const setItemText = (it: PageItem, text: string) => {
    if (it.pending) onUpdateMarkup(it.key, { text }, `text:${it.key}`);
    else onChangeExisting({ id: it.key, pageId: spec.id, subtype: it.subtype, contents: text }, `text:${it.key}`);
  };
  const setItemColor = (it: PageItem, hex: string) => {
    if (it.pending) onUpdateMarkup(it.key, { color: hex });
    else onChangeExisting({ id: it.key, pageId: spec.id, subtype: it.subtype, color: hex });
  };

  return (
    <div
      ref={wrapRef}
      data-pdf-page={index + 1}
      data-pdf-index={index}
      className="pdf-page-card"
      style={{ width: Math.floor(mapper.pageWidthPt * displayScale + 1e-6), height: Math.floor(mapper.pageHeightPt * displayScale + 1e-6) }}
      onPointerDown={onOverlayDown}
      onPointerMove={onOverlayMove}
      onPointerUp={onOverlayUp}
    >
      <div className="pdf-page-inner" style={{ width: mapper.width, height: mapper.height, transform: stretch === 1 ? undefined : `scale(${stretch})` }}>
      <canvas ref={canvasRef} className="pdf-page-canvas" />

      {/* Selectable text (pdf.js TextLayer) and the search highlights. A drawing tool takes the pointer, so the layer ignores it then. */}
      <div
        ref={textHostRef}
        className="pdf-text-layer textLayer"
        style={{ pointerEvents: editing && tool !== "select" && !isMarkupTool(tool) ? "none" : "auto", "--total-scale-factor": layerScale } as React.CSSProperties}
      />

      {/* Link rectangles from the file's annotations (pdf.js AnnotationLayer). They take the pointer only while links are live. */}
      <div
        ref={annotHostRef}
        className={`pdf-annot-layer annotationLayer${linksLive ? " links-live" : ""}${linksLive && editing ? " links-over" : ""}`}
        style={{ "--total-scale-factor": layerScale } as React.CSSProperties}
        onClickCapture={(e) => e.preventDefault()}
      />

      {/* Sticky notes. One with no appearance stream gets an icon (pdf.js draws nothing for it); in View mode every note, drawn or not,
          opens a popover with its text. In Edit mode the icon is as in Stage A and the editing frame takes the click. */}
      {(annotSrc ? textNotes(annotSrc.all) : []).map((n) => {
        const a = mapper.toView(n.rect[0], n.rect[1]), b = mapper.toView(n.rect[2], n.rect[3]);
        const bare = !n.hasAppearance;
        if (editing && !bare) return null;
        const pos = { left: Math.min(a.x, b.x), top: Math.min(a.y, b.y) };
        if (editing) {
          return (
            <span key={n.id} className="pdf-note-icon" tabIndex={0} role="img" title={noteTitle(n)} aria-label={noteTitle(n)} style={pos}><StickyNote size="1em" aria-hidden /></span>
          );
        }
        const size = { width: Math.max(14, Math.abs(b.x - a.x)), height: Math.max(14, Math.abs(b.y - a.y)) };
        const label = `Note by ${n.titleObj?.str || "unknown author"}: open`;
        return (
          <button
            key={n.id} type="button" data-note-id={n.id} className={bare ? "pdf-note-icon" : "pdf-note-hit"} aria-label={label} title="Open note"
            aria-haspopup="dialog" aria-expanded={openNote === n.id} style={bare ? pos : { ...pos, ...size }}
            onClick={() => setOpenNote(openNote === n.id ? null : n.id)}
          >{bare && <StickyNote size="1em" aria-hidden />}</button>
        );
      })}
      {!editing && openNote && (() => {
        const n = annotSrc ? textNotes(annotSrc.all).find((x) => x.id === openNote) : undefined;
        if (!n) return null;
        const a = mapper.toView(n.rect[0], n.rect[1]), b = mapper.toView(n.rect[2], n.rect[3]);
        const box = { left: Math.min(a.x, b.x), top: Math.min(a.y, b.y), width: Math.max(14, Math.abs(b.x - a.x)), height: Math.max(14, Math.abs(b.y - a.y)) };
        const date = parsePdfDate(n.modificationDate);
        return (
          <div
            className="pdf-note-popover" role="dialog" aria-label="Note" tabIndex={-1} ref={(el) => el?.focus({ preventScroll: true })}
            style={notePopoverStyle(box, { width: mapper.width, height: mapper.height })}
          >
            <div className="pdf-note-popover-head small muted">{n.titleObj?.str || "Unknown author"}{date && ` · ${date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })}`}</div>
            <div className="pdf-note-popover-text">{n.contentsObj?.str || "(empty note)"}</div>
          </div>
        );
      })()}

      {flash && flash.pageId === spec.id && (() => {
        const box = pdfRectToViewBox({ x: flash.rect[0], y: flash.rect[1], width: flash.rect[2] - flash.rect[0], height: flash.rect[3] - flash.rect[1] }, mapper);
        return <div key={flash.rev} className="pdf-flash" aria-hidden style={{ left: box.left - 3, top: box.top - 3, width: Math.max(14, box.width) + 6, height: Math.max(14, box.height) + 6 }} />;
      })()}

      {/* Vector annotations (projected from PDF user-space points through current viewport transform) */}
      <svg className="pdf-ann-svg" viewBox={`0 0 ${Math.max(1, mapper.width)} ${Math.max(1, mapper.height)}`}>
        {renderedAnns.map((ann) => {
          const hitProps = canSelectVectors
            ? { className: "pdf-ann-hit", onPointerDown: (e: React.PointerEvent<SVGElement>) => startMoveAnn(ann, e) }
            : {};
          if (ann.kind === "highlight") {
            return ann.rects.map((r, i) => {
              const b = pdfRectToViewBox(r, mapper);
              return <rect key={`${ann.id}-${i}`} {...hitProps} x={b.left} y={b.top} width={b.width} height={b.height} fill={ann.color} fillOpacity={0.35} />;
            });
          }
          if (ann.kind === "underline") {
            return ann.rects.map((r, i) => {
              const p1 = mapper.toView(r.x, r.y);
              const p2 = mapper.toView(r.x + r.width, r.y);
              return (
                <g key={`${ann.id}-${i}`}>
                  {canSelectVectors && <line {...hitProps} x1={p1.x} y1={p1.y} x2={p2.x} y2={p2.y} stroke="transparent" strokeWidth={12} />}
                  <line x1={p1.x} y1={p1.y} x2={p2.x} y2={p2.y} stroke={ann.color} strokeWidth={Math.max(1.5, 1.5 * scale)} />
                </g>
              );
            });
          }
          if (ann.kind === "strikeout") {
            return ann.rects.map((r, i) => {
              const p1 = mapper.toView(r.x, r.y + r.height / 2);
              const p2 = mapper.toView(r.x + r.width, r.y + r.height / 2);
              return (
                <g key={`${ann.id}-${i}`}>
                  {canSelectVectors && <line {...hitProps} x1={p1.x} y1={p1.y} x2={p2.x} y2={p2.y} stroke="transparent" strokeWidth={12} />}
                  <line x1={p1.x} y1={p1.y} x2={p2.x} y2={p2.y} stroke={ann.color} strokeWidth={Math.max(1.5, 1.5 * scale)} />
                </g>
              );
            });
          }
          if (ann.kind === "ink") {
            const pts = ann.points.map((p) => { const v = mapper.toView(p.x, p.y); return `${v.x},${v.y}`; }).join(" ");
            return (
              <g key={ann.id}>
                {canSelectVectors && <polyline {...hitProps} points={pts} fill="none" stroke="transparent" strokeWidth={Math.max(12, ann.width * scale + 8)} />}
                <polyline points={pts} fill="none" stroke={ann.color} strokeWidth={ann.width * scale} strokeLinecap="round" strokeLinejoin="round" />
              </g>
            );
          }
          if (ann.kind === "shape") {
            const p1 = mapper.toView(ann.x1, ann.y1);
            const p2 = mapper.toView(ann.x2, ann.y2);
            if (ann.shape === "rect") {
              const rx = Math.min(p1.x, p2.x), ry = Math.min(p1.y, p2.y), rw = Math.abs(p2.x - p1.x), rh = Math.abs(p2.y - p1.y);
              return (
                <g key={ann.id}>
                  {canSelectVectors && <rect {...hitProps} x={rx} y={ry} width={rw} height={rh} fill="none" stroke="transparent" strokeWidth={12} />}
                  <rect x={rx} y={ry} width={rw} height={rh} fill="none" stroke={ann.color} strokeWidth={ann.width * scale} />
                </g>
              );
            }
            const headSize = Math.max(8, ann.width * 4) * scale;
            return (
              <g key={ann.id}>
                {canSelectVectors && <line {...hitProps} x1={p1.x} y1={p1.y} x2={p2.x} y2={p2.y} stroke="transparent" strokeWidth={12} />}
                <line x1={p1.x} y1={p1.y} x2={p2.x} y2={p2.y} stroke={ann.color} strokeWidth={ann.width * scale} />
                {ann.shape === "arrow" && <polygon points={arrowHeadSvgPoints(p1.x, p1.y, p2.x, p2.y, headSize)} fill={ann.color} />}
              </g>
            );
          }
          return null;
        })}
        {markups.map((m) => {
          if (m.subtype === "Text" || m.subtype === "FreeText") return null;
          if (m.subtype === "Ink") {
            const d = itemDrag?.key === m.id ? itemDrag : null;
            return (m.ink ?? []).map((stroke, i) => {
              const moved = d ? shiftInk([stroke], d.dx, d.dy)[0] : stroke;
              const line = Array.from({ length: moved.length / 2 }, (_, k) => { const v = mapper.toView(moved[2 * k], moved[2 * k + 1]); return `${v.x},${v.y}`; }).join(" ");
              return <polyline key={`${m.id}-${i}`} className="pdf-markup-pending" data-markup={m.id} points={line} fill="none" stroke={m.color} strokeWidth={(m.width ?? 2.5) * scale} strokeLinecap="round" strokeLinejoin="round" />;
            });
          }
          const pts = (i: number) => { const v = mapper.toView(m.quads[i], m.quads[i + 1]); return [v.x, v.y] as const; };
          return Array.from({ length: m.quads.length / 8 }, (_, q) => {
            const [tl, tr, bl, br] = [0, 2, 4, 6].map((o) => pts(q * 8 + o));
            const key = `${m.id}-${q}`;
            if (m.subtype === "Highlight") {
              return <polygon key={key} className="pdf-markup-pending" data-markup={m.id} points={[tl, tr, br, bl].map((p) => p.join(",")).join(" ")} fill={m.color} fillOpacity={m.opacity} />;
            }
            const [a, b] = m.subtype === "Underline" ? [bl, br] : [[(tl[0] + bl[0]) / 2, (tl[1] + bl[1]) / 2], [(tr[0] + br[0]) / 2, (tr[1] + br[1]) / 2]];
            return <line key={key} className="pdf-markup-pending" data-markup={m.id} x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} stroke={m.color} strokeWidth={Math.max(1, scale)} />;
          });
        })}
        {redactions.map((m) => {
          const a = mapper.toView(m.rect[0], m.rect[1]);
          const b = mapper.toView(m.rect[2], m.rect[3]);
          return <rect key={m.id} className="pdf-redact-mark" data-redact={m.id} x={Math.min(a.x, b.x)} y={Math.min(a.y, b.y)} width={Math.abs(b.x - a.x)} height={Math.abs(b.y - a.y)} fill="#dc2626" fillOpacity={0.1} stroke="#dc2626" strokeWidth={2} />;
        })}
        {draftInk && <polyline points={draftInk.map((p) => `${p.x},${p.y}`).join(" ")} fill="none" stroke={color === "#fef08a" ? "#dc2626" : color} strokeWidth={2.5 * scale} />}
        {draftBox && (tool === "line" || tool === "arrow" ? (
          <g>
            <line
              x1={draftBox.x1}
              y1={draftBox.y1}
              x2={draftBox.x2}
              y2={draftBox.y2}
              stroke={color === "#fef08a" ? "#dc2626" : color}
              strokeWidth={2 * scale}
              strokeDasharray="6 4"
            />
            {tool === "arrow" && (
              <polygon
                points={arrowHeadSvgPoints(draftBox.x1, draftBox.y1, draftBox.x2, draftBox.y2, 10 * scale)}
                fill={color === "#fef08a" ? "#dc2626" : color}
              />
            )}
          </g>
        ) : (
          <rect
            x={Math.min(draftBox.x1, draftBox.x2)}
            y={Math.min(draftBox.y1, draftBox.y2)}
            width={Math.abs(draftBox.x2 - draftBox.x1)}
            height={Math.abs(draftBox.y2 - draftBox.y1)}
            fill={tool === "whiteout" ? "#ffffff" : tool === "textbox" ? "none" : tool === "redact" ? "#dc2626" : color}
            fillOpacity={tool === "whiteout" ? 0.9 : tool === "redact" ? 0.12 : 0.25}
            stroke={tool === "redact" ? "#dc2626" : "var(--accent)"}
            strokeWidth={1.5}
            strokeDasharray="6 4"
          />
        ))}
      </svg>

      {/* A button to take back each redaction mark */}
      {editing && redactions.map((m) => {
        const a = mapper.toView(m.rect[0], m.rect[1]);
        const b = mapper.toView(m.rect[2], m.rect[3]);
        return (
          <button
            key={m.id}
            type="button"
            className="pdf-ann-del pdf-redact-del"
            style={{ left: Math.max(a.x, b.x) - 9, top: Math.min(a.y, b.y) - 9, right: "auto", zIndex: 5 }}
            onClick={() => onRemoveRedaction(m.id)}
            title="Remove this redaction mark"
            aria-label="Remove redaction mark"
          >×</button>
        );
      })}

      {/* Selection frame, resize/endpoint handles, and delete button for selected vector annotation */}
      {selectedVectorAnn && (() => {
        if (selectedVectorAnn.kind === "shape" && selectedVectorAnn.shape !== "rect") {
          const p1 = mapper.toView(selectedVectorAnn.x1, selectedVectorAnn.y1);
          const p2 = mapper.toView(selectedVectorAnn.x2, selectedVectorAnn.y2);
          return (
            <>
              <div className="pdf-ann-handle" style={{ left: p1.x - 5, top: p1.y - 5 }} title="Drag start point" onPointerDown={(e) => startEndpointAnn(selectedVectorAnn, "p1", e)} />
              <div className="pdf-ann-handle" style={{ left: p2.x - 5, top: p2.y - 5 }} title="Drag end point" onPointerDown={(e) => startEndpointAnn(selectedVectorAnn, "p2", e)} />
              <button
                type="button"
                className="pdf-ann-del"
                style={{ left: Math.max(p1.x, p2.x) + 4, top: Math.min(p1.y, p2.y) - 10, right: "auto", zIndex: 5 }}
                onClick={() => { onDeleteAnn(selectedVectorAnn.id); onSelectAnn(null); }}
                title="Remove annotation"
              >×</button>
            </>
          );
        }
        const box = pdfRectToViewBox(annotationBounds(selectedVectorAnn), mapper);
        const resizable = selectedVectorAnn.kind !== "ink";
        return (
          <div
            className="pdf-ann-interactive pdf-ann-selected-frame"
            style={{ left: box.left, top: box.top, width: Math.max(16, box.width), height: Math.max(12, box.height) }}
            onPointerDown={(e) => startMoveAnn(selectedVectorAnn, e)}
          >
            {resizable && (["nw", "ne", "sw", "se"] as const).map((c) => (
              <div key={c} className={`pdf-ann-handle pdf-ann-corner-${c}`} onPointerDown={(e) => startResizeAnn(selectedVectorAnn, c, e)} />
            ))}
            <button type="button" className="pdf-ann-del" onClick={() => { onDeleteAnn(selectedVectorAnn.id); onSelectAnn(null); }} title="Remove annotation">×</button>
          </div>
        );
      })()}

      {/* Interactive overlay annotations (notes, textboxes, whiteout-replace, images/signatures) */}
      {renderedAnns.map((ann) => {
        if (ann.kind === "note") {
          const pos = mapper.toView(ann.x, ann.y);
          return (
            <div
              key={ann.id}
              className={`pdf-ann-interactive pdf-note-box${selectedAnn === ann.id ? " on" : ""}`}
              style={{ left: pos.x, top: pos.y, background: ann.color }}
              onClick={() => onSelectAnn(ann.id)}
            >
              {editing ? (
                <>
                  <div className="pdf-ann-grip" title="Drag to move" onPointerDown={(e) => startMoveAnn(ann, e)}>
                    <Move size="0.75em" aria-hidden />
                  </div>
                  <textarea value={ann.text} rows={2} onChange={(e) => onUpdateAnn(ann.id, { text: e.target.value })} />
                  <button type="button" className="pdf-ann-del" onClick={() => { onDeleteAnn(ann.id); onSelectAnn(null); }} title="Remove note">×</button>
                </>
              ) : (
                <span>{ann.text}</span>
              )}
            </div>
          );
        }
        if (ann.kind === "textbox" || ann.kind === "whiteout") {
          const box = pdfRectToViewBox(ann, mapper);
          const isSel = selectedAnn === ann.id;
          return (
            <div
              key={ann.id}
              className={`pdf-ann-interactive ${ann.kind === "whiteout" ? "pdf-whiteout-box" : "pdf-text-box"}${isSel ? " on" : ""}`}
              style={{
                left: box.left,
                top: box.top,
                width: Math.max(36, box.width),
                height: Math.max(24, box.height),
                background: ann.kind === "whiteout" ? ann.bgColor : "transparent",
                color: ann.color,
                fontSize: ann.fontSize * scale,
              }}
              onClick={() => onSelectAnn(ann.id)}
            >
              {editing ? (
                <>
                  <div className="pdf-ann-grip" title="Drag to move" onPointerDown={(e) => startMoveAnn(ann, e)}>
                    <Move size="0.75em" aria-hidden />
                  </div>
                  <textarea
                    value={ann.text}
                    placeholder={ann.kind === "whiteout" ? "Replacement text…" : "Type text…"}
                    style={{ color: ann.color, fontSize: ann.fontSize * scale }}
                    onChange={(e) => onUpdateAnn(ann.id, { text: e.target.value })}
                  />
                  {isSel && (["nw", "ne", "sw", "se"] as const).map((c) => (
                    <div key={c} className={`pdf-ann-handle pdf-ann-corner-${c}`} onPointerDown={(e) => startResizeAnn(ann, c, e)} />
                  ))}
                  <button type="button" className="pdf-ann-del" onClick={() => { onDeleteAnn(ann.id); onSelectAnn(null); }} title="Remove">×</button>
                </>
              ) : (
                <span>{ann.text}</span>
              )}
            </div>
          );
        }
        if (ann.kind === "image") {
          const box = pdfRectToViewBox(ann, mapper);
          const isSel = selectedAnn === ann.id;
          return (
            <div
              key={ann.id}
              className={`pdf-ann-interactive pdf-img-stamp${isSel ? " on" : ""}`}
              style={{ left: box.left, top: box.top, width: Math.max(24, box.width), height: Math.max(16, box.height), cursor: editing ? "move" : undefined }}
              onPointerDown={(e) => { if (editing) startMoveAnn(ann, e); }}
            >
              <img src={ann.dataUrl} alt="Stamped image" draggable={false} />
              {editing && isSel && (["nw", "ne", "sw", "se"] as const).map((c) => (
                <div key={c} className={`pdf-ann-handle pdf-ann-corner-${c}`} onPointerDown={(e) => startResizeAnn(ann, c, e)} />
              ))}
              {editing && <button type="button" className="pdf-ann-del" onClick={() => { onDeleteAnn(ann.id); onSelectAnn(null); }} title="Remove image">×</button>}
            </div>
          );
        }
        return null;
      })}

      {/* Annotations that can be selected: a frame for each (pending sticky notes and text boxes are drawn in theirs), and a panel for the selected one. */}
      {(editing || markups.length > 0) && shownItems.map((it) => {
        const visual = it.pending && (it.subtype === "Text" || it.subtype === "FreeText");
        if (!visual && !editing) return null;
        const live = itemsLive && !it.deleted && !(it.pending && locked);
        const kind = annotKind(it.subtype).replace(/^./, (c) => c.toUpperCase());
        const label = it.text.trim() && TEXTUAL.includes(it.subtype) ? `${kind}: ${it.text.trim().slice(0, 40)}` : `${kind} annotation`;
        const pm = it.pending ? markups.find((m) => m.id === it.key) : undefined;
        const b = itemBox(it);
        return (
          <div
            key={it.key}
            data-annot-item={it.key}
            data-annot-kind={it.subtype}
            className={`pdf-annot-item${selItem?.key === it.key ? " on" : ""}${it.deleted ? " deleted" : ""}${it.changed ? " changed" : ""}${it.pending ? " pending" : ""}`}
            tabIndex={live ? 0 : -1}
            role="button"
            aria-label={label}
            aria-pressed={selItem?.key === it.key}
            title={it.deleted ? "Will be deleted when you save" : undefined}
            style={{ ...b, pointerEvents: live ? "auto" : "none", cursor: it.movable ? "move" : "pointer" }}
            onPointerDown={live ? (e) => onItemDown(it, e) : undefined}
            onKeyDown={live ? (e) => {
              if ((e.target as HTMLElement).closest("textarea, input")) return;
              if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); onSelectAnn(it.key); return; }
              if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); e.stopPropagation(); deleteItem(it); }
            } : undefined}
          >
            {live && it.movable && it.pending && it.subtype === "FreeText" && <div className="pdf-ann-grip" title="Drag to move" aria-hidden><Move size="0.75em" aria-hidden /></div>}
            {it.pending && it.subtype === "Text" && <span className="pdf-annot-note-glyph" style={{ background: it.color ?? "#fef08a" }}><StickyNote size="1em" aria-hidden /></span>}
            {it.pending && it.subtype === "FreeText" && (editing ? (
              <textarea
                aria-label="Text box text"
                value={it.text}
                readOnly={locked}
                onFocus={() => { if (live && selItem?.key !== it.key) onSelectAnn(it.key); }}
                placeholder="Type text..."
                style={{ color: it.color ?? "#111827", fontSize: (pm?.fontSize ?? 13) * scale }}
                onChange={(e) => onUpdateMarkup(it.key, { text: e.target.value }, `text:${it.key}`)}
              />
            ) : <span style={{ color: it.color ?? "#111827", fontSize: (pm?.fontSize ?? 13) * scale }}>{it.text}</span>)}
          </div>
        );
      })}
      {selItem && (() => {
        const b = itemBox(selItem);
        const bad = selItem.subtype === "FreeText" ? unsupportedChars(selItem.text) : [];
        return (
          <div className="pdf-ann-interactive pdf-annot-panel" role="group" aria-label="Annotation" style={panelPlacement(b, { width: mapper.width, height: mapper.height }, { width: 224, height: 190 })}>
            <div className="small muted">{annotKind(selItem.subtype)}{selItem.pending ? " (not saved)" : ""}</div>
            {selItem.hasText && !(selItem.pending && selItem.subtype === "FreeText") && (
              <textarea aria-label="Annotation text" rows={3} value={selItem.text} readOnly={locked && selItem.pending} autoFocus={selItem.pending} onChange={(e) => setItemText(selItem, e.target.value)} />
            )}
            {bad.length > 0 && (
              <div className="pdf-annot-warn small" role="alert">The text box cannot draw {bad.slice(0, 5).join(" ")}: its font covers Western European text. Saving is refused until they are removed.</div>
            )}
            {selItem.recolor && (
              <div className="pdf-annot-swatches">
                {COLORS.map((hex) => (
                  <button key={hex} type="button" className={`canvas-swatch${selItem.color === hex ? " on" : ""}`} style={{ background: hex }} disabled={locked && selItem.pending} aria-label={`Annotation colour ${hex}`} onClick={() => setItemColor(selItem, hex)} />
                ))}
              </div>
            )}
            <button type="button" aria-label="Delete annotation" disabled={locked && selItem.pending} onClick={() => deleteItem(selItem)}><Trash2 size="0.9em" aria-hidden /> Delete</button>
          </div>
        );
      })()}

      {/* Interactive AcroForm fields overlay in Edit mode */}
      {editing && spec.source === "base" && formFields.map((field) => {
        const val = field.name in formValues ? formValues[field.name] : field.value;
        const box = pdfRectToViewBox(field.rect, mapper);
        const style = {
          left: box.left,
          top: box.top,
          width: Math.max(18, box.width),
          height: Math.max(16, box.height),
        };
        if (field.kind === "checkbox") {
          return (
            <input
              key={field.name}
              type="checkbox"
              aria-label={field.name}
              className="pdf-form-field pdf-form-check"
              style={style}
              checked={Boolean(val)}
              disabled={formsLocked}
              title={formsLocked ? SIGNED_REASON : undefined}
              onChange={(e) => onFormChange(field.name, e.target.checked)}
            />
          );
        }
        if (field.kind === "optionList" && field.options?.length) {
          const selected = Array.isArray(val) ? val : val ? [String(val)] : [];
          return (
            <select
              key={field.name}
              multiple
              aria-label={field.name}
              className="pdf-form-field pdf-form-list"
              style={{ ...style, height: Math.max(48, box.height) }}
              value={selected}
              disabled={formsLocked}
              title={formsLocked ? SIGNED_REASON : undefined}
              onChange={(e) => onFormChange(field.name, Array.from(e.target.selectedOptions, (o) => o.value))}
            >
              {field.options.map((opt) => <option key={opt} value={opt}>{opt}</option>)}
            </select>
          );
        }
        if ((field.kind === "dropdown" || field.kind === "radio") && field.options?.length) {
          return (
            <select
              key={field.name}
              aria-label={field.name}
              className="pdf-form-field"
              style={style}
              value={String(val ?? "")}
              disabled={formsLocked}
              title={formsLocked ? SIGNED_REASON : undefined}
              onChange={(e) => onFormChange(field.name, e.target.value)}
            >
              <option value="" />
              {field.options.map((opt) => <option key={opt} value={opt}>{opt}</option>)}
            </select>
          );
        }
        return (
          <input
            key={field.name}
            type="text"
            aria-label={field.name}
            className="pdf-form-field"
            style={style}
            value={String(val ?? "")}
            disabled={formsLocked}
            title={formsLocked ? SIGNED_REASON : undefined}
            onChange={(e) => onFormChange(field.name, e.target.value)}
          />
        );
      })}

      <span className="pdf-page-badge">{index + 1}</span>
      </div>
    </div>
  );
}

interface ReadingAnchor { page: number; frac: number; across: number }

/** Where the reader is: the page at the top of the scrolling area and how far down it the area's top edge is (a fraction of the page),
 *  and the middle of the width as a fraction of the scrollable width. Null when no page is in view. */
function readAnchor(area: HTMLElement | null): ReadingAnchor | null {
  if (!area) return null;
  const top = area.getBoundingClientRect().top;
  for (const card of area.querySelectorAll<HTMLElement>("[data-pdf-index]")) {
    const r = card.getBoundingClientRect();
    if (r.bottom <= top + 1) continue;
    return { page: Number(card.dataset.pdfIndex), frac: r.height > 0 ? (top - r.top) / r.height : 0, across: (area.scrollLeft + area.clientWidth / 2) / Math.max(1, area.scrollWidth) };
  }
  return null;
}

/** Scroll so that the reader sees what `at` described, with the cards at their new size. */
function restoreAnchor(area: HTMLElement | null, at: ReadingAnchor): void {
  const card = area?.querySelector<HTMLElement>(`[data-pdf-index="${at.page}"]`);
  if (!area || !card) return;
  const r = card.getBoundingClientRect();
  area.scrollTop = r.top - area.getBoundingClientRect().top + area.scrollTop + at.frac * r.height;
  area.scrollLeft = Math.max(0, at.across * area.scrollWidth - area.clientWidth / 2);
}

export default function PdfViewer({ tab, file, session, editing, linkFiles }: PdfViewerProps) {
  const key = pdfKey(file);
  const scrollRef = useRef<HTMLDivElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const jumpSuppressUntil = useRef(0);
  /** Draws the thumbnails of the Pages panel, two at a time. */
  const thumbQueue = useRef(createThumbQueue(THUMB_CONCURRENCY));
  const pageSizesRef = useRef<Map<string, { w: number; h: number }>>(new Map());
  const textCacheRef = useRef<Map<string, string[]>>(new Map());
  const [baseDoc, setBaseDoc] = useState<PDFDocumentProxy | null>(null);
  const [mergedDocs, setMergedDocs] = useState<(PDFDocumentProxy | null)[]>([]);
  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const [needPassword, setNeedPassword] = useState(false);
  const [password, setPassword] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activePage, setActivePage] = useState(0);
  const [sidebar, setSidebar] = useState<"thumbs" | "outline" | "comments" | null>("thumbs");
  // Focus mode gives the pages the room: the sidebar is not drawn while it is on, and `sidebar` stays as it was, so it comes back.
  const focusMode = useLayout((s) => s.focusMode);
  const shownSidebar = focusMode ? null : sidebar;
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchMatches, setSearchMatches] = useState<SearchMatch[]>([]);
  const [matchCursor, setMatchCursor] = useState(0);
  const [tool, setTool] = useState<Tool>("select");
  const [color, setColor] = useState("#fef08a");
  const [selectedAnn, setSelectedAnn] = useState<string | null>(null);
  const [showSig, setShowSig] = useState(false);
  // Keyed by `spec.id` so page reorders, insertions, and deletions never shift checkboxes.
  const [selectedPageIds, setSelectedPageIds] = useState<Set<string>>(new Set());

  // Text markup (PDF-1 Stage B): with a markup tool active, releasing the mouse on a text selection makes the annotation, as Acrobat does;
  // clicking a markup tool while text is already selected applies it to that selection at once.
  const markupSources = useRef(new Map<string, MarkupSource>());
  const registerMarkupSource = useCallback((pageId: string, source: MarkupSource | null) => {
    if (source) markupSources.current.set(pageId, source);
    else markupSources.current.delete(pageId);
  }, []);
  const anchorSources = useRef(new Map<string, AnchorSource>());
  const registerAnchorSource = useCallback((pageId: string, source: AnchorSource | null) => {
    if (source) anchorSources.current.set(pageId, source);
    else anchorSources.current.delete(pageId);
  }, []);
  /** The selection a link just named, on one page; the card marks it. */
  const [linkSel, setLinkSel] = useState<{ pageId: string; selection: PdfSelection; rev: number } | null>(null);
  const onAnchorDone = useCallback((rev: number, found: boolean) => {
    setLinkSel((cur) => (cur?.rev === rev ? null : cur));
    if (found) return;
    toast("That selection is no longer in this PDF. The page is shown.", "warn");
  }, []);

  // Where the last jump is to end up. A page far from the reader is laid out at its real size only once it has been drawn, which moves
  // what lies below it: the jump is placed again when a page reports a size different from the one assumed, until the reader scrolls
  // or jumps somewhere else.
  const pendingPlace = useRef<{ page: number; frac: number; margin: number; across?: number; fx?: number; ids: string[] } | null>(null);
  const placeRef = useRef<() => void>(() => {});
  const recordPageSize = useCallback((pageId: string, w: number, h: number) => {
    const prev = pageSizesRef.current.get(pageId) ?? { w: 612, h: 792 };
    pageSizesRef.current.set(pageId, { w, h });
    if (pendingPlace.current && (prev.w !== w || prev.h !== h)) (typeof requestAnimationFrame === "function" ? requestAnimationFrame : setTimeout)(() => placeRef.current());
  }, []);

  const loadBase = useCallback(async (pwd?: string, live: () => boolean = () => true) => {
    setLoadError(null);
    textCacheRef.current.clear();
    try {
      let task;
      if (session.baseBytes) {
        task = await openPdfJsDocument({
          data: session.baseBytes.slice(),
          enableXfa: false,
          ...(pwd ? { password: pwd } : {}),
        });
      } else if (session.tooLarge && session.stamp && session.stamp.size > 0) {
        task = await openRangeDocument(file.notebook, file.path, session.stamp.size, pwd);
      } else {
        return;
      }

      const doc = await task.promise;
      // A load that finishes after a newer one started must not replace the newer document: this one is destroyed next, and its pages
      // would never draw (PDFDRAW-1).
      if (!live()) { void task.destroy(); return; }
      setNeedPassword(false);
      setBaseDoc(doc);
      const outline = await extractNestedOutline(doc);
      if (live()) setOutline(outline);
      return () => { void task.destroy(); };
    } catch (e) {
      if (!live()) return;
      const name = (e as { name?: string })?.name ?? "";
      if (name === "PasswordException") {
        setNeedPassword(true);
      } else {
        setLoadError(classify(e).message);
      }
    }
  }, [session.baseBytes, session.tooLarge, session.stamp, file.notebook, file.path]);

  useEffect(() => {
    let cleanup: (() => void) | undefined;
    let disposed = false;
    void loadBase(undefined, () => !disposed).then((fn) => {
      if (disposed) fn?.();
      else cleanup = fn;
    });
    return () => { disposed = true; cleanup?.(); };
  }, [loadBase]);

  useEffect(() => {
    if (!session.mergedSources.length) { setMergedDocs([]); return; }
    let live = true;
    const tasks: { destroy(): Promise<void> }[] = [];
    void (async () => {
      const loaded: (PDFDocumentProxy | null)[] = [];
      for (const bytes of session.mergedSources) {
        const task = await openPdfJsDocument({ data: bytes.slice(), enableXfa: false });
        if (!live) { void task.destroy(); return; }
        tasks.push(task);
        loaded.push(await task.promise.catch(() => null));
      }
      if (live) setMergedDocs(loaded);
    })();
    return () => { live = false; tasks.forEach((t) => void t.destroy()); };
  }, [session.mergedSources]);

  const pages: PdfPageSpec[] = useMemo(() => {
    if (session.edits.pages.length) return session.edits.pages;
    if (!baseDoc) return [];
    return Array.from({ length: baseDoc.numPages }, (_, i) => ({ id: `base-${i}`, source: "base" as const, sourcePageIndex: i, rotation: 0 as const }));
  }, [session.edits.pages, baseDoc]);

  /** Make markup of `kind` from the text selected now, one annotation for each page the selection touches. */
  const applySelection = (kind: MarkupTool): boolean => {
    const sel = window.getSelection();
    if (!editing || noMarkup || !sel || sel.isCollapsed || !sel.rangeCount) return false;
    const range = sel.getRangeAt(0);
    const subtype = MARKUP_SUBTYPE[kind];
    // The pale default colour is a highlighter; as a line it would not show.
    const colour = subtype !== "Highlight" && color === "#fef08a" ? "#dc2626" : color;
    let made = false;
    for (const spec of pages) {
      const { quads, text } = markupSources.current.get(spec.id)?.(range) ?? { quads: [], text: "" };
      if (!quads.length) continue;
      addPdfMarkup(key, { id: uid(kind), pageId: spec.id, subtype, quads, color: colour, opacity: markupOpacity(subtype, colour), text, created: new Date().toISOString() });
      made = true;
    }
    if (made) sel.removeAllRanges();
    return made;
  };
  const chooseTool = (t: Tool) => {
    setTool(t);
    if (isMarkupTool(t)) applySelection(t);
  };
  const signed = session.signed;
  const noMarkup = forbidsMarkup(session.certified);
  const lock = (title: string) => (signed ? SIGNED_REASON : title);
  const markups = session.edits.markups ?? [];
  const annotEdits = session.edits.annotEdits ?? [];

  // Redaction (PDF-3 Stage D). Marks are drawn here; nothing leaves the file until "Apply redactions" runs `pdf_redact` in Rust.
  const redactions = session.redactions ?? [];
  const [showRedact, setShowRedact] = useState(false);
  const markForRedaction = (spec: PdfPageSpec, rects: [number, number, number, number][]) => {
    if (spec.source !== "base") {
      toast("This page was added in this editing session. Save the PDF first, then mark it for redaction.", "error");
      return;
    }
    addRedactions(key, rects.map((rect) => ({ id: uid("rd"), pageId: spec.id, page: (spec.sourcePageIndex ?? 0) + 1, rect })));
  };
  /** Mark the text selected now, a mark for each line of it on each page it touches. */
  const markSelectedText = () => {
    const sel = window.getSelection();
    if (!editing || !sel || sel.isCollapsed || !sel.rangeCount) {
      toast("Select some text first, then mark it for redaction.", "info");
      return;
    }
    const range = sel.getRangeAt(0);
    let made = false;
    for (const spec of pages) {
      const { quads } = markupSources.current.get(spec.id)?.(range) ?? { quads: [] as number[] };
      const rects = quadRects(quads);
      if (!rects.length) continue;
      markForRedaction(spec, rects);
      made = true;
    }
    if (made) sel.removeAllRanges();
    else toast("No selected text was found on a page that is drawn.", "info");
  };
  const marked = liveMarks(redactions, pages);

  // Zoom (DOC-ZOOM). The document keeps its zoom; a fit mode follows the size of the scrolling area and page 1.
  const { zoom, setZoom } = useDocZoom(tab);
  // The page colour (Stage D): the user's last choice, unless the reader chose another in this file, which is kept with the place.
  const globalMode = usePdfView((s) => s.mode);
  const [fileMode, setFileMode] = useState<ReadingMode | null>(null);
  const mode = fileMode ?? globalMode;
  const modeRestored = useRef<ReadingMode | null>(null);
  const modeRef = useRef(fileMode);
  modeRef.current = fileMode;
  const chooseMode = (m: ReadingMode) => { modeRestored.current = null; setFileMode(m); usePdfView.getState().setMode(m); };
  const [area, setArea] = useState({ w: 0, h: 0 });
  const [firstPage, setFirstPage] = useState<{ w: number; h: number } | null>(null);
  const measureArea = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const cs = getComputedStyle(el);
    const pad = (a: string, b: string) => (parseFloat(a) || 0) + (parseFloat(b) || 0);
    const w = el.clientWidth - pad(cs.paddingLeft, cs.paddingRight), h = el.clientHeight - pad(cs.paddingTop, cs.paddingBottom);
    setArea((a) => (a.w === w && a.h === h ? a : { w, h }));
  }, []);
  // Measured again when the sidebar opens or closes, which changes the room beside it, as well as when the area itself resizes.
  useLayoutEffect(() => {
    measureArea();
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(measureArea);
    watch.observe(el);
    return () => watch.disconnect();
  }, [measureArea, shownSidebar, needPassword, loadError]);
  const first = pages[0];
  const [firstId, firstSource, firstMerged, firstIndex, firstRotation] = [first?.id, first?.source, first?.mergedIndex, first?.sourcePageIndex, first?.rotation];
  useEffect(() => {
    if (!first) { setFirstPage(null); return; }
    if (first.source === "blank") {
      const turned = first.rotation === 90 || first.rotation === 270;
      setFirstPage(turned ? { w: 792, h: 612 } : { w: 612, h: 792 });
      return;
    }
    const doc = first.source === "base" ? baseDoc : first.mergedIndex !== undefined ? mergedDocs[first.mergedIndex] ?? null : null;
    if (!doc || first.sourcePageIndex === undefined) return;
    let live = true;
    doc.getPage(first.sourcePageIndex + 1).then((page) => {
      const vp = page.getViewport({ scale: 1, rotation: (page.rotate + first.rotation) % 360 });
      if (live) setFirstPage({ w: vp.width, h: vp.height });
    }, () => undefined);
    return () => { live = false; };
  }, [firstId, firstSource, firstMerged, firstIndex, firstRotation, baseDoc, mergedDocs]); // eslint-disable-line react-hooks/exhaustive-deps
  // 100% is real size. Fit width fills the area with page 1's width, Fit page is the smaller of that and the height fit.
  // Two pages across: the pair, with the space between them, fills the width.
  const spreadSetting = usePdfView((s) => s.spread);
  const spread = spreadSetting !== "none" && area.w >= SPREAD_MIN_WIDTH && pages.length > 1 ? spreadSetting : "none";
  const rows = useMemo(() => spreadRows(pages.length, spread), [pages.length, spread]);
  const across = spread === "none" ? 1 : 2;
  // The size in points of every page as shown, read while two pages are across so that a mixed portrait and landscape pair is fitted by what it
  // holds; a page not read yet counts as page 1.
  const [pageDims, setPageDims] = useState<Map<string, { w: number; h: number }>>(new Map());
  useEffect(() => {
    if (spread === "none") return;
    let live = true;
    void (async () => {
      const out = new Map<string, { w: number; h: number }>();
      for (const spec of pages) {
        if (spec.source === "blank") {
          const turned = spec.rotation === 90 || spec.rotation === 270;
          out.set(spec.id, turned ? { w: 792, h: 612 } : { w: 612, h: 792 });
          continue;
        }
        const doc = spec.source === "base" ? baseDoc : spec.mergedIndex !== undefined ? mergedDocs[spec.mergedIndex] ?? null : null;
        if (!doc || spec.sourcePageIndex === undefined) continue;
        const page = await doc.getPage(spec.sourcePageIndex + 1).catch(() => null);
        if (!live) return;
        if (!page) continue;
        const vp = page.getViewport({ scale: 1, rotation: (page.rotate + spec.rotation) % 360 });
        out.set(spec.id, { w: vp.width, h: vp.height });
      }
      if (live) setPageDims(out);
    })();
    return () => { live = false; };
  }, [spread, pages, baseDoc, mergedDocs]);
  let fitWidth: number | null = null, fitHeight: number | null = null;
  if (firstPage && area.w > 0) {
    if (spread === "none") fitWidth = area.w / (firstPage.w * PX_PER_PT);
    else {
      // The widest pair decides: its two widths and the space between them fill the area.
      const dim = (i: number) => pageDims.get(pages[i].id) ?? firstPage;
      fitWidth = Math.min(...rows.map((r) => (area.w - (r.length - 1) * SPREAD_GAP) / (r.reduce((sum, i) => sum + dim(i).w, 0) * PX_PER_PT)));
    }
  }
  if (firstPage && area.h > 0) {
    const tallest = spread === "none" ? firstPage.h : Math.max(...rows.map((r) => Math.max(...r.map((i) => (pageDims.get(pages[i].id) ?? firstPage).h))));
    fitHeight = area.h / (tallest * PX_PER_PT);
  }
  const wanted = typeof zoom === "number" ? zoom : zoom === "fit-width" ? fitWidth : fitWidth !== null && fitHeight !== null ? Math.min(fitWidth, fitHeight) : null;
  const shownZoom = Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, wanted ?? 1)) * 1000) / 1000;
  const displayScale = shownZoom * PX_PER_PT;
  // The canvases are drawn at `renderScale`, which follows `displayScale` once it has stood still a moment; the cards change size at once.
  const [renderScale, setRenderScale] = useState(displayScale);
  const sized = useRef(false);
  const measured = wanted !== null;
  useEffect(() => {
    if (!measured) return;
    if (!sized.current) { sized.current = true; setRenderScale(displayScale); return; }
    const timer = setTimeout(() => setRenderScale(displayScale), REDRAW_DELAY_MS);
    return () => clearTimeout(timer);
  }, [measured, displayScale]);
  // Keep the reading position over a zoom: the page at the top of the area, how far down it the top edge is, and the middle of the width.
  // It is read while rendering, before the cards have their new size.
  const anchor = useRef<ReadingAnchor | null>(null);
  const laidOutAt = useRef(displayScale);
  // The same over a change of layout (one page or two across): the cards are laid out again at a fixed zoom too.
  const spreadAt = useRef(spread);
  if (laidOutAt.current !== displayScale || spreadAt.current !== spread) {
    laidOutAt.current = displayScale;
    spreadAt.current = spread;
    anchor.current = readAnchor(scrollRef.current);
  }
  useLayoutEffect(() => {
    const at = anchor.current;
    anchor.current = null;
    if (at) restoreAnchor(scrollRef.current, at);
  }, [displayScale, spread]);
  const showZoom = useShownZoom((s) => s.show);
  useEffect(() => { showZoom(tab.id, shownZoom); }, [tab.id, shownZoom, showZoom]);
  useEffect(() => () => showZoom(tab.id, null), [tab.id, showZoom]);

  // The page on screen, for "Current page" in Print (PDF-3 Stage E).
  useEffect(() => { setViewedPage(key, activePage + 1); }, [key, activePage]);
  useEffect(() => () => clearViewedPage(key), [key]);

  // Keep `activePage` clamped and prune deleted page IDs from `selectedPageIds`.
  useEffect(() => {
    if (pages.length && activePage >= pages.length) setActivePage(pages.length - 1);
    setSelectedPageIds((prev) => {
      if (!prev.size) return prev;
      const valid = new Set(pages.map((p) => p.id));
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (valid.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [pages, activePage]);

  // Container-level IntersectionObserver keeping `activePage` synced to whichever page is most visible on scroll.
  useEffect(() => {
    const container = scrollRef.current;
    if (!container || typeof IntersectionObserver === "undefined" || !pages.length) return;
    const ratios = new Map<number, number>();
    const obs = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const idx = Number((entry.target as HTMLElement).dataset.pdfIndex);
          if (!Number.isFinite(idx)) continue;
          if (entry.isIntersecting) ratios.set(idx, entry.intersectionRatio);
          else ratios.delete(idx);
        }
        if (Date.now() < jumpSuppressUntil.current) return;
        let bestIdx = -1;
        let bestRatio = 0;
        for (const [idx, r] of ratios) {
          if (r > bestRatio || (r === bestRatio && (bestIdx < 0 || idx < bestIdx))) {
            bestIdx = idx;
            bestRatio = r;
          }
        }
        if (bestIdx >= 0) setActivePage(bestIdx);
      },
      { root: container, threshold: [0, 0.25, 0.5, 0.75, 1] },
    );
    const cards = container.querySelectorAll<HTMLElement>("[data-pdf-index]");
    cards.forEach((el) => obs.observe(el));
    return () => obs.disconnect();
  }, [pages, baseDoc, spread]);

  const jumpToPage = useCallback((idx: number) => {
    const clamped = Math.min(Math.max(0, idx), Math.max(0, pages.length - 1));
    jumpSuppressUntil.current = Date.now() + 450;
    setActivePage(clamped);
    scrollRef.current?.querySelector(`[data-pdf-page="${clamped + 1}"]`)?.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
  }, [pages.length]);

  // A `[[file.pdf#page=3...]]` link asked for a place: taken once the pages are laid out (see `showPlace`, further down).
  const wantedPlace = usePdfStore((s) => s.goto[key]);
  /** A link asked this viewer for a place, so the remembered one is not used. */
  const linkAsked = useRef(false);

  // Links, back and forward, and the annotation sidebar (PDF-1 Stage D).
  const nav = useRef(new NavStack());
  const [, bumpNav] = useState(0);
  const [modHeld, setModHeld] = useState(false);
  const [askUrl, setAskUrl] = useState<string | null>(null);
  const [flash, setFlash] = useState<{ key: string; pageId: string; rect: number[]; rev: number } | null>(null);
  const [pickedKey, setPickedKey] = useState<string | null>(null);
  const [fileAnnots, setFileAnnots] = useState<PageAnnots[]>([]);
  const [listLoading, setListLoading] = useState(false);

  // Ctrl or Cmd held: in Edit mode with the Select tool that is what makes a link followable.
  useEffect(() => {
    const track = (e: KeyboardEvent) => setModHeld(e.ctrlKey || e.metaKey);
    const clear = () => setModHeld(false);
    window.addEventListener("keydown", track);
    window.addEventListener("keyup", track);
    window.addEventListener("blur", clear);
    return () => { window.removeEventListener("keydown", track); window.removeEventListener("keyup", track); window.removeEventListener("blur", clear); };
  }, []);

  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(null), 1600);
    return () => clearTimeout(t);
  }, [flash]);

  const currentPos = (): ReadingAnchor & { pageId?: string } => {
    const at = readAnchor(scrollRef.current) ?? { page: activePage, frac: 0, across: 0.5 };
    return { ...at, pageId: pages[at.page]?.id };
  };

  /** Scroll so that `frac` of the way down page `page` is `margin` pixels under the top of the area, and pan sideways to the sideways
   *  position `across` (a fraction of the scrollable width) or, when `fx` (a fraction of the page's width) is outside the view, to it. */
  const scrollToPos = (page: number, frac: number, margin = 0, across?: number, fx?: number) => {
    jumpSuppressUntil.current = Date.now() + 450;
    setActivePage(page);
    pendingPlace.current = { page, frac, margin, across, fx, ids: pages.slice(0, page + 1).map((p) => p.id) };
    placeRef.current();
  };
  placeRef.current = () => {
    const p = pendingPlace.current, area = scrollRef.current;
    const card = area?.querySelector<HTMLElement>(`[data-pdf-index="${p?.page}"]`);
    if (!p || !area || !card) return;
    const r = card.getBoundingClientRect(), ar = area.getBoundingClientRect();
    area.scrollTop = Math.max(0, r.top - ar.top + area.scrollTop + p.frac * r.height - p.margin);
    if (p.across !== undefined) {
      area.scrollLeft = Math.max(0, p.across * area.scrollWidth - area.clientWidth / 2);
    } else if (p.fx !== undefined) {
      const x = r.left + p.fx * r.width;
      if (x < ar.left + 16 || x > ar.left + area.clientWidth - 16) area.scrollLeft = Math.max(0, area.scrollLeft + x - (ar.left + area.clientWidth / 2));
    }
    // Once every page above the target has its real size, nothing more will move it.
    if (p.ids.every((id) => pageSizesRef.current.has(id))) pendingPlace.current = null;
  };
  // The reader taking over (wheel, a key, a press or touch on the scrolling area, its scrollbar included) ends the correction.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const stop = () => { pendingPlace.current = null; };
    const events = ["wheel", "pointerdown", "keydown", "touchstart"] as const;
    events.forEach((ev) => el.addEventListener(ev, stop, { passive: true }));
    return () => events.forEach((ev) => el.removeEventListener(ev, stop));
  }, [baseDoc, needPassword, loadError]);

  /** A jump by a link or the outline: where the reader was goes on the Back stack. */
  const jumpTo = (idx: number, to: { fy: number; fx?: number }) => {
    nav.current.push(currentPos());
    bumpNav((n) => n + 1);
    scrollToPos(idx, to.fy, 8, undefined, to.fx);
  };

  const navigate = (dir: -1 | 1) => {
    const now = currentPos();
    // A page that was deleted since is skipped; one that moved is found by its id.
    const where = (p: { page: number; pageId?: string }) => (p.pageId ? pages.findIndex((x) => x.id === p.pageId) : p.page < pages.length ? p.page : -1);
    const ok = (p: { page: number; pageId?: string }) => where(p) >= 0;
    const to = dir < 0 ? nav.current.goBack(now, ok) : nav.current.goForward(now, ok);
    bumpNav((n) => n + 1);
    if (!to) return;
    scrollToPos(where(to), to.frac, 0, to.across);
  };

  /** The place in `pages` of page `pageIndex` of `doc`, or -1 when the page is not in the document as it is now (deleted). */
  const specIndexOf = (doc: PDFDocumentProxy | null, pageIndex: number) => (doc ? pages.findIndex((p) => p.sourcePageIndex === pageIndex
    && (doc === baseDoc ? p.source === "base" : p.source === "merged" && p.mergedIndex !== undefined && mergedDocs[p.mergedIndex] === doc)) : -1);

  /** Where a point lies on its page, as fractions of the page's height and (when the point has an x) width, for the page as shown. */
  const fractionIn = async (doc: PDFDocumentProxy, spec: PdfPageSpec, at: { x?: number; y?: number }): Promise<{ fy: number; fx?: number }> => {
    try {
      const page = await doc.getPage((spec.sourcePageIndex ?? 0) + 1);
      return destPoint(page.getViewport({ scale: 1, rotation: (page.rotate + spec.rotation) % 360 }), at);
    } catch {
      return { fy: 0 };
    }
  };

  /** The bytes of the file `doc` was opened from. */
  const bytesOf = (doc: PDFDocumentProxy | null): Uint8Array | null => {
    if (!doc) return null;
    if (doc === baseDoc) return session.baseBytes ?? null;
    const i = mergedDocs.indexOf(doc);
    return i >= 0 ? session.mergedSources[i] ?? null : null;
  };

  /** pdf.js gives a Launch, GoToR or script address the same data as a URI action: only an address whose action in the file is a URI action
   *  stays one. */
  const resolveLink = async (action: LinkAction, doc: PDFDocumentProxy | null, id: string): Promise<LinkAction> => {
    if (action.kind !== "url") return action;
    const bytes = bytesOf(doc);
    return checkedAddress(action, bytes ? await linkActionType(bytes, id) : null);
  };

  /** An address in a link: http and https open in the system browser, mailto asks first, every other kind is refused. */
  const openAddress = (raw: string) => {
    const v = classifyUrl(raw);
    if (v.verdict === "open") openUrl(v.url).catch(() => toast("The link could not be opened.", "error"));
    else if (v.verdict === "ask") setAskUrl(v.url);
    else toast(v.reason, "warn");
  };

  const followLink = async (raw: LinkAction, doc: PDFDocumentProxy | null, id: string) => {
    const action = await resolveLink(raw, doc, id);
    if (action.kind === "blocked") { toast(action.reason, "warn"); return; }
    if (action.kind === "url") { openAddress(action.url); return; }
    if (action.kind === "named") {
      const last = pages.length - 1;
      switch (action.action) {
        // At the first or last page the action has nowhere to go, as the disabled page buttons.
        case "NextPage": if (activePage < last) jumpTo(activePage + 1, { fy: 0 }); break;
        case "PrevPage": if (activePage > 0) jumpTo(activePage - 1, { fy: 0 }); break;
        case "FirstPage": jumpTo(0, { fy: 0 }); break;
        case "LastPage": jumpTo(Math.max(0, last), { fy: 0 }); break;
        case "GoBack": navigate(-1); break;
        case "GoForward": navigate(1); break;
        default: toast(`This PDF asked for "${action.action}", which the viewer does not do.`, "warn");
      }
      return;
    }
    if (action.kind !== "dest" || !doc) return;
    const at = await resolveDest(doc, action.dest);
    if (!at) { toast("The place this link points at is not in the document.", "warn"); return; }
    const idx = specIndexOf(doc, at.pageIndex);
    if (idx < 0) { toast("The page this link points at is no longer in the document.", "warn"); return; }
    jumpTo(idx, await fractionIn(doc, pages[idx], at));
  };

  const openOutline = async (item: OutlineItem) => {
    if (item.url) { openAddress(item.url); return; }
    const idx = specIndexOf(baseDoc, item.pageIndex);
    if (idx < 0 || !baseDoc) { toast("The page this bookmark points at is no longer in the document.", "warn"); return; }
    jumpTo(idx, await fractionIn(baseDoc, pages[idx], item));
  };

  // Every annotation of every page, read while the annotation sidebar is open (the cards read only the pages near the reader).
  const sideShown = focusMode ? null : sidebar;
  useEffect(() => {
    if (sideShown !== "comments" || !baseDoc) return;
    let live = true;
    setListLoading(true);
    void (async () => {
      const out: PageAnnots[] = [];
      for (let i = 0; i < pages.length; i++) {
        const spec = pages[i];
        const doc = spec.source === "base" ? baseDoc : spec.source === "merged" && spec.mergedIndex !== undefined ? mergedDocs[spec.mergedIndex] ?? null : null;
        if (!doc || spec.sourcePageIndex === undefined) continue;
        const page = await doc.getPage(spec.sourcePageIndex + 1).catch(() => null);
        if (!live) return;
        if (!page) continue;
        const annots = (await annotationsOf(page)) as FileAnnot[];
        if (!live) return;
        const marked = new Map<string, string>();
        let items: Awaited<ReturnType<PDFPageProxy["getTextContent"]>>["items"] | null = null;
        for (const a of annots) {
          if (!isListed(a) || !isTextMarkup(a.subtype) || !a.quadPoints?.length) continue;
          items ??= (await page.getTextContent().catch(() => null))?.items ?? [];
          if (!live) return;
          const text = markedText(a.quadPoints, items.filter((it): it is Extract<typeof it, { str: string }> => "str" in it));
          if (text) marked.set(a.id, text);
        }
        out.push({ pageId: spec.id, pageIndex: i, annots, marked });
      }
      if (live) { setFileAnnots(out); setListLoading(false); }
    })();
    return () => { live = false; };
  }, [sideShown, baseDoc, mergedDocs, pages]);

  const listEntries = useMemo(
    () => buildEntries(fileAnnots, session.edits.markups ?? [], session.edits.annotEdits ?? [], (id) => pages.findIndex((p) => p.id === id)),
    [fileAnnots, session.edits.markups, session.edits.annotEdits, pages],
  );

  /** A click in the sidebar: scroll to the annotation, select it (Edit mode) and flash it. */
  const pickEntry = async (e: ListEntry) => {
    setPickedKey(e.key);
    if (editing) { setTool("select"); setSelectedAnn(e.deleted ? null : e.key); }
    const idx = pages.findIndex((p) => p.id === e.pageId);
    if (idx < 0) return;
    await revealRect(idx, e.key, e.rect);
  };

  /** Scroll the box `rect` (user space) of page `idx` to 60 px under the top of the area and flash a frame on it. */
  const revealRect = async (idx: number, annotKey: string, rect: number[]) => {
    const spec = pages[idx];
    const doc = spec.source === "base" ? baseDoc : spec.source === "merged" && spec.mergedIndex !== undefined ? mergedDocs[spec.mergedIndex] ?? null : null;
    let to: { fy: number; fx?: number } = { fy: 0 };
    if (spec.source === "blank") {
      const m = makeBlankMapper(1, spec.rotation);
      const at = m.toView(rect[0], rect[3]);
      to = { fy: at.y / m.height, fx: at.x / m.width };
    } else if (doc) {
      to = await fractionIn(doc, spec, { x: rect[0], y: rect[3] });
    }
    scrollToPos(idx, to.fy, 60, undefined, to.fx);
    setFlash({ key: annotKey, pageId: spec.id, rect, rev: Date.now() });
  };

  /** The index in the document as shown of page `page` (from 1) of the file; the shown order can differ after page edits. */
  const shownIndexOf = (page: number) => {
    const at = pages.findIndex((p) => p.source === "base" && p.sourcePageIndex === page - 1);
    return at >= 0 ? at : page - 1;
  };

  /** Show a place a link named: its page, then the selection (marked for a moment) or the annotation (flashed, and selected in Edit
   *  mode). What no longer exists in the file is said in a toast and the page is shown. */
  const showPlace = async (place: PdfPlace) => {
    if (!pages.length) return;
    let idx = shownIndexOf(place.page);
    if (idx >= pages.length) {
      toast(`This PDF has ${pages.length} ${pages.length === 1 ? "page" : "pages"}, so page ${place.page} was not found.`, "warn");
      idx = pages.length - 1;
    } else if (place.annotation) {
      const spec = pages[idx];
      const doc = spec.source === "base" ? baseDoc : null;
      const page = doc && spec.sourcePageIndex !== undefined ? await doc.getPage(spec.sourcePageIndex + 1).catch(() => null) : null;
      const found = page ? (await annotationsOf(page)).find((a) => a.id === place.annotation && isListed(a as FileAnnot)) : undefined;
      if (found?.rect) {
        if (editing && selectableAnnotations([found]).length) { setTool("select"); setSelectedAnn(found.id); }
        await revealRect(idx, found.id, found.rect);
        return;
      }
      toast("That annotation is no longer in this PDF. The page is shown.", "warn");
    } else if (place.selection) {
      setLinkSel({ pageId: pages[idx].id, selection: place.selection, rev: Date.now() });
    }
    jumpToPage(idx);
  };
  useEffect(() => {
    if (!wantedPlace || !baseDoc || !pages.length) return;
    linkAsked.current = true;
    clearPdfPage(key);
    void showPlace(wantedPlace);
  }, [wantedPlace, baseDoc, pages.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // The last-read place (PDF-2 Stage B). It is restored once, when the pages are laid out, unless a link asked for a place; it is kept
  // 1 second after the reader stops scrolling or zooming, and when the tab closes. Nothing is kept before the restore has been decided,
  // so the first screen of a PDF never replaces the place it is about to go to.
  const [restoreTo, setRestoreTo] = useState<{ page: number; frac: number } | null>(null);
  const placeStarted = useRef(false);
  const placeReady = useRef(false);
  const lastPlace = useRef<ReadingPlace | null>(null);
  const placeSaved = useRef<ReadingPlace | null>(null);
  const fileRef = useRef(file);
  fileRef.current = file;
  useEffect(() => {
    placeStarted.current = placeReady.current = linkAsked.current = false;
    lastPlace.current = placeSaved.current = null;
    setFileMode(null);
    modeRestored.current = null;
  }, [key]);
  useEffect(() => {
    if (placeStarted.current || !baseDoc || !pages.length) return;
    placeStarted.current = true;
    if (wantedPlace) linkAsked.current = true;
    void getPlace(file).then((stored) => {
      placeReady.current = true;
      // The colour chosen in this file comes back even when a link named the place.
      if (stored?.mode) { modeRestored.current = stored.mode; setFileMode(stored.mode); }
      if (!stored || linkAsked.current || usePdfStore.getState().goto[key]) return;
      if (stored.zoom !== undefined) setZoom(stored.zoom);
      setRestoreTo(clampPlace(stored, pages.length));
    });
  }, [baseDoc, pages.length, key]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!restoreTo) return;
    scrollToPos(restoreTo.page - 1, restoreTo.frac);
    setRestoreTo(null);
  }, [restoreTo]); // eslint-disable-line react-hooks/exhaustive-deps
  const saveNow = useCallback(() => {
    const at = lastPlace.current;
    if (!at || at === placeSaved.current) return;
    placeSaved.current = at;
    void putPlace(fileRef.current, at);
  }, []);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const noteReading = useCallback(() => {
    if (!placeReady.current) return;
    const here = readAnchor(scrollRef.current);
    if (!here) return;
    lastPlace.current = { page: here.page + 1, frac: Math.round(Math.min(1, Math.max(0, here.frac)) * 1000) / 1000, zoom: zoomRef.current, ...(modeRef.current ? { mode: modeRef.current } : {}), at: Date.now() };
  }, []);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let frame = 0;
    const changed = () => {
      if (!frame) frame = (typeof requestAnimationFrame === "function" ? requestAnimationFrame : (f: () => void) => setTimeout(f, 16) as unknown as number)(() => { frame = 0; noteReading(); });
      clearTimeout(timer);
      timer = setTimeout(saveNow, PLACE_SAVE_MS);
    };
    el.addEventListener("scroll", changed, { passive: true });
    return () => { el.removeEventListener("scroll", changed); clearTimeout(timer); };
  }, [noteReading, saveNow, baseDoc, needPassword, loadError]);
  // A zoom change is part of the place too (a fit mode also follows the pane's size).
  useEffect(() => {
    // (Not while the restored place is being gone to: the view is still at the top, and that is not where the reader is.)
    if (!placeReady.current || restoreTo) return;
    noteReading();
    if (!lastPlace.current || lastPlace.current === placeSaved.current) return;
    const timer = setTimeout(saveNow, PLACE_SAVE_MS);
    return () => clearTimeout(timer);
  }, [zoom, saveNow]); // eslint-disable-line react-hooks/exhaustive-deps
  // A colour chosen in this file is part of the place too; the one that came back with the place is not written again.
  useEffect(() => {
    if (!placeReady.current || restoreTo || fileMode === null || fileMode === modeRestored.current) return;
    noteReading();
    const timer = setTimeout(saveNow, PLACE_SAVE_MS);
    return () => clearTimeout(timer);
  }, [fileMode, saveNow]); // eslint-disable-line react-hooks/exhaustive-deps
  // On close: the place last noted is kept now.
  useEffect(() => saveNow, [saveNow]);

  // Copy link (PDF-2 Stage A): a wiki link to the page, the selected text or an annotation, as Markdown to paste into a note.
  const copyLink = async (place: PdfPlace, alias: string) => {
    if (isLoose(file)) { toast("This PDF is not in a notebook, so a link to it would not open. Move it into a notebook first.", "warn"); return; }
    const { name, nearest } = pdfLinkName(file.path, linkFiles);
    if (!linkableName(name)) { toast("A link cannot hold the characters # | [ ] in a file name, so no link was copied. Rename the file to link to it.", "warn"); return; }
    try {
      await navigator.clipboard.writeText(buildPdfLink(name, place, alias || pageAlias(name, place.page)));
      if (nearest) toast("Link copied. Another PDF has the same name, so the link opens the one nearest the note it is in.", "warn");
      else toast("Link copied");
    } catch {
      toast("The link could not be copied.", "error");
    }
  };
  /** The page number in the file of the card at `idx`; null (with a toast) for a page that is not in the file yet. */
  const filePageOf = (idx: number): number | null => {
    const spec = pages[idx];
    if (spec?.source === "base" && spec.sourcePageIndex !== undefined) return spec.sourcePageIndex + 1;
    toast("This page is not in the saved file yet, so a link to it would not match. Save the PDF first.", "warn");
    return null;
  };
  /** The link of the toolbar: to the selected text when there is some in the pages, else to the page the reader is on. */
  const copyHereLink = () => {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.rangeCount && scrollRef.current?.contains(sel.anchorNode)) {
      const range = sel.getRangeAt(0);
      for (let i = 0; i < pages.length; i++) {
        const selection = anchorSources.current.get(pages[i].id)?.(range);
        if (!selection) continue;
        const page = filePageOf(i);
        if (page !== null) void copyLink({ page, selection }, linkAlias(sel.toString()));
        return;
      }
      toast("Select text on one page to link to it.", "warn");
      return;
    }
    const page = filePageOf(activePage);
    if (page !== null) void copyLink({ page }, "");
  };
  /** Extract highlights (PDF-2 Stage E): the annotations of the saved file go to `x highlights.md` beside the PDF. */
  const extractHere = () => {
    if (!baseDoc) { toast("The PDF is still loading.", "warn"); return; }
    void extractToNote({ file, doc: baseDoc, linkFiles, pending: markups.length + annotEdits.length });
  };
  /** Refresh the extract note (PDF-2 Stage F) from the annotations of the saved file. */
  const refreshHere = () => {
    if (!baseDoc) { toast("The PDF is still loading.", "warn"); return; }
    void refreshNote({ file, doc: baseDoc, linkFiles, pending: markups.length + annotEdits.length });
  };
  const copyEntryLink = (e: ListEntry) => {
    const idx = pages.findIndex((p) => p.id === e.pageId);
    const page = idx < 0 ? null : filePageOf(idx);
    if (page !== null) void copyLink({ page, annotation: e.key }, e.marked || e.text);
  };

  // Full-document asynchronous text search across all pages (including unrendered pages).
  useEffect(() => {
    const q = searchQuery.trim();
    if (!q || !pages.length) {
      setSearchMatches([]);
      setMatchCursor(0);
      return;
    }
    let cancelled = false;
    void (async () => {
      const found: SearchMatch[] = [];
      for (let idx = 0; idx < pages.length; idx++) {
        if (cancelled) return;
        const spec = pages[idx];
        let spans = textCacheRef.current.get(spec.id);
        if (!spans) {
          if (spec.source === "blank") {
            spans = [];
          } else {
            const doc = spec.source === "base" ? baseDoc : spec.mergedIndex !== undefined ? mergedDocs[spec.mergedIndex] ?? null : null;
            if (doc && spec.sourcePageIndex !== undefined) {
              try {
                const page = await doc.getPage(spec.sourcePageIndex + 1);
                if (cancelled) return;
                const tc = await page.getTextContent();
                spans = [];
                for (const item of tc.items) {
                  if ("str" in item && item.str) spans.push(item.str);
                }
              } catch {
                spans = [];
              }
            } else {
              spans = [];
            }
          }
          textCacheRef.current.set(spec.id, spans);
        }
        const hits = findSpanMatches(spans, q);
        for (const spanIndices of hits) {
          found.push({ pageIndex: idx, pageId: spec.id, spanIndices });
        }
      }
      if (cancelled) return;
      setSearchMatches(found);
      setMatchCursor(0);
      if (found.length) jumpToPage(found[0].pageIndex);
    })();
    return () => { cancelled = true; };
  }, [searchQuery, pages, baseDoc, mergedDocs, jumpToPage]);

  const stepMatch = (delta: number) => {
    if (!searchMatches.length) return;
    const next = (matchCursor + delta + searchMatches.length) % searchMatches.length;
    setMatchCursor(next);
    jumpToPage(searchMatches[next].pageIndex);
  };

  const matchMaps = useMemo(() => {
    const allByPage = new Map<string, Set<number>>();
    const activeByPage = new Map<string, Set<number>>();
    searchMatches.forEach((m, i) => {
      let set = allByPage.get(m.pageId);
      if (!set) { set = new Set(); allByPage.set(m.pageId, set); }
      for (const s of m.spanIndices) set.add(s);
      if (i === matchCursor) {
        activeByPage.set(m.pageId, new Set(m.spanIndices));
      }
    });
    return { allByPage, activeByPage };
  }, [searchMatches, matchCursor]);

  const handleColorPick = (hex: string) => {
    setColor(hex);
    if (editing && selectedAnn) {
      const target = session.edits.annotations.find((a) => a.id === selectedAnn);
      if (target && target.kind !== "image") {
        updatePdfAnnotation(key, target.id, { color: hex });
      }
    }
  };

  const handleInsertImage = async (f: File) => {
    if (!/^image\/(png|jpeg|jpg)$/i.test(f.type)) {
      toast("PDF stamps support PNG and JPEG images", "warn");
      return;
    }
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error("Could not read image"));
      reader.readAsDataURL(f);
    });
    const targetPage = pages[activePage] ?? pages[0];
    if (!targetPage) return;
    const sz = pageSizesRef.current.get(targetPage.id) ?? { w: 612, h: 792 };
    const pos = centeredBoxOnPage(sz.w, sz.h, 180, 120);
    const id = uid("img");
    addPdfAnnotation(key, { id, pageId: targetPage.id, kind: "image", x: pos.x, y: pos.y, width: 180, height: 120, dataUrl });
    setSelectedAnn(id);
    setTool("select");
  };

  const handleMergePdf = async () => {
    try {
      const bytes = await pickPdfForMerge();
      if (!bytes) return;
      const count = await mergePdfBytes(key, bytes);
      toast(`Appended ${count} ${count === 1 ? "page" : "pages"} from the selected PDF. Press Ctrl+S to save.`);
    } catch (e) {
      toast(classify(e).message, "error");
    }
  };

  const handleExtractPages = async () => {
    if (!session.baseBytes) return;
    if (isLoose(file)) {
      toast("Extracting pages is available for PDFs inside a folder notebook.", "warn");
      return;
    }
    const specs = selectedPageIds.size
      ? pages.filter((p) => selectedPageIds.has(p.id))
      : pages[activePage] ? [pages[activePage]] : [];
    if (!specs.length) {
      toast("Select at least one page to extract.", "warn");
      return;
    }
    // The extracted copy is built from the flattened edits, which do not hold markup: it would be left out without a word.
    if ([...(session.edits.markups ?? []), ...(session.edits.annotEdits ?? [])].some((m) => specs.some((p) => p.id === m.pageId))) {
      toast("Save the markup on these pages first; an extracted copy would not include it.", "warn");
      return;
    }
    try {
      const extracted = await extractPdfPageSpecs(session.baseBytes, session.mergedSources, specs, session.edits.annotations);
      const folder = folderOf(file.path);
      const stem = fileName(file.path).replace(/\.pdf$/i, "");
      const outName = `${stem} (extracted ${Date.now().toString(36).slice(-4)}).pdf`;
      const outPath = folder ? `${folder}/${outName}` : outName;
      await createPdfBytes(file.notebook, outPath, extracted);
      toast(`Extracted ${specs.length} ${specs.length === 1 ? "page" : "pages"} to ${outName}`);
    } catch (e) {
      toast(classify(e).message, "error");
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const inInput = !!(e.target as HTMLElement)?.closest?.("input, textarea, select");
    if (!inInput && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      // Back and forward through the link jumps, as in Acrobat; the webview's own history must not take the key.
      e.preventDefault();
      navigate(e.key === "ArrowLeft" ? -1 : 1);
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      setSearchOpen(true);
    } else if (editing && !inInput && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      if (e.shiftKey) redoPdf(key);
      else undoPdf(key);
    } else if (editing && !inInput && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
      e.preventDefault();
      redoPdf(key);
    } else if (editing && !inInput && selectedAnn && (e.key === "Delete" || e.key === "Backspace")) {
      e.preventDefault();
      removePdfAnnotation(key, selectedAnn);
      setSelectedAnn(null);
    }
  };

  if (needPassword) {
    return (
      <div className="center">
        <div className="card">
          <h3>Password-protected PDF</h3>
          <p className="muted small">Enter the document password to view this PDF. Password-protected PDFs open read-only.</p>
          <input type="password" value={password} placeholder="Password" onChange={(e) => setPassword(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void loadBase(password); }} />
          <div className="actions">
            <button type="button" className="primary" onClick={() => void loadBase(password)}>Unlock</button>
          </div>
        </div>
      </div>
    );
  }

  if (loadError) {
    return <div className="center"><div className="card"><p className="error">{loadError}</p></div></div>;
  }

  const renderCard = (spec: PdfPageSpec, idx: number) => (
    <PdfPageCard
      key={spec.id}
      spec={spec}
      index={idx}
      inWindow={Math.abs(idx - activePage) <= RENDER_WINDOW * across}
      baseDoc={baseDoc}
      mergedDocs={mergedDocs}
      scale={renderScale}
      displayScale={displayScale}
      editing={editing}
      tool={tool}
      color={color}
      selectedAnn={selectedAnn}
      annotations={session.edits.annotations.filter((a) => a.pageId === spec.id)}
      formFields={spec.source === "base" ? session.formFields.filter((f) => f.pageIndex === spec.sourcePageIndex) : []}
      formValues={session.edits.formValues}
      matchedSpans={matchMaps.allByPage.get(spec.id) ?? emptySet}
      activeMatchSpans={matchMaps.activeByPage.get(spec.id) ?? emptySet}
      markups={markups.filter((m) => m.pageId === spec.id)}
      changes={annotEdits.filter((c) => c.pageId === spec.id)}
      locked={session.saving}
      canEditExisting={editing && !noMarkup}
      formsLocked={signed}
      linksLive={!editing || (tool === "select" && modHeld)}
      onLink={(action, doc, id) => void followLink(action, doc, id)}
      resolveLink={resolveLink}
      flash={flash}
      registerMarkupSource={registerMarkupSource}
      registerAnchorSource={registerAnchorSource}
      anchor={linkSel && linkSel.pageId === spec.id ? linkSel : null}
      onAnchorDone={onAnchorDone}
      onSelectAnn={setSelectedAnn}
      onAddMarkup={(m) => addPdfMarkup(key, m)}
      redactions={redactions.filter((m) => m.pageId === spec.id)}
      onAddRedaction={(rect) => markForRedaction(spec, [rect])}
      onRemoveRedaction={(id) => removeRedaction(key, id)}
      onUpdateMarkup={(id, patch, typing) => updatePdfMarkup(key, id, patch, typing)}
      onRemoveMarkup={(id) => removePdfMarkup(key, id)}
      onChangeExisting={(change, typing) => changePdfAnnotation(key, change, typing)}
      onToolDone={() => setTool("select")}
      onPageSize={recordPageSize}
      onAddAnn={(ann) => addPdfAnnotation(key, ann)}
      onUpdateAnn={(id, patch) => updatePdfAnnotation(key, id, patch)}
      onDeleteAnn={(id) => removePdfAnnotation(key, id)}
      onFormChange={(name, val) => setPdfFormValue(key, name, val)}
    />
  );

  const activeSpec = pages[activePage];
  // With two pages across, the buttons move by a row: one step lands on the next pair, not on the other page of this one.
  const activeRow = rowOfPage(rows, activePage);
  const emptySet: ReadonlySet<number> = new Set();

  return (
    <div className="pdf-shell" tabIndex={0} onKeyDown={onKeyDown}>
      <div className="pdf-toolbar" role="toolbar" aria-label="PDF controls">
        {!focusMode && (
          <>
            <button type="button" className={sidebar === "thumbs" ? "on" : ""} onClick={() => setSidebar(sidebar === "thumbs" ? null : "thumbs")} title="Pages">
              <Layers size="1em" aria-hidden /> Pages
            </button>
            <button type="button" className={sidebar === "comments" ? "on" : ""} onClick={() => setSidebar(sidebar === "comments" ? null : "comments")} title="Annotations: every comment and markup, by page">
              <MessageSquare size="1em" aria-hidden /> Annotations
            </button>
            {outline.length > 0 && (
              <button type="button" className={sidebar === "outline" ? "on" : ""} onClick={() => setSidebar(sidebar === "outline" ? null : "outline")}>Outline</button>
            )}
            <span className="canvas-sep" aria-hidden />
          </>
        )}
        <button type="button" onClick={() => navigate(-1)} disabled={!nav.current.canBack} aria-label="Back" title="Back to where you followed a link from (Alt+Left)"><ArrowLeft size="1em" aria-hidden /></button>
        <button type="button" onClick={() => navigate(1)} disabled={!nav.current.canForward} aria-label="Forward" title="Forward (Alt+Right)"><ArrowRight size="1em" aria-hidden /></button>
        <span className="canvas-sep" aria-hidden />
        <button type="button" onClick={() => jumpToPage(rows[activeRow - 1][0])} disabled={activeRow <= 0} aria-label="Previous page"><ChevronLeft size="1em" aria-hidden /></button>
        <span className="small muted">{pages.length ? `${activePage + 1} / ${pages.length}` : "-"}</span>
        <button type="button" onClick={() => jumpToPage(rows[activeRow + 1][0])} disabled={activeRow >= rows.length - 1} aria-label="Next page"><ChevronRight size="1em" aria-hidden /></button>
        <span className="canvas-sep" aria-hidden />
        <TabZoomControl tab={tab} paged />
        <span className="canvas-sep" aria-hidden />
        <select
          className="pdf-mode-select" aria-label="Page colour" title="Page colour: light, night or sepia (view only; the file, saves and thumbnails are not tinted)"
          value={mode} onChange={(e) => { const m = parseMode(e.target.value); if (m) chooseMode(m); }}
        >
          {READING_MODES.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
        </select>
        <select
          className="pdf-mode-select" aria-label="Page layout"
          title={area.w > 0 && area.w < SPREAD_MIN_WIDTH ? `Two pages across need a page area ${SPREAD_MIN_WIDTH} px wide` : "Pages across: one, or two (odd pages first, or with the cover alone)"}
          value={spreadSetting} onChange={(e) => { const v = parseSpread(e.target.value); if (v) usePdfView.getState().setSpread(v); }}
        >
          {SPREAD_MODES.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
        </select>
        {spreadSetting !== "none" && spread === "none" && (
          <span className="small muted pdf-layout-note" role="status">{pages.length > 1 ? "One page: the pane is too narrow for two" : "One page: only one page"}</span>
        )}
        <span className="canvas-sep" aria-hidden />
        <button type="button" onClick={copyHereLink} title="Copy a link to the selected text, or to this page, to paste into a note">
          <Link2 size="1em" aria-hidden /> Copy link
        </button>
        <button type="button" onClick={extractHere} title="Write the highlights, underlines, strikeouts and notes of the saved PDF into a note beside it, each with a link back">
          <NotebookPen size="1em" aria-hidden /> Extract
        </button>
        <button type="button" className={searchOpen ? "on" : ""} onClick={() => setSearchOpen(!searchOpen)} title="Find in PDF (Ctrl+F)">
          <Search size="1em" aria-hidden /> Find
        </button>
        {searchOpen && (
          <>
            <input
              className="pdf-search-input"
              autoFocus
              value={searchQuery}
              placeholder="Search text…"
              aria-label="Search PDF text"
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") { e.preventDefault(); stepMatch(e.shiftKey ? -1 : 1); }
                else if (e.key === "Escape") { e.preventDefault(); setSearchOpen(false); }
              }}
            />
            {searchQuery.trim() && (
              <>
                <span className="small muted" role="status">
                  {searchMatches.length ? `${matchCursor + 1} / ${searchMatches.length}` : "0 matches"}
                </span>
                <button type="button" disabled={!searchMatches.length} onClick={() => stepMatch(-1)} aria-label="Previous match" title="Previous match (Shift+Enter)">
                  <ChevronLeft size="0.9em" aria-hidden />
                </button>
                <button type="button" disabled={!searchMatches.length} onClick={() => stepMatch(1)} aria-label="Next match" title="Next match (Enter)">
                  <ChevronRight size="0.9em" aria-hidden />
                </button>
              </>
            )}
          </>
        )}
      </div>

      {editing && (
        <div className="pdf-toolbar pdf-edit-bar" role="toolbar" aria-label="PDF editing tools">
          <button type="button" onClick={() => undoPdf(key)} disabled={!session.past.length} title="Undo (Ctrl+Z)"><Undo2 size="1em" aria-hidden /></button>
          <button type="button" onClick={() => redoPdf(key)} disabled={!session.future.length} title="Redo (Ctrl+Y)"><Redo2 size="1em" aria-hidden /></button>
          <span className="canvas-sep" aria-hidden />
          <button type="button" className={tool === "select" ? "on" : ""} onClick={() => setTool("select")} title="Select (hold Ctrl or Cmd to follow a link)">Select</button>
          <button type="button" className={tool === "highlight" ? "on" : ""} disabled={noMarkup} onClick={() => chooseTool("highlight")} title={noMarkup ? CERTIFIED_REASON : "Highlight"}><Highlighter size="1em" aria-hidden /></button>
          <button type="button" className={tool === "underline" ? "on" : ""} disabled={noMarkup} onClick={() => chooseTool("underline")} title={noMarkup ? CERTIFIED_REASON : "Underline"}><Underline size="1em" aria-hidden /></button>
          <button type="button" className={tool === "strikeout" ? "on" : ""} disabled={noMarkup} onClick={() => chooseTool("strikeout")} title={noMarkup ? CERTIFIED_REASON : "Strikethrough"}><Strikethrough size="1em" aria-hidden /></button>
          <button type="button" className={tool === "note" ? "on" : ""} disabled={noMarkup} onClick={() => setTool("note")} title={noMarkup ? CERTIFIED_REASON : "Sticky note"}><StickyNote size="1em" aria-hidden /></button>
          <button type="button" className={tool === "textbox" ? "on" : ""} disabled={noMarkup} onClick={() => setTool("textbox")} title={noMarkup ? CERTIFIED_REASON : "Text box"}><Type size="1em" aria-hidden /></button>
          <button type="button" className={tool === "whiteout" ? "on" : ""} disabled={signed} onClick={() => setTool("whiteout")} title={lock("Cover with white box: hides text on screen and in print, but does not remove the text underneath; it can still be selected or extracted from the file. To remove content for good, use Redact")} aria-label="Cover with white box. The text underneath is not removed; use Redact to remove it."><Eraser size="1em" aria-hidden /> Cover with white box</button>
          <button type="button" className={`pdf-redact-tool${tool === "redact" ? " on" : ""}`} disabled={noMarkup} onClick={() => setTool("redact")} title={noMarkup ? "Redaction is not possible: the author certified this PDF so that no changes are allowed" : "Redact: drag over an area to mark it. When you apply the redactions, the text, picture pixels and drawings under every mark are removed from a new copy of the file, not just hidden"} aria-label="Mark an area for redaction. Applying removes what is under it."><ShieldX size="1em" aria-hidden /> Redact</button>
          <button type="button" className={tool === "ink" ? "on" : ""} disabled={noMarkup} onClick={() => setTool("ink")} title={noMarkup ? CERTIFIED_REASON : "Freehand draw"}><PenTool size="1em" aria-hidden /></button>
          <button type="button" className={tool === "rect" ? "on" : ""} disabled={signed} onClick={() => setTool("rect")} title={lock("Rectangle")}><Square size="1em" aria-hidden /></button>
          <button type="button" className={tool === "line" ? "on" : ""} disabled={signed} onClick={() => setTool("line")} title={lock("Line")}><Slash size="1em" aria-hidden /> Line</button>
          <button type="button" className={tool === "arrow" ? "on" : ""} disabled={signed} onClick={() => setTool("arrow")} title={signed ? SIGNED_REASON : undefined}>Arrow</button>
          <button type="button" disabled={signed} onClick={() => setShowSig(true)} title={signed ? SIGNED_REASON : undefined}>Signature</button>
          <button type="button" disabled={signed} onClick={() => imageInput.current?.click()} title={lock("Insert image")}><ImagePlus size="1em" aria-hidden /></button>
          <input ref={imageInput} type="file" accept="image/png,image/jpeg" hidden
            onChange={(ev) => { const f = ev.target.files?.[0]; ev.target.value = ""; if (f) void handleInsertImage(f); }} />
          <span className="canvas-sep" aria-hidden />
          {COLORS.map((hex) => (
            <button key={hex} type="button" className={`canvas-swatch${color === hex ? " on" : ""}`} style={{ background: hex }} title={`Color ${hex}`} onClick={() => handleColorPick(hex)} />
          ))}
          <span className="canvas-sep" aria-hidden />
          {activeSpec && (
            <>
              <button type="button" disabled={signed} onClick={() => rotatePdfPage(key, activeSpec.id, 270)} title={lock("Rotate page left")}><RotateCcw size="1em" aria-hidden /></button>
              <button type="button" disabled={signed} onClick={() => rotatePdfPage(key, activeSpec.id, 90)} title={lock("Rotate page right")}><RotateCw size="1em" aria-hidden /></button>
            </>
          )}
          <button type="button" disabled={signed} onClick={() => insertBlankPdfPage(key, activePage)} title={lock("Insert blank page")}><FilePlus size="1em" aria-hidden /> +Page</button>
          <button type="button" disabled={signed} onClick={() => void handleMergePdf()} title={lock("Merge another PDF")}><Files size="1em" aria-hidden /> Merge PDF…</button>
          <button type="button" onClick={() => void handleExtractPages()} title="Extract selected/current pages to a new PDF">Extract…</button>
        </div>
      )}
      {editing && (tool === "redact" || redactions.length > 0) && (
        <div className="pdf-redact-bar small" role="region" aria-label="Redaction">
          <ShieldX size="1em" aria-hidden />
          <span>
            {redactions.length === 0
              ? "Drag over an area to mark it for redaction, or select text and use Mark selected text. Nothing is removed until you apply the redactions."
              : `${redactions.length} ${redactions.length === 1 ? "mark" : "marks"} waiting. Nothing is removed from the file until you apply the redactions.`}
          </span>
          <span className="fill" />
          <button type="button" onClick={markSelectedText} title="Mark the text that is selected now">Mark selected text</button>
          <button type="button" disabled={!redactions.length} onClick={() => clearRedactions(key)} title="Take back every mark">Clear marks</button>
          <button type="button" className="primary pdf-redact-apply" disabled={!marked.marks.length || !session.baseBytes || !session.stamp || session.saving} onClick={() => setShowRedact(true)} title="Remove what is under the marks, in a new checked copy of the file">Apply redactions…</button>
        </div>
      )}
      {showRedact && session.baseBytes && session.stamp && (
        <RedactDialog
          file={file}
          bytes={session.baseBytes}
          stamp={session.stamp}
          marks={marked.marks}
          ignored={marked.ignored}
          signed={signed}
          dirty={isPdfDirty(session)}
          loose={isLoose(file)}
          onClose={() => setShowRedact(false)}
          onDone={() => clearRedactions(key)}
        />
      )}
      {editing && markups.length + annotEdits.length > 0 && (
        <details className="pdf-unsaved small" open>
          <summary>{markups.length + annotEdits.length} unsaved annotation {markups.length + annotEdits.length === 1 ? "change" : "changes"}</summary>
          <ul aria-label="Unsaved markup">
            {markups.map((m) => <li key={m.id}>{markupLabel(m, pages.findIndex((p) => p.id === m.pageId) + 1)}</li>)}
            {annotEdits.map((c) => <li key={c.id}>{editLabel(c, pages.findIndex((p) => p.id === c.pageId) + 1)}</li>)}
          </ul>
        </details>
      )}

      <div className="pdf-body">
        {shownSidebar && (
          <aside className={`pdf-sidebar${shownSidebar === "comments" ? " wide" : ""}`} aria-label={shownSidebar === "outline" ? "Outline" : shownSidebar === "comments" ? "Annotations" : "Pages"}>
            {shownSidebar === "comments" ? (
              <AnnotationList entries={listEntries} loading={listLoading} selected={editing ? selectedAnn : pickedKey} onPick={(e) => void pickEntry(e)} onCopyLink={copyEntryLink} onExtract={extractHere} onRefresh={refreshHere} />
            ) : shownSidebar === "outline" ? (
              <ul className="pdf-outline">
                {outline.map((item, i) => (
                  <li key={i} style={{ paddingLeft: `${item.depth * 0.75}rem` }}>
                    <button type="button" className="link" onClick={() => void openOutline(item)}>{item.title}</button>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="pdf-thumbs">
                {pages.map((p, idx) => (
                  <div key={p.id} className={`pdf-thumb-row${idx === activePage ? " on" : ""}`}>
                    {editing && (
                      <input
                        type="checkbox"
                        aria-label={`Select page ${idx + 1}`}
                        checked={selectedPageIds.has(p.id)}
                        onChange={(e) => setSelectedPageIds((prev) => {
                          const next = new Set(prev);
                          if (e.target.checked) next.add(p.id); else next.delete(p.id);
                          return next;
                        })}
                      />
                    )}
                    <button type="button" className="pdf-thumb-btn" onClick={() => jumpToPage(idx)}>
                      <PageThumb spec={p} baseDoc={baseDoc} mergedDocs={mergedDocs} queue={thumbQueue.current} pageCount={pages.length} />
                      <span>
                        Page {idx + 1}{p.source === "blank" ? " (blank)" : p.source === "merged" ? " (merged)" : ""}
                        {p.rotation ? ` · ${p.rotation}°` : ""}
                      </span>
                    </button>
                    {editing && (
                      <div className="pdf-thumb-ops">
                        <button type="button" disabled={signed || idx === 0} onClick={() => reorderPdfPages(key, idx, idx - 1)} title={lock("Move up")}><ArrowUp size="0.85em" aria-hidden /></button>
                        <button type="button" disabled={signed || idx === pages.length - 1} onClick={() => reorderPdfPages(key, idx, idx + 1)} title={lock("Move down")}><ArrowDown size="0.85em" aria-hidden /></button>
                        <button type="button" disabled={signed || pages.length <= 1} onClick={() => deletePdfPage(key, p.id)} title={lock("Delete page")}><Trash2 size="0.85em" aria-hidden /></button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </aside>
        )}

        <div className="pdf-pages-scroll" ref={scrollRef} data-pdf-mode={mode} onMouseUp={() => { if (isMarkupTool(tool)) applySelection(tool); }}>
          {!baseDoc && !loadError ? (
            <div className="center muted">Loading PDF pages…</div>
          ) : (
            spread === "none"
              ? pages.map((spec, idx) => renderCard(spec, idx))
              : rows.map((row) => <div key={pages[row[0]].id} className="pdf-spread-row">{row.map((i) => renderCard(pages[i], i))}</div>)
          )}
        </div>
      </div>

      {askUrl && (
        <Confirm
          title="Open email link" action="Open" message={<p>This PDF links to <code>{askUrl}</code>. Open it in your email app?</p>}
          onAnswer={(yes) => { const u = askUrl; setAskUrl(null); if (yes) openUrl(u).catch(() => toast("The link could not be opened.", "error")); }}
        />
      )}

      {showSig && (
        <SignatureModal
          onClose={() => setShowSig(false)}
          onApply={(dataUrl) => {
            setShowSig(false);
            const targetPage = pages[activePage] ?? pages[0];
            if (!targetPage) return;
            const sz = pageSizesRef.current.get(targetPage.id) ?? { w: 612, h: 792 };
            const pos = centeredBoxOnPage(sz.w, sz.h, 170, 70);
            const id = uid("sig");
            addPdfAnnotation(key, { id, pageId: targetPage.id, kind: "image", x: pos.x, y: pos.y, width: 170, height: 70, dataUrl });
            setSelectedAnn(id);
            setTool("select");
            toast("Signature placed on page. Drag to reposition or press Ctrl+S to save.");
          }}
        />
      )}
    </div>
  );
}
