// Zustand session store for open `.pdf` documents: binary load, non-destructive edits with undo/redo,
// lazy dynamic loading of `pdfWriter`/`pdf-lib` (never on startup path), in-flight save edit retention,
// move retargeting, tab-close eviction, and atomic SHA-256 save.
import { create } from "zustand";
import { docKey, movedPath, type FileRef } from "../../documents/keys";
import { appendPdfMarkup, pdfAnnotate, pdfBytes, pdfMeta, restorePdfVersion, savePdfBytes, type NewPdfAnnotation } from "../../lib/pdf";
import type { Stamp } from "../../lib/notebooks";
import { useWorkspace } from "../../workspace/store";
import { annotTarget, markupOpacity } from "./markup";
import { toast } from "../../ui/toast";
import { deletePdfDraft, draftFits, fromBase64, getPdfDraft, putPdfDraft, sameFile, type PdfDraft } from "./pdfDraft";
import type { PdfPlace } from "./pdfAnchor";
import type { PdfAnnotEdit, PdfAnnotation, PdfEdits, PdfFormFieldInfo, PdfMarkup, PdfPageSpec } from "./pdfWriter";

export type PdfStatus = "loading" | "clean" | "dirty" | "saving" | "stale" | "readOnly" | "error";

export interface PdfSession {
  status: PdfStatus;
  saving: boolean;
  rev: number;
  baseBytes: Uint8Array | null;
  mergedSources: Uint8Array[];
  stamp: Stamp | null;
  readOnly: string | null;
  encrypted: boolean;
  tooLarge: boolean;
  /** The file has a digital signature: edits that need a full rewrite are refused, annotations are appended. */
  signed: boolean;
  /** DocMDP permission of a certifying signature: 1 and 2 forbid new annotations. */
  certified: 1 | 2 | 3 | null;
  /** Pages the file had when it was opened, to tell whether the page list was changed. */
  basePages: number;
  /** Markups already appended to the file by a save that edits overlapped; the next save does not append them again. */
  savedMarkups: string[];
  formFields: PdfFormFieldInfo[];
  edits: PdfEdits;
  past: PdfEdits[];
  future: PdfEdits[];
  version: number;
  /** Names the typing that made the last edit: further typing in the same field extends that edit instead of adding an undo step each. */
  typing?: string | null;
  /** Said above the PDF: unsaved changes came back from a draft (PDF-2 Stage C). */
  notice?: string | null;
  /** A draft made against another version of the file: restoring it or discarding it is the user's choice. */
  draftOffer?: PdfDraft | null;
  /** Why the unsaved changes are not being kept as a draft (too large, or the write failed). */
  draftWarn?: string | null;
  /** Why the offered draft cannot be applied to the file as it is now. */
  offerWhy?: string | null;
  /** The file the edits are made against (the one `baseBytes` is). It is `stamp` until a save ends while the user went on editing: the
   *  stamp then moves to the saved file but the edits still start from the old one, and a draft is stamped with this. */
  draftStamp?: Stamp | null;
  /** Areas marked for redaction (PDF-3 Stage D). Not edits: they do not make the file dirty, are not saved in a draft and go when the file
   *  is read again. Nothing is removed from the PDF until the marks are applied. */
  redactions?: RedactMark[];
  error: string | null;
}

/** An area marked for redaction on a page of the file as it is on disk: `page` counts from 1, `rect` is `[x1, y1, x2, y2]` in user space. */
export interface RedactMark {
  id: string;
  /** The page card the mark was drawn on (`base-N`). */
  pageId: string;
  page: number;
  rect: [number, number, number, number];
}

const emptyEdits = (): PdfEdits => ({ pages: [], annotations: [], markups: [], annotEdits: [], formValues: {} });

const initial: PdfSession = {
  status: "loading",
  saving: false,
  rev: 0,
  baseBytes: null,
  mergedSources: [],
  stamp: null,
  readOnly: null,
  encrypted: false,
  tooLarge: false,
  signed: false,
  certified: null,
  basePages: 0,
  savedMarkups: [],
  formFields: [],
  edits: emptyEdits(),
  past: [],
  future: [],
  version: 0,
  error: null,
};

interface PdfStoreState {
  sessions: Record<string, PdfSession>;
  refs: Record<string, FileRef>;
  /** Where a link asked a PDF tab to open (a page, and a selection or annotation on it); the viewer takes it once it has drawn the pages. */
  goto: Record<string, PdfPlace>;
}

export const usePdfStore = create<PdfStoreState>(() => ({ sessions: {}, refs: {}, goto: {} }));

/** Ask the viewer of `ref` to show `place` (a page from 1, or a full place), now or when it opens. */
export function requestPdfPage(ref: FileRef, place: number | PdfPlace) {
  const at = typeof place === "number" ? { page: place } : place;
  usePdfStore.setState((s) => ({ goto: { ...s.goto, [pdfKey(ref)]: at } }));
}

/** Show `place` of the PDF tab `tab`: History and Hex do not draw pages, so such a tab goes back to View first. */
export function showPdfPage(tab: { id: string; file?: FileRef; mode?: string }, place: number | PdfPlace) {
  if (!tab.file) return;
  if (tab.mode === "history" || tab.mode === "hex") useWorkspace.getState().updateTab(tab.id, { mode: "preview" });
  requestPdfPage(tab.file, place);
}

/** The viewer has acted on the request for `key`. */
export function clearPdfPage(key: string) {
  usePdfStore.setState((s) => {
    if (!(key in s.goto)) return s;
    const { [key]: _gone, ...goto } = s.goto;
    return { goto };
  });
}

