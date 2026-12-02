# PDF-1: real PDF annotations

Status: Stages A and B built (2026-12-02). Stages C and D planned.

The user set the priority on 2026-12-02: Obsidian parity plus a Markdown and PDF suite, with a notes-centred PDF workflow. PDF-1 makes the PDF tab write standard ISO 32000 annotations that other readers show and edit, and read the ones other apps wrote. References: Acrobat (what users expect from highlight, comment and link behaviour) and Obsidian PDF++ (annotations that live in the notes workflow).

The spike "Spike DOCOS-S1 verdict" (2026-11-25 note, see `docs/notes-studio/spikes/`) proved the write path: with `lopdf 0.34.0` an incremental append kept every original byte and added a 587-byte revision with a `/Highlight`, `/QuadPoints`, an `/AP` appearance stream and a `/Prev` xref, and PDFium reloaded it with 1 annotation. `lopdf 0.34` is in `src-tauri/Cargo.toml` since Stage B.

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

Edit and delete (Stage C) of an annotation already in the file is also an append: a changed object is written again with the same object number and generation in the new xref (a generation only rises when an object is freed, and the Stage B writer already rewrites objects this way), and a deleted annotation is removed from the page's `/Annots` array in the appended page object. The old object stays in the file as an earlier revision, as Acrobat's own incremental saves leave it.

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

## Stage B: what was built

Writer (`src-tauri/src/pdf_annots.rs`, command `pdf_annotate`):

- Dependency: `lopdf = { version = "0.34", default-features = false, features = ["nom_parser"] }` (no rayon, no chrono feature). It is used only to parse the original. `IncrementalDocument::save_to` was not used: it writes a second `%PDF` header, sets no `/Prev`, and always writes the xref style of the original with 32-bit offsets and no subsections for a classic table. The appended objects, the xref section and the trailer are serialised by a small writer in the same file.
- Result is `original bytes + "\n" if the file did not end in one + revision`. Every original byte is unchanged. Each annotation is two objects: the annotation dictionary and its `/AP` `/N` form XObject. The page's `/Annots` is extended by writing a new version of the array object (same object number and generation) when it is indirect, or a new version of the page object when it is inline or absent. New object numbers start at the larger of `/Size` and `max_id + 1`.
- Annotation keys: `/Type /Annot`, `/Subtype`, `/Rect` (bounding box of the quads, padded by 1 pt for lines), `/QuadPoints`, `/C`, `/CA`, `/T`, `/Contents`, `/M` (`D:YYYYMMDDHHMMSSZ`), `/NM` (the id from the viewer, else a UUID), `/F 4`, `/P`, `/AP`. Non-ASCII text is UTF-16BE with a byte order mark.
- Appearance: Highlight fills each quad with `/BM /Multiply` in an ExtGState with `/CA` and `/ca` set to the opacity; Underline strokes the bottom edge (bottom-left to bottom-right) and StrikeOut the line through the middle of the left and right edges, 1 pt wide. They draw correctly in a reader that ignores QuadPoints.
- Xref style follows the original: a classic `xref` table with one subsection per run of object numbers and a `trailer`, or an xref stream (`/W [1 4 2]`, `/Index`, no filter) as the next object number. Both carry `/Prev` (the last `startxref` of the original, found by scanning the bytes), `/Size`, `/Root`, `/Info`, and `/ID` with the first element unchanged and a new second element.
- Refusals: an encrypted file (`/Encrypt` in the trailer) returns "This PDF is encrypted, so annotations cannot be added to it"; a file `lopdf` cannot parse, an unknown page, an invalid colour or QuadPoints, and a subtype other than the three return an error. Nothing is written in any of these cases.
- The command reads the file, returns `Stale` when its SHA-256 differs from the stamp, builds the append, and saves through `studio::save_bytes_kept` (History snapshots, stale check under the lock, atomic replace). Cost: the whole file is read and written once, so the 64 MB limit of the other paths applies.

Signed files:

