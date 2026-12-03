# PDF-3: the native PDF engine

Status: design written 2026-12-03. Stages A, B, C, D, E and F are built; Stage G (macOS) is planned.

The user set the priority on 2026-12-02: Obsidian parity and a supreme Markdown and PDF suite. PDF-1 made the PDF tab write and read annotations, PDF-2 tied PDFs to the notes. PDF-3 adds a native engine behind them for five things the webview cannot do: PDF text in the notes index, OCR of scanned pages, true redaction, printing from the PDF tab, and signature verification. References: Acrobat (all five), Obsidian (core has no PDF text search; the Omnisearch and Text Extractor community plugins add it, Text Extractor also runs OCR through its own helper).

An earlier spike, recorded in the user's notes and not in the repo, measured PDFium at about 7.49 MB and about 2.9 ms per page. Those two numbers are quoted from that note and were not measured again here. (The PDF-1 doc cites a spike called DOCOS-S1 for the lopdf write path; nothing under `docs/` records the PDFium spike itself.)

## What exists (audit, 2026-12-03)

- Parsing and writing: `src-tauri/Cargo.toml` has `lopdf 0.34` with `nom_parser` only. `src-tauri/src/pdf_annots.rs` uses it for the incremental annotation append (`pdf_annotate`) and for `security(bytes)`, which finds `/ByteRange` (signed) and DocMDP `/P` (certified). `src-tauri/src/pdf.rs` has the commands `pdf_meta` (returns `signed` and `certified`), `pdf_bytes`, `pdf_range`, `pdf_save`, and page extraction and merge. No PDF text is read in Rust.
- The index: `src-tauri/src/notes_index/`. `schema.rs` holds the tables and `VERSION` (12 before this phase; a different version drops the database and indexes again). `extract.rs` `kind_of` indexes only `md`, `canvas` and `txt`; `writer.rs` `index_file` reads a file (the first 2 MB, hash of the whole file), skips unchanged files by size and time and, in `Mode::Compare`, by sha256, then writes one `pages` row and one `fts` row (`rowid = pages.id`, columns `title, headings, body, tags`, tokenizer `porter unicode61`). A PDF is not a page of the index: search, the quick switcher and related pages never see its text.
- Pages and search: `query.rs` returns a `Hit` per page; the `kind` filter and `PageKind` in `src/lib/noteindex.ts` are `md | canvas | txt`.
- OCR: nothing. A search for `ocr` finds only unrelated words in `git.rs` and `review.rs`.
- The PDF tab: `src/features/pdf/` (`PdfViewer.tsx`, pdf.js). The MD-0 "Cover with white box" tool is in the toolbar with the title "hides text on screen and in print, but does not remove the text underneath; it can still be selected or extracted from the file". That warning is the gap true redaction closes.
- Print: `src-tauri/src/platform/print/` has Windows (WebView2) and macOS (WKWebView) print-to-PDF for notes. The PDF tab has no print button.
- Bundling: `src-tauri/tauri.conf.json` has no `bundle.resources`, no `externalBin`, no sidecars. The only build script is `build.rs` (`tauri-build`). `scripts/` holds `install-local.mjs` (builds and installs from main) and helper scripts. `.gitignore` has no native-binary folder.

## Gap, by scope item

| Item | Acrobat | Obsidian | Hivemind today | PDF-3 |
| --- | --- | --- | --- | --- |
| PDF text in the index | Search across a folder of PDFs (Advanced Search) | None in core; Omnisearch with Text Extractor | none | Stage A to B |
| OCR | Recognize Text, many languages, can save a searchable PDF | Text Extractor plugin (Tesseract helper) | none | Stage C |
| Redaction | Removes text, images and vector art under marks; sanitises metadata | None | Redact tool (Stage D, built); the white box stays, with its warning | Stage D |
| Print | Page range, copies, scale, booklet | Print PDF through Electron | none | Stage E |
| Signature verification | Validity, signer, "unchanged since signing" | None | only detects `signed` and `certified` | Stage F |

## Decisions

### Engine: the `pdfium-render` crate with a runtime-loaded PDFium

- Crate: `pdfium-render 0.9.6` (MIT OR Apache-2.0), with `default-features = false` and features `pdfium_8125` and `thread_safe`. It binds PDFium functions at runtime from a library file (`Pdfium::bind_to_library`), so there is no C++ build and no linking step. The `image` feature is left off until a stage needs it (rendering for OCR in Stage C turns it on or reads the raw bitmap).
- Why not direct FFI: the crate already wraps document, page, text page, character boxes, page objects (text, image, path), annotations and saving, which Stages A to D use. Hand-written bindings would repeat that and carry the unsafe code in this repo. If a call is missing, the crate exposes the raw bindings (`pdfium.bindings()`), so a gap is a few lines, not a switch.
- Binary: `bblanchon/pdfium-binaries`, release `chromium/8125` (2026-10-26), the build the crate's `pdfium_8125` feature is written against. The non-V8 build: `pdfium-win-x64.tgz` is 3,904,987 bytes, `pdfium.dll` inside is about 7.5 MB. SHA-256 of `pdfium-win-x64.tgz`: `9a964261760cff52570aabf038ab346d3a5034dd8b30d0d5fe8861235d356b8b` (from the release's asset digest, checked again after download). The same release has `pdfium-win-arm64`, `pdfium-mac-x64`, `pdfium-mac-arm64` and `pdfium-linux-x64`; their hashes are pinned in the fetch script. The V8 build (12 to 14 MB) is not needed: no JavaScript runs.
- Licence: PDFium is BSD-3-Clause plus Apache-2.0 for parts of its third-party code. The release archive carries `LICENSE` and a `licenses/` folder. Hivemind ships those files beside the DLL and lists PDFium in its about and third-party notices (Stage B does the packaging). `pdfium-render` is MIT OR Apache-2.0.
- Not committed: the binary is 7.5 MB and per platform. `scripts/fetch-pdfium.mjs` downloads the pinned archive from `https://github.com/bblanchon/pdfium-binaries/releases/download/chromium/8125/<asset>` only, checks the SHA-256 before it unpacks anything, and unpacks the library into the git-ignored `src-tauri/resources/pdfium/`. It refuses any other host and any asset not in its table. Run `node scripts/fetch-pdfium.mjs` (it detects the platform; `--platform win-x64` forces one).
- Loaded at runtime, searched in this order: the environment variable `HIVEMIND_PDFIUM` (a file or a folder), the folder `pdfium` next to the executable (the installed layout), then in a debug build `src-tauri/resources/pdfium`. When none loads, the engine is "absent": the build, the tests and the app all work, and PDF text is skipped with one logged line (`PDF text is not indexed: <reason>`). The reason is also written to the `pdf_docs` row so Settings can say so later.
- Shipping: Stage B adds the files to `bundle.resources` (an overlay config, so a build without the fetched folder still works) and makes `scripts/install-local.mjs` and the release build run the fetch first. Built; see "Stage B as built".

### Rust and pdf.js split

- pdf.js stays the viewer: rendering, the text layer, selection, form widgets, annotation display and editing. PDF-1 and PDF-2 are built on it and nothing here replaces it.
- Rust and PDFium do what runs without a window or must be exact: text extraction for the index, page rasterising for OCR, content removal for redaction, signature byte ranges and, in Stage E, printing. The two never share a document handle: Rust always works from the file's bytes on disk (or the bytes of a save in progress).
- PDFium is single-threaded per library: all calls go through one worker (the index writer thread for indexing; a small `pdf_engine` queue for the commands of later stages).

## The index (Stages A and B)

Why a page of the index per PDF and rows per PDF page. Search results, the quick switcher, related pages and the graph work per file, and one `fts` row per file keeps all of them working with no change to `query.rs`. A hit must open the PDF at the page that matched, so the page text is kept per page as well.

Schema (index `VERSION` 13 in Stage A, 14 in Stage B, which adds `pdf_fts`, below):

```
CREATE TABLE pdf_docs  (page INTEGER PRIMARY KEY, pages INTEGER NOT NULL, indexed INTEGER NOT NULL, status TEXT NOT NULL, note TEXT NOT NULL);
CREATE TABLE pdf_pages (page INTEGER NOT NULL, n INTEGER NOT NULL, source TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY (page, n));
```

