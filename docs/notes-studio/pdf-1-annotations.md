# PDF-1: real PDF annotations

Status: Stages A, B, C and D built (2026-12-02). PDF-1 is complete.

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
| D | annotation sidebar; internal and external links with back and forward; `Alt+Left` and `Alt+Right` | built: a link jump can be undone with Back; external link opens the system browser |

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
- In the UI (`session.signed`) these are disabled with that sentence as their tooltip: sticky note, text box, cover with white box, freehand, rectangle, line, arrow, signature, insert image, rotate, insert blank page, merge, move and delete page, form fields, and "Save and flatten form fields". Sticky note, text box and freehand were in this list while they still flattened; Stage C made them annotations, so they are enabled on a signed file. Highlight, underline and strikethrough stay enabled. `savePdfSession` also refuses a rewrite for a signed file (the same sentence, no write). A banner in the tab says so.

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

## Stage C: what was built

Writer (`src-tauri/src/pdf_annots.rs`, same command `pdf_annotate`; the JSON list is still `Vec<NewAnnot>`, which grew fields):

- `/Ink`: `/InkList` (one array of x, y pairs per stroke, user space), `/BS << /W w /S /S >>`, `/C`, `/CA`, `/Rect` is the stroke bounds padded by half the width. The `/AP` strokes each path with `1 J 1 j` (round caps and joins). A one-point stroke is drawn as a 0.01 pt line so it shows as a dot in readers that skip zero-length lines (LibreOffice did).
- `/Text` (sticky note): `/Rect` is a 20 by 20 pt icon box anchored at the top-left of the given rectangle, `/Name /Comment` (or `/Note`), `/Contents`, `/T` when an author is given, `/Open false`, `/F 28` (print, no zoom, no rotate). The `/AP` is a speech bubble with three text lines in the annotation colour, so a reader that draws no icon of its own still shows the note (pdf.js reports such a note as `NoIcon` and draws the appearance). Choice on `/Popup`: none is written. Acrobat makes its own popup when the note is opened, and a popup is a second object that has to be kept in step on every edit and delete.
- `/FreeText`: `/Rect`, `/Contents`, `/DA` (`/Helv 14 Tf r g b rg`), `/Q`, `/BS << /W 0 >>` (no border), and `/C` only when a background fill is given (the writer supports `fill`; the viewer does not offer it yet). The `/AP` clips to the rectangle and draws the text wrapped inside it, with a form resource `/Helv`: a standard Type1 Helvetica with `/WinAnsiEncoding`, nothing embedded. Choice on non-ASCII text: the appearance accepts only WinAnsi (Windows 1252) characters, which covers Western European text, curly quotes, the euro sign and the dashes; any other character makes the save fail with a message naming it ("The text box has the character ..., which the Helvetica font of its appearance cannot draw"), and the viewer shows the same warning in the panel as the text is typed. `/Contents` always keeps the full Unicode text (UTF-16BE when needed), so only the drawn appearance is limited. Wrapping uses the Helvetica advance widths of the ASCII range (other WinAnsi characters count as 556), breaks at spaces and newlines, and cuts a word wider than the box. The font is not added to the `/AcroForm` `/DR`, so Acrobat edits the text with its own default font.
- Edit: an entry with `target` (the object number) rewrites that object with the same number and generation. `/Contents` and `/M` change for every kind. The old `/AP` is kept when only `/Contents` changes. A new `/AP` is drawn (a new stream object) when the colour, the box, the opacity, the font size or, for a text box, the text changes, and only for Highlight, Underline, StrikeOut, Ink, Text and FreeText. A text box from another app is drawn again from its own `/DA` (size, colour), `/Q` and `/C` fill; its `/RC` and `/DS` are dropped because they would no longer match the text. An Ink move or resize maps its `/InkList` from the old box to the new one. Highlight, Underline and StrikeOut follow their text: a rect change is refused ("follows its text and cannot be moved or resized"). Any other kind (Square, Circle, Line, Stamp, Link, Popup, and so on) refuses a colour, box, opacity or font change ("cannot be recoloured, moved or resized here, only its contents can change") and accepts a `/Contents` change with its `/AP` kept.
- Delete: the reference is removed from the page's `/Annots` array (a new version of the array object, or of the page when the array is inline), together with the annotation's `/Popup` reference. The old objects stay in the file as an earlier revision. The target must be in that page's `/Annots` as an indirect reference; an annotation written inline in the array has no object number and cannot be addressed. The same object changed twice in one call is an error.
- Order inside one call: for each page the annotation list is read once, deletes and adds change it, edits do not, and the list is written back only when it changed.
- Appended objects take the xref style of the original, as in Stage B. The signed, certified and encrypted rules of Stage B apply to every kind.

