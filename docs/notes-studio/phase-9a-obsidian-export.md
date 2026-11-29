# NS-9A: Obsidian vaults, paste conversion and export

Read [README.md](README.md) and the S8 spike verdict first.

## Changes from the NS-0 review

These rules come from the Codex review of the design ([reviews/ns0-codex-review.md](reviews/ns0-codex-review.md)). Where the text below says otherwise, these win.

- Export targets chosen in the save dialog run `files::guard` (S2).

## 1. What the user sees

- **Obsidian vaults:** registering a folder that contains `.obsidian` marks the notebook as a vault. Hivemind reads (never writes) `.obsidian/app.json` (`attachmentFolderPath`, `newLinkFormat`, `useMarkdownLinks`, `alwaysUpdateLinks`), `daily-notes.json` and `templates.json`, and follows them: new attachments go where Obsidian would put them, new links use the vault's style (wiki or Markdown, shortest path or relative), daily notes and templates use the vault's settings. A notebook settings section shows what was read. The Living Memory-managed vault stays refused (NS-1A).
- **Paste:** pasting HTML (from a browser, Word, Outlook) into a Markdown page converts it to clean Markdown (headings, lists, tables, links, bold and italic, code); images in the clipboard become attachments; Ctrl+Shift+V pastes plain text. In Rich mode and `.hmdoc` pages, HTML is parsed into the editor schema instead.
- **Export** a page, a section or a whole notebook: **HTML** (one file per page or a single file, images inlined as data URLs, the current or a print theme), **DOCX** (headings, lists, tables, images, links, code as monospace), **PDF** (print quality through WebView2). Each export lists anything it could not carry over (embeds become images or links, canvases become an image or are listed).

## 2. Design

- Paste: sanitise with `dompurify` (no scripts, no event handlers, no styles beyond a small allowlist), then `turndown` with `turndown-plugin-gfm` for Markdown; ProseMirror's `DOMParser` for rich editors. Word's `mso-` list markup is normalised before conversion.
- HTML export reads the drawn DOM of the page in `.print-root` after `whenRendered`, not a static string from React Markdown, because math, diagrams, embeds and queries draw after the first render. It strips scripts, event handlers and controls, inlines images through Rust reads (containment-checked), and saves through Save As (guards, history and an atomic write).
- DOCX export builds a document with the `docx` package (lazy) from the mdast or `.hmdoc` tree.
- PDF export goes through `platform::print::PrintBackend` (`src-tauri/src/platform/print.rs`, DOCOS-1A): WebView2 `PrintToPdf` on Windows, a WKWebView print operation that saves to a file on macOS. It prints the calling webview, so the page is drawn into `.print-root`, the only thing the `@media print` rules in `App.css` show, rather than into a hidden window.
- `src-tauri/src/export.rs` holds save dialogs and image inlining for HTML and DOCX; the PDF call is `PrintBackend`.

## 3. Tests and exit

vitest: paste conversion fixtures (browser article, Word list, table), DOCX tree mapping, export reports. cargo: image inlining containment, PDF call wiring behind a fake. Exit: a real vault opens with its attachment and link settings honoured; exports open in Word and a PDF reader; Memory regression pass.

## 4. Shipped

- **DOCOS-1A (2026-11-28):** Export to PDF for Markdown pages, from the page's actions menu and the command palette. `features/notes/printPage.tsx` draws the page's Reading view into `.print-root` with pictures loaded at once, waits until embeds, queries, diagrams, math and pictures have drawn, then calls `page_export_pdf` (`src-tauri/src/opens.rs`), which asks where to save, prints to a temporary file and writes it through the Save As guards and history. A4 portrait with 0.4 inch margins; no options yet. The rest of this phase (vault settings, paste, HTML and DOCX export, print) is DOCOS-1E.

- **DOCOS-1E stage 3 (2026-11-29):** Export to HTML and Export to Word for a single page, from the page's actions menu and the command palette (`features/notes/printPage.tsx` draws the page once for all three exports and hands the finished `.print-root` to the one chosen). HTML (`exportHtml.ts`) copies the drawn DOM, removes scripts, handlers and controls (task checkboxes stay, disabled), turns links into the app into text, inlines pictures as data URLs through `page_inline_image` (`src-tauri/src/export.rs`: resolved inside the notebook, no hidden parts, picture types only, 20 MB cap), and keeps only the style rules that match something in the page, plus the KaTeX fonts the page uses (bundled as lazy chunks, because the CSP does not let the webview fetch its own files). Word (`exportDocx.ts`, `docx` loaded on first use) maps the page's mdast: headings, emphasis, links, nested lists, tables, quotes and callouts, code as Consolas, pictures. Math, queries and embedded pages are written as text, a Mermaid diagram as a PNG taken from the drawn SVG when the browser allows, else as its source. `.hmdoc` pages export to Word through `exportText`. Each export that left something out shows a list after the "Saved" toast. For a Markdown file opened from outside any notebook, `page_inline_image` reads pictures from the file's folder under the same checks `hmfile` applies to its grant. Both files are saved through `saveBytesAs`, so the Save As guard and history apply (S2). Section and notebook export, and HTML for `.hmdoc` pages, are not done yet.

- **DOCOS-1E stage 4 (2026-11-29):** Print for a Markdown page, from the page's actions menu ("Print…") and the command palette ("Print page"); Ctrl+P stays the palette. The job kind `print` in `printPage.tsx` reuses the render step, then calls `page_print` (`src-tauri/src/opens.rs`), which asks `PrintBackend::show_print_ui` (`platform/print.rs`) to open the dialog for the calling webview. Windows opens the WebView2 browser print preview (`ICoreWebView2_16::ShowPrintUI` with `COREWEBVIEW2_PRINT_DIALOG_KIND_BROWSER`, runtime 1.0.1245 or later), which honours the `@media print` rules and `.print-root`. macOS runs the WKWebView `NSPrintOperation` with its print panel shown (`print/mac.rs`); that code is compiled by the macOS workflow but has not been run on a Mac (backlog PRINT-MAC). `ShowPrintUI` returns when the dialog is up, and the preview redraws from the page when the user changes a setting, so the page keeps `.print-root` until the next pointer or key input reaches the page (it gets none while the dialog is modal) or the next export or print replaces it; a held print never blocks another export. Not done: printing a `.hmdoc` page (PDF and HTML are not offered for it either), and printing a section or a notebook.

**NS-9A status:** complete apart from section and notebook export, which stays deferred (single page: PDF, HTML, Word and Print are shipped).
