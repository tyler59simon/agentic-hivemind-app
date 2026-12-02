# PDF-1: real PDF annotations

Status: Stage A built (2026-12-02). Stages B to D planned.

The user set the priority on 2026-12-02: Obsidian parity plus a Markdown and PDF suite, with a notes-centred PDF workflow. PDF-1 makes the PDF tab write standard ISO 32000 annotations that other readers show and edit, and read the ones other apps wrote. References: Acrobat (what users expect from highlight, comment and link behaviour) and Obsidian PDF++ (annotations that live in the notes workflow).

The spike "Spike DOCOS-S1 verdict" (2026-11-25 note, see `docs/notes-studio/spikes/`) proved the write path: with `lopdf 0.34.0` an incremental append kept every original byte and added a 587-byte revision with a `/Highlight`, `/QuadPoints`, an `/AP` appearance stream and a `/Prev` xref, and PDFium reloaded it with 1 annotation. `lopdf` is not yet in `src-tauri/Cargo.toml`.

## Audit of the PDF tab (before Stage A)

Files: `src/features/pdf/PdfViewer.tsx` (1480 lines, page cards, tools, toolbar, search), `pdfWriter.ts` (pdf-lib), `store.ts` (sessions, save), `PdfDialog.tsx`, `SignatureModal.tsx`, `PdfTab.tsx`, `src/lib/pdfjs.ts`, `src-tauri/src/pdf.rs`.

How pages render. Each `PdfPageCard` gets its page from pdf.js and calls `page.render({ canvas, viewport })` at `scale * devicePixelRatio` (capped at 2), inside a sliding window of 6 pages. The card is laid out at the display scale at once and the canvas is redrawn 120 ms after the last zoom change; what is drawn is stretched by a CSS transform until then. Pages with `source: "blank"` have no pdf.js page.

Text layer. One existed, hand-made: `getTextContent()` items became absolutely positioned `<span>`s with `left/top/fontSize` from the viewport transform. It had no horizontal scaling to the glyph width (`scaleX`), no rotation of the span for rotated text, no handling of vertical text, and no `markedContent`. Selection therefore drifted off the glyphs on most documents. Search (`findSpanMatches`, full-document, `Ctrl+F`, input `aria-label="Search PDF text"`) works on the non-empty `str` items of each page and marks spans by their index in that list.

Existing annotations from other apps. `page.render` did not pass `annotationMode`; the pdf.js default is `AnnotationMode.ENABLE`, so annotations with an appearance stream (and the ones pdf.js synthesises for highlight, underline, strikeout, ink, square and circle) were already painted into the canvas, but this was by accident and nothing in the code said so. No `AnnotationLayer` existed, so links had no rectangles, and a Text (sticky note) annotation without an appearance stream had no icon. Form widgets are not drawn by pdf.js here; the viewer has its own `.pdf-form-field` overlay built from pdf-lib field data.

What each tool writes. Every tool is a pre-save overlay held in the session (`PdfEdits`, undo and redo stacks in `store.ts`) and drawn as SVG or HTML over the page. On save, `applyPdfEdits` loads the base bytes with pdf-lib and flattens them into the page content stream:

| Tool | Overlay kind | On save |
| --- | --- | --- |
| Highlight, underline, strikeout | `highlight` etc. with `rects`, drag a box | `drawRectangle` (35% opacity) or `drawLine` in page content |
| Sticky note | `note` | a yellow rectangle and text lines in page content |
| Text box | `textbox` | `drawText` in page content |
| Cover with white box | `whiteout` | opaque rectangle plus replacement text; the text underneath stays in the file |
| Freehand | `ink` | `drawLine` segments |
| Rectangle, line, arrow | `shape` | `drawRectangle` and `drawLine` |
| Insert image, signature | `image` | `drawImage` |

No tool writes an `/Annots` entry. A highlight made in Hivemind is not a highlight to Acrobat: it cannot be moved, recoloured or deleted there, and it is not selectable text. The highlight tool also takes a dragged box, not a text selection.

Saving. `savePdfSession` (`store.ts`) calls `applyPdfEdits` (a full pdf-lib `save()`, which rewrites the whole file and drops the original xref and any trailing revisions) and sends the bytes to the Rust command `pdf_save` (`src-tauri/src/pdf.rs`) with the stamp (sha256, size, mtime) read at open. Rust runs `studio::save_bytes_kept`: it keeps the previous version in History (a snapshot of the current disk file when History has none, and a snapshot of the saved bytes after), then `files::save_bytes` holds the file, compares the SHA-256 of the file on disk with the stamp (a mismatch returns `Stale`, the tab goes to `stale` and offers an overwrite with a fresh stamp), refuses a read-only file, and replaces the contents atomically. So the stale check, atomic replace and History versions already exist and must be kept.