export const pdfKey = (ref: FileRef) => docKey({ kind: "file", file: ref });
const MAX_UNDO = 100;
const inFlightSaves = new Map<string, Promise<boolean>>();

export function isPdfDirty(s: PdfSession | undefined): boolean {
  return !!s && (s.status === "dirty" || s.status === "stale");
}

function syncDirty(key: string, dirty: boolean) {
  const ws = useWorkspace.getState();
  for (const pane of ws.panes) {
    for (const tab of pane.tabs) {
      if (tab.kind === "file" && tab.file && pdfKey(tab.file) === key) {
        if (!!ws.dirty[tab.id] !== dirty) ws.setDirty(tab.id, dirty);
      }
    }
  }
}

function setSession(key: string, fn: (cur: PdfSession) => PdfSession) {
  usePdfStore.setState((s) => {
    const prev = s.sessions[key] ?? initial;
    const next = fn(prev);
    syncDirty(key, isPdfDirty(next));
    return { sessions: { ...s.sessions, [key]: next } };
  });
}

export async function openPdf(ref: FileRef, force = false): Promise<void> {
  watchDrafts();
  const key = pdfKey(ref);
  usePdfStore.setState((s) => ({ refs: { ...s.refs, [key]: ref } }));
  const cur = usePdfStore.getState().sessions[key];
  if (!force && cur && cur.status !== "error") return;
  // Reloading a session with unsaved changes (after a save, or Reload from disk) ends them, and so their draft.
  // (An offered draft is not theirs: it stays until the user applies or discards it.)
  if (cur && isPdfDirty(cur)) dropDraft(key, ref);
  const fresh = !cur;
  setSession(key, (p) => ({ ...p, status: "loading", saving: false, error: null }));
  try {
    const meta = await pdfMeta(ref.notebook, ref.path);
    if (!usePdfStore.getState().refs[key]) return;
    if (meta.tooLarge) {
      setSession(key, (p) => ({
        ...p,
        status: "readOnly",
        saving: false,
        baseBytes: null,
        mergedSources: [],
        stamp: { sha256: meta.sha256, size: meta.size, mtimeMs: meta.mtimeMs },
        readOnly: "This PDF is larger than 64 MB, so it opens read-only via range streaming.",
        tooLarge: true,
        signed: false,
        certified: null,
        basePages: 0,
        savedMarkups: [],
        encrypted: false,
        formFields: [],
        edits: emptyEdits(),
        past: [],
        future: [],
        version: p.version + 1,
        error: null,
      }));
      return;
    }
    const [bytes, { initPdfPages }] = await Promise.all([
      pdfBytes(ref.notebook, ref.path),
      import("./pdfWriter"),
    ]);
    const info = await initPdfPages(bytes);
    if (!usePdfStore.getState().refs[key]) return;
    const ro = meta.readOnly ?? (info.encrypted ? "This PDF is password-protected or encrypted, so editing is disabled." : null);
    setSession(key, (p) => ({
      status: ro ? "readOnly" : "clean",
      saving: false,
      rev: p.rev,
      baseBytes: bytes,
      mergedSources: [],
      stamp: { sha256: meta.sha256, size: meta.size, mtimeMs: meta.mtimeMs },
      readOnly: ro,
      encrypted: info.encrypted,
      tooLarge: false,
      signed: !!meta.signed,
      certified: meta.certified ?? null,
      basePages: info.pages.length,
      savedMarkups: [],
      formFields: info.formFields,
      // `formValues` stays empty until the user explicitly modifies a field so untouched fields are never rewritten.
      edits: { pages: info.pages, annotations: [], markups: [], annotEdits: [], formValues: {} },
      past: [],
      future: [],
      version: p.version + 1,
      notice: null,
      draftOffer: p.draftOffer ?? null,
      offerWhy: p.draftOffer ? p.offerWhy ?? null : null,
      draftWarn: null,
      draftStamp: { sha256: meta.sha256, size: meta.size, mtimeMs: meta.mtimeMs },
      error: null,
    }));
    if (fresh && !ro) await meetDraft(key, ref);
  } catch (e) {
    if (!usePdfStore.getState().refs[key]) return;
    setSession(key, (p) => ({ ...p, status: "error", saving: false, error: e instanceof Error ? e.message : String(e) }));
  }
}

// ---- Drafts of unsaved edits (PDF-2 Stage C) ----

const DRAFT_DELAY_MS = 1000;
const draftTimers = new Map<string, ReturnType<typeof setTimeout>>();
const draftRevs = new Map<string, number>();
let watching = false;

const timeOf = (iso: string) => (iso ? new Date(iso).toLocaleString() : "an earlier session");

const pendingWrites = new Map<string, Promise<string | null>>();
/** The edits object last written for each PDF, so an unchanged session is not written again. */
const writtenRevs = new Map<string, PdfEdits>();

/** The edits of `key` are written now (when they are not already) after any write under way, and the write is waited for. Resolves to why
 *  the changes are not kept as a draft, or null. */
export function flushPdfDraft(key: string): Promise<string | null> {
  clearTimeout(draftTimers.get(key));
  draftTimers.delete(key);
  const run = (pendingWrites.get(key) ?? Promise.resolve(null)).then(() => writeDraftNow(key));
  pendingWrites.set(key, run);
  void run.finally(() => { if (pendingWrites.get(key) === run) pendingWrites.delete(key); });
  return run;
}