- `pdf_meta` has `signed: bool` and `certified: 1|2|3|null` (`pdf_annots::security`). Signatures are found by parsing with `lopdf` (any dictionary with a `/ByteRange` array, searched through direct dictionaries too), so name escapes do not hide one; the byte scan for `/ByteRange [n n n n]` is kept as a second opinion, and a file that does not parse but has the scan hit is signed. `certified` is the DocMDP permission `/P` (2 when absent); 1 and 2 forbid new annotations, so `pdf_annotate` refuses and the markup tools are disabled with that reason. The parse runs on every open and every save of a PDF, which costs time on large files.
- `pdf_save` refuses, before writing, when the file on disk is signed and the new bytes do not start with the current bytes: "This PDF has a digital signature. Changing pages or adding flattened content would invalidate it. Annotations can still be added."
- In the UI (`session.signed`) these are disabled with that sentence as their tooltip: sticky note, text box, cover with white box, freehand, rectangle, line, arrow, signature, insert image, rotate, insert blank page, merge, move and delete page, form fields, and "Save and flatten form fields". Sticky note, text box and freehand are included because they still flatten until Stage C. Highlight, underline and strikethrough stay enabled. `savePdfSession` also refuses a rewrite for a signed file (the same sentence, no write). A banner in the tab says so.

Viewer (`PdfViewer.tsx`, `markup.ts`, `store.ts`):