Signatures. `SignatureModal.tsx` draws or types a signature image and places it as an `image` overlay; it is not a cryptographic signature. Nothing in the app detects an existing digital signature (`/Sig` field with `/ByteRange`). A full pdf-lib rewrite of a signed file changes every byte range the signature covers, so Acrobat reports the signature as invalid. This is an existing gap.

Links and navigation. The PDF can have `/Link` annotations and an outline (`extractNestedOutline` drives the sidebar outline). Link rectangles are not drawn and there is no back and forward.

## Scope, gap and target, by item

### 1. pdf.js `TextLayer` and highlights that follow the selected text

- Exists: hand-made span layer (above), drag-box highlights.
- Gap: selection does not match the glyphs; no `TextLayer` rotation, scaling or marked content; highlights ignore the selection.
- Target: pdf.js `TextLayer` per page, so selection and copy match the glyphs at every zoom and rotation (Acrobat select tool). Highlight, underline and strikeout then act on the current selection: the selection's client rectangles per line become `/QuadPoints` (PDF++ does the same for its selection-to-highlight action). A drawing tool turns the layer's pointer events off.
- Files: `PdfViewer.tsx`, `pageLayers.ts` (new), `App.css`. Stage A builds the layer; Stage B uses the selection.

### 2. ISO 32000 `/Annots` written by an incremental append in Rust through `lopdf`

- Exists: pdf-lib flattening (no `/Annots`).
- Gap: everything. The write path is only proven in the spike.
- Target: a Rust command appends a revision to the original bytes: new annotation objects (`/Highlight`, `/Underline`, `/StrikeOut`, `/Ink`, `/Text`, `/FreeText`, each with `/Rect`, `/C`, `/CA`, `/Contents`, `/T`, `/M`, `/NM` (a UUID, so an annotation can be found again), `/F 4`, and an `/AP` normal appearance stream), a rewritten page object with `/Annots` extended, and a new xref section with `/Prev` and a new trailer. Original bytes are never modified.
- Files: `src-tauri/Cargo.toml` (`lopdf = "0.34"`, `default-features = false` if the spike build allows), `src-tauri/src/pdf_annots.rs` (new), `src-tauri/src/pdf.rs` (command), `src/lib/pdf.ts` (wrapper).

### 3. Annotations from other apps read back in

- Exists: appearance streams painted into the canvas by default.
- Gap: implicit; no annotation layer; nothing lists them; they cannot be selected.
- Target: render with `annotationMode: ANNOTATION_MODE_ENABLE` explicitly; pdf.js `AnnotationLayer` for what the canvas cannot hold. Stage A shows them read-only. Stage C parses the same data into the editor model so they can be edited and deleted, and Stage D lists them in the sidebar.
- Files: `PdfViewer.tsx`, `pageLayers.ts`. Stage A.

### 4. Annotation sidebar

- Exists: the sidebar has pages and outline tabs.
- Gap: no annotation list.
- Target: per page and per author list of annotations with text, colour, date and a click to jump (Acrobat comments pane, PDF++ backlinks). Filter by type. Delete from the list.
- Files: `PdfViewer.tsx` (sidebar), a new `AnnotationList.tsx`. Stage D.

### 5. Clickable links with back and forward

- Exists: neither.
- Gap: link rectangles not drawn, `[[file.pdf#page=3]]` jumps work only from notes (`requestPdfPage`).
- Target: internal links (`/Dest`, named destinations, `GoTo` actions) jump and push the previous position on a history stack with back and forward buttons and `Alt+Left` and `Alt+Right`; external `URI` links open in the system browser through the opener plugin after the user's click, never in the app webview; named actions (`NextPage` and so on) map to the existing page controls.
- Files: `PdfViewer.tsx`, `pageLayers.ts` (the link service becomes real). Stage D.

## Decisions

### Which tools become annotations and which stay flattening edits

Become real annotations (written to `/Annots`, editable later by any reader):