Frontend:

- `PdfMarkup` (`pdfWriter.ts`) now carries `Ink` (`ink`, `width`), `Text` and `FreeText` (`rect`, `fontSize`, `text`) next to the three text-markup kinds. `PdfEdits.annotEdits` holds the changes to annotations that are already in the file, one entry per annotation (a later change merges into it, a delete replaces it), keyed by the pdf.js annotation id (`12R` is object 12; `annotTarget` in `markup.ts`). Both lists are part of the undoable edits, the dirty state and the move of a session to another window.
- Freehand creates one pending `/Ink` per stroke (points through `convertToPdfPoint`, width 2.5 pt, the toolbar colour, red when it is the pale default). The sticky note tool creates a pending `/Text` at the click and selects it, with a panel whose text box takes focus. The text box tool takes a dragged rectangle (a click makes 170 by 40 pt) and creates a pending `/FreeText` that is typed into in place, 13 pt, the toolbar colour (near black when it is the pale default). Sticky note and text box return to Select after one use. A text box with no text is left out of the save.
- These three tools no longer flatten. They are enabled on a signed file (they append) and disabled with the certified reason on a certified file with permission 1 or 2, as the markup tools are. The old flattening kinds `note`, `textbox` and `ink` stay in the model for sessions that hold them, and nothing creates them.
- Select tool, Edit mode: a frame is drawn over each annotation that has an object of its own except links, form widgets and popups (`selectableAnnotations` in `pageLayers.ts`, from pdf.js `getAnnotations()`), ours or another app's, plus the pending Ink, Text and FreeText. A click selects (dashed outline) and focuses the frame; Delete or Backspace on it, or the Delete button in the panel, deletes it. The panel has the text box (Text, FreeText, Highlight, Underline, StrikeOut; for a pending text box the text is in the box itself), colour swatches (Highlight, Underline, StrikeOut, Ink, Text, FreeText; the text colour for a text box) and Delete. Dragging the frame moves FreeText, Text and Ink (a movement under 2 px only selects). Typing in a field is one undo step. Deleting a pending annotation drops it. A pending change to a saved annotation is a dashed frame, a pending delete a red hatched frame, and the canvas keeps drawing the old appearance until the save.
- Frames over existing annotations take the pointer only with the Select tool, so a drawing or markup tool is not blocked; the cost is that in Select a drag that starts on a highlighted word selects the highlight, not the text.
- The unsaved list is "N unsaved annotation changes", one line per pending annotation or change ("Delete text box, page 1", "Change sticky note, page 1: text ..."), and Undo and Redo cover all of it.
- Save: `markupPayload` turns pending annotations and changes into one `pdf_annotate` call (or the markup part of a `pdf_save` rewrite); after the append the file is opened again and the file's own appearance streams draw everything. Changes to existing annotations are found by object number, and a rewrite (page edits, flattened tools, form values) renumbers objects, so a save that has both refuses with "Changes to annotations already in the file cannot be saved together with page edits or flattened content. Save one of them first." and writes nothing. "Save a copy as" refuses the same way. A certified file with permission 1 or 2 refuses changes as it refuses additions. `savedMarkups` also holds the `eid` of each saved change, so a save that overlapped further edits does not append a change twice.

Not done in Stage C:

- Resizing a text box or a note by its frame (the writer takes a new rect for both; the viewer moves only). A pending text box has the size it was dragged at.
- A text colour, size or alignment control for a text box beyond the colour swatches; a background fill control (the writer has `fill`); `/Author` from a setting.
- A `/Popup` or reply thread for a note; showing an existing annotation's changed appearance before the save (only the frame shows it).
- Selecting a link, a form widget or a popup; editing an annotation written inline in the `/Annots` array (no object number); recolouring or moving a Square, Circle, Line or Stamp (refused by the writer).
- Moving a rotated slanted Ink or FreeText along its rotation: the box is axis-aligned in user space.
- The text of a pending text box wraps in the browser by its own metrics; the saved appearance wraps with the Helvetica widths, so the lines can break a little differently after saving.
- Text outside WinAnsi (Greek, Cyrillic, CJK, emoji) cannot be drawn in a text box; a CID font would be needed.
- Editing the `/DA` font of a text box from another app that uses an embedded font: it is drawn again in Helvetica.

## Stage D: what was built

Files: `src/features/pdf/pdfLinks.ts` (link rules, destinations, the back and forward stack), `src/features/pdf/annotationEntries.ts` (the list model), `src/features/pdf/AnnotationList.tsx` (the sidebar list), `PdfViewer.tsx`, `pageLayers.ts`, `viewerModel.ts` (outline), `src/App.css`.

Annotation sidebar (toolbar button "Annotations", next to Pages and Outline):