async function writeDraftNow(key: string): Promise<string | null> {
  const { sessions, refs } = usePdfStore.getState();
  const s = sessions[key], ref = refs[key];
  if (!s || !ref || !s.stamp || !isPdfDirty(s)) return null;
  // The draft on disk is the one the user has yet to restore or discard: it is not written over.
  if (s.draftOffer) {
    const why = "Restore or discard the earlier unsaved changes first: until then these changes are not kept as a draft.";
    if (s.draftWarn !== why) setSession(key, (p) => ({ ...p, draftWarn: why }));
    return why;
  }
  if (writtenRevs.get(key) === s.edits && !s.draftWarn) return null;
  try {
    await putPdfDraft(ref, { stamp: s.draftStamp ?? s.stamp, edits: s.edits, mergedSources: s.mergedSources, savedMarkups: s.savedMarkups });
    writtenRevs.set(key, s.edits);
    if (usePdfStore.getState().sessions[key]?.draftWarn) setSession(key, (p) => ({ ...p, draftWarn: null }));
    return null;
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    writtenRevs.delete(key);
    if (usePdfStore.getState().sessions[key] && usePdfStore.getState().sessions[key].draftWarn !== why) setSession(key, (p) => ({ ...p, draftWarn: why }));
    return why;
  }
}

/** The edits of every unsaved PDF are written and every write under way is waited for (a quit, a window closing). Returns a line for each
 *  PDF whose changes could not be kept. */
export async function flushPdfDrafts(): Promise<string[]> {
  const { sessions, refs } = usePdfStore.getState();
  const lines: string[] = [];
  await Promise.all(Object.keys(sessions).filter((key) => isPdfDirty(sessions[key])).map(async (key) => {
    const why = await flushPdfDraft(key);
    if (why) lines.push(`${refs[key]?.path ?? key}: ${why}`);
  }));
  return lines;
}

/** The edits of `key` are over (saved, reloaded or discarded): its draft goes, and a write waiting for it is cancelled. A draft the user has
 *  yet to apply or discard is not the edits' own and stays. */
function dropDraft(key: string, ref: FileRef) {
  if (usePdfStore.getState().sessions[key]?.draftOffer) return;
  clearTimeout(draftTimers.get(key));
  draftTimers.delete(key);
  draftRevs.delete(key);
  writtenRevs.delete(key);
  void deletePdfDraft(ref);
}

/** Closing the tab with Discard: the changes and their draft are gone, so they do not come back at the next open. */
export function discardPdfEdits(ref: FileRef) {
  const key = pdfKey(ref);
  clearTimeout(draftTimers.get(key));
  draftTimers.delete(key);
  draftRevs.delete(key);
  writtenRevs.delete(key);
  void deletePdfDraft(ref);
  usePdfStore.setState((st) => {
    const sessions = { ...st.sessions }, refs = { ...st.refs };
    delete sessions[key];
    delete refs[key];
    return { sessions, refs };
  });
}

/** Keep the edits of every session as a draft, 1 second after the last change. Started by the first open. */
function watchDrafts() {
  if (watching) return;
  watching = true;
  usePdfStore.subscribe((state) => {
    for (const [key, s] of Object.entries(state.sessions)) {
      if (!isPdfDirty(s)) { draftRevs.delete(key); continue; }
      if (draftRevs.get(key) === s.rev) continue;
      draftRevs.set(key, s.rev);
      clearTimeout(draftTimers.get(key));
      draftTimers.set(key, setTimeout(() => void flushPdfDraft(key), DRAFT_DELAY_MS));
    }
  });
  if (typeof window !== "undefined") window.addEventListener("pagehide", () => void flushPdfDrafts());
}

/** A PDF opened for the first time in this run: a draft made against this very file comes back as unsaved changes, with a notice; one made
 *  against another version of the file is offered, never applied. */
async function meetDraft(key: string, ref: FileRef) {
  const draft = await getPdfDraft(ref);
  const s = usePdfStore.getState().sessions[key];
  if (!draft || !s || !s.stamp || !usePdfStore.getState().refs[key]) return;
  if (sameFile(draft.stamp, s.stamp) && draftFits(draft, s.basePages) && !isPdfDirty(s)) {
    setSession(key, (p) => ({
      ...p, edits: draft.edits, mergedSources: draft.merged.map(fromBase64), savedMarkups: draft.savedMarkups, status: "dirty", rev: p.rev + 1, past: [], future: [],
      notice: `Unsaved changes from ${timeOf(draft.savedAt)} came back.`,
    }));
  } else {
    setSession(key, (p) => ({ ...p, draftOffer: draft }));
  }
}

/** The notice above the PDF is read. */
export function dismissPdfNotice(key: string) {
  setSession(key, (p) => ({ ...p, notice: null }));
}

/** Use the draft the offer holds on the file as it is now. Only markup, flattened tools and form values go onto a changed file, on the pages
 *  it has: the page list stays the file's own. Page edits are refused (they would replace the pages the file has now), and so are changes
 *  on pages the file no longer has; the offer and its draft stay, and the reason is shown. Changes to annotations already in the file are
 *  left out (they name objects of the older file). */