| Tool | Annotation | Notes |
| --- | --- | --- |
| Highlight | `/Highlight` | from the text selection; `/QuadPoints` per line |
| Underline | `/Underline` | same |
| Strikethrough | `/StrikeOut` | same |
| Freehand draw | `/Ink` | `/InkList` with the stroke points |
| Sticky note | `/Text` | icon plus `/Contents`; later a `/Popup` is optional |
| Text box | `/FreeText` | `/DA` and `/DS` plus an `/AP` stream, so it renders without the reader synthesising it |

Stay flattening edits (pdf-lib, current behaviour, only for an unsigned file):

- Cover with white box. It must paint opaque content over the page and is never a removal of text; an annotation would be removable by any reader, which defeats the purpose. The existing tooltip already says the text underneath remains.
- Signature and image placement. A stamped image is page content by intent. A `/Stamp` annotation is possible later, but a drawn signature is not an Acrobat signature either way.
- Page edits (rotate, delete, reorder, insert blank, merge) and form-field values and flattening. These change page structure and need the full rewrite.
- Rectangle, line and arrow shapes. They map to `/Square` and `/Line` and may become annotations after Stage C if wanted; they are not in the PDF-1 list and stay as they are.

Until Stage B ships, the highlight, underline, strikeout, ink, note and text box tools keep flattening. Each tool switches to annotation output in the stage that builds its writer, and the old flattening code for that tool stays only for the case below.

### How a signed PDF is protected

Rule: a file with a digital signature is only ever changed by an incremental append. Detection runs when the file is opened, in Rust (`pdf_meta` gains `signed: bool`) by scanning for a `/Sig` field dictionary with a `/ByteRange`, so the check does not need the whole file parsed by pdf-lib.

- Annotation writes (Stage B onward) append a revision. The earlier signature still validates for the revision it covers, and Acrobat shows it as signed with later changes of the allowed kind.
- Any edit that needs a full rewrite (page edits, flattened tools, cover with white box, image and signature placement, form flatten) is refused for a signed file. The save button explains: "This PDF has a digital signature. Changing pages or adding flattened content would invalidate it. Annotations can still be added." The refusal lives in Rust (`pdf_save` returns an error when `signed` and the new bytes do not start with the old bytes) and in the UI (those tools are disabled for a signed file, with the same reason in their tooltip). Checking the prefix in Rust makes the rule hold even if a UI path forgets it.
- The check "new bytes start with the old bytes" is the single test for "incremental": it is also a cheap safety net for Stage B itself.

### Where the write lives

A Rust command `pdf_annotate` in `src-tauri/src/pdf_annots.rs`, using `lopdf` to build and serialise the appended section, and `pdf_save`'s existing path to put it on disk. The webview sends the annotation list (page index, kind, geometry in PDF user space, colour, text, author) and the stamp it opened the file with. Rust reads the current file, verifies its SHA-256 equals the stamp (the existing stale check), builds `original bytes + appended revision`, and calls `studio::save_bytes_kept` (History snapshot, hold, stale check again under the lock, atomic replace, which already writes to a temporary file and renames or replaces through `atomic::hold`). Reasons: no second save path to keep correct, History and stale handling are inherited, the webview never holds a second copy of the whole file to concatenate, and annotation writes work on files above the sizes where pdf-lib is slow.

pdf-lib stays for the flattening edits on unsigned files. A session that has both kinds of change saves in this order: flattening edits first (full rewrite through the old path), then the annotation append on those bytes. This keeps one rule: annotations are always the last revision.

Edit and delete (Stage C) of an annotation already in the file is also an append: a changed object is written again with the same object number and a higher generation entry in the new xref, and a deleted annotation is removed from the page's `/Annots` array in the appended page object. The old object stays in the file as an earlier revision, as Acrobat's own incremental saves leave it.

## Stages

The requested split (A text layer and read-only existing annotations, B writer plus text-selection markup, C ink and note and free text plus edit and delete, D sidebar and links) holds. The audit found two adjustments:

1. Stage B also owns signed-file detection and the refusal rule, because B is the first stage that decides between append and rewrite. Stage A has nothing to protect.
2. Search numbering moved to the text layer in Stage A (the existing search kept working through a mapping from the search's item numbering to the layer's elements), so B does not have to touch search.