- Lists every annotation of the document by page, in reading order (top of the box first, then left), for all pages, not only the ones near the reader: while the tab is open the viewer reads each page's annotations once (`annotationsOf`) and its text content for pages that have text markup. Links, form widgets and popups are not listed. Each entry has the type icon and name, the author (`/T`, "(no author)" when empty), the date (`/M`, else `/CreationDate`), the marked text for a text markup, the annotation's own contents, and its colour as a swatch.
- Marked text (`markedText`): the text items of the page whose box overlaps a quad on the same line (height overlap of at least half the smaller height). An item the quad covers in part is cut where its characters would fall if all were equally wide, then widened outward to whole words, so a part-word selection comes out as the whole word. Rotated text is read as if upright. Best effort.
- Pending items are in the list: pending markup (author "You", badge "Unsaved"), and a saved annotation with a change waiting shows the changed text, colour and box with the badge "Edited, unsaved" or, for a delete, "Will be deleted" and a strike-through. The old flattened edits (white boxes, shapes, images) are not annotations and are not listed.
- Filters: a type select, an author select, and a search box over contents, marked text and author, with a count ("2 of 3 annotations"). The list is keyboard navigable: one tab stop, Up, Down, Home and End move the focus, Enter or Space picks.
- Click: scrolls the annotation to 60 px under the top of the area and flashes a frame on it (`.pdf-flash`, 1.5 s; no animation with reduced motion). In Edit mode it also switches to the Select tool and selects it, so the frame and the panel open; a pending delete is only flashed. Clicks do not touch the back stack.
- Note popover: in View mode every `/Text` annotation has a button on its icon (the viewer's icon for a note with no appearance, a transparent hit box over the drawn icon for one with an appearance). It opens a small dialog with author, date and text; Escape closes it and returns the focus to the icon, it is placed under the icon or above it where there is more room, and its height and width are capped to that room and to the page, and so does a press elsewhere. In Edit mode the Stage A icon with its title stays and the editing frame takes the click.

Links (`PdfViewer.tsx` `followLink`, `pdfLinks.ts`):

- pdf.js still draws the link rectangles (`AnnotationLayer`), but the viewer replaces each anchor's click handler with its own, built from the annotation data (`linkActionOf`): a destination (`/Dest` or a GoTo action, explicit or named) wins over a named action (`NextPage` and `PrevPage` (nothing at the last and first page), `FirstPage`, `LastPage`, `GoBack`, `GoForward`), which wins over an address. Every anchor has `href="#"` and its default is always prevented, so a link never navigates the app webview.
- When links work: always in View mode; in Edit mode only with the Select tool and Ctrl or Cmd held. Without the key the layer takes no pointer (the editing frames and the text layer under it keep working), its anchors are not tab stops, and the handler does nothing even if a click arrives. In Edit mode with the modifier held the link layer is raised above the editing frames (`links-over`), so a link under a frame can be followed. In View mode the anchors are tab stops, show a pointer cursor and a hover outline, and have a title with the target ("Go to page 2", "Open https://example.com/", "Write to a@b.c", "javascript:... (Hivemind does not open this)"). The Select button's title says to hold Ctrl or Cmd.
- Internal: the destination is resolved with `getDestination` (named) and `getPageIndex`; `XYZ`, `FitH`, `FitBH` and `FitR` give a point, the others the top of the page. The viewer finds the page in the document as shown (a page deleted or reordered in the session is looked up by source page; a page that is gone gives the toast "The page this link points at is no longer in the document."), converts the point with the page's viewport (rotation included) to a fraction of the page height and scrolls there with 8 px of margin. A page far from the reader is laid out at its real size only after it was drawn, so the jump is placed again whenever a page reports a size different from the assumed one, until every page above the target has its size, the reader scrolls (wheel, key, press or touch on the scrolling area) or another jump starts. When the page is wider than the view and the target point is outside it, the view also pans sideways to it (the same for a sidebar pick).
- External (`classifyUrl`): `http:` and `https:` open at once through `openUrl` of the opener plugin (the same path as Markdown links); `mailto:` asks in a dialog first ("Open email link"); everything else is refused with a toast: `javascript:`, `file:`, `data:`, `ftp:`, `tel:`, other schemes ("Links that start with javascript: are not opened."), and an address with no scheme or a drive letter ("This link opens a file or program, which Hivemind does not do."). pdf.js gives a Launch action's file, a GoToR action's file and an `app.launchURL` script the same `url` and `unsafeUrl` as a URI action, even when they are https addresses, so the viewer reads the link's `/A /S` from the file itself (`linkActionType`, with pdf-lib, from the bytes of the document the page came from) and only a URI action reaches the opener; any other type, or one that cannot be read (a range-loaded large file, an encrypted object stream), is refused with its reason. pdf.js draws no anchor for a link it will not follow (`javascript:`, `file:`, Launch and GoToR without a usable address), so the viewer adds an inert target at its rectangle with the title "... (Hivemind does not open this)" and the refusal toast on click. A URI link is never history.
- Back and forward (`NavStack`, per open PDF tab): a link jump, a named page action or an outline jump pushes the position the reader was at (the page by its id, so a move or insert does not change it, how far down the page, and the sideways position; entries whose page was deleted are skipped) and drops the forward stack; the same position twice in a row is pushed once. Buttons "Back" and "Forward" before the page arrows, `Alt+Left` and `Alt+Right` in the PDF shell (not inside a text field, not with Ctrl, Cmd or Shift; the key's default is prevented so the webview does not go back). The stack is lost when the tab closes or the file is opened again; it is not saved. `[[file.pdf#page=N]]` jumps from notes and clicks in the sidebar do not push.
- Outline: the existing Outline tab now jumps to the page and the point of the bookmark (`extractNestedOutline` keeps `x`, `y` and an address for a bookmark with a URL) and pushes onto the back stack; a bookmark with an address goes through the same URL rules.

Not done in Stage D:

- Links to other PDFs (GoToR) and Launch are refused, not opened; no "open the other file" path exists.
- Named actions other than the six above (`Print`, `Find`, `GoToPage`, and so on), JavaScript actions, `SetOCGState`, `ResetForm` and attachments links do nothing (a toast says so for an unknown named action).
- The sidebar has no delete button on an entry (delete is in the panel, in Edit mode), no reply threads, no sort order other than reading order, and no live update while a save is running (it reads again when the pages change).
- Reading order is by the unrotated user-space box, so a rotated page lists top to bottom of the unrotated page. Annotations of pages merged from another file are listed; nothing else about them was tested.
- Back and forward are not kept per window across a tab move.

## Tests

- `src/features/pdf/pageLayers.test.ts`: a PDF generated with pdf-lib with a `/Highlight` (with an `/AP` stream) and a `/Link` is read by the real pdf.js; the layer takes only the link. `src/features/pdf/annotatedPdf.testutil.ts` builds the file.
- `src/features/pdf/PdfViewer.layers.test.tsx`: the text layer is built per page, scaled by `--total-scale-factor` with the zoom and not rebuilt by it; the pointer is taken with no tool active and given up while a drawing tool is active and taken back by Select; search hits land on the right element; `annotationMode` is `ENABLE`; the annotation layer gets the link and not the highlight; links are inert in Edit mode (Stage D made them work in View mode).
- Existing PDF tests (`PdfViewer.render.test.tsx`, `PdfViewer.zoom.test.tsx`, `pdfWriter.test.ts`, `PdfTab.test.tsx`, `PdfDialog.test.tsx`) keep passing.

Stage B tests:

- Rust (`src-tauri/src/pdf_annots.rs`): a Highlight appended to a classic xref file and to an xref stream file, then reparsed with `lopdf` (original bytes are a prefix, the page has the annotation with its QuadPoints, `/NM`, `/F 4`, `/AP`, `/Prev` is the original's `startxref`, the first `/ID` element is unchanged); a second append that chains `/Prev`; an indirect and an inline `/Annots`; underline and strikeout line heights; a signed fixture keeps its bytes and stays signed; an encrypted fixture is refused; bad input writes nothing; `committed_fixtures_match_the_writer` compares the output with `src/features/pdf/fixtures/highlight-classic.pdf` and `highlight-xrefstream.pdf` (rewrite them with `HM_WRITE_PDF_FIXTURES=1 cargo test pdf_annots`). `src-tauri/src/pdf.rs`: a rewrite of a signed file is refused and an append is not.
- `src/features/pdf/savedAnnotations.test.ts`: the committed fixtures are read by the real pdf.js `getAnnotations()`: the Highlight with its QuadPoints, rectangle, colour, contents, author and appearance.
- `src/features/pdf/markup.test.ts`: the selection to QuadPoints rule at zoom 1 and 2, rotation 0 and 90, with a crop box offset, a `/UserUnit` and a card stretch, through a real pdf.js viewport; line merging.
- `src/features/pdf/PdfViewer.layers.test.tsx`: markup from a selection, the pending overlay, the unsaved list and undo; save order (`pdf_save` then `pdf_annotate` on the returned stamp); markup alone calls only `pdf_annotate` and the file is opened again; a signed file disables the rewrite tools with the reason and refuses to save a rewrite.

Stage D tests:

- `src/features/pdf/annotatedPdf.testutil.ts` `pdfWithLinks()`: a two-page file made with pdf-lib: a highlight (Reviewer) over "beta" on page 1, a bare note (Ann), nine links (`/Dest`, a named GoTo, https, mailto, javascript, file, Launch, GoToR, NextPage), a strike-out (Bob) on page 2, a name tree of named destinations and an outline with a named child. The viewer test reads it with the real pdf.js, with only drawing and the pdf.js layers faked.
- `src/features/pdf/pdfLinks.test.ts`: URL verdicts, link actions, destination resolution, the fraction down a page, the back and forward stack. `src/features/pdf/annotationEntries.test.ts`: PDF dates, marked text, building and ordering the list with pending items and changes, grouping, filters and search.
- `src/features/pdf/PdfViewer.links.test.tsx`: the list by page with author, date, contents, marked text and colour; filters and search; arrow-key navigation; a click scrolls (position checked against fixed card boxes) and flashes in View mode and selects with frame and panel in Edit mode; pending markup is listed as unsaved; the note popover opens, closes on Escape and on a click elsewhere, and is absent in Edit mode; internal, named and NextPage links jump to the page and position and enable Back; Back and Forward by buttons and Alt+arrows; https opens through the opener and is not history; mailto asks (Cancel and Open); javascript, file, Launch and GoToR are refused with a toast; a link to a deleted page says so; links are inert in Edit mode without the modifier and followed with Ctrl or Cmd, and not with another tool; the outline lists three bookmarks and a jump (with a named destination) goes to the point and can be undone with Back.

The external reader check: LibreOffice (`soffice.com --headless --convert-to png`) opened both fixtures and drew the page with the highlight. No `qpdf` is installed here.

Stage C tests:

- Rust (`src-tauri/src/pdf_annots.rs`): Ink, Text and FreeText appended to a classic and an xref stream file and reparsed (InkList, BS, Rect, Name, Open, F, Contents, DA, Q, the `/Helv` WinAnsi font resource, wrapped `Tj` lines, no `/Popup`); WinAnsi text drawn as octal escapes with the Unicode `/Contents` kept, a character outside WinAnsi, an empty text box and an empty ink refused; an edit rewrites the same object number with a new `/M` and a new appearance (text box text, Ink colour and move with the strokes moved, own Highlight contents with the appearance object kept, colour redrawn, move refused) and leaves the page `/Annots` alone, original bytes a prefix; a delete from an indirect and an inline `/Annots`, an unknown target and a doubled target refused; another app's Square keeps its `/AP` (5 0 R) when only `/Contents` changes, refuses a colour or rect change (also on a Link), and its delete takes the `/Popup` and leaves the Link; another app's FreeText is drawn again from its `/DA` (size 18, green), `/Q` and `/C`, with `/RC` dropped; the wrapper; and `committed_fixtures_match_the_writer` for the two new fixtures.
- Fixtures: `src/features/pdf/fixtures/ink-note-freetext.pdf` (Ink, Text, FreeText) and `edited-and-deleted.pdf` (a Highlight, an Ink and a Text, then a second revision that edits the Highlight and deletes the Text). The two Stage B fixtures were rewritten when the writer changed its key order inside the dictionary (same content).
- `src/features/pdf/savedAnnotations.test.ts`: pdf.js `getAnnotations()` finds the Ink (InkList, colour, width, rect), the Text (rect, contents, author, appearance) and the FreeText (rect, contents, appearance) with the right values, draws their appearances, and shows the edited and deleted fixture with the edited contents, no deleted note and `12R` style ids.
- `src/features/pdf/PdfViewer.annotate.test.tsx`: freehand, sticky note and text box each create a pending annotation (not a flattened one), with the stroke and the rect in user space, the unsaved list, undo and the save payload; typing is one undo step; a click makes a default text box; an empty one is not saved and non-WinAnsi text warns; the file's annotations (read by the real pdf.js from the fixture) are selected, deleted with Delete and with the panel button, undone, edited (text and colour), moved by a drag (and a bare click moves nothing); a pending drawing and note move; a pending delete drops the annotation; no selection in preview or while a drawing tool is active; a change plus a rewrite refuses; a signed file keeps the tools and appends; a certified file disables them and offers no selection.
- `src/features/pdf/markup.test.ts`: `annotTarget`, the labels, `unsupportedChars`.

jsdom lays nothing out and the pdf.js layers are replaced by fakes in the viewer test, so these checks need the running app: alignment of the selection with the glyphs at 50%, 100%, 200% and at rotations 90, 180 and 270; copy of a selected line; an Acrobat-made highlight, note and ink drawing on a real file; the search highlight position; a drawing tool not selecting text while it draws.

## Risks

- `lopdf` and files with broken xref tables or cross-reference streams: Stage B must fall back to refusing the annotation write with a clear message, never to a rewrite.
- Encrypted PDFs: the append needs the encryption dictionary and the same key to encrypt new streams. Stage B refuses encrypted files for annotation writes, as the flattening path does today.
- Rotated pages with a non-zero `/Rotate` and a crop box: the quad points must be converted through the viewport (`convertToPdfPoint`), as the existing tools do.

What needs the running app for Stage C: dragging a frame by mouse at 50%, 100% and 200% and on a rotated page; the dashed frame and the panel sitting where the annotation is; typing into a pending text box and its size against the saved appearance; a sticky note, text box and drawing from this app opened in Acrobat or Edge (appearance, the Comments list, editing the note there); an Acrobat-made note, text box, ink and highlight selected, edited and deleted here and the saved file opened in Acrobat; the focus after a click on a frame (Delete key); saving into a signed file with Acrobat still showing the signature valid.

What needs the running app for Stage D: the sidebar in a real long document (time to read all pages, the list while a save runs); marked text against real text of several fonts, ligatures and rotated pages; the flash and the 60 px offset on a zoomed and on a rotated page; a link jump to a far page (the second placement after the page is drawn) and Back returning to the exact spot; a real https link opening the system browser and a mailto link opening the mail app (the opener plugin's scope allows both); `Alt+Left` not triggering the webview's own back navigation in the Tauri window; the Ctrl-held hover cursor in Edit mode; a note popover over a note from Acrobat that has an appearance.

Stage B needs the running app for: selecting real text in a text PDF and checking that the pending overlay sits on the glyphs at 50%, 100% and 200% and at rotations 90, 180 and 270; a highlight saved to a real file opening in Acrobat or Edge with the highlight in the Comments list; saving into a signed file (Acrobat still shows the signature valid for the signed revision); the file reload after Save keeping the scroll position.