- A PDF is a `pages` row with `kind = 'pdf'`, title the file name without `.pdf`, and the same `sha256`, `size` and `mtime_ms` as any page. `fts.body` is the text of all indexed pages joined with a line feed, so a page break is a line break for `line:`, `section:` and `/regex/` and a `line:` match cannot span two pages (a form feed does not split `str::lines()`); a PDF has no meaning-search units (its title is a file name and it has no structure), so the embedding pass never reads one; `headings` holds the document outline titles later (not in Stage A); `title` is the file name.
- `pdf_docs.page` is `pages.id`. `status` is `ok`, `truncated` (a limit stopped it; `indexed` of `pages` pages are in), `empty` (no page has text: a scan, a candidate for OCR), `encrypted` (needs a password), `error` (PDFium could not open it; `note` says why) or `no-engine`.
- `pdf_pages` has one row per page that has text. `n` counts from 1, the number in `#page=N`. `source` is `text` or, from Stage C, `ocr`.
- Stage B adds an FTS5 table over `pdf_pages.text` (`pdf_fts`) so a hit names its page: a `Hit` for a PDF carries `page`, the snippet is from that page, and the result opens that page through the existing `openPage(ref, { place: { page } })`. Before Stage B a hit opens the file at page 1.

Limits (constants in `notes_index/pdftext.rs`):

- Files over 64 MB (`MAX_READ`) get a row with no text (`status = 'error'`, `note = 'over 64 MB'`), as other files over the limit are indexed by name only.
- At most 2,000 pages read per file, at most 64 KiB of text kept per page, at most 2 MiB of text kept per file (the same figure as `READ_CAP`), and at most 20 seconds per file. The check runs between pages, so a single bad page can still take its own time; PDFium does not allow cancelling inside a page. A stopped file keeps the pages already read and is `truncated`.
- A page's text is normalised: line ends to `\n`, runs of blank space collapsed, control characters and the Unicode replacement character dropped. The extractor does not try to undo hyphenation.

Incremental behaviour. Unchanged files are skipped by size and time at startup; a file reported changed is read and its sha256 compared (existing `Mode::Scan` and `Mode::Compare`); only a changed hash runs PDFium. Two additions: a row with `status = 'no-engine'` is read again once the engine loads (a user who fetches the binary later gets the text without a rebuild), and `Mode::Force` (Rebuild index) always extracts again.

Cost. At about 3 ms a page, a 300-page book takes under a second; the 20-second limit is for scans with huge images and damaged files. The first full index of a notebook with many PDFs is the slow case, and it runs on the existing writer thread, in batches that report progress as now.

Meaning search (vectors) is not extended to PDFs: units are cut from Markdown structure and a PDF has none. A PDF page of text can be cut by page later; that is not in this phase.

## OCR (Stage C)

- A trait, `OcrEngine`, in `src-tauri/src/ocr/mod.rs`: `languages() -> Vec<Lang>` and `recognize(image: &Bitmap, lang: &str) -> Result<OcrPage>` where an `OcrPage` is lines of words with boxes in image pixels. A fake engine implements it for tests.
- Windows: `Windows.Media.Ocr.OcrEngine` through the `windows` crate (already pinned to 0.62.2) with the features for `Media_Ocr`, `Graphics_Imaging` and `Storage_Streams`. The engine uses the language packs the user has installed (`TryCreateFromUserProfileLanguages` by default, `TryCreateFromLanguage` when the user picks one). If no language pack is installed the command says so and names the Windows setting.
- macOS: Apple Vision (`VNRecognizeTextRequest`) through `objc2` in a later stage, behind the same trait. Not in the first OCR commit. Linux has no OCR in this phase.
- Pages are rasterised by PDFium at 300 dpi, capped at 3,000 pixels on the long side.
- When it runs: only when the user asks ("Recognize text" in the PDF tab, and a command), never from the indexer, never from the startup scan. The command works on a file with at most 200 pages and 64 MB, shows progress and can be cancelled, and by default does only pages that have no text (`pdf_pages` has no row for them). A PDF whose status is `empty` shows a one-line offer in the PDF tab. Larger files are refused with the reason; the user can run a page range.
- Where results are kept: not in the PDF (it is not rewritten) and not in the notebook. `%APPDATA%\dev.hivemind.app\ocr\<sha256>.json` (one file per PDF content hash: `{ lang, engine, pages: { n: { lines } } }`), written atomically like drafts. The indexer reads it as pages with `source = 'ocr'`, so a renamed or moved file keeps its text and a changed file loses it (new hash). Operational data, never in Living Memory. Old entries are pruned to the 200 most recently used.
- Language: the OCR engine's language is stored in the JSON; search is language-neutral (`porter unicode61`). Right-to-left and vertical scripts are not special-cased.
- Out of scope for the first OCR stage: writing an invisible text layer into the PDF ("save as searchable PDF"). It needs a rewrite, which breaks signatures; it can follow Stage D's rewrite path.

## Redaction (Stage D)

The method removes content, it does not cover it. For each marked rectangle on a page, in a copy of the document held in PDFium:

1. Text: for every text object whose character boxes touch the rectangle, the touched characters are removed and the remaining characters are written back as new text objects with the same font, size, matrix and position. A text object wholly inside the rectangle is deleted.
2. Images: an image object wholly inside is deleted; one partly inside has its pixels in the rectangle set to the redaction colour and is re-encoded without the original data.
3. Vector paths and shadings: a path whose bounds are wholly inside is deleted; one that crosses the rectangle is clipped by a rectangle-with-hole clip path, or replaced by its visible part when it is a simple shape. Where that is not safe the whole object is deleted (it is better to over-remove than to leak).
4. Then a black (or chosen) rectangle is drawn over the area. It is cosmetic; the content is already gone.
5. Annotations, form fields and bookmarks whose rectangle touches the area are removed or have their text cleared. Optionally (a checkbox, on by default): document info, XMP metadata and page thumbnails are cleared.
6. The result is saved as a full rewrite, never an incremental append, so the old objects are not left in earlier revisions of the file. A new file is written next to the original (`name (redacted).pdf`) unless the user chooses to replace it; the original is moved to history as other saves are.

Verification (a function that runs on the saved file and decides whether the command reports success):