export function restorePdfOffer(key: string) {
  const s = usePdfStore.getState().sessions[key];
  const draft = s?.draftOffer;
  if (!s || !draft || isPdfDirty(s)) return;
  const refuse = (why: string) => setSession(key, (p) => ({ ...p, offerWhy: why }));
  if (!draft.edits.pages.every((p, i) => p.source === "base" && p.sourcePageIndex === i && p.rotation === 0)) {
    refuse("These changes include page edits (pages moved, rotated, deleted, added or merged). They cannot be applied to a file that has changed, because the page list would replace the one the file has now. Discard them to continue.");
    return;
  }
  const pageIds = new Set(s.edits.pages.map((p) => p.id));
  if ([...draft.edits.annotations, ...(draft.edits.markups ?? [])].some((a) => !pageIds.has(a.pageId))) {
    refuse("Some of these changes are on pages this file no longer has, so they cannot be applied. Discard them to continue.");
    return;
  }
  const fields = new Set(s.formFields.map((f) => f.name));
  const formValues = Object.fromEntries(Object.entries(draft.edits.formValues).filter(([name]) => fields.has(name)));
  const left = (draft.edits.annotEdits ?? []).length;
  setSession(key, (p) => ({
    ...p, draftOffer: null, offerWhy: null, draftWarn: null, edits: { ...p.edits, annotations: draft.edits.annotations, markups: draft.edits.markups ?? [], formValues, annotEdits: [] },
    savedMarkups: [], status: "dirty", rev: p.rev + 1, past: [], future: [],
    notice: `Unsaved changes from ${timeOf(draft.savedAt)} were applied to the changed file.${left ? ` ${left} change${left === 1 ? "" : "s"} to annotations already in the file ${left === 1 ? "was" : "were"} left out.` : ""}`,
  }));
}

/** Throw away the draft of the offer (or, with `clear` false, only its draft file: the caller has set its own notice). */
export function discardPdfOffer(key: string, clear = true) {
  const ref = usePdfStore.getState().refs[key];
  draftRevs.delete(key);
  writtenRevs.delete(key);
  if (clear) setSession(key, (p) => ({ ...p, draftOffer: null, offerWhy: null, draftWarn: null, notice: null }));
  if (ref) void deletePdfDraft(ref);
}

/** Throw away the changes that came back from a draft: the file is read again and the draft deleted. */
export async function discardPdfRestored(key: string) {
  const ref = usePdfStore.getState().refs[key];
  if (ref) await openPdf(ref, true);
}

export function mutatePdf(key: string, fn: (edits: PdfEdits) => PdfEdits, typing: string | null = null) {
  setSession(key, (p) => {
    if (p.status === "readOnly" || p.status === "loading" || p.status === "error") return p;
    const nextEdits = fn(p.edits);
    if (nextEdits === p.edits) return p;
    const past = typing && p.typing === typing && p.past.length ? p.past : [...p.past, p.edits].slice(-MAX_UNDO);
    // A new edit ends the recovery notice: its buttons would otherwise throw the new edit away too.
    return { ...p, edits: nextEdits, past, future: [], rev: p.rev + 1, status: "dirty", error: null, typing, notice: null };
  });
}

export function addPdfAnnotation(key: string, ann: PdfAnnotation) {
  mutatePdf(key, (e) => ({ ...e, annotations: [...e.annotations, ann] }));
}

/** A text markup made from a selection, a freehand drawing, a sticky note or a text box: it is saved as a real annotation, appended to the file. */
export function addPdfMarkup(key: string, markup: PdfMarkup) {
  mutatePdf(key, (e) => ({ ...e, markups: [...(e.markups ?? []), markup] }));
}

/** Mark areas for redaction. Marks are not edits: no undo step, no dirty file, no draft. */
export function addRedactions(key: string, marks: RedactMark[]) {
  if (!marks.length) return;
  setSession(key, (p) => (p.status === "loading" || p.status === "error" ? p : { ...p, redactions: [...(p.redactions ?? []), ...marks] }));
}

export function removeRedaction(key: string, id: string) {
  setSession(key, (p) => ((p.redactions ?? []).some((m) => m.id === id) ? { ...p, redactions: (p.redactions ?? []).filter((m) => m.id !== id) } : p));
}

export function clearRedactions(key: string) {
  setSession(key, (p) => ((p.redactions ?? []).length ? { ...p, redactions: [] } : p));
}

/** While a save is in flight the pending annotations are locked: the save records each as written, so a later change to one would be
 *  filtered out of the next save and lost on the reload. The viewer shows them read-only meanwhile. */
const isSaving = (key: string) => !!usePdfStore.getState().sessions[key]?.saving;

/** Change a pending annotation (its text, colour or place). */
export function updatePdfMarkup(key: string, id: string, patch: Partial<PdfMarkup>, typing: string | null = null) {
  if (isSaving(key)) return;
  mutatePdf(key, (e) => {
    if (!(e.markups ?? []).some((m) => m.id === id)) return e;
    return { ...e, markups: (e.markups ?? []).map((m) => (m.id === id ? { ...m, ...patch } : m)) };
  }, typing);
}

export function removePdfMarkup(key: string, id: string) {
  if (isSaving(key)) return;
  mutatePdf(key, (e) => ((e.markups ?? []).some((m) => m.id === id) ? { ...e, markups: (e.markups ?? []).filter((m) => m.id !== id) } : e));
}

let editSeq = 0;

/** Change or delete an annotation that is already in the file. One entry stays for each annotation: a later change merges into it, and a
 *  delete replaces it. The file is not touched until the save appends the new version. */
export function changePdfAnnotation(key: string, change: Omit<PdfAnnotEdit, "eid" | "created">, typing: string | null = null) {
  mutatePdf(key, (e) => {
    const list = e.annotEdits ?? [];
    const old = list.find((x) => x.id === change.id);
    const entry: PdfAnnotEdit = { ...(change.delete ? {} : old), ...change, eid: `edit-${Date.now().toString(36)}-${++editSeq}`, created: new Date().toISOString() };
    return { ...e, annotEdits: old ? list.map((x) => (x.id === change.id ? entry : x)) : [...list, entry] };
  }, typing);
}