| Stage | Contents | Done when |
| --- | --- | --- |
| A | pdf.js `TextLayer` per page, selection and copy, drawing tools disable it; explicit `annotationMode`; read-only `AnnotationLayer` with inert links; search highlights on the layer | tests below pass; running-app checks below |
| B | `lopdf` dependency, `pdf_annotate`, signed-file detection and refusal, highlight, underline and strikeout from a text selection, written as `/Highlight`, `/Underline`, `/StrikeOut` with `/AP` | Hivemind writes, reloads and shows them; PDFium and pdf.js load the saved file; a signed fixture keeps its signature |
| C | `/Ink`, `/Text`, `/FreeText`; move, recolour, edit text and delete for annotations including those from other apps (append rewrite) | each kind round-trips through Rust and back through the viewer |
| D | annotation sidebar; internal and external links with back and forward; `Alt+Left` and `Alt+Right` | a link jump can be undone with Back; external link opens the system browser |

## Stage A: what was built

- `src/features/pdf/pageLayers.ts`: `ANNOTATION_MODE_ENABLE`, `annotationsForLayer` (only `Link` annotations go to the layer: highlights, ink and notes are already in the canvas, widgets are the viewer's own fields, popups need the pdf.js event bus), `inertLinkService` (a link service that follows nothing, so a link can never navigate the app webview), `nonEmptyDivs` (the search numbers items with text; the pdf.js layer has an element for every item, empty ones included).
- `PdfViewer.tsx`: `page.render` passes `annotationMode`; the hand-made spans are gone. Each card builds a `TextLayer` from the page's text content and a rotation-aware viewport. The layer's size and font sizes come from the CSS variable `--total-scale-factor`, set from the drawn scale, so a zoom changes no element and keeps the selection; the layer is rebuilt only for another page, text or rotation. When the page redraws at a new zoom, the card keeps the same `layerSrc` object. A drawing tool sets the layer to `pointer-events: none` (the existing rule `editing && tool !== "select"`). Search hits are classes (`hit`, `active`) on the layer's elements.
- `AnnotationLayer` per page for link rectangles, fed from `page.getAnnotations({ intent: "display" })`. Links are inert in Stage A: the layer has `pointer-events: none`, the anchors have `tabindex="-1"`, a click is `preventDefault`ed, and the link service writes no `href`. Stage D replaces the link service.
- `src/App.css`: the layer rules, including the rotation transforms `rotate(90deg) translateY(-100%)` and the two others, which pdf.js's own viewer keeps in its app stylesheet rather than in `pdf_viewer.css`.
- Review fixes: the layers use `--total-scale-factor` = drawn scale times the page's `/UserUnit` (the factor pdf.js draws the canvas at); a `/Text` note with no appearance stream gets a read-only icon with the note text as its title (popup in Stage D); the page's annotations are requested once per page object (`annotationsOf`) and the text layer does not wait for them.
- Not done and left for Stage B: the `endOfContent` element and `selecting` class from pdf.js's `TextLayerBuilder`, which keep a drag-selection from jumping across empty space; Stage B needs a stable selection anyway.

## Tests

- `src/features/pdf/pageLayers.test.ts`: a PDF generated with pdf-lib with a `/Highlight` (with an `/AP` stream) and a `/Link` is read by the real pdf.js; the layer takes only the link. `src/features/pdf/annotatedPdf.testutil.ts` builds the file.
- `src/features/pdf/PdfViewer.layers.test.tsx`: the text layer is built per page, scaled by `--total-scale-factor` with the zoom and not rebuilt by it; the pointer is taken with no tool active and given up while a drawing tool is active and taken back by Select; search hits land on the right element; `annotationMode` is `ENABLE`; the annotation layer gets the link and not the highlight; links are inert.
- Existing PDF tests (`PdfViewer.render.test.tsx`, `PdfViewer.zoom.test.tsx`, `pdfWriter.test.ts`, `PdfTab.test.tsx`, `PdfDialog.test.tsx`) keep passing.

jsdom lays nothing out and the pdf.js layers are replaced by fakes in the viewer test, so these checks need the running app: alignment of the selection with the glyphs at 50%, 100%, 200% and at rotations 90, 180 and 270; copy of a selected line; an Acrobat-made highlight, note and ink drawing on a real file; the search highlight position; a drawing tool not selecting text while it draws.

## Risks

- `lopdf` and files with broken xref tables or cross-reference streams: Stage B must fall back to refusing the annotation write with a clear message, never to a rewrite.
- Encrypted PDFs: the append needs the encryption dictionary and the same key to encrypt new streams. Stage B refuses encrypted files for annotation writes, as the flattening path does today.
- Rotated pages with a non-zero `/Rotate` and a crop box: the quad points must be converted through the viewport (`convertToPdfPoint`), as the existing tools do.
