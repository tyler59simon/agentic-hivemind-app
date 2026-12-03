# PDF-3: the native PDF engine

Status: design written 2026-12-03. Stage A is built; the rest is planned.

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
| Redaction | Removes text, images and vector art under marks; sanitises metadata | None | white box only, with a warning | Stage D |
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
- Shipping: Stage B adds the files to `bundle.resources` (an overlay config, so a build without the fetched folder still works) and makes `scripts/install-local.mjs` and the release build run the fetch first.

### Rust and pdf.js split

- pdf.js stays the viewer: rendering, the text layer, selection, form widgets, annotation display and editing. PDF-1 and PDF-2 are built on it and nothing here replaces it.
- Rust and PDFium do what runs without a window or must be exact: text extraction for the index, page rasterising for OCR, content removal for redaction, signature byte ranges and, in Stage E, printing. The two never share a document handle: Rust always works from the file's bytes on disk (or the bytes of a save in progress).
- PDFium is single-threaded per library: all calls go through one worker (the index writer thread for indexing; a small `pdf_engine` queue for the commands of later stages).

## The index (Stages A and B)

Why a page of the index per PDF and rows per PDF page. Search results, the quick switcher, related pages and the graph work per file, and one `fts` row per file keeps all of them working with no change to `query.rs`. A hit must open the PDF at the page that matched, so the page text is kept per page as well.

Schema (index `VERSION` 13):

```
CREATE TABLE pdf_docs  (page INTEGER PRIMARY KEY, pages INTEGER NOT NULL, indexed INTEGER NOT NULL, status TEXT NOT NULL, note TEXT NOT NULL);
CREATE TABLE pdf_pages (page INTEGER NOT NULL, n INTEGER NOT NULL, source TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY (page, n));
```

- A PDF is a `pages` row with `kind = 'pdf'`, title the file name without `.pdf`, and the same `sha256`, `size` and `mtime_ms` as any page. `fts.body` is the text of all indexed pages joined with a line feed, so a page break is a line break for `line:`, `section:` and `/regex/` and a `line:` match cannot span two pages (a form feed does not split `str::lines()`); a PDF has no meaning-search units (its title is a file name and it has no structure), so the embedding pass never reads one; `headings` holds the document outline titles later (not in Stage A); `title` is the file name.
- `pdf_docs.page` is `pages.id`. `status` is `ok`, `truncated` (a limit stopped it; `indexed` of `pages` pages are in), `empty` (no page has text: a scan, a candidate for OCR), `encrypted` (needs a password), `error` (PDFium could not open it; `note` says why) or `no-engine`.
- `pdf_pages` has one row per page that has text. `n` counts from 1, the number in `#page=N`. `source` is `text` or, from Stage C, `ocr`.
- Stage B adds an FTS5 table over `pdf_pages.text` so a hit names its page: a `Hit` for a PDF carries `page`, the snippet is from that page, and the result opens `file.pdf#page=N` through the existing `openPage(ref, { page })`. Until then a hit opens the file at page 1.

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
| B | Per-page FTS, `Hit.page`, results open at `#page=N`, the `pdf` kind in the filter and the quick switcher, bundling the DLL and its licence files (`bundle.resources` overlay), the status line in the PDF tab and Settings | clicking a hit opens the matching page; an installed build has the text |
| C | `OcrEngine` trait, Windows implementation, rasterising, the `ocr\<sha256>.json` store, "Recognize text" command and progress, index reads OCR pages | a scanned fixture is found by search after Recognize text |
| D | Redaction: the marked-area tool, content removal in PDFium, verification, signature warning, output as a new file | the verification passes on text, image and vector fixtures; the white box warning points to it |
| E | Print from the PDF tab | prints a range through the dialog, in batches |
| F | Signature verification on Windows, the panel, the unchanged-since-signing check | the signed fixtures show their states |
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

## What needs the running app

- That the dev app, after Stage A, indexes the PDFs of a real notebook with the fetched DLL (status `ok`, counts in `pdf_docs`) and that a word from inside a PDF finds the file in the search pane and the quick switcher.
- That a build without the DLL starts, logs `PDF text is not indexed`, and still lists the PDFs by name.
- Time to index a large real PDF folder.