- Reopen the output and extract text with character boxes: no character box may intersect a marked rectangle, and none of the removed strings (searched as text, case-insensitively) may remain on the page.
- Scan the raw file after decompressing every stream for the removed strings (UTF-8, UTF-16BE as in PDF text strings, and the glyph codes through each font's `ToUnicode` map), so a leftover in an unused object, a metadata field or an old revision is found. A failure is reported and the output is deleted.
- Render the page before and after at 100 dpi: pixels outside the rectangles (plus a margin of 2 pixels) must match, so the removal did not move other content.

Signatures. A redaction rewrite invalidates every signature in the file. The tab says so before it starts, requires the user to accept ("Redaction removes the digital signatures"), and the output has none. Certified files that forbid changes (DocMDP 1 and 2) are refused outright. A signed file is never redacted in place.

The MD-0 white box tool stays, with its warning, for a quick visual cover; the redaction tool is a separate button, and the warning text points to it.

## Print (Stage E)

- A Print button and Ctrl+P in the PDF tab. Pages are drawn by pdf.js into a print-only container (one canvas per page at print resolution, `@page` size from the PDF page size, rotation applied) and printed through the webview print dialog that the notes already use (`platform/print`). Page range, copies, scale and orientation come from that dialog; "current page" and "selected pages" are options of our own that build the container.
- Annotations are drawn as in the viewer (pdf.js annotation layer on canvas); the white box overlays are included, as in the viewer. Redactions are real content removal, so a printed redacted file never carries the removed content.
- Large files: pages render and print in batches of 20 so memory stays flat, and a progress line shows. A rewritten print path through PDFium (`FPDF_RenderPage` into a printer device context) is not planned: it adds a native print path per platform for no visible gain.

## Signature verification (Stage F)

What is shown, per signature, in a panel opened from the existing "signed" badge: signer name (subject common name), signing time (as claimed in the signature, with the note that it is the signer's clock unless a timestamp is present), reason and location when present, and a verdict with one of these states.

- Valid and unchanged: the digest of the bytes named by `/ByteRange` matches the signed digest, the signer's signature verifies, the certificate chain builds to a trusted root, and the `/ByteRange` ends at the end of the file (no bytes after the signed revision).
- Valid, changed since: as above, but the file has later revisions. DocMDP `/P` and the kind of later changes (form fill, annotation, anything else) decide whether it is "changes allowed by the document" or "changes not allowed".
- Invalid: the digest does not match, or the signature does not verify.
- Unknown: the signature verifies but the chain does not reach a trusted root, or the certificate was revoked or expired (revocation is read from what is embedded in the file; Hivemind does no network lookups).

How. `pdfium-render` exposes each signature's contents, reason, time and DocMDP permission; PDFium itself does not verify. The byte ranges are read with the existing `lopdf` parse. On Windows the CMS check uses the CryptoAPI through the `windows` crate (`CryptMsgOpenToDecode`, `CryptMsgUpdate`, `CryptMsgControl` with `CMSG_CTRL_VERIFY_SIGNATURE`, then `CertGetCertificateChain` and `CertVerifyCertificateChainPolicy`), so the user's own trusted roots decide trust. On macOS the Security framework (`CMSDecoder`) does the same in a later commit; until then verification says "Verification is not available on this platform" and shows the facts it can read (signer name, time, whether bytes follow the signed range). A pure-Rust path (`cms` and RustCrypto crates with a bundled root list) is not planned: it would need Hivemind to decide which roots to trust.

## Left out, and why

- Replacing pdf.js with PDFium for display: pdf.js is built into every earlier stage and PDFium's rendering needs a native window or a bitmap pipe; no gain for the user.
- Editing existing page text (Acrobat's Edit PDF): out of this phase; redaction's rewrite does not give a text editor.
- Form filling and flattening through PDFium: PDF-1 covers forms in pdf.js and pdf-lib.
- Server-side or network OCR and cloud services: local only.
- Tesseract or another bundled OCR engine: the system engines are free of licence and size cost; they depend on installed language packs, which the command reports.
- Signing documents (creating signatures): not asked; verification only.
- Revocation checks over the network and trusted timestamps: no network calls from indexing or verification.
- Indexing PDF text through the web viewer (pdf.js `getTextContent` per file): needs a window per file and cannot run in the background.
- Meaning search over PDF text: see the index section.

## Stages

Each stage is one commit plus review.

| Stage | Contents | Done when |
| --- | --- | --- |
| A | `fetch-pdfium.mjs`, the runtime loader and an engine trait (`notes_index/pdftext.rs`), index `VERSION` 13 with `pdf_docs` and `pdf_pages`, PDF files indexed as kind `pdf` with limits, retry once the engine appears, tests with a fake engine, and with a PDF generated in the test (the four annotation fixtures in `src/features/pdf/fixtures` have no text layer) when the binary is present | a PDF's words are found by search (and skipped with a logged reason when the binary is missing) |
| B (built) | Per-page FTS, `Hit.page`, results open at `#page=N`, the `pdf` kind in the filter and the quick switcher, bundling the DLL and its licence files (`bundle.resources` overlay), the status line in the PDF tab and Settings | clicking a hit opens the matching page; an installed build has the text |
| C (built) | `OcrEngine` trait, Windows implementation, rasterising, the `ocr\<sha256>.json` store, "Recognize text" command and progress, index reads OCR pages | a scanned fixture is found by search after Recognize text |
| D (built) | Redaction: the marked-area tool, content removal in PDFium, verification, signature warning, output as a new file | the verification passes on text, image and vector fixtures; the white box warning points to it |
| E (built) | Print from the PDF tab | prints a range through the dialog, in batches |
| F (built) | Signature verification on Windows, the panel, the unchanged-since-signing check | the signed fixtures show their states |
| G | Apple Vision OCR and macOS verification | the same tests on macOS |

Order: A and B come first (they give search, which is the largest everyday gain); C needs A's engine; D needs A's engine and is independent of C; E and F are independent of the rest.

## Stage A decisions (2026-12-03)

- Binary not committed: `src-tauri/resources/pdfium/` is git-ignored and filled by `scripts/fetch-pdfium.mjs`. A missing binary never fails a build or a test.
- A PDF without text (engine absent or file with no text layer) is still a page of the index by its name, so the quick switcher finds it.
- The extractor runs behind a trait (`Engine` in `notes_index/pdftext.rs`) so the limits, the skip and the retry are tested with a fake engine that needs no binary.

Changes after the review of `6ecb67b`:

- Page text is read character by character (`text.chars()`), not with `PdfPageText::all()`, which asks for the rectangle (0, 0, width, height) and misses a page rotated by 90 degrees and a page whose MediaBox does not start at the origin.
- A failed library load is not kept. A successful load is kept for the process; after a failure the next indexing pass tries again, at most once a minute, so `no-engine` rows recover without a restart.
- A page cut by the 64 KiB page limit or by the rest of the file budget makes the file `truncated`, with a note naming the page.
- Only pages that were read count as `indexed`. When some pages fail and others have text the status is `ok` and the note says `some pages could not be read: <first error>`.

Not done (tracked as deferred):

- Trying the remaining library paths when the first one that exists fails to bind (R3).
- Starting the 20 second budget before the document is opened (R8).
- Removing the temporary files of `scripts/fetch-pdfium.mjs` when unpacking fails (R10).

## Stage B as built (2026-12-03)

Index. `VERSION` is 14. `pdf_fts` is `fts5(body, tokenize = 'porter unicode61')` and its rowid is the rowid of the matching `pdf_pages` row. The column is called `body` so the `content:` operator (`{body} : (...)`) works on it as on `fts`. `pdf_pages.text` is kept as well (the page text is stored twice) because the `line:` and regex tests and a later OCR stage read it as plain rows. `writer.rs` `clear_pdf` deletes the `pdf_fts` rows first (they are found through `pdf_pages`) and then `pdf_pages` and `pdf_docs`; `remove_page` and a re-read both use it.

Per-page hits. A PDF is one hit per file, never one per page, so a long book does not fill the list. `query.rs` `place_pdf_hits` runs after the file-level search (and after `mark_words`) and, for each PDF hit, sets `Hit.page` and replaces the snippet with one from that page:

- The page is the best `bm25` page of the file for the query's words. The "all words" expression is tried first (words joined by AND must sit on one page); if no page has all of them, the "any word" expression is used (OR), so a file found because `alpha` is on page 1 and `beta` on page 2 opens at one of them rather than at no page.
- A hit with a `line:`, `section:` or `/regex/` match takes the page that holds the matched line; when the words also match that page, its snippet is used. The scan (`scan.rs`) carries the matched line's number in the page text out with the match (`LineMatch.line`, not sent to the webview), and the page is found by counting the lines of the pages in order, so a long line that the results clip with an ellipsis still finds its page.
- Only the chosen page of each file gets a snippet. The first query picks each file's best page (bm25, no snippet); one snippet query per file follows (`pdf_snippet`), so a common word in long PDFs does not build a snippet for every matching page. A PDF has no headings, so `section:` sees the whole text as one section.
- A PDF no page of which matches (its file name matched) has no `page` and opens at page 1.
- The kind filter (`kind: "pdf"`) and every other operator (`path:`, `file:`, `tag:`, `-word`, `a OR b`, `content:`) work as for other pages, because the file-level search is unchanged. A page break is still a line break, so `line:(a b)` never joins two pages.

Frontend. `IndexHit.page` and `ResultRow.page` carry it. `src/features/search/groups.ts` `pageRow` shows a PDF as `Title.pdf` (`pdfSuffix` in `src/lib/noteindex.ts`, the file's own extension) with `page N` at the end of the detail, and `openRow` in `NotesSearch.tsx` calls `openPage(ref, { split, place: { page } })`, which the PDF-2 Stage A plumbing turns into `requestPdfPage` (the tab takes it once it has drawn the pages). The Related section does the same. The quick switcher already shows a PDF as `Name.pdf` (its label is the file name, and only `.md` loses its extension), so it needs no change and a test keeps it so. Title matches in a PDF row are marked before the extension.

Status line. `index_pdf_text(notebook, path)` (`notes_index/commands.rs`, `query::pdf_text_status`) returns `{ status, pages, indexed, textPages, note }` from `pdf_docs`, or null when the index has no row. `src/features/pdf/PdfTextStatus.tsx` shows `pdfTextLine` under the banners of the PDF tab in View and Edit mode (not in History, and not for a file opened from outside a notebook): `Text indexed: N of M pages`, `Text partly indexed: N of M pages, truncated (<note>)`, `No text layer: search finds this file by name only`, `Text not indexed: the PDF engine is missing (<note>)`, `Text not indexed: the file needs a password`, `Text not indexed: <error>`, and `Text not indexed yet` while the index answered with no row (asked again every 10 seconds until there is one). When the command itself fails the line reads `Text status unavailable: <reason>` and is not asked again.

Bundling. `src-tauri/tauri.pdfium.conf.json` is an overlay config with `bundle.resources = { "resources/pdfium": "pdfium" }`. Tauri walks a directory source and keeps its structure, so the library, `LICENSE`, `licenses/` and the `.pinned` stamp go to `<resources>/pdfium/`. The base `tauri.conf.json` has no resources, so `npm run tauri dev`, `cargo build` and `cargo test` never need the fetched folder. The overlay is used by `npm run build:app` (fetch, then `tauri build --config src-tauri/tauri.pdfium.conf.json`) and by `scripts/install-local.mjs` (fetch, then the same `--config`). The fetch downloads only the build for the machine it runs on, so a Windows build ships `pdfium.dll`, a macOS build `libpdfium.dylib` and a Linux build `libpdfium.so`, each built on its own platform. Tauri puts resources next to the executable on Windows, in `Contents/Resources` on macOS and in `/usr/lib/Hivemind` for a Linux package, so `pdftext.rs` `candidates_in` tries, in order: `HIVEMIND_PDFIUM`, `<exe dir>/pdfium`, `<exe dir>`, `<exe dir>/../Resources/pdfium`, `<exe dir>/../lib/Hivemind/pdfium`, and in a debug build `src-tauri/resources/pdfium`.

Tests: `notes_index/writer.rs` (page and snippet, several pages, operators across pages, same-name Markdown page, `pdf_fts` follows changes and removal, status for each outcome), `notes_index/pdftext.rs` (library load order), `src/features/pdf/bundle.test.ts` (overlay config, base config, fetch and build scripts), `src/features/search/groups.pdf.test.ts` and `NotesSearch.pdf.test.tsx` (search pane), `src/features/links/RelatedPanel.pdf.test.tsx`, `src/features/palette/Palette.pdfname.test.tsx` (quick switcher), `src/lib/noteindex.pdf.test.ts` and `src/features/pdf/PdfTextStatus.test.tsx` (status line), and an assertion in `PdfTab.test.tsx` that the tab shows it.

Not done in Stage B:

- A real bundle build was not run (an installer build is slow and memory-heavy). The overlay config is checked by a test and by reading how Tauri expands a directory resource (`tauri-utils` `resources.rs`), not by an installed build. Whether the installed app finds `pdfium\pdfium.dll` is untested.
- The status line is in the PDF tab only. The "Settings" half of the Stage B row (a list of PDFs with their status, a Rebuild button for them) is not built: Rebuild index in Settings already reads PDFs again.
- Pages after the first match are not listed under a hit (no "3 more pages"); the best page opens and the others are reached through find in the PDF.
- Deferred from the review of `ad92923`: R2, the page chosen by the "any word" expression can come from an OR branch that did not match the file; R4, bundling the PDFium build of another architecture when `--target` differs from the machine (the fetch always takes the host's build); R5, when a `line:` match picks the page, its snippet is the words' snippet of that page only if the words also match it, otherwise the file-level snippet from another page stays.
- `.pinned` is bundled with the library (87 bytes, harmless).
- PDFium's `LICENSE` and `licenses/` are shipped, but the about and third-party notices screen does not list PDFium yet.
- A PDF has no icon in the lists; the `.pdf` extension tells it apart.
- macOS and Linux paths for the library are written from Tauri's documented resource locations and were not run on those systems.

## Stage C as built (2026-12-03)

Index. `VERSION` stays 14: no table changed. `pdf_pages.source` already allowed `ocr`; Stage C writes it. `PdfTextStatus` (the `index_pdf_text` answer) gains `ocrPages`, the pages whose text came from OCR; `textPages` counts text-layer and OCR pages together.

Code (all under `src-tauri/src/`).

- `ocr/mod.rs`: the `OcrEngine` trait (`name`, `languages`, `recognize(&Bitmap, lang) -> Result<OcrPage, OcrError>`), `Bitmap` (RGBA), `OcrPage` (image size and lines of words with boxes in image pixels), `OcrError` (`Unsupported`, `NoLanguage`, `Failed`), `no_language_message`, `system()` and the `Unsupported` engine used off Windows (stage G replaces it on macOS; Linux keeps it). Test fixtures: `FakeOcr` and `scanned_pdf`, which draws a generated text PDF with PDFium at 300 dpi and embeds each page as a Flate gray image, so the file has no text layer (a few KB).
- `ocr/win.rs`: `WindowsOcr` over `Windows.Media.Ocr.OcrEngine` through the `windows` crate (`=0.62.2`, features `Foundation`, `Foundation_Collections`, `Globalization`, `Graphics_Imaging`, `Media_Ocr`, `Storage_Streams` added in `Cargo.toml`). The RGBA page goes through a `DataWriter` buffer into a `SoftwareBitmap` (Bgra8). An empty language uses `TryCreateFromUserProfileLanguages`, a tag uses `TryCreateFromLanguage`; a null engine is `NoLanguage`. Words keep their `BoundingRect`.
- `ocr/job.rs`: the logic apart from Tauri: `select` (pages without a text layer, inside an optional range), `check` (file over 64 MB, nothing to do, more than 200 pages), `run` (draw, read, progress, cancel), `merge` (a rerun in the same language and engine keeps the pages it did not redo, another language starts over) and `One`, the single-job slot.
- `ocr/store.rs`: `<app data>/ocr/<sha256>.json` as `{ lang, engine, pages: { "<n>": { width, height, lines: [{ text, words: [{ text, x, y, w, h }] }] } } }`, written beside and renamed over, names checked as 64 hex digits, `load` refreshes the file's time, `prune` keeps the 200 most recently used (run at start). `set_dir` is called in `lib.rs` before the index starts.
- `ocr/commands.rs`: `ocr_recognize(notebook, path, lang?, first?, last?)`, `ocr_cancel`, `ocr_state`, `ocr_info`; the `ocr-progress` event carries `{ notebook, path, state, done, total, message }` with state `running`, `done`, `cancelled` or `error`.
- `notes_index/pdftext.rs`: the `Engine` trait gained `page_count` and `render` (one document load, a callback per page, 300 dpi, 3,000 pixels on the long side by `pixel_size`); `PdfiumEngine` implements them with `render_with_config` and `as_rgba_bytes`. No `image` feature of `pdfium-render` was needed.
- `notes_index/writer.rs`: `merge_ocr` and `apply_ocr`. The indexer reads the kept result by the file's hash (`Reach` carries the folder) when it reads a PDF, so a Rebuild index keeps recognised text, and the `Job::Ocr` of the writer thread applies a fresh result without reading the file again. `query::pdf_layer_pages` lists the pages that have a text layer.

Behaviour.

- Only on request: the PDF tab's "Recognize text" button and the item of the same name in the tab's more menu call `ocr_recognize`. The indexer and the startup scan never recognise anything.
- The button shows when the status is `empty`, or when the status is `ok`, some pages have no text and none was recognised yet. It does not show on a platform without an engine, for an encrypted or unreadable file, or for a file outside every notebook. While a job runs the line shows "Recognizing text: N of M pages" and a Cancel button; the button of another file is disabled.
- The job does the pages that have no text layer (the index's `source = 'text'` rows decide), inside the range when `first` or `last` is given. It refuses a file over 64 MB, a file with nothing to do, and more than 200 pages to do. One job runs in the whole app; a second start is refused with the name of the file that is running.
- It runs on its own thread, so the window stays responsive. Cancel stops before the next page, and the pages already read are kept and indexed. A page that fails is noted in the end message and the others go on; a job in which no page could be read is an error.
- A job ends with a toast and a line under the status line, for example "Recognised text on 3 of 3 pages.", "Recognised text on 1 of 3 pages; 2 had no text.", "No text was found on 3 pages." or "Cancelled after 1 of 3 pages; the 1 with text are kept." Pages the engine read but found no words on (blank pages, photos) are counted apart from pages that gave text. The index then puts `OCR found no text on N pages` in the file's note (when no page got text), the status line says so, and the button is not offered again for that file; the more menu item still runs it again.
- Language: the user's Windows profile languages. When none has the OCR feature installed the job stops with: "No text recognition language is installed for your Windows languages. In Windows, open Settings, Time & language, Language & region, choose a language, Language options, and install its "Optical character recognition" feature." A tag that is not installed says so by name. The `lang` argument exists in the command; the tab does not offer a picker.
- Index: OCR text goes into `pdf_pages` with `source = 'ocr'` and into `pdf_fts` and the file's `fts.body`, only for pages that have no text layer of their own, inside the page count, under the same 64 KiB per page and 2 MiB per file limits. A scan whose status was `empty` becomes `ok`; when the result goes, it is `empty` again. Search finds the file and opens it at the recognised page (`Hit.page`), through the Stage B code.
- Changed file: the result is keyed by the file's SHA-256. After an edit the new hash has no result and the OCR text leaves the index; the same bytes under another name or in another folder keep it.
- Status line: "Text from OCR: N of M pages" when every page with text came from OCR, and "Text indexed: A of M pages, plus N from OCR" when the file has both.
- The PDF is not changed and has no invisible text layer.

Tests. Rust: `ocr/mod.rs` (fake engine, language message, unsupported engine, `pixel_size`, the scanned fixture, real Windows OCR), `ocr/job.rs` (selection, limits, progress, cancel, missing language, a failed page, merge, one job at a time), `ocr/store.rs` (hash keying, atomic save, refused names, damaged file, prune), `ocr/commands.rs` (info), `notes_index/writer.rs` (OCR rows with `source = 'ocr'`, text layer wins, apply without reading the file, removal, changed file and same content, page limit, and the whole path with the real engines). The real Windows tests skip with a printed reason when PDFium is not fetched or no OCR language is installed. TypeScript: `src/features/pdf/PdfTextStatus.ocr.test.tsx` (button shown only when useful, start arguments, progress, Cancel, end messages, missing language), an assertion in `PdfTab.test.tsx` for the more menu, and the OCR lines in `src/lib/noteindex.pdf.test.ts`.

Not done in Stage C:

- No page range or language picker in the UI; `first`, `last` and `lang` exist on the command only. A file with more than 200 pages without text cannot be done from the tab.
- Search does not highlight the recognised words in the viewer; the word boxes are stored for it and nothing reads them yet.
- Only the pages without a text layer are recognised; there is no "redo all pages" option, and a rerun does the pages that still have no text layer, including ones recognised before.
- No other engine: Apple Vision (stage G) and Linux have none, and the tab hides the offer there.
- Results are not shown or cleared in Settings; they are pruned to 200 files only.
- A cancel takes effect between pages; a page that is being read finishes.
- Not tested on a build without PDFium (the command answers that the PDF engine is missing).

Deferred from the review of `20c4daa` (R9 is fixed: the message and note above):

- R1: the pages to do come from the index; if the file was replaced by a scan and not yet read again, the selection is stale. Rare, and a new read corrects it.
- R2: a result is applied only to the path that was recognised, not to a renamed path or to other files with the same hash; a Rebuild index or the next read does it.
- R3: when the cache drops old results (200 kept), their text stays in the index until the file is read again.
- R4: a window that resumes with `ocr_state` can show a job as running just as the final event arrives.
- R5: when preparation fails, another window that saw the job as started stays busy until its next event.
- R6: the 64 MB limit is checked on the file size before the read, not during it.
- R7: a failure of the index write after the result was saved is not reported to the user.
- R8: existing text is counted against the file budget in UTF-8 bytes of `length(text)` (characters), not bytes.
- R10: the stored result keeps the requested language (`auto`), not the tag the engine picked.
- R11: the OCR page count is not shown when the PDF engine is missing.

## Stage D as built (2026-12-03)

The design in "Redaction (Stage D)" above holds, with the changes and limits below. Two commits: the engine and its checks (`eeae409`), then the tab.

Code (all under `src-tauri/src/redact/`).

- `mod.rs`: `Mark` (page from 1, `[x1, y1, x2, y2]` in default user space), `Rect`, `Options` (`stripMetadata`, on by default; `acceptSignatures`), `Report`, `Error`, and `redact(engine, bytes, marks, opts)`, which refuses a certified file (DocMDP 1 or 2), asks for consent when the file is signed, runs the three steps and returns the bytes only when every check passed. `Engine` (in `notes_index/pdftext.rs`) gained `pdfium()` so redaction uses the loaded library; an engine without it gives "the PDF engine is not available".
- `edit.rs` (PDFium): the removal, per page that has marks. See the table below.
- `clean.rs` (`lopdf`, on the file PDFium saved): annotations whose `/Rect` touches a mark (with their pop-ups), form fields whose widget was removed (the field leaves the form, and a field that lost one of several widgets loses its value), signature fields and `/Perms` when the file is signed, `/Info`, `/Metadata`, `/PieceInfo`, `/Thumb` and `/LastModified` when metadata is stripped, the `/Outlines` when a bookmark title holds removed text, then the unused `/XObject` entries of the edited pages, then `prune_objects`, then one full write with one classic cross-reference table.
- `scan.rs`, `verify.rs`: the checks below.
- `commands.rs`: `pdf_redact`.

Removal by kind of content.

| Content | Method | Why |
| --- | --- | --- |
| Text | The text object's characters are read with their boxes. A character is removed when its glyph box (PDFium's tight box) shares area with a mark. The runs of characters that stay are written back as new text objects with the same font, size, matrix, colours and render mode, each moved to where its first character was, in the object's old place in the drawing order. An object with no character left is deleted. | Whole glyphs, as designed. Characters cannot be cut out of a PDF string through PDFium's API; the survivors are written again with `set_text`, which maps back through the font's Unicode map. |
| Pictures | A picture inside one mark is deleted. Otherwise its pixels that touch a mark (a whole source pixel is taken) are set to black and the object gets the new bitmap (`FPDFImageObj_SetBitmap`), so the old data is no longer referenced. A picture that cannot be edited is deleted. | The design allowed either. Editing keeps the rest of a scan. |
| Paths, shadings, form XObjects, anything else | Deleted whole when their bounds touch a mark. | PDFium cannot cut a path or clip an object, and the doc's rule is to over-remove rather than leak. A warning names it. |
| Black boxes | A black rectangle is drawn over each mark, last. | Cosmetic; the content is already gone. |

PDFium keeps what it no longer uses: the old content streams, the old picture streams, and the resource entries that name them. The `lopdf` step drops the unused `/XObject` entries of the edited pages and every object nothing refers to. Without that the original picture would still be in the file. Usage is counted per `/XObject` dictionary (by object number), over every page that uses it, so pages that share one dictionary keep every name any of them draws. The pictures and forms the marked pages drew in the original file and no longer draw are also taken out of the resource lists of unmarked pages that name them without drawing them. After pruning, any of those objects still in the file must be drawn by a page through a name that page uses; otherwise the redaction stops with "A picture or drawing that was cut from a page is still reachable". References to a removed annotation or field (a reply's `/IRT`, the form's `/CO`, `/Popup`) are taken out of every object, and the text the removed annotations and fields held (contents, rich text, subject, value) is added to the words searched for.

Full rewrite. PDFium writes a whole file, not an append, and `lopdf` then writes the pruned document again: one `startxref`, one `%%EOF`, no `/Prev`. A test starts from a file with two revisions and the earlier text in the first, and the output has neither.

Verification, in `verify::run`, on the bytes in memory and again on the file read back after it was written. Any failure stops the redaction with the list of problems.

1. One revision (one `%%EOF`, one `startxref`) and no signature (`security()` finds none).
2. The text layer, read by PDFium from the output: no character box shares area with a mark, and none of the removed words is in a marked page's text.
3. A scan of the whole file (`scan::leaks`): the file's bytes, every stream decompressed through its whole filter chain (Flate, LZW, ASCII85, ASCIIHex and RunLength, in any order; a stream that is not a picture and has a filter that cannot be undone fails the check with "could not be decoded"), every string (UTF-8, Latin-1, UTF-16BE), and the text of every page and form content as a reader shows it, with the codes of each shown string decoded through the font's `ToUnicode` map or `/Differences`, so words split by kerning or written as glyph codes are found.
4. Pixels: the marked pages of the original and the output are drawn at 100 dpi. Inside each mark (one pixel in) the pixels must be black. Outside the marks, and outside what was removed whole (an image's changed source pixels, a deleted object's bounds, removed glyph boxes), plus 3 pixels, no more than `max(30, pixels / 2000)` pixels may differ by more than 40 in a channel.

The words searched for are the removed runs of text, and each word of them of 3 or more characters, lower case with white space removed. A word that the document still shows elsewhere (the text that stays on any page of the original) is left out, because no search of the file can tell the two apart; the text-layer check by position still covers it.

Where the result goes. The command builds and checks the result in memory first and writes nothing when that fails. "Redact and save a copy" opens the native Save as dialog (suggested name `name (redacted).pdf`, in the original's folder; the original itself is refused as a target), writes through the same guards and History as Save a copy as, reads the file back, runs the checks again and, if they fail, puts back the file it was written over (or deletes it when it was new). "Replace the original" (`replace_checked`) is offered only for a file in a notebook, with no other unsaved edits, that is not signed and is not over 16 MB, after a second confirmation. Rust enforces the same on the file on disk: the redacted result must be within the 64 MB limit, the file must still be the version the marks were made on, it must not be signed, and its exact bytes must be in History (a snapshot is taken first, source `disk`, and read back from the History list) before anything is written; otherwise nothing is replaced. After the write the file is read and checked again, and if that fails the original bytes are put back. A replace that held tells the search index, so the old page text and OCR text go. The tab shows the report first; the copy opens (button "Open the copy") or the replaced file is read again when the report is dismissed.

Signatures. A signed file asks for consent (a checkbox in the dialog, and Rust refuses without `acceptSignatures`). The output has no signature field, no `/ByteRange` and no `/Perms`. A file certified with DocMDP 1 or 2 is refused by Rust and the Redact button is disabled; DocMDP 3 is treated as signed. A signed file is saved as a copy only: the dialog does not offer Replace, and `pdf_redact` refuses a replace when the file on disk is signed.

OCR. A redacted file is a different file: the OCR result is stored by the file's SHA-256 (Stage C), so the new file has none and the old result is not copied (a test saves a result for the original and finds none for the output). For a replaced original the index reads the new hash and drops the old OCR text, as for any changed file. The pictures of a scan are edited like any other picture, so the pixels of recognised text under a mark are black.

The tab (`PdfViewer.tsx`, `RedactDialog.tsx`, `redaction.ts`, `store.ts`).

- Edit mode has a red "Redact" button next to the white "Cover with white box" button; the white box's title and label say the text is not removed and point to Redact. The tool drags a rectangle; "Mark selected text" (in a red bar that shows while the tool is on or marks exist) turns the current text selection into one mark per line and page. Marks are red outlines with a button to take each back, and "Clear marks".
- The bar says "Nothing is removed from the file until you apply the redactions". "Apply redactions…" opens the dialog: what will happen, the signature consent when signed, the metadata checkbox, the two buttons, and the result (what was removed, warnings, the checks that passed) or the error.
- Marks live in the session (`PdfSession.redactions`), not in `edits`: no undo step, no unsaved-changes flag, no draft. They go when the file is read again (after a save or a change on disk). Marks can be made only on pages of the file as it is on disk; a page added in the session is refused with a message, and marks on a page deleted in the session are left out when applying.
- The redacted copy is made from the saved file (`baseBytes`). Other unsaved edits are not in it; the dialog says so and does not offer Replace (nor for a signed file or one over 16 MB).

Fixes from the review of `eeae409` and `8d61207` (R1 to R12 except R7 and R11, which are deferred below): replace tells the index; references to removed annotations and fields are cut and their text is searched for; unmarked pages and shared `/XObject` dictionaries are handled; replace needs the old bytes in History and is copy-only for signed and 16 MB files; the scan decodes ASCIIHex and RunLength and fails on a stream it cannot open; the output size is checked before a replace; the report shows before the copy opens; a ToUnicode map with empty codes cannot stall the scan; a copy that fails its checks puts back the file it overwrote; a replace that fails after the write puts the original back.

Tests. Rust (`redact/tests.rs`, generated fixtures in `redact/fixtures.rs`): text removed and text outside kept (a line cut in the middle, and a glyph-coded line); the raw scan finds a word in a compressed stream and in `ToUnicode` glyph codes and not after redaction; a picture changed with a pixel check inside and outside, a picture inside a mark deleted, the old picture not in the file; paths (the crossing rectangle and the square inside go, a separate line stays); annotations and form fields under marks; a full rewrite of a file with history; metadata stripped and kept; a signed file refused without consent and cleaned with it, certified levels 1 and 2 refused; a written file that fails the checks is deleted; a scan blacked out and no OCR result for the new file; the rectangle, marks, needle and bookmark rules; the copy's file name. The PDFium tests print a skip line and pass when the library is not fetched. TypeScript: `PdfViewer.redact.test.tsx` (the two buttons, marking, taking marks back, selected text, the dialog, the request sent, signature consent, metadata option, a failed check, a cancelled Save as, Replace, unsaved edits, a certified file) and `redaction.test.ts`.

Not done in Stage D.

- Paths are deleted whole, not cut; a page-wide background rectangle that crosses a mark goes with it. Form XObjects and shadings are deleted whole too. The result tells the user (a warning), and verification allows the changed area.
- A picture's soft mask and alpha are not kept: the new bitmap is written by PDFium as it decides.
- Embedded font subsets keep their glyph outlines and `ToUnicode` maps for letters that were removed; no sequence of removed text survives, but the font file is not rebuilt.
- Not scrubbed: embedded file attachments, page labels, structure tree text (tagged PDF alternate text), JavaScript, named destinations. The scan reads every stream and every string, so a removed word in an attachment, alternate text, JavaScript or a page label fails the check instead of passing silently, but nothing removes it and the user must clean the file by other means. A word that is only a name object (a named destination) is not read.
- A bookmark is not matched to a mark by position; the outline goes as a whole when a title holds a removed word.
- Kept text is written back with PDFium's Unicode mapping; a font that cannot map a character back drops it (over-removal, not a leak), and the user is not told. Text rise and other text state that is not part of the object's matrix are not reproduced.
- Rotated pages, form XObject text, and fonts embedded as real subsets were not tested; the fixtures use Helvetica and a composite font without an embedded program.
- Encrypted files are refused (no password handling). A file over 64 MB is not opened for editing, so it cannot be redacted.
- Pages added in the session cannot be marked until saved; marks are not kept in drafts and are lost when the tab reloads the file.
- No page range or "search and mark" (find all occurrences of a word); no marks from the keyboard.
- Deferred, R7: a word that is also PDF syntax (`Page`, `Type`, `Length`, `Font`) fails verification when it is redacted, because the scan finds it in object names and dictionary text. This is a safe failure: nothing is written and the message reads "Redaction was stopped and nothing was saved, because the result did not pass the checks: the removed text "page" is still in the file's bytes". The user can mark less, or redact a copy by other means.
- Deferred, R11: verification draws the marked pages of both files at 100 dpi; the memory for a very large page size (a poster-size sheet) is not limited.
- A resource list is pruned only by what page content draws with `Do`; a Type3 font or a pattern that draws a picture through the page's resources would lose it. No fixture has one.
- The scan could not be run against a very large file; time and memory for a 60 MB file are untested.
- The pixel check allows a small number of differing pixels, so a one-glyph shift on a page with thousands of pixels of text could pass it. The text-layer and file scans do not depend on it.

## Stage E as built (2026-12-03)

The design in "Print (Stage E)" holds, with the changes below.

Code (all under `src/features/pdf/`).

- `printPdf.ts`: `parsePageRange`, `selectPages`, `printScale`, `pageRules` and `printPdfBytes(bytes, pages, hooks)`. It opens the bytes in a pdf.js document of its own (`openPdfJsDocument`, so it never shares the viewer's document), draws each chosen page, builds the container and calls `page_print`.
- `printState.ts`: `usePdfPrintIntent` (the palette's request, taken by the tab) and `useViewedPage` (the page the viewer shows, set by `PdfViewer.tsx`, for "Current page"). They are apart from `printPdf.ts` so the viewer does not load the print code.
- `PdfPrintDialog.tsx`: the page choice (all pages, current page, or a typed range such as `1-3, 5, 8-`), progress ("Preparing page N of M"), Cancel, and the error text for a bad range.
- `PdfTab.tsx`: "Print…" in the PDF actions menu (View and Edit, not History) and the handler of the palette's request. `Palette.tsx`: the command "Print PDF…" for a PDF tab on the Notes page in View or Edit mode. `App.css`: the `.pdf-print-root` rules in `@media print`. `printPage.tsx` exports `untilBackInPage`, which the notes' print already used.

Behaviour.

- Method: the same one as printing a note. The pages are drawn into a `.print-root` container in the body (hidden on screen; the existing `@media print` rule hides everything else), then `page_print` opens the WebView2 print preview (`ShowPrintUI`). Copies, scale, paper and orientation are chosen there. The page choice is ours because it decides which pages are drawn.
- Each page is drawn by pdf.js onto a canvas at 200 dpi (`PRINT_DPI`), at most 3,300 pixels on the long side, on a white background, with `intent: "print"` and `annotationMode` ENABLE, so annotations that are set to print are drawn and screen-only ones are not. A page's own rotation is applied by `getViewport`. The canvas is then encoded as JPEG (quality 0.92), the canvas is released, and the container holds one `img` per page. This replaces the design's "one canvas per page": 500 canvases at 200 dpi would be several gigabytes, and a picture per page is a few hundred KB.
- Orientation per page: each distinct page size gets a named page (`@page pdf-p0 { size: 612pt 792pt; margin: 0; }`, and `page: pdf-p0` on the block that holds the page's image; see "Fixes after the review"), so a landscape page and a portrait page each print the way they are.
- Batches: pages are drawn one at a time and the work pauses after every 20 (`BATCH`) so the window repaints and Cancel is heard; progress is reported per page. At most 500 pages (`MAX_PRINT_PAGES`) are printed at once; a longer selection is refused with the reason and the user prints a range.
- Pending edits: it prints the saved file (`session.baseBytes`). With unsaved changes (status `dirty` or `stale`) it refuses with the toast "Save this PDF first. Print uses the saved file, and this one has unsaved changes." The saved file includes the white boxes and annotations written by earlier saves. Redaction marks are not edits and are never printed. A file too large for the viewer (no `baseBytes`) is refused with a message.
- No tint: the picture comes from pdf.js, not from the viewer's `.pdf-page-canvas`, so the night and sepia filters are never applied; the `@media print` rule `.pdf-page-canvas { filter: none !important; }` from PDF-2 stays, and `.pdf-print-page` has `filter: none`.
- Ctrl+P: not taken. It is the command palette's key (`Palette.tsx`, and `guardBrowserKeys` keeps the webview's own print off it). Print is a menu item and a palette command ("Print PDF…").
- Cleanup: the container and the pdf.js document are removed after the user is back in the app (the first pointer or key event after the dialog, as for notes), when a later note print takes over, when drawing is cancelled, and when a page fails. One print runs at a time; a second is refused while a note export or another PDF print is running.

Tests: `printPdf.test.ts` (selection and range rules, page cap, scale, `@page` rules, the container at the moment the dialog opens, print intent and annotation mode, cleanup and blob URLs revoked, page sizes, cancel, refusal while busy), `print.pdf.css.test.ts` (no tint, one sheet per picture), `PdfTab.print.test.tsx` (menu item, bad range, chosen pages, current page, unsaved changes refuse, palette request), `Palette.printpdf.test.tsx` (command listed for a PDF tab only, asks that tab).

Not done in Stage E.

- Unsaved changes are refused, not printed. Printing "what is shown" would need the edits applied first (`pdfBytesWithEdits`); not built.
- The printed pages are JPEG pictures: text is not selectable in a "Print to PDF" output and is not vector. A rewritten native path through PDFium stays unplanned, as designed.
- No "booklet", "selected pages from the thumbnail strip" or odd and even options; the browser dialog has its own page range as well, which applies to the pages we drew.
- A password-protected file cannot be printed (the print document opens without the password the viewer was given); the tab says so.
- Deferred (R9 of the review): the print lock is not fully shared between PDF printing and note printing. `printPdfBytes` refuses while a note export runs (it reads `usePrintJob`), but a note print or export started from the other pane of a split workspace while a PDF is being drawn does not check `printing()`; both containers would be in the page.
- Not run in the app: the container and `ShowPrintUI` path was tested with the Tauri call mocked. See "What needs the running app".

## Stage F as built (2026-12-03)

The design in "Signature verification (Stage F)" holds, with the changes below. The file is read with `lopdf`, not with `pdfium-render`: nothing here needs the PDFium library, so verification works in a build without the DLL.

Code (all under `src-tauri/src/sigs/`).

- `mod.rs`: `verify_pdf(bytes, verifier) -> Report`, the types (`Verdict`, `Check`, `Coverage`, `Signature`, `Report`), the `CmsVerifier` trait, `Unavailable` (used off Windows) and `system()`. It finds every dictionary with a `/ByteRange` (so a signature is found wherever `security()` finds it), orders them by where their signed range ends, and runs the checks below on each.
- `win.rs`: `WindowsVerifier`. `CryptVerifyDetachedMessageSignature` checks the signature and the digest of the signed bytes (the two byte ranges laid end to end) with the signer's certificate taken from the message. Then `CertGetCertificateChain` (the certificates inside the signature offered as extra intermediates through a `CERT_STORE_PROV_PKCS7` store, flags `CERT_CHAIN_CACHE_ONLY_URL_RETRIEVAL`, `CERT_CHAIN_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT` and `CERT_CHAIN_REVOCATION_CHECK_CACHE_ONLY`) and `CertVerifyCertificateChainPolicy` with `CERT_CHAIN_POLICY_BASE`. The user's own stores are read and nothing is added to them. `integrity_from` and `trust_from` turn the error codes into states.
- `changes.rs`: what was added after the signature. The file is parsed as far as the signed revision and as a whole; objects that differ are sorted into form fill, another signature, DSS validation information, annotation and other. An unclassified new object counts as supporting (an appearance stream) only when a classified changed object reaches it; a changed old object (page content, fonts) or a deleted one is "other". `allowed(P, kind)` applies DocMDP: P 1 allows only validation information, P 2 adds form filling and signing, P 3 adds annotations; a file with no certifying signature allows only further signatures and validation information.
- `der.rs`: where the CMS message ends inside the zero-padded `/Contents`, the `signingTime` attribute, PDF dates and PDF text strings.
- `commands.rs`: `pdf_signatures(notebook, path)`, which reads the file on disk (at most 64 MB) and runs `verify_pdf` with `system()`. `Cargo.toml`: the `windows` crate gets the feature `Win32_Security_Cryptography`; `p256` (dev-dependency, tests only) signs the test files.

Checks, in this order, for each signature.

1. The range must be a range of this file: it starts at 0, is in order and ends inside the file. Otherwise the result is `invalid` (a signed range that runs past the end of the file, or one that does not start at the beginning).
2. The bytes left out of the range must be exactly the signature value written as a hex string. A different value is `invalid` (the signed range leaves other bytes out); a gap that is not a hex string is `unknown`.
3. What follows the range, ignoring trailing white space: none means the signature covers the whole file; otherwise `changes::between` names the kinds of change and DocMDP says whether the document allows them.
4. The value must be a CMS message (a SEQUENCE that fits) and `/SubFilter` must be `adbe.pkcs7.detached` or `ETSI.CAdES.detached`. Other types (`adbe.pkcs7.sha1`, `adbe.x509.rsa_sha1`) are `unknown` with the type named; they are not checked, not called invalid.
5. The platform check, which fills the "Signature and digest" and "Signer's certificate" lines.

Statuses.

| Verdict | When | Headline example |
| --- | --- | --- |
| `valid` | signature and digest match, chain trusted with revocation known, the range ends at the end of the file | Valid: signed by Ada, and not changed since |
| `validChanged` | the same, with later changes; `coverage.allowed` is true, false or null | Valid, but changed since signing: comments or markup added (changes the document allows), 1,234 bytes after the signed range |
| `invalid` | the digest or signature does not match, or the range is wrong | Invalid: the digest of the signed bytes does not match the digest in the signature |
| `unknown` | the signature matches but the signer is not trusted, expired, revoked, or trust or revocation could not be checked; or the signature could not be read or is of an unsupported type; or the platform has no check | Signature intact, signer not trusted: the certificate chain ends at a root that this computer does not trust |

Never claim valid. `valid` and `validChanged` need integrity intact and the chain trusted, so a self-signed signer is always `unknown` with the headline "Signature intact, signer not trusted". Revocation is only read from the caches of the computer (no network lookup), so a chain whose revocation status is not known (`CRYPT_E_NO_REVOCATION_CHECK` and `CRYPT_E_REVOCATION_OFFLINE`) gives `unknown` with that reason, even when the chain is trusted. This is stricter than the design text and is a choice: many real signatures will read "Unknown" on a computer with no cached revocation data. The single line that decides it is `trust_from` in `win.rs`. The signing time is the one in the signed attributes when there is one, else the `/M` entry, and the panel says which; no trusted timestamp is read. The signer name is the common name of the certificate, or the `/Name` of the signature field marked as "not checked against a certificate".

Where it shows. The "has a digital signature" banner of the PDF tab has a "Check signatures…" button that opens the Signatures panel (`SignaturePanel.tsx`): one card per signature with the verdict word and a coloured edge, signer, time, reason, location, the two checks, what follows the signed bytes and the notes. Nothing runs until the user opens it, and the answer is asked again when the file's SHA-256 changes (after a save). It checks the file on disk, not unsaved edits.

Tests. Rust (`sigs/tests.rs`, `sigs/fixtures.rs`): the fixtures write a one-page PDF by hand with a text field and a signature field, a self-signed P-256 certificate in DER and a detached CMS message, signed with a throwaway key made from a fixed byte string; nothing is stored, no real key is used and no certificate store is touched. Tests with a fake verifier (any platform) cover a valid file with the exact bytes handed to the verifier, an untrusted signer, a trust check that could not be done, a digest that does not match (a changed byte inside the range), a comment added after signing under DocMDP none, 1, 2 and 3, form filling and a page change, another signature added later, a malformed value, an unsupported `/SubFilter`, a range past the end, a range not from 0, a value that differs from the gap, a file with no signature, a platform without a verifier and a file that cannot be parsed. The Windows tests (`cfg(windows)`) run the same files through the real CryptoAPI: an unmodified file (integrity ok, trust failed, "Signature intact, signer not trusted", signer name from the certificate), a changed byte (invalid), a note appended after signing (intact, changed since, allowed under DocMDP 3), a malformed value (unknown) and an unsigned file. `win.rs` tests the error code mapping, `der.rs` the DER and date reading, `changes.rs` the DocMDP table. TypeScript: `SignaturePanel.test.tsx` (every verdict, reasons, claims, the unavailable platform, the error) and `PdfTab.signatures.test.tsx` (the banner button, the command arguments, nothing run before, no button on an unsigned file).

Not done in Stage F.

- A "valid" result on a real trusted chain is not covered by a test: it would need a certificate in the user's trusted root store, which the tests never touch. The path from `Trust::Trusted` to `valid` is tested with a fake verifier, and the mapping of the policy error codes by unit test.
- The digest and the signature are one check (`CryptVerifyDetachedMessageSignature` reports a bad digest and a bad signature through two error codes, both mapped to "Failed"); they are not shown as two separate lines.
- Time stamps (RFC 3161) and the validation data in a DSS or in `adbe-revocationInfoArchival` are not read: expiry and revocation are judged now, from the computer's stores and caches, not at the signing time.
- Only detached CMS signatures (`adbe.pkcs7.detached`, `ETSI.CAdES.detached`) are checked; `adbe.pkcs7.sha1` and `adbe.x509.rsa_sha1` are listed as unknown. A signature algorithm that the CryptoAPI of the computer does not support is unknown with the Windows error number.
- A document timestamp signature and a certifying signature are treated like any other signature; DocMDP is read from the revision each signature covers (see "Fixes after the review"). Which later changes a signature field lock (FieldMDP, `/Lock`) is not read.
- The change classifier works on the file's objects and does not look at what a changed field value or annotation contains; a form field that was changed is "form fields filled in" whatever the new value is. A file that cannot be parsed as far as the signed revision has changes that cannot be told apart, and `allowed` is null.
- Signed files with a cross-reference stream whose signed revision does not end at a `%%EOF` are read as far as `lopdf` can; none was tested.
- The panel shows a report for one file at a time and has no "Verify again" button (reopen it).

Stage G needs. macOS: `CMSDecoder` and `SecTrust` from the Security framework behind the same `CmsVerifier` trait (`CMSDecoderSetDetachedContent` with the two ranges joined, `CMSDecoderCopySignerStatus` for integrity and trust, `SecTrustEvaluateWithError` offline), the same error mapping to `Integrity` and `Trust`, and the `sigs/tests.rs` fake-verifier tests, which already run on any platform, run unchanged. The Windows CryptoAPI tests have no macOS twin yet: a macOS test would sign with the same fixtures and expect the same states (self-signed gives intact and not trusted). `sigs::system()` returns `Unavailable` off Windows, so on macOS the panel shows the facts it can read (the name and time written in the file, whether bytes follow) and every check as "Not checked: Verification is not available on this platform". Linux has no verifier planned. The same stage adds Apple Vision to OCR (`ocr/mod.rs`).

## Fixes after the review of Stages E and F (2026-12-03)

Stage E (found in the running app and in review).

- Mixed orientation printed as one sheet. Each page is now a block of its own, `div.pdf-print-sheet`, that carries the named page (`page: pdf-pN`), the size of the PDF page in points, `break-after: page` and `overflow: hidden`; the picture is inside it at 100% by 100%. Chromium applies the CSS `page` property to block-level boxes and a change of page name forces a new sheet; the old code put it on inline `img` elements. jsdom cannot paginate, so the tests check the generated DOM (one sheet block per page, its size, its page name, one picture inside) and the generated `@page` rules. The running app must show a two-page preview, "Total: 2 sheets of paper" for a portrait page followed by a landscape page, the second sheet landscape.
- Page pictures are `data:image/jpeg;base64,...` URLs, not blob URLs. `src-tauri/tauri.conf.json` has `img-src 'self' data: http://hmfile.localhost hmfile://localhost`: `data:` is allowed and `blob:` is not, so a blob picture is blocked in an installed build (the dev server's CSP differs). `data:` needs no change to the CSP, and widening `img-src` for the whole app was judged the less safe choice. The cost is memory: a base64 page is about a third larger than the blob and stays in the page until the print ends, so 500 pages of dense scans can take several hundred MB. A test reads the CSP from `tauri.conf.json` and requires `data:` in `img-src`, and another requires every print picture to be a `data:` URL.
- A picture that cannot be decoded stops the job with "Page N could not be loaded for printing"; no preview opens with a blank page. (`img.decode()` is awaited for every picture before the dialog opens.)
- Cancel during a render is a cancel: when the signal is aborted, the pdf.js `RenderingCancelledException` becomes an `AbortError`, and the dialog says "Printing was cancelled". A render that fails with no cancel keeps its own error.
- An error from the native print dialog (after the choice dialog has closed) is shown with a toast.
- The choice dialog is given one frame (with a 100 ms timer as well, for a window that is not painting) to leave before the print dialog opens.
- An encrypted PDF gets "Printing does not support password-protected PDFs yet." instead of the "too large" message.

Stage F.

- DocMDP is read from the revision each signature covers: `changes::permission` loads the file as far as that signature's signed range and follows the catalog's `/Perms /DocMDP` to a signature dictionary that has a `/ByteRange`, then reads that dictionary's DocMDP transform. A DocMDP transform that the catalog does not name gives "permission unknown": `certified` is empty, `coverage.allowed` is null and a note says why. A certification added by a later revision no longer changes what an earlier signature allowed.
- Changes after signing: a changed object that is not a dictionary (a content array, a number) is a change to the document, never support. An annotation, form or DSS edit owns only the references under its own keys (`/Annots`, `/AP` and `/MK`, `/DR`, `/AcroForm`, `/DSS`), so a page's `/Contents` or `/Resources` are page changes. The trailer is compared except for bookkeeping (`/Prev`, `/Size`, `/ID`, `/XRefStm` and the cross-reference stream entries), so a different `/Root`, `/Info` or `/Encrypt` is "other changes". A catalog that differs only in `/DSS` (with `/AcroForm`) is validation information (or a form fill), with its objects. Dictionaries are compared by key, not by the order they were written in.
- The signing time is read from the first signer's `signedAttrs` by structure (ContentInfo, SignedData, SignerInfo) and shown as "from the signature" only when the signature check passed; otherwise the panel keeps the time that the file claims.
- A `/ByteRange` must be exactly four whole non-negative numbers; any other layout (five numbers, a fraction) is `unknown` with the reason.

What the running app must show for these: the print preview and CSP (see "What needs the running app"); a signed PDF made by another tool, whose DocMDP level and signing time should match what Acrobat shows.

## What needs the running app

- Stage F: in the dev app, a real signed PDF (one signed in Acrobat or Word with a certificate from a certificate authority, one signed with a self-signed certificate, and one with a form filled in after a certifying signature): that "Check signatures…" opens the panel and fills in within a second; that the signer name is the certificate's common name; that a signature from a certificate authority that this computer trusts reads "Valid" or, when revocation data is not cached, "Unknown" with the revocation reason (the part of the strict rule most likely to need a decision); that a document with a self-signed signature reads "Signature intact, signer not trusted"; that a file edited by another tool after signing reads "Invalid" or "Valid, changed since signing" as appropriate; that Hivemind's own saved annotation on a signed file reads "changed since signing" with "comments or markup added"; and that no network traffic comes from the check.

- Stage E: in the dev app, Print… from the PDF actions menu and "Print PDF…" from the palette on a real PDF with highlights and a text note: that the choice dialog shows progress; that WebView2's print preview opens with the drawn pages, one per sheet at the right size (a portrait and a landscape page together); that "Print to PDF" from it gives a readable file; that night and sepia views print on white; that a 200-page file stays within a reasonable memory; that a click after the dialog removes the container (no hidden images left in the DOM); that Print is refused with unsaved changes; and that Ctrl+P still opens the palette on a PDF tab.

- Stage D: in the dev app, a real text PDF (one made by Word or a browser, with embedded fonts), a real scan and a signed PDF. That Redact marks show as red outlines in the right place on a rotated page and a cropped page; that Mark selected text covers the selected words and not their neighbours; that Apply asks for the signature consent on a signed file; that "Redact and save a copy" opens the native Save as dialog in the original's folder and the copy opens in a tab; that the text in the copy cannot be selected or found by the PDF search and the search pane; that Replace the original keeps the old version in History; that cancelling Save as saves nothing; and that the messages read well.
- Stage C: that "Recognize text" on a real scanned PDF in the dev app shows progress and Cancel, ends with the toast, changes the line to "Text from OCR: N of M pages", and that a word from the scan then finds the PDF in the search pane and opens it at the right page; that closing and reopening the window during a job picks the progress up (`ocr_state`); that `%APPDATA%\dev.hivemind.app\ocr\<sha256>.json` appears; and what the message says on a machine with no OCR language pack.
- That an installed build (`node scripts/install-local.mjs`) has `pdfium\pdfium.dll`, `LICENSE` and `licenses\` beside the executable, loads it, and searches PDF text; and that `node scripts/fetch-pdfium.mjs` then `npm run build:app` works from a clean checkout.
- That clicking a PDF hit in the search pane opens the PDF scrolled to the page shown in the detail, and that the PDF tab's status line matches `pdf_docs` for a text PDF, a scan and a build without the DLL.
- That the dev app, after Stage A, indexes the PDFs of a real notebook with the fetched DLL (status `ok`, counts in `pdf_docs`) and that a word from inside a PDF finds the file in the search pane and the quick switcher.
- That a build without the DLL starts, logs `PDF text is not indexed`, and still lists the PDFs by name.
- Time to index a large real PDF folder.
