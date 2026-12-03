# PDF-2: PDF in the notes

Status: complete. Design written 2026-12-02; Stages A to G are all built.

The user set the priority on 2026-12-02: Obsidian parity and a supreme Markdown and PDF suite. PDF-1 made the PDF tab write and read real annotations. PDF-2 ties the PDF to the Markdown notes: links that open a PDF at an exact place, highlights pulled into a note, a PDF that remembers where it was left, drafts for unsaved PDF edits, and reading comfort. References: Obsidian core (a `[[x.pdf#page=3]]` link and the PDF embed), the Obsidian PDF++ plugin (selection and annotation links, backlinks, highlight extraction), Acrobat and Edge (night and sepia reading, two-page view, last-read position).

The PDF++ link forms below are written from memory of the plugin's documentation, not checked against its source. Where Hivemind can differ without breaking a PDF++ vault, it says so.

## What exists (audit, 2026-12-02)

- PDF-1 is complete (`docs/notes-studio/pdf-1-annotations.md`): a pdf.js `TextLayer` per page, `/Annots` written by an incremental append in `src-tauri/src/pdf_annots.rs` (command `pdf_annotate`), annotations from other apps read and editable, the annotation sidebar (`AnnotationList.tsx`, `annotationEntries.ts`), internal and external links with Back and Forward (`pdfLinks.ts`, `NavStack`), the outline.
- Opening a PDF at a page (MD-0). `pdfPageOf(target)` in `src/features/links/resolve.ts` reads `x.pdf#page=3` (also with `|alias`) and nothing else. `useFollowLink` (`follow.tsx` `openLinked`) calls `openPage(ref, { split, page })` in `src/features/notes/actions.ts`, which opens the tab and calls `showPdfPage(tab, page)`. `showPdfPage` (`src/features/pdf/store.ts`) brings a History or Hex tab back to View and calls `requestPdfPage`, which sets `usePdfStore.goto[key] = page`. `PdfViewer.tsx` takes the request once the pages are laid out, calls `jumpToPage`, and clears it with `clearPdfPage`. When another window holds the file, `openTab` sends `focus-tab` with `{ keys, page }` and `focusTab` in `src/lib/transfer.ts` ends in `showPdfPage`.
- Where a link's fragment is read: `WIKILINK_FULL` in `src/lib/note.ts` keeps everything after `#` up to `|` or `]]` in `heading`, so `#page=3&selection=1,0,2,5` already parses as a link. But `clickTarget` hands the fragment on only when it matches `^page=[1-9]\d*$`, and `fragmentOf` in `src/features/preview/LinkPreview.tsx` hides only `page=\d+` from heading lookup. Both need to learn the new keys.
- PDF embeds (MD-1): `![[x.pdf#page=3&rect=x,y,w,h]]`, parsed by `parsePdfFragment` in `src/features/embeds/syntax.ts` (other keys ignored), named by `wikiName(path, files)` (file name when unique, else the whole path). A link with `&selection=` or `&annotation=` used as an embed already shows the page.
- Identity of what a link can point at. A text selection is a range over the elements of the pdf.js text layer (`textDivs`; `nonEmptyDivs` in `pageLayers.ts` maps the search numbering to them). An annotation has a pdf.js id such as `12R` (object 12), kept in `ListEntry.key` and read by `annotTarget`. PDF-1 writes annotations by append, so an object keeps its number; a pdf-lib rewrite (page edits, flattening) renumbers.
- Drafts (Markdown). `src-tauri/src/drafts.rs` keeps one JSON file per key in `%APPDATA%\dev.hivemind.app\drafts` (atomic write, 32 MB limit, a damaged file moved aside), commands `draft_put`, `draft_get`, `draft_delete`, `draft_list` in `lib.rs`, the frontend side in `src/documents/` (`useKeepDrafts`, `flush.ts`, `session.ts`). The PDF store (`store.ts`) keeps `PdfEdits` (markups, annotation edits, flattened overlays, page list, form values) only in memory; nothing of it survives a restart.
- Pages panel: `PdfViewer.tsx` (`pdf-thumbs`) lists `Page N` text buttons with edit controls. No image.
- Reading: zoom and a page list, no colour mode and one page across only. No memory of the last page or zoom.

## Gap and target, by item

### 1. Copy link to page, selection and annotation

- Obsidian core: a PDF link can name `#page=N`. PDF++: copy a link to the selection (`selection=`) and to an annotation, a link that highlights the place when followed, a "copy link" in the context menu and a hotkey, the link text defaulting to the selected text.
- Exists: page links open. Nothing builds them.
- Gap: no way to copy a link at all; links cannot name a place inside a page.
- Target: Stage A.

### 2. Extract highlights into a note

- PDF++: a command that lists the highlights of a PDF in a note, each with a link back.
- Exists: the annotation list model (`annotationEntries.ts`, with marked text and contents), and Stage A's annotation links.
- Target: Stages E and F.

### 3. Last-read page and zoom

- Acrobat, Edge and Obsidian's PDF view reopen where the reader left off.
- Exists: nothing; the tab opens at page 1 at the default zoom.
- Target: Stage B.

### 4. Drafts for unsaved PDF edits

- Exists: Markdown drafts; the PDF's `PdfEdits` is in memory and is lost on a crash or quit (the quit path warns about it only through the dirty dot).
- Target: Stage C.

### 5. Reading comfort

- Acrobat and Edge: dark and sepia page colours, a two-page view, page thumbnails as images.
- Exists: none of the three.
- Target: Stages D and G.

## Decisions

### Link syntax

All forms are Markdown wiki links to the file, with the place in the fragment, keys joined by `&` as the embed already does. Unknown keys are ignored, so older Hivemind and the embed keep working.

| Form | Meaning |
| --- | --- |
| `[[x.pdf#page=3]]` | page 3 (exists since MD-0, unchanged) |
| `[[x.pdf#page=3&selection=12,0,14,18]]` | text on page 3 from item 12 offset 0 to item 14 offset 18 |
| `[[x.pdf#page=3&annotation=12R]]` | the annotation with pdf.js id `12R` on page 3 |
| `[[x.pdf#page=3&rect=50,600,300,120]]` | a region (embed only; as a link it is the page) |

Choices:

- `selection=bi,bo,ei,eo` follows PDF++: the index of the first and last element of the page's text layer (`textDivs`, in pdf.js order, empty items included, which is the numbering `layer.textDivs` has and not the search's), and the character offset inside each (end offset exclusive). Offsets count the item's string.
- `annotation=` takes the pdf.js id as PDF++ does. `page=` is always written with it, so a link still lands on the right page if the id no longer resolves.
- The link text is `[[name#...|alias]]`. `name` comes from `wikiName(path, files)` (the embed's rule). The alias for a selection is the selected text cut at 60 characters, with `]`, `|` and line breaks removed; for an annotation its marked text or contents, else `Page N`; for a page `file.pdf, p. N`. The alias is what the reader sees in the note, so it also records the quote when the PDF later changes.
- Pasted as Markdown wiki links (`[[...]]`), copied as text to the clipboard. A copy never changes the PDF.

How a link resolves, and what happens when it does not (Stage A):

- Page: as today, scroll to the page. A page past the end of the document opens the last page with the toast "This PDF has N pages, so page M was not found."
- Selection: scroll to the item's first element, mark the elements from `bi` to `ei` with the class `link-hit` for 2 seconds (no animation with reduced motion). The offsets are used to scroll and to build the selection range (the marked boxes are whole elements in Stage A; exact offsets are a later refinement). A selection that cannot resolve (an index past the page's elements, or the offsets out of range, which is what a changed or re-OCR'd file looks like) opens the page and shows the toast "That selection is no longer in this PDF. The page is shown." Text that moved but still exists is not searched for: the numbers are a position, not a quote. The alias in the note keeps the quote, and the sidebar search finds it.
- Annotation: scroll to the annotation and flash its box (`.pdf-flash`, as a click in the sidebar does); in Edit mode also select it, as the sidebar pick does. An id not on that page (deleted, or object numbers changed by a rewrite) opens the page with "That annotation is no longer in this PDF. The page is shown."
- Both anchors work through the same `goto` request as a page does; a request made before the pages are laid out waits for them, as now.

Why not a stable annotation id. A written annotation carries a `/NM` (a UUID, PDF-1 Stage B) that survives a rewrite, but pdf.js does not put `/NM` in the annotation data it hands the viewer, and PDF++ links use the pdf.js id. Stage F uses `/NM`-independent matching to repair extracted notes (below). A `nm:` form can be added later if reading `/NM` proves cheap; it is not in the stage list.

### Extract to a note (Stages E and F)

The command "Extract highlights to a note" writes or refreshes a managed region in a Markdown note, one block per annotation (highlight, underline, strikethrough, sticky note, free text; the same set the sidebar lists).

```
<!-- hivemind:pdf-extract file="x.pdf" -->
<!-- hivemind:item key="12R" page="3" -->
> The marked text.  [[x.pdf#page=3&annotation=12R|p. 3]]

Anything the user types here is theirs.
<!-- hivemind:end -->
```

Rules:

- Region and items. The region is delimited by the `hivemind:pdf-extract` comment and the closing `hivemind:end` comment; each item starts at its `hivemind:item` comment. The managed line of an item is the first quote line (`> ...` with its link); everything from the line after it to the next item comment is the user's.
- Refresh rewrites only managed lines. For an existing key, the quote line and link are replaced (the PDF text or page may have changed); the user's lines under it are kept byte for byte. New annotations are appended at the end of the region in page order. An annotation that is gone is not removed: its quote line gets the suffix `(removed from the PDF)` and its user text stays. Nothing outside the region is touched, and a note with no region gets one appended at the end, never inserted over text.
- Order is by page, then top to bottom (the sidebar's reading order), but a refresh does not reorder existing items, because the user may have moved them.
- Keys and rewrites. The key is the pdf.js id. If the file was rewritten (ids changed), a refresh first re-keys an item whose annotation is missing when exactly one annotation on the same page has a box that overlaps its old one by at least 90% and the same marked text; otherwise the item is marked removed and the annotation is added as new. The item's page and box are kept in the comment (`rect="..."`) for this.
- Frontmatter is not used: a property would say "this note has an extract" but not where the region ends, and Obsidian's PDF++ keeps its extract inside the note body too. The note's own text outside the markers is never parsed.
- The note is edited through the open document (so an open Markdown tab sees it and the draft system keeps it), or created as `x highlights.md` next to the PDF when the user picks no note. The command shows the diff count ("3 added, 1 updated, 1 removed from the PDF") in a toast. The refresh is manual (a button and a command); no background rewriting of notes.

### Where state is stored

Operational records, never in Living Memory, under `%APPDATA%\dev.hivemind.app`:

- Last-read position (Stage B): `%APPDATA%\dev.hivemind.app\pdf-state\<name>.json`, one small file per PDF, where `<name>` is the draft key's sanitising of the file's notebook id and path (`drafts::file_for` rule). Content: `{ page, frac, zoom, mode, at }` (page number, how far down it, the zoom value or "fit", the reading mode of Stage D, when). It is written (debounced, 1 second after the last change, and on tab close) with the same atomic write as drafts. A PDF opened through a link that names a place does not use the stored place. A renamed or moved file loses its entry (the key is the path); this is accepted, like Obsidian. Old entries are pruned to the newest 500 files at startup.
- PDF drafts (Stage C): the existing `%APPDATA%\dev.hivemind.app\drafts` folder and `draft_put`/`draft_get`/`draft_delete`, with key `pdf-<notebook>-<path>`, so they are listed and cleaned with the rest. A draft holds the serialisable parts of `PdfEdits` (markups, annotation edits, the page list, form values) plus the stamp (sha256, size, mtime) of the file they were made against. Image and signature overlays carry bytes, so they go in as base64; the 32 MB draft limit applies and a draft over it is refused with the same message ("not kept"), and the dirty dot stays so the quit path still warns. On open, a draft whose stamp equals the file's current stamp is offered ("Restore unsaved changes from <time>" / "Discard"); a draft whose stamp differs is kept aside and the user is told the file changed on disk. Saving or discarding deletes the draft. Undo history is not kept.
- Reading mode and the two-page setting are per user, in the same pdf-state area as a global `pdf-state\_view.json`, with a per-file override only for the last mode used in that file (Stage D).

### Reading comfort (Stages D and G)

- Night mode inverts the page canvas with a CSS filter (`invert(1) hue-rotate(180deg)`) on the canvas only, so the text layer, annotation frames and selection stay as they are; annotation overlays drawn in SVG keep their colours. Sepia is `sepia(0.45) brightness(0.95)` on the canvas with a warm background behind the pages. Both are view-only and never touch the file or the saved annotations. Edge's and Acrobat's "page colour" is the model. Print and export are unaffected.
- Two-page spread: pages laid out in pairs (1 | 2 3 | 4 ... with an option to start with the cover alone), still one scroll area, the existing card component twice per row, zoom fit to the pair. Page jump, link jumps and the "active page" logic use the row of the page. Disabled while a page is being edited, in Edit mode (reordering and the edit overlays assume one column), and below a width of 900 px.
- Thumbnails: the Pages panel gets a small canvas per page (about 96 px wide) rendered by pdf.js with `page.render` into an `OffscreenCanvas`-or-canvas at scale about 0.2, only for rows in view (an `IntersectionObserver`, 2 at a time, cached by page id and rotation), with the "Page N" label under it. Blank and merged pages draw a plain rectangle. Edit controls stay.

## Left out, and why

- Opening a PDF++ vault's `&color=` and `&offset=` forms: the keys are ignored (the page still opens). Colour is a PDF++ highlight-and-backlink feature; in Hivemind a highlight's colour is the annotation's.
- Backlink markers drawn on the PDF where a note links to it (PDF++ "backlink highlighting"): large (needs the notes index to hold PDF links by anchor and a live layer) and not in the requested scope. It is the natural PDF-3 item.
- Searching for text that moved when a selection link no longer matches: positions are not quotes, and a fuzzy re-anchor can point at the wrong text. The alias carries the quote.
- A `/NM`-based annotation link: needs the data pdf.js does not expose.
- Exact-character highlight for a selection link in Stage A: it marks whole text elements. A text item is usually a line fragment, so the mark is a line, not a word.
- Cross-device sync of last-read state: operational data stays on the machine.
- Rewriting the note automatically when the PDF changes.

## Stages

Each stage is one commit plus review.

| Stage | Contents | Done when |
| --- | --- | --- |
| A | Link forms (build and parse, `pdfAnchor.ts`); the open path carries the place; selection marked briefly, annotation flashed and selected; "Copy link" for the page, the selection and an annotation (toolbar, selection, annotation list); mismatch messages | tests below pass |
| B | Last-read page, scroll and zoom per file in `pdf-state`; Rust commands, store, restore on open unless a link names a place | reopening a PDF returns to where it was; a link wins |
| C | PDF drafts in `drafts`: write on change (debounced), restore offer on open, delete on save or discard, quit path counts them | an app restart keeps pending markup and page edits |
| D | Night and sepia modes (toolbar menu, remembered) | canvas colour changes, overlays unchanged |
| E | Extract highlights: the block format, a pure builder (`extract.ts`) with tests, a command that writes a region to a new note (built; the refresher moved to F) | the region is written |
| F | Refresh through the UI (button in the annotation sidebar and a command), re-keying after a rewrite, the toast counts (built) | a refresh after an edit in the PDF updates only managed lines |
| G | Two-page spread and image thumbnails in the Pages panel | both work with link jumps and zoom |

Order: A is first because B to G all want links that open to a place, and E writes them. F follows E; D and G are independent of the rest and can move.

## Tests (Stage A)

- `src/features/pdf/pdfAnchor.test.ts`: parse and build for each form (page, selection, annotation, a mix, junk keys, bad numbers, `|alias`), alias cleaning, round trip.
- `src/features/pdf/pageRequest.test.ts`: the request carries the place; an anchor reaches the store from `openPage` and `focusTab`.
- `src/features/pdf/PdfViewer.layers.test.tsx` or a new viewer test: a selection request marks the right elements and clears; an annotation request scrolls, flashes and selects in Edit mode; a bad selection or annotation shows the toast; Copy link writes the link text to the clipboard for a page, a selection and an annotation.
- `src/lib/note.test.ts` and `src/features/links/resolve.test.ts`: `clickTarget` keeps the new keys, `pdfPlaceOf` reads them.

What needs the running app: that a copied selection link, pasted in a note and followed, marks the text actually selected, at several zooms and on a rotated page and a PDF with ligatures; the flash position; the copy button with the real clipboard; Ctrl+click in a Markdown preview and in live preview.

## Stage A: what was built

- `src/features/pdf/pdfAnchor.ts`: `PdfPlace` (`page`, `selection`, `annotation`), `parsePdfPlace`, `pdfPlaceOf` (a link target), `buildPdfLink`, `linkAlias`, `pageAlias`, `selectionFits` (the miss rule), `selectionOfRange` (a DOM range to `[bi, bo, ei, eo]` over the text layer's elements; a range that ends at the start of an item leaves that item out).
- The place travels where the page number did: `pdfPageOf` now reads it from `pdfPlaceOf`; `openPage(ref, { place })`, `openTab(..., { place })`, the `focus-tab` event and `focusTab`, `requestPdfPage` and `usePdfStore.goto` (now a `PdfPlace` per file) all carry it. `clickTarget` (`src/lib/note.ts`) and `fragmentOf` (`LinkPreview.tsx`) accept the longer fragment.
- `PdfViewer.tsx`: `showPlace` takes the request once pages are laid out. A page past the end opens the last page with a toast. A selection is passed to the page card, which checks it against the text items (`selectionFits`), marks the elements from the first to the last item with `link-hit` for 2 seconds and scrolls to the first; a miss gives a toast. An annotation is looked up by pdf.js id on that page, scrolled to and flashed (`revealRect`, shared with the sidebar pick), and selected in Edit mode; a miss gives a toast. The page number in a link is the file's page: `shownIndexOf` finds the card by source page, and copying refuses (toast) for a page that is not in the saved file.
- Copy: a toolbar button "Copy link" (the selected text on one page when there is some, else the page the reader is on) and a small button on each saved annotation in the sidebar. The link name is `wikiName(path, files)`, where `files` is the notebook's tree passed down from `PdfTab` (`linkFiles`). A PDF opened from outside a notebook refuses with a toast.
- Marking is by whole text element, as the design says. Not done in Stage A: a keyboard shortcut for Copy link, a context-menu entry, and a paste handler that turns a copied PDF selection into a quote with its link.

Changes after the review of the first Stage A commit (these replace the matching statements above):

- The mark covers the selected characters only. `markSelection` in `pdfAnchor.ts` builds one DOM `Range` per item over the offsets and paints them with the CSS Custom Highlight API (`::highlight(pdf-link-hit)`, 2 seconds). Where the API is missing it marks whole elements, as before.
- A selection request is consumed on its first reveal (the viewer drops it in `onAnchorDone`); the 2 second mark has its own timer, so a text layer built again later does not replay it.
- The alias is literal: `linkAlias` drops `* _ backtick ~ < > \`, brackets and bars, a URL scheme, `www.` and `@`, so Reading shows the quote and the link does not break. A quote with `snake_case` loses its underscores.
- The link name is `pdfLinkName`: the file name when unique, else the shortest trailing path no other file ends with, else the whole path; the whole path while the folder tree is loading. A root file whose name another file has cannot be told apart by name, so the copy succeeds with a warning that the link opens the nearest one.
- A file name with `#`, `|`, `[` or `]` is refused with a toast (`linkableName`).
- `selectionOfRange` returns null unless both ends of the range are inside the page's text layer, so a drag from one page into the next gives the "select text on one page" message.
- `clickTarget` and `fragmentOf` use `parsePdfPlace`, so `#color=yellow&page=3&selection=...` keeps its place whatever the key order.
- Annotation list: the copy buttons are not tab stops (`tabIndex -1`); Ctrl or Cmd+C on a focused row copies its link. The list stays one tab stop.
- Deferred: an anchor applied to a substitute page after an unsaved page deletion, an older annotation lookup finishing after a newer link, and a scroll target that is a detached empty text item.

## Stage B: what was built

- Storage: `%APPDATA%\dev.hivemind.app\pdf-state\<key>.json`, one file per PDF, written atomically (temp file and rename) by `src-tauri/src/pdf_state.rs` through the commands `pdf_state_put` and `pdf_state_get`. The key is `file-<sha256>` of the document key `file:<notebook>:<path>` (`draftKeyOf`, the same hash the Markdown drafts use), so a PDF with a changed or moved path has no place, as designed. Content: `{ page, frac, zoom, at }`; there is no `mode` yet (Stage D). A place over 4 KB is refused; a damaged file reads as no place. At startup `pdf_state::prune` keeps the 500 files written most recently (by modified time) and removes the rest, with any temp file a crash left.
- `src/lib/pdfState.ts`: `getPlace`, `putPlace` (storage failures are swallowed: a place is a convenience), `parsePlace` (drops a malformed place; clamps `frac` to 0 to 1 and an out-of-range zoom is ignored), `clampPlace` (a page past the end of the file becomes the last page, from its top).
- `PdfViewer.tsx`: once the pages are laid out the viewer reads the place and, unless a link asked for one (`linkAsked`, set when a `goto` request arrives), sets the zoom and scrolls with `scrollToPos`, which re-places the jump while page sizes are still being measured. Nothing is written before that decision, and arriving does not write the place back. The scroll listener notes the page and fraction at the top of the view (`readAnchor`, once per animation frame) and keeps the place 1 second after the last scroll or zoom change (`PLACE_SAVE_MS`) and when the viewer unmounts. A zoom change alone is kept the same way, with the reading position taken at that moment (not while the restored place is still being gone to). `page` is the card position, not the file's page number, so with unsaved page edits it is where the reader was in the edited list.
- The zoom is also kept by the existing document zoom (`hivemind.docZoom`, keyed by document and following renames); the place's zoom is applied over it on open, so the two agree except after a move, where only the document zoom follows.
- Not done in Stage B: the reading mode, following a renamed or moved file, and a place for PDFs over 64 MB that open without bytes (they have a place like any other; it is not tested separately).
- Tests: `src/lib/pdfState.test.ts`, `src/features/pdf/PdfViewer.place.test.tsx` (saved 1 second after scrolling, saved on close, restored, zoom restored, a link wins, a shorter file clamps, a damaged place is ignored) and the Rust tests in `pdf_state.rs` (round trip, damaged and oversized, pruning).
- What needs the running app: the restore on a real, large PDF whose later pages are measured after the jump, a fit zoom restored at the real pane size, and the place after quitting and restarting.

## Stage C: what was built

Where this differs from "Where state is stored" above, this is what the app does.

- Storage: the existing drafts folder (`%APPDATA%\dev.hivemind.app\drafts`) through `draft_put`, `draft_get` and `draft_delete`; no Rust change. The key is `pdf-<sha256>` of the document key (`pdfDraftKey` in `src/features/pdf/pdfDraft.ts`), not `pdf-<notebook>-<path>`, so it fits the key rules and cannot meet a page draft. The draft is `{ key, kind: "pdf", target, stamp, edits, merged, savedMarkups, savedAt }`: `edits` is the whole of `PdfEdits` (page list, flattened annotations with image data URLs, markups, annotation changes, form values), `merged` holds the PDFs merged in as base64, and `savedMarkups` keeps a restore from appending markup an earlier partial save already wrote. Undo history is not kept. The Rust page-draft code ignores drafts whose `kind` is not `file`, so moves and migration leave them alone.
- Writing: `watchDrafts` (started by the first `openPdf` or `adoptPdfSession`) subscribes to the store and writes the draft of a dirty session 1 second after its last edit (`flushPdfDraft`); writes and deletes of one PDF run in order (`inOrder`). `flushPdfDrafts` runs on `pagehide`, but an async write may not finish while a window closes, so the last second of edits can be missing after a crash; the dirty dot and the quit prompt still warn about unsaved edits.
- Size: a draft over 32 MB (counted in characters of JSON, before the Rust check) is not sent. The draft already on disk is deleted, since it would bring back older edits than the ones on screen, the session stays dirty, and the banner (`draftWarn`) says the changes are not kept as a draft. A failed write shows its message the same way. The notice goes when a later write succeeds.
- Opening: only the first open of a PDF in a run looks for a draft (`meetDraft`). A draft whose stamp has the same content hash and size as the file, and whose pages fit it, is applied at once: the session is dirty, the tab shows the dirty dot, and a banner says "Unsaved changes from <time> came back" with "Keep them" and "Discard them" (the file is read again and the draft deleted). This is a change from the design above, which offered a restore first. A draft whose stamp differs, or that does not fit the pages, is never applied by itself: a banner says the file changed and offers "Apply them to this file" or "Discard them". Applying drops changes to annotations already in the file (they name objects of the older file) and says how many were left out. While an offer waits, new edits are not written over the offered draft; the banner says so.
- Deleting: a save that ends the edits, a reload of a dirty session (Reload from disk, or the reload after a save), discarding, and a save with nothing to write all delete the draft. A rename or move deletes the old path's draft and the next write goes under the new key.
- Not done in Stage C: a session moved to another window does not carry a waiting offer; a retried failed open skips the draft check; the remembered place is read before a page-merging draft is applied; the old name's draft is deleted before the renamed one is written; the modified time of the stamp is kept for the message but does not decide; the quit path counts the dirty dot, not the draft.
- Tests: `src/features/pdf/store.draft.test.ts` (written on edit and after 1 second, not written for reading, restored with notice, page edits restored, stale stamp offered not applied, offer not overwritten, restore onto a changed file, discard of the offer and of restored changes, cleared on save, the 32 MB limit, rename).
- What needs the running app: a crash or kill with unsaved markup and then a reopen; a draft with a large merged PDF or image stamp against the real 32 MB limit; the banners and their buttons; closing a tab with Discard (see above).

## Changes after the review of Stages B and C (630cbf1, 549bb5d)

These replace the matching statements above.

- Discard on close: closing a PDF tab with unsaved changes and choosing Discard deletes the draft and drops the session (`discardPdfEdits`); the dialog says the changes are lost. Closing without the question (a twin tab, or a tab moved to another window) leaves the draft alone.
- A draft is stamped with the file the edits start from (`draftStamp`, the stamp of `baseBytes`). When a save ends while the user went on editing, the session stamp moves to the saved file but the draft keeps the old stamp, so the next open offers the draft instead of replaying edits the saved file already has.
- Applying an offered draft to a changed file keeps the file's own page list and takes only markup, flattened tools and form values for fields that exist. A draft with page edits (moved, rotated, deleted, added or merged pages), or with changes on pages the file no longer has, is refused with the reason in the offer banner (`offerWhy`); the offer and the draft stay until the user discards them.
- An offered draft is not deleted by saving newer edits or reloading: the offer survives `openPdf(ref, true)`, and `dropDraft` does nothing while an offer waits.
- Releasing a session with unsaved changes (the last tab closed without the Discard question) writes its draft first and drops the session afterwards, unless a tab shows it again. A failed write is reported by a toast. A session released because it went to another window writes nothing (`releasePdf(key, false)`).
- The quit and window-close flush (`flushWindowDrafts`) includes `flushPdfDrafts`, which queues behind writes in flight, skips edits already written, and returns a line for each PDF whose changes could not be kept.
- A new edit clears the recovery notice, so its "Keep them" and "Discard them" buttons no longer offer to throw away a new edit.
- Every discard path deletes the draft (`discardPdfEdits`): closing a tab with Discard, deleting the file or folder (`discardPdfUnder`), and removing its notebook. Quitting is not a discard: the quit and window-close paths keep PDF drafts and wait for the write (`flushPdfDrafts`), `unsavedBinaryFiles` (and so a pop-out's probe) counts only Word files, and the quit dialogs say PDFs are kept as drafts. There is no "close all" or "close others" in the app.

## Stage D: what was built

- Control: a select named "Page colour" (Light, Night, Sepia) in the PDF toolbar (`PdfViewer.tsx`), a normal tab stop, changed with the arrow keys. Its title says the colour is view only. The viewer sets `data-pdf-mode` on `.pdf-pages-scroll`, and every rule hangs on that attribute.
- Technique: a CSS filter on `.pdf-page-canvas`, as the design says, not the pdf.js page colour option. The filter switches at once with no redraw, costs nothing to keep, and cannot change what pdf.js draws or what a save writes. pdf.js's `pageColors` re-maps every colour, forces a redraw of each page on a switch, and flattens the annotation colours drawn into the canvas. Night is `invert(1) hue-rotate(180deg)`, sepia is `sepia(.45) brightness(.95)` (`src/App.css`). The card and the area behind the pages take a dark or warm colour, so a page not drawn yet is not a white flash.
- What stays as it is: the text layer (its selection, search hits and the Stage A `link-hit` mark), the link layer, the SVG and HTML overlays (pending markup, annotation frames, the edit tools and their panel) are other elements, not the canvas, so the filter does not touch them. Three overlay rules for night: a pending highlight uses normal blending (multiply would vanish on a dark page), the text selection is a lighter blue, and the typed text of a text box overlay has a light backing, since its dark ink would not read on a dark page.
- Images: the filter inverts a photo with the page, so a photo looks like a negative in night mode. This is the limit of a canvas filter; the design did not choose a way around it, and none is built. Sepia does not invert, so photos keep their look.
- Memory: `usePdfView` (`readingView.ts`, `localStorage` key `hivemind.pdfView`) keeps the user's last choice; a file where the reader chose a colour keeps it with its place (`mode` in the `pdf-state` JSON, `ReadingPlace.mode`) and opens in it over the user's choice, without writing it back. A file where the reader never chose has no `mode` and follows the user's choice. A change is written 1 second later with the place. This differs from the design above, which kept the user's setting in `pdf-state\_view.json`: the `localStorage` store gives the toolbar its value on the first frame and matches `hivemind.docZoom`.
- Never tinted: the file and a save (the colour is not in the session or in any request to the Rust side), the drawing request (`page.render` gets the same three options as before), drafts, and thumbnails (a thumbnail is not `.pdf-page-canvas`; Stage G draws them apart). Print: the app prints only the Markdown print page, and `@media print` also sets `.pdf-page-canvas { filter: none !important; }`.
- Tests: `readingView.test.ts`, `readingView.css.test.ts`, `PdfViewer.mode.test.tsx` (the control and its name, switching, keeping for the user and for the file, no write on arrival, the draw request and session untouched).
- What needs the running app: how night looks on a real scanned page, a page with a photo, annotations drawn into the canvas (a highlight's colour after the filter), selection and search hits on a dark page, a pending highlight and text box in night mode, and the colours with Windows high contrast (the filter is not changed for forced colours).

## Stage G: what was built

Two-page spread

- Control: a select named "Page layout" next to "Page colour" in the PDF toolbar: "One page", "Two pages (1-2, 3-4)" (odd first, `odd`) and "Two pages, cover alone (1, 2-3)" (even first, `even`), as the pdf.js spread modes. The setting is the user's, in `usePdfView` (`readingView.ts`, `localStorage` key `hivemind.pdfView`), not per file.
- Layout: `spreadRows(count, spread)` (`readingView.ts`) gives the rows; `PdfViewer.tsx` wraps each pair of page cards in `.pdf-spread-row` (a flex row, 16 px between the pages) inside the one scroll area. One page across renders as before, with no row element. The last odd page, or an even-first page with no partner, is a row of one. A row of one is centred, not set on one side as Acrobat does for a cover.
- When it applies (changed after the review of 4c4330d): two pages across need a document of two pages or more and a page area at least 560 px wide (`SPREAD_MIN_WIDTH`, measured on the scrolling area after the sidebars and its padding, so about 270 px a page). The first rule, 900 px, never held in the real layout (at 1920 px with the notes tree and the right sidebar open the area is about 400 px with the Pages panel open and 770 px with it closed). Fit width scales the pair down to the area. In a narrower area the viewer shows one page across, the setting is kept, and a note beside the control reads "One page: the pane is too narrow for two" (`.pdf-layout-note`, also in the control's title); at 400 px it still does not apply, close the Pages panel or the right sidebar.
- Edit mode: the design disabled the spread in Edit mode and while pages are edited, because "reordering and the edit overlays assume one column". They do not: reordering is in the Pages panel, and every overlay is placed against its own page card's rectangle. So the spread works in Edit mode, with annotation editing and page edits (rotate, reorder, delete, insert, merge) as in one column. This follows the task for Stage G and replaces the design above.
- Zoom: fit width and fit page use what each pair holds (changed after the review): the sizes of all pages as shown are read when a spread is on (`pageDims`), the widest pair decides fit width, `(width - 16) / (sum of the pair's widths)`, and fit page uses the tallest page; a page not read yet counts as page 1. A fixed zoom is unchanged. The render window is twice as many pages (`RENDER_WINDOW` per row).
- Changing the layout: the reading position (page at the top, how far down, the middle of the width) is kept over the change as it is over a zoom, so a fixed zoom stays on the same page. The observer that follows the active page is attached again when the layout changes, because the page cards are new elements. Not done: the sideways position in a panned spread.
- Jumps and place: the page cards, their `data-pdf-page` and `data-pdf-index`, the link request, `jumpToPage`, `scrollToPos`, find and the remembered place (card position) are unchanged; a jump scrolls to the card, which is at the top of its row. The Previous and Next page buttons move by a row (`rowOfPage`); the counter still shows the page at the top.

Thumbnails

- `PageThumb.tsx`: each row of the Pages panel has a box of a fixed size (96 x 124 px, turned for a landscape page, and the page's own proportions once drawn) holding a canvas that stays empty (0 x 0) until its draw starts, so the list does not jump or overflow; the canvas is 96 px wide (pdf.js draws it at the device pixel ratio, up to 2), inside the "Page N" button, with the label under it. The button, its name and its tab stop are as before; the image is `aria-hidden`. Edit controls (select box, move up, move down, delete) are unchanged.
- Lazy: an `IntersectionObserver` (120 px margin) marks a row visible; only a visible row asks to be drawn. Without an observer nothing is drawn. Jobs go through `createThumbQueue(2)`, two at a time, in the order the rows came into view; a row that leaves the view before its turn is taken out of the queue. The wait for a page is raced against cleanup, so a document whose worker was stopped (a save or reload) does not keep a slot for ever. In Edit mode the row wraps: the checkbox and the thumbnail button on one line and the move and delete buttons under them.
- Cache and release: the canvas of a row is the cache. A row is drawn once for its document, source page and rotation; scrolling away and back, a reorder, a delete or an insert elsewhere draw nothing again. A document of more than 60 pages (`THUMB_KEEP_PAGES`) gives a row's pixels back when it leaves the view and draws it again when it returns; a shorter one keeps them.
- After page edits: a rotate redraws that row only (rotation is part of what was drawn), an inserted blank page is a white box with no canvas (`pdf-thumb-blank`), reordering and deleting keep each row's image because rows are keyed by page id, and a saved and reloaded file redraws because its document is new.
- Merged pages are drawn from the merged document, which is already open; the design said merged pages would be a plain rectangle, and drawing them costs nothing extra. Unsaved markup and overlays are not in a thumbnail.
- No tint: a thumbnail is drawn by pdf.js from the document into its own canvas, not copied from the page view, and no colour rule reaches `.pdf-thumb-canvas` (`readingView.css.test.ts`).
- Tests: `readingView.test.ts` (`spreadRows`), `PdfViewer.spread.test.tsx` (the control and its names, one page by default, odd and even pairs with the last odd page alone, remembered for the user, one page across under 900 px, a one-page file, fit width for the pair, a link jump, the remembered place, find, row buttons, Edit mode with a page insert), `PdfViewer.thumbs.test.tsx` (nothing before view, only visible rows, 96 px, two at a time, kept and released, no tint, rotate, reorder, delete, insert, names and tab stops), `PageThumb.test.ts` (the queue).
- Not done: a cover set against the gutter in an even-first spread, a spread that follows the window across a pop-out (each window reads `localStorage` on load only), thumbnails drawn with unsaved overlays, and the thumbnail list scrolling to follow the page being read.
- What needs the running app: the look of the pairs at several zooms and page sizes (mixed portrait and landscape in one row), the scroll and the active page in a long spread, the fit at the real pane size, the sidebar opening and closing across 900 px, thumbnails of a real large PDF (drawing speed, memory when scrolling the panel), thumbnail sharpness at 125 and 150 percent display scaling, and Edit mode drag, resize and text entry on the right-hand page of a pair.

## Stage E: what was built

- Command: a toolbar button "Extract" next to "Copy link" in the PDF tab, and a button "Extract to a note" at the top of the annotation sidebar (`PdfViewer.tsx` `extractHere`, `AnnotationList.tsx` `onExtract`). Both do the same. There is no keyboard shortcut and no palette entry yet (the palette command is a Stage F item, from the note).
- Reading: `readExtractItems` in `src/features/pdf/extractRead.ts` reads every page of the saved document that pdf.js holds (`baseDoc`), with the sidebar's own `buildEntries` and `markedText`, so the marked text is the same as the list shows. Markup waiting to be saved lives in the viewer's session and is not in that document, so it is never extracted. The toast says how many unsaved changes were left out ("3 unsaved annotation changes are not included. Save the PDF and extract again."). Nothing is refused for them; the saved annotations are written.
- Which annotations: highlight, underline, strikeout, squiggly underline, sticky note and text box (`EXTRACT_KINDS`). Freehand drawings and shapes have no text and are left out; the design's "the same set the sidebar lists" would have written empty items for them. Order is page, then top to bottom, then left to right (`sortItems`).
- Format (`src/features/pdf/extract.ts`), as in "Extract to a note": `<!-- hivemind:pdf-extract file="x.pdf" -->`, then for each annotation `<!-- hivemind:item key="12R" page="3" rect="50,600,300,620" -->`, a quote line, a blank line, and `<!-- hivemind:end -->`. `file` is the PDF's path in the notebook, `page` the file's page number, `rect` the box in user space rounded to two places. A value written into a comment has `"`, `<` and `>` percent-encoded (`attrValue`).
- The quote line is `> marked text  [[x.pdf#page=3&annotation=12R|p. 3]]`. A comment on the annotation, or the text of a note or text box, follows the marked text as `(comment: ...)` on the same line, so the whole of what the PDF says is the managed line and a refresh can keep it current. An annotation with no marked text and no comment is named by its kind (`(note)`). The colour is not written: the design's block has no place for it. The link name is `pdfLinkName`, as a copied link uses it, and the alias is always `p. N`.
- Cleaning: `quoteText` runs the text through `linkAlias` (so `* _ backtick ~ < > \`, brackets, bars, URL schemes, `www.` and `@` go, which also keeps `-->` out of a comment) and then escapes what is left that Markdown or Obsidian would read: `#`, `$`, `=`, `%` and `^` get a backslash, and a line that starts with `-`, `+` or `1.` gets one too. A quote is cut at 600 characters with `...`. Line breaks become spaces.
- The note: `x highlights.md` next to the PDF (`extractNotePath`), with the heading `# x highlights` and the region, created with `createDoc` (`file_create`, which refuses an existing file), the notebook tree refreshed and the note opened in a tab (`extractToNote` in `extractActions.ts`). A PDF with nothing to extract writes no note and says why. A PDF outside a notebook, and a file name with `#`, `|`, `[` or `]`, are refused with a toast as Copy link refuses them. If another PDF has the same name and the file sits in the root, the links name it without a folder and the toast warns they open the nearest one.
- A note that already exists is opened and left as it is, with the toast "x highlights.md already exists, so it was opened." The offer to refresh it is Stage F.
- Not done in Stage E: choosing another note or a folder (the design says "or where the doc says", and the doc says the note next to the PDF), appending a region to a note that exists without one, and the keyboard shortcut.
- Tests: `extract.test.ts` (quote line, cleaning, region, new note, order, keys), `extractRead.test.ts` (each kind, the kinds left out, order, hidden annotations, a page that cannot be read, the real fixture), `extractActions.test.ts` (the note and its path, the toasts, nothing to extract, an existing note, a failure, a PDF outside a notebook, a bad name, a duplicate name), `PdfViewer.extract.test.tsx` (the toolbar button, the sidebar button, an existing note, unsaved markup left out).
- What needs the running app: the real note appearing in the tree and opening in a tab, the links in the note followed to the annotation, marked text from a real scanned or multi-column PDF, and the look of the quote line in Reading view and live preview.

## Stage F: what was built

Reaching the refresh

- From the PDF: a button "Refresh the note" under "Extract to a note" in the annotation sidebar refreshes `x highlights.md` next to the PDF (`refreshHere` in `PdfViewer.tsx`). When "Extract" finds that note already there it opens it and shows the toast "x highlights.md already exists, so it was opened." with the action "Refresh it" (a toast action, so it asks nothing and the note stays open).
- From the note: the palette command "Refresh PDF highlights in this note" (`Palette.tsx`), listed for an open Markdown note that is in a notebook. It reads each `pdf-extract` region of the note (from the open tab's text when it is open, else the file), opens the PDF each region names (`file`) from the notebook, and refreshes that region (`refreshFromNote`). A note that names several PDFs is refreshed from each in turn. This also covers a note that was renamed or moved, which the button in the PDF would not find. There is no button in the note itself.
- The refresh reads the PDF as saved (`readExtractItems`), as Extract does, so unsaved markup is not included and the toast says how many unsaved changes were left out.

What a refresh writes (`refreshExtract` in `extract.ts`, pure)

- Only managed lines: the `hivemind:item` comment and the first quote line of an item. Every other byte of the note, in the region and outside it, is returned as it was, including the user's lines, Windows line endings, and text before and after the region. Other attributes and the spacing inside an item comment are kept (`withAttr` sets `key`, `page` and `rect` in place).
- For an item whose key is still in the PDF: the quote line is written again and the page and box are updated. Counted as "updated" only when something differs, so refreshing a current note changes nothing and writes nothing.
- A new annotation is appended at the end of the region, before `<!-- hivemind:end -->`, in page order. Existing items are never reordered.
- An item whose annotation is gone keeps its place and its user text, and its quote line gets ` (removed from the PDF)` at the end, once. If the annotation comes back with the same key, the next refresh writes the line again without the tag.
- Re-keying after a rewrite: an item whose key is missing takes the key of an annotation that is not yet in the note when the annotation is on the same page, covers the old box by at least 90%, and says the same marked text. Overlap is the shared area over the area of the larger box, which is stricter than "overlap of the old box". The marked text is compared with the old quote line, because the item comment keeps only the page and box: a highlight matches on its marked text alone (so a changed comment still matches), a note or text box on the whole of its words. It re-keys only when exactly one annotation qualifies and no other missing item qualifies for the same one. With two candidates, or two items wanting one annotation, nothing is guessed: the item is tagged removed and the annotations are added as new. An item with no `rect` in its comment, or with no quote line, is never re-keyed.
- A note with no region for the PDF gets one appended at its end, after a blank line, with the text before it unchanged. A region for another PDF is left alone.

Damaged and edited markers (nothing is lost; the user is told)

- Refused, nothing written, with a toast that names the line: a `pdf-extract` comment with no `hivemind:end` before the next `pdf-extract` or the end of the note, and two regions for the same PDF.
- Left alone, and counted in the toast ("1 left alone because their markers or quote line were edited"): an item whose line after the comment is not a `>` quote line (nothing is rewritten, tagged or re-keyed), and the second of two items with the same key.
- Not markers: an item comment without a usable `key` or `page`, and anything in a fenced code block, including a `pdf-extract`, `item` or `end` comment written as an example. Such lines are the previous item's text.
- The note's own text outside the markers is never parsed.

Writing the note

- Through `changePage` (`src/features/notes/pageWrite.ts`), the path the Tasks list uses. A closed note is read, changed and saved against the hash it was read at, so the history version, the index and the watcher see it; a note that changed on disk meanwhile is refused ("was not refreshed ... changed since it was read, so nothing was written"). An open note without unsaved edits is changed through its document session and saved at once.
- A note with unsaved edits in a tab is not refused and not overwritten: the refresh is applied to the text in the tab, on top of the typing, as one more unsaved edit, and the toast says "The note has unsaved edits, so the refresh is in the open note and not saved yet." The user's typing is kept; the file on disk is not touched until they save. (The design said "refuse or merge"; this is the merge.) A tab that is read-only, in conflict with the file, or busy refuses with the page's own message.
- The toast gives the counts in the design's words ("3 added, 1 updated, 1 removed from the PDF"; also "re-keyed" and "left alone"), or says the note is already up to date.

Not done in Stage F

- No automatic or background refresh, as designed. No "refresh every extract note" command; the command works on the open note.
- The PDF button finds only `x highlights.md` beside the PDF. If that note was renamed, use the command in the note.
- A refresh keyed on a PDF that was moved: the region's `file` no longer matches, so refreshing from the PDF appends a second region for the new path, and refreshing from the note reports that the old PDF cannot be read. The links in the old region are not rewritten.
- Re-keying cannot work when the user edited the quote text (the marked text is compared with it) or when the box moved more than 10%; the item is then tagged removed and the annotation added, as designed.
- The re-key rule does not use `/NM`.
- A conflict choice (keep the note's version or the file's) for a note in the stale state is not offered; the refresh is refused with the page's message.
- Found in the review of 7175114 and 236335c and left for later (see "Changes after the review of Stages E and F"): R3, R4, R5, R6, R8 and M2.

Tests

- `extract.refresh.test.ts` (pure): a current note unchanged, quote rewritten with every other byte kept, page and box update, attributes kept, text outside the region kept, CRLF, idempotence; added in page order after the user's lines, no reordering, removed tag once and dropped when the annotation returns; a note with no region, a region of another PDF, a region in a code block; re-key (one match, 90% edge, other page, other text, two candidates, two items for one annotation, notes by whole text, a changed comment, no box); damaged markers (no end, two regions, no quote line, bad item comments, duplicate keys, fenced comments and end comment, an encoded file name).
- `extractActions.refresh.test.ts`: a closed note (saved, user lines kept), removed, current, unsaved markup noted, damaged, no region, nothing to extract, missing note, a note changed on disk, a PDF outside a notebook; an open clean note; an open note with unsaved edits (kept, nothing saved, said so); damaged with unsaved edits; the Extract offer and its action; the command in the note (reads the PDF, uses the open tab's text, no extract, damaged, PDF missing).
- `PdfViewer.extract.test.tsx` (sidebar button, refresh and missing note), `Palette.extract.test.tsx` (the command listed and run; not listed for a PDF or a note outside a notebook).
- What needs the running app: a refresh of a note open in a tab with live typing, the history entry the refresh leaves, the index and Bases seeing the changed note, a real PDF saved by the Save button (which may renumber objects) followed by a refresh to see items re-keyed, the toast action's 10 second window, and the palette command with a PDF in a subfolder.

## Changes after the review of Stages E and F (7175114, 236335c)

These replace the matching statements in the two sections above.

- R1: the "Refresh it" action of the Extract toast no longer reads the viewer's pdf.js document, which is destroyed when opening the note unmounts the viewer. It loads the PDF again with a document of its own (`withOpenPdf` in `extractActions.ts`), the same path the note-side command uses, and destroys it afterwards.
- R2: `readExtractItems` throws when a page, its annotations or its text cannot be read ("Page 2 could not be read (...), so nothing was changed"). Before, the empty result tagged live annotations as removed and a failed text read replaced a good quote. Extract writes no note and a refresh leaves the note as it is; the toast gives the reason.
- R7: the note-side refresh asks `pdf_meta` first and reads a file over the memory limit by ranges (`openRangeDocument` in `src/features/pdf/pdfOpen.ts`, now also what the viewer uses), not with `pdf_bytes`, which refuses large files.
- R9: when a refresh changes nothing but items were left alone, the toast says "Nothing could be updated: N left alone because their markers or quote line were edited" and not that the note is up to date.
- M1: in Live the marker comments are drawn small and muted (`cm-hivemind-marker`) and, while the cursor is not on their line, as a chip: "PDF extract: x.pdf", "p. 3" and "end of PDF extract" (`MarkerChip` in `src/features/editor/rich/inline.ts`, `markerLabel` in `extract.ts`). On the cursor's line the raw comment shows. Markers in a fenced code block are left as written. Reading already hides them.

Left for later:

- R3: two annotations on one page whose object ids were swapped by a rewrite keep their keys, so each item then quotes the other's text; no re-key is tried because both keys still exist.
- R4: a fence of four backticks (or more) that holds a shorter fence line is not told from a closed fence, so markers after it may be ignored.
- R5: a literal `%22`, `%3C` or `%3E` in a PDF path is read back as `"`, `<` or `>` in the `file` attribute.
- R6: a highlight whose marked text starts with a Dataview inline field (`key:: value`) is read by Dataview as a field of the note.
- R8: the page update in an item comment matches `page=` inside another attribute name such as `old-page`.
- M2: text typed directly under a quote line with no blank line becomes part of the quote in Reading (Markdown lazy continuation). Workaround: leave the blank line the extract writes under each quote and type below it.