export function updatePdfAnnotation(key: string, id: string, patch: Partial<PdfAnnotation>) {
  mutatePdf(key, (e) => ({
    ...e,
    annotations: e.annotations.map((a) => (a.id === id ? ({ ...a, ...patch } as PdfAnnotation) : a)),
  }));
}

export function removePdfAnnotation(key: string, id: string) {
  mutatePdf(key, (e) => (e.annotations.some((a) => a.id === id) ? { ...e, annotations: e.annotations.filter((a) => a.id !== id) } : e));
}

export function setPdfFormValue(key: string, name: string, value: string | boolean | string[]) {
  mutatePdf(key, (e) => ({ ...e, formValues: { ...e.formValues, [name]: value } }));
}

export function rotatePdfPage(key: string, pageId: string, delta: 90 | 270) {
  mutatePdf(key, (e) => ({
    ...e,
    pages: e.pages.map((p) => (p.id === pageId ? { ...p, rotation: (((p.rotation + delta) % 360) as 0 | 90 | 180 | 270) } : p)),
  }));
}

export function reorderPdfPages(key: string, fromIdx: number, toIdx: number) {
  mutatePdf(key, (e) => {
    if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0 || fromIdx >= e.pages.length || toIdx >= e.pages.length) return e;
    const pages = [...e.pages];
    const [moved] = pages.splice(fromIdx, 1);
    pages.splice(toIdx, 0, moved);
    return { ...e, pages };
  });
}

export function deletePdfPage(key: string, pageId: string) {
  mutatePdf(key, (e) => {
    if (e.pages.length <= 1) return e;
    return { ...e, pages: e.pages.filter((p) => p.id !== pageId), annotations: e.annotations.filter((a) => a.pageId !== pageId), markups: (e.markups ?? []).filter((m) => m.pageId !== pageId), annotEdits: (e.annotEdits ?? []).filter((x) => x.pageId !== pageId) };
  });
}

export function insertBlankPdfPage(key: string, afterIndex: number) {
  mutatePdf(key, (e) => {
    const pages = [...e.pages];
    const blank: PdfPageSpec = { id: `blank-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`, source: "blank", rotation: 0 };
    pages.splice(Math.min(pages.length, afterIndex + 1), 0, blank);
    return { ...e, pages };
  });
}

export async function mergePdfBytes(key: string, otherBytes: Uint8Array): Promise<number> {
  const { initPdfPages } = await import("./pdfWriter");
  const info = await initPdfPages(otherBytes);
  if (info.encrypted) throw new Error("Cannot merge a password-protected PDF");
  setSession(key, (p) => {
    if (p.status === "readOnly") return p;
    const mergedIndex = p.mergedSources.length;
    const added: PdfPageSpec[] = info.pages.map((_, idx) => ({
      id: `merged-${mergedIndex}-${idx}-${Date.now().toString(36)}`,
      source: "merged",
      mergedIndex,
      sourcePageIndex: idx,
      rotation: 0,
    }));
    const past = [...p.past, p.edits].slice(-MAX_UNDO);
    return {
      ...p,
      mergedSources: [...p.mergedSources, otherBytes],
      edits: { ...p.edits, pages: [...p.edits.pages, ...added] },
      past,
      future: [],
      rev: p.rev + 1,
      status: "dirty",
      error: null,
      notice: null,
    };
  });
  return info.pages.length;
}

export function undoPdf(key: string) {
  setSession(key, (p) => {
    if (!p.past.length) return p;
    const prev = p.past[p.past.length - 1];
    return { ...p, edits: prev, past: p.past.slice(0, -1), future: [p.edits, ...p.future], rev: p.rev + 1, status: "dirty", typing: null };
  });
}

export function redoPdf(key: string) {
  setSession(key, (p) => {
    if (!p.future.length) return p;
    const next = p.future[0];
    return { ...p, edits: next, past: [...p.past, p.edits], future: p.future.slice(1), rev: p.rev + 1, status: "dirty", typing: null };
  });
}

/** Do the edits need a full rewrite of the file (flattened tools, form values, page changes), as opposed to markup, which is appended? */
export function needsRewrite(edits: PdfEdits, basePages: number): boolean {
  const pagesKept = edits.pages.length === basePages && edits.pages.every((p, i) => p.source === "base" && p.sourcePageIndex === i && p.rotation === 0);
  return edits.annotations.length > 0 || Object.keys(edits.formValues).length > 0 || !pagesKept;
}

export const SIGNED_REASON = "This PDF has a digital signature. Changing pages or adding flattened content would invalidate it. Annotations can still be added.";

/** Existing annotations are found by object number, and a rewrite renumbers the objects: the two cannot share a save. */
export const CHANGES_NEED_OWN_SAVE = "Changes to annotations already in the file cannot be saved together with page edits or flattened content. Save one of them first.";

/** An overwrite after another app rewrote the file would aim object numbers of the old file at the new one. */
export const CHANGES_NEED_RELOAD = "Another program changed this file, and the annotations you changed may no longer be the same objects in it. Reload the file and redo those changes.";