- Choice made: as in Acrobat, with a markup tool active, releasing the mouse on a text selection creates the annotation and the tool stays active. Choosing a markup tool while text is already selected also applies it to that selection at once. Dragging a box with these tools is gone (the text layer takes the pointer for them), and the old flattening kinds `highlight`, `underline`, `strikeout` remain in the model but nothing creates them.
- Selection to QuadPoints: each text node of the text layer is clipped to the selection range, its client rectangles are merged per line (same line when they overlap by more than half of the smaller height and the gap is at most one line height; boxes under 0.5 px wide are dropped), and each line becomes one quad. The four corners are the box as seen on screen (top-left, top-right, bottom-left, bottom-right), each taken relative to the page card, divided by the card's zoom-transition stretch, and mapped by `viewport.convertToPdfPoint`, which already holds zoom, `/UserUnit`, page rotation and the crop box offset. On a rotated page the "bottom" of the quad is therefore the bottom of the text as seen.
- Colour and opacity: the toolbar colour. A pastel highlight is written at opacity 1 (it multiplies with the text), a dark one at 0.4; underline and strikeout at 1, and the default pale yellow becomes red for them. `/T` (author) is not written, because the app has no user name setting.
- Pending markup is `PdfEdits.markups` (so undo and redo, the dirty state and the move of a session to another window work), drawn as SVG polygons or lines over the page, and listed under the edit bar as "N unsaved markup annotations" with kind, page and the selected text.
- Save (`savePdfSession`): when the edits need a full rewrite (flattened tools, form values, a changed page list), one `pdf_save` call carries the rewritten bytes and the markup (a JSON list, then the PDF, split by the `markuplen` header); Rust appends the markup to the rewritten bytes in memory and replaces the file once, so a failed append changes nothing. With markup only there is one `pdf_annotate` call and no rewrite. Markup made and undone, with nothing flattened, saves nothing and clears the dirty state. The result is checked against the 64 MB limit before it is written. Page indexes come from the page tree with indirect `/Kids` arrays followed (`lopdf`'s `get_pages` skips them). Afterwards the file is opened again, so the annotation comes from its own appearance stream in the pdf.js canvas and the overlay is gone. If edits were made while the save ran, the markups already appended are remembered (`savedMarkups`) and not appended twice.

Not done:

- `/Author` from a setting, a popup or comment text for a markup, selecting or deleting a saved annotation (Stage C).
- "Save a copy as..." appends the pending markup to the (flattened) bytes through `pdf_append_markup`. Extract pages refuses, with a request to save first, when a selected page has pending markup.
- A rotated or slanted text run gets an axis-aligned quad (the selection's client rectangle), not a quad along the baseline.
- Keyboard-only selections (Shift+arrows) do not create markup; the mouse release does.
- The `endOfContent` element and `selecting` class of `TextLayerBuilder` (a drag-selection can jump across empty space) are still not added.
- Hybrid-reference files (xref table plus `/XRefStm`) get a classic section; no such file was tested.

## Tests

- `src/features/pdf/pageLayers.test.ts`: a PDF generated with pdf-lib with a `/Highlight` (with an `/AP` stream) and a `/Link` is read by the real pdf.js; the layer takes only the link. `src/features/pdf/annotatedPdf.testutil.ts` builds the file.
- `src/features/pdf/PdfViewer.layers.test.tsx`: the text layer is built per page, scaled by `--total-scale-factor` with the zoom and not rebuilt by it; the pointer is taken with no tool active and given up while a drawing tool is active and taken back by Select; search hits land on the right element; `annotationMode` is `ENABLE`; the annotation layer gets the link and not the highlight; links are inert.
- Existing PDF tests (`PdfViewer.render.test.tsx`, `PdfViewer.zoom.test.tsx`, `pdfWriter.test.ts`, `PdfTab.test.tsx`, `PdfDialog.test.tsx`) keep passing.

Stage B tests:

- Rust (`src-tauri/src/pdf_annots.rs`): a Highlight appended to a classic xref file and to an xref stream file, then reparsed with `lopdf` (original bytes are a prefix, the page has the annotation with its QuadPoints, `/NM`, `/F 4`, `/AP`, `/Prev` is the original's `startxref`, the first `/ID` element is unchanged); a second append that chains `/Prev`; an indirect and an inline `/Annots`; underline and strikeout line heights; a signed fixture keeps its bytes and stays signed; an encrypted fixture is refused; bad input writes nothing; `committed_fixtures_match_the_writer` compares the output with `src/features/pdf/fixtures/highlight-classic.pdf` and `highlight-xrefstream.pdf` (rewrite them with `HM_WRITE_PDF_FIXTURES=1 cargo test pdf_annots`). `src-tauri/src/pdf.rs`: a rewrite of a signed file is refused and an append is not.
- `src/features/pdf/savedAnnotations.test.ts`: the committed fixtures are read by the real pdf.js `getAnnotations()`: the Highlight with its QuadPoints, rectangle, colour, contents, author and appearance.
- `src/features/pdf/markup.test.ts`: the selection to QuadPoints rule at zoom 1 and 2, rotation 0 and 90, with a crop box offset, a `/UserUnit` and a card stretch, through a real pdf.js viewport; line merging.
- `src/features/pdf/PdfViewer.layers.test.tsx`: markup from a selection, the pending overlay, the unsaved list and undo; save order (`pdf_save` then `pdf_annotate` on the returned stamp); markup alone calls only `pdf_annotate` and the file is opened again; a signed file disables the rewrite tools with the reason and refuses to save a rewrite.

The external reader check: LibreOffice (`soffice.com --headless --convert-to png`) opened both fixtures and drew the page with the highlight. No `qpdf` is installed here.

jsdom lays nothing out and the pdf.js layers are replaced by fakes in the viewer test, so these checks need the running app: alignment of the selection with the glyphs at 50%, 100%, 200% and at rotations 90, 180 and 270; copy of a selected line; an Acrobat-made highlight, note and ink drawing on a real file; the search highlight position; a drawing tool not selecting text while it draws.

## Risks

- `lopdf` and files with broken xref tables or cross-reference streams: Stage B must fall back to refusing the annotation write with a clear message, never to a rewrite.
- Encrypted PDFs: the append needs the encryption dictionary and the same key to encrypt new streams. Stage B refuses encrypted files for annotation writes, as the flattening path does today.
- Rotated pages with a non-zero `/Rotate` and a crop box: the quad points must be converted through the viewport (`convertToPdfPoint`), as the existing tools do.

Stage B needs the running app for: selecting real text in a text PDF and checking that the pending overlay sits on the glyphs at 50%, 100% and 200% and at rotations 90, 180 and 270; a highlight saved to a real file opening in Acrobat or Edge with the highlight in the Comments list; saving into a signed file (Acrobat still shows the signature valid for the signed revision); the file reload after Save keeping the scroll position.