/** Is every annotation the changes name, by object number, the same annotation (same page, subtype and rectangle) in the new bytes as in the old? */
async function changeTargetsUnchanged(oldBytes: Uint8Array, newBytes: Uint8Array, changes: PdfAnnotEdit[], pages: PdfPageSpec[]): Promise<boolean> {
  const { openPdfJsDocument } = await import("../../lib/pdfjs");
  const tasks: { destroy(): Promise<void> }[] = [];
  try {
    const open = async (bytes: Uint8Array) => {
      const task = await openPdfJsDocument({ data: bytes.slice(), enableXfa: false });
      tasks.push(task);
      return task.promise;
    };
    const [before, after] = [await open(oldBytes), await open(newBytes)];
    for (const c of changes) {
      const index = pages.find((p) => p.id === c.pageId)?.sourcePageIndex;
      if (index === undefined || index >= before.numPages || index >= after.numPages) return false;
      const find = async (doc: typeof before) => {
        const list = (await (await doc.getPage(index + 1)).getAnnotations({ intent: "display" })) as { id: string; subtype: string; rect: number[] }[];
        return list.find((a) => a.id === c.id);
      };
      const [was, now] = [await find(before), await find(after)];
      if (!was || !now || was.subtype !== now.subtype || was.rect.length !== now.rect.length || was.rect.some((v, i) => Math.abs(v - now.rect[i]) > 0.01)) return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    await Promise.all(tasks.map((t) => t.destroy().catch(() => undefined)));
  }
}

export const CERTIFIED_REASON = "This PDF is certified: its author allows no changes, so annotations cannot be added.";

/** A certifying signature with permission 1 or 2 forbids new annotations. */
export const forbidsMarkup = (certified: 1 | 2 | 3 | null | undefined) => certified === 1 || certified === 2;

/** The bytes of the file as the session would save them, for "Save a copy as": the flattened edits, then the markup appended to those
 *  bytes (so a signed file with only markup stays a byte-exact prefix). */
export async function pdfBytesWithEdits(s: PdfSession): Promise<Uint8Array> {
  if (!s.baseBytes) throw new Error("This PDF is not open");
  let bytes = s.baseBytes;
  const changes = s.edits.annotEdits ?? [];
  if (needsRewrite(s.edits, s.basePages)) {
    if (changes.length) throw new Error(CHANGES_NEED_OWN_SAVE);
    bytes = await (await import("./pdfWriter")).applyPdfEdits(bytes, s.mergedSources, s.edits);
  }
  const payload = markupPayload(s.edits, s.edits.markups ?? [], changes);
  return payload.length ? appendPdfMarkup(bytes, payload) : bytes;
}

/** The pending annotations and changes as `pdf_annotate` takes them; the page index is the page's place in the saved file. */
export function markupPayload(edits: PdfEdits, markups: PdfMarkup[], changes: PdfAnnotEdit[] = []): NewPdfAnnotation[] {
  const out: NewPdfAnnotation[] = [];
  for (const m of markups) {
    const page = edits.pages.findIndex((p) => p.id === m.pageId);
    if (page < 0) continue;
    const base = { page, subtype: m.subtype, color: m.color, opacity: m.opacity, created: m.created, id: m.id };
    if (m.subtype === "Ink") out.push({ ...base, inkList: m.ink ?? [], width: m.width });
    else if (m.subtype === "Text") out.push({ ...base, rect: m.rect, contents: m.text });
    // A text box with no text is not saved: the writer refuses one.
    else if (m.subtype === "FreeText") { if (m.text.trim()) out.push({ ...base, rect: m.rect, contents: m.text, fontSize: m.fontSize }); }
    else out.push({ ...base, quadPoints: m.quads });
  }
  for (const c of changes) {
    const page = edits.pages.findIndex((p) => p.id === c.pageId);
    const target = annotTarget(c.id);
    if (page < 0 || target === null) continue;
    const out1: NewPdfAnnotation = { page, subtype: c.subtype, target, created: c.created };
    if (c.delete) out1.delete = true;
    if (c.contents !== undefined) out1.contents = c.contents;
    if (c.color) {
      out1.color = c.color;
      if (c.subtype === "Highlight") out1.opacity = markupOpacity("Highlight", c.color);
    }
    if (c.rect) out1.rect = c.rect;
    out.push(out1);
  }
  return out;
}

export async function savePdfSession(key: string, opts: { forceOverwrite?: boolean; flattenForm?: boolean } = {}): Promise<boolean> {
  const state = usePdfStore.getState();
  const s = state.sessions[key];
  const ref = state.refs[key];
  if (!s || !ref || !s.baseBytes || !s.stamp || s.saving) return false;
  if (s.status !== "dirty" && !(opts.forceOverwrite && s.status === "stale") && !opts.flattenForm) return false;

  const task = (async (): Promise<boolean> => {
    let pre = s.stamp!;
    if (opts.forceOverwrite) {
      try {
        const fresh = await pdfMeta(ref.notebook, ref.path);
        pre = { sha256: fresh.sha256, size: fresh.size, mtimeMs: fresh.mtimeMs };
        const changed = s.edits.annotEdits ?? [];
        if (changed.length && s.baseBytes && !(await changeTargetsUnchanged(s.baseBytes, await pdfBytes(ref.notebook, ref.path), changed, s.edits.pages))) {
          setSession(key, (p) => ({ ...p, error: CHANGES_NEED_RELOAD }));
          return false;
        }
      } catch (e) {
        setSession(key, (p) => ({ ...p, saving: false, error: e instanceof Error ? e.message : String(e) }));
        return false;
      }
    }
    const latest = usePdfStore.getState().sessions[key];
    if (!latest || !latest.baseBytes) return false;
    const saveRev = latest.rev;
    const baseBytes = latest.baseBytes;
    const merged = latest.mergedSources;
    const edits: PdfEdits = opts.flattenForm ? { ...latest.edits, flattenForm: true } : latest.edits;
    // Flattened edits need a full rewrite; markup is appended (to the rewritten bytes when there is a rewrite), so an annotation is always the last revision.
    const rewrite = !!opts.flattenForm || needsRewrite(edits, latest.basePages);
    if (latest.signed && rewrite) {
      setSession(key, (p) => ({ ...p, error: SIGNED_REASON }));
      return false;
    }
    const markups = edits.markups ?? [];
    const changes = edits.annotEdits ?? [];
    if (rewrite && changes.length) {
      setSession(key, (p) => ({ ...p, error: CHANGES_NEED_OWN_SAVE }));
      return false;
    }
    const append = rewrite ? markups : markups.filter((m) => !latest.savedMarkups.includes(m.id));
    const appendChanges = changes.filter((c) => !latest.savedMarkups.includes(c.eid));
    const payload = markupPayload(edits, append, appendChanges);
    if ((append.length || appendChanges.length) && forbidsMarkup(latest.certified)) {
      setSession(key, (p) => ({ ...p, error: CERTIFIED_REASON }));
      return false;
    }
    if (!rewrite && !payload.length) {
      // Nothing to write (markup made and undone): the session is clean again. Markup that an earlier save appended needs a reload.
      if (latest.savedMarkups.length || latest.status === "stale") await openPdf(ref, true);
      else {
        setSession(key, (p) => (p.rev === saveRev ? { ...p, status: "clean", error: null } : p));
        if (usePdfStore.getState().sessions[key]?.status === "clean") dropDraft(key, ref);
      }
      return true;
    }
    setSession(key, (p) => ({ ...p, saving: true, error: null }));
    try {
      let stamp = pre;
      const failed = (outcome: { status: string }): boolean => {
        if (outcome.status === "stale") setSession(key, (p) => ({ ...p, saving: false, status: "stale", stamp }));
        else setSession(key, (p) => ({ ...p, saving: false, status: "dirty", stamp, error: "The PDF file was deleted or moved on disk." }));
        return false;
      };
      if (rewrite) {
        // Flattened edits and markup replace the file once: Rust appends the markup to the rewritten bytes before it saves, so a failed
        // append leaves the file as it was. The markup is the last revision.
        const { applyPdfEdits } = await import("./pdfWriter");
        const outBytes = await applyPdfEdits(baseBytes, merged, edits);
        const outcome = await savePdfBytes(ref.notebook, ref.path, outBytes, pre, "you", payload);
        if (outcome.status !== "saved") return failed(outcome);
        stamp = { sha256: outcome.sha256, size: outcome.size, mtimeMs: outcome.mtimeMs };
      } else {
        const outcome = await pdfAnnotate(ref.notebook, ref.path, stamp, payload, "you");
        if (outcome.status !== "saved") return failed(outcome);
        stamp = { sha256: outcome.sha256, size: outcome.size, mtimeMs: outcome.mtimeMs };
      }
      const cur = usePdfStore.getState().sessions[key];
      if (!cur) return true;
      if (cur.rev !== saveRev) {
        // User added further edits while the save was in flight: keep newer edits on top of the pre-save base,
        // advance `stamp` to the saved disk stamp, and stay dirty so the next save writes everything cleanly.
        const ids = [...append.map((m) => m.id), ...appendChanges.map((c) => c.eid)];
        setSession(key, (p) => ({ ...p, stamp, saving: false, status: "dirty", error: null, savedMarkups: rewrite ? ids : [...p.savedMarkups, ...ids] }));
        return true;
      }
      await openPdf(ref, true);
      return true;
    } catch (e) {
      setSession(key, (p) => ({ ...p, saving: false, status: "dirty", error: e instanceof Error ? e.message : String(e) }));
      return false;
    }
  })();

  inFlightSaves.set(key, task);
  try {
    return await task;
  } finally {
    if (inFlightSaves.get(key) === task) inFlightSaves.delete(key);
  }
}

export async function restorePdfSnapshot(key: string, id: number): Promise<boolean> {
  const state = usePdfStore.getState();
  const s = state.sessions[key];
  const ref = state.refs[key];
  if (!s || !ref || !s.stamp || s.status !== "clean" || s.saving) return false;
  const outcome = await restorePdfVersion(ref.notebook, ref.path, id, s.stamp);
  if (outcome.status !== "saved") return false;
  await openPdf(ref, true);
  return true;
}

export async function refreshPdfOnDisk(notebook: string, paths: string[]) {
  const wanted = new Set(paths.map((p) => pdfKey({ notebook, path: p })));
  const state = usePdfStore.getState();
  for (const key of Object.keys(state.sessions)) {
    if (!wanted.has(key)) continue;
    const s = state.sessions[key];
    const ref = state.refs[key];
    if (!ref || !s || s.saving) continue;
    if (s.status === "clean" || s.status === "readOnly") await openPdf(ref, true);
    else if (s.status === "dirty") setSession(key, (p) => ({ ...p, status: "stale" }));
  }
}

/** Retarget open `.pdf` sessions when a file or folder is renamed/moved in a notebook. */
export function retargetPdf(notebook: string, from: string, to: string) {
  usePdfStore.setState((s) => {
    const sessions = { ...s.sessions };
    const refs = { ...s.refs };
    let changed = false;
    for (const [key, ref] of Object.entries(s.refs)) {
      if (ref.notebook !== notebook) continue;
      const nextPath = movedPath(ref.path, from, to);
      if (nextPath === null) continue;
      const nextKey = pdfKey({ notebook, path: nextPath });
      const sess = sessions[key];
      // The draft is under the old path's key: it goes, and the session's next change writes one under the new key.
      if (sess && isPdfDirty(sess)) { dropDraft(key, ref); draftRevs.delete(nextKey); }
      delete sessions[key];
      delete refs[key];
      if (sess) sessions[nextKey] = sess;
      refs[nextKey] = { notebook, path: nextPath };
      changed = true;
    }
    return changed ? { sessions, refs } : s;
  });
}

/** Wait for the save of one `.pdf` that is under way, if any (a move to another window waits for it). */
export async function waitPdfSave(key: string) {
  await inFlightSaves.get(key)?.catch(() => undefined);
}

/** A PDF session as it travels. The bytes are envelope blobs; `edits`, `past` and `future` are JSON (the envelope stores each
 *  long string, such as an image annotation's data URL, once). */
export interface PdfMoved {
  ref: FileRef;
  session: Omit<PdfSession, "saving" | "version">;
}

/** The session of `key` for another window, or null when it has nothing the disk lacks (the other window reads the file, and
 *  asks for the password again when the PDF is encrypted; a PDF over 64 MB has no bytes in the session). Throws while it is
 *  loading or saving: the caller waits for a save first. */
export function exportPdfSession(key: string): PdfMoved | null {
  const { sessions, refs } = usePdfStore.getState();
  const s = sessions[key];
  const ref = refs[key];
  if (!s || !ref) return null;
  if (s.status === "loading" || s.saving) throw new Error(`${ref.path} is still ${s.saving ? "saving" : "opening"}.`);
  if (!isPdfDirty(s) || s.tooLarge || !s.baseBytes) return null;
  const { status, rev, baseBytes, mergedSources, stamp, draftStamp, readOnly, encrypted, tooLarge, signed, certified, basePages, savedMarkups, formFields, edits, past, future, error } = s;
  return { ref, session: { status, rev, baseBytes, mergedSources, stamp, draftStamp, readOnly, encrypted, tooLarge, signed, certified, basePages, savedMarkups, formFields, edits, past, future, error } };
}

/** Take a session another window exported, undo and redo included. The bytes are copied, so the envelope they came in can go.
 *  The caller adds the tab first, so the session is shown from its first moment. */
export function adoptPdfSession(moved: PdfMoved) {
  const key = pdfKey(moved.ref);
  const { baseBytes, mergedSources, ...rest } = moved.session;
  watchDrafts();
  usePdfStore.setState((st) => ({ refs: { ...st.refs, [key]: moved.ref } }));
  setSession(key, (p) => ({ ...rest, baseBytes: baseBytes?.slice() ?? null, mergedSources: mergedSources.map((b) => b.slice()), saving: false, version: p.version + 1 }));
}

/** Release a `.pdf` session once no tab shows it any more. Unsaved changes are written as a draft first (a debounce under way would
 *  otherwise be lost with the session), unless `flush` is false (the session went to another window, which owns the draft now). A session
 *  shown again meanwhile stays, and a write that fails is reported: the changes are then gone with the session. */
export function releasePdf(key: string, flush = true) {
  const s = usePdfStore.getState().sessions[key];
  if (!s || s.saving) return;
  const drop = () => usePdfStore.setState((st) => {
    const sessions = { ...st.sessions };
    const refs = { ...st.refs };
    delete sessions[key];
    delete refs[key];
    return { sessions, refs };
  });
  if (!flush || !isPdfDirty(s)) { drop(); return; }
  const ref = usePdfStore.getState().refs[key];
  void flushPdfDraft(key).then((why) => {
    const shown = useWorkspace.getState().panes.some((p) => p.tabs.some((t) => t.kind === "file" && t.file && pdfKey(t.file) === key));
    if (shown || !usePdfStore.getState().sessions[key]) return;
    if (why) toast(`The unsaved changes to ${ref?.path ?? "a PDF"} could not be kept as a draft: ${why}`, "error");
    drop();
  });
}

/** Drop `.pdf` sessions under a deleted path or folder. */
export function discardPdfUnder(notebook: string, path: string) {
  usePdfStore.setState((st) => {
    const sessions = { ...st.sessions };
    const refs = { ...st.refs };
    let changed = false;
    for (const [key, ref] of Object.entries(st.refs)) {
      if (ref.notebook === notebook && movedPath(ref.path, path, path) !== null) {
        // The file is gone (or its notebook is), so a draft of its unsaved changes has nothing to come back to.
        if (isPdfDirty(sessions[key])) { clearTimeout(draftTimers.get(key)); draftTimers.delete(key); draftRevs.delete(key); writtenRevs.delete(key); void deletePdfDraft(ref); }
        delete sessions[key];
        delete refs[key];
        changed = true;
      }
    }
    return changed ? { sessions, refs } : st;
  });
}

/** Paths of open `.pdf` files under `path` that have unsaved edits. */
export function unsavedPdfUnder(notebook: string, path: string): string[] {
  const { sessions, refs } = usePdfStore.getState();
  return Object.entries(refs)
    .filter(([key, ref]) => ref.notebook === notebook && movedPath(ref.path, path, path) !== null && isPdfDirty(sessions[key]))
    .map(([, ref]) => ref.path);
}

/** Wait for any in-flight `.pdf` saves under `path` before a move or delete. */
export async function waitPdfSaves(notebook: string, path: string) {
  const { refs } = usePdfStore.getState();
  const pending = Object.entries(refs)
    .filter(([, ref]) => ref.notebook === notebook && movedPath(ref.path, path, path) !== null)
    .map(([key]) => inFlightSaves.get(key))
    .filter((p): p is Promise<boolean> => !!p);
  if (pending.length) await Promise.all(pending);
}
