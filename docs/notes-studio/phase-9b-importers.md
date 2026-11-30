# NS-9B: importers

Read [phase-9a-obsidian-export.md](phase-9a-obsidian-export.md) first. Importers convert other apps' exports into a new or existing folder notebook. They never change the source files, and each ends with a report of what it could not carry over.

## Changes from the NS-0 review

These rules come from the Codex review of the design ([reviews/ns0-codex-review.md](reviews/ns0-codex-review.md)). Where the text below says otherwise, these win.

- Limits are cumulative across nested archives: 2 GB expanded in all, at most two levels of nesting, 20,000 pages. Link members and names that collide after normalisation (case, Unicode, trailing dots) are refused. Undo deletes only files whose hash still matches the import receipt and lists the rest (S13).
- Import targets run `files::guard` (S2). Notion database CSVs need NS-7B saved queries; before then they import as pages only (C1).

## 1. Sources

| Source | Input | Output |
| --- | --- | --- |
| Evernote | `.enex` file (one notebook) | One page per note (`.md`, or `.hmdoc` when tables with merged cells or coloured text need it); resources become attachments; tags become frontmatter `tags`; created and updated dates kept in frontmatter; encrypted (`en-crypt`) sections are listed, not imported |
| Notion | Export zip (Markdown and CSV), including nested zips | The page tree as folders and pages; the 32-hex ids stripped from names with links fixed accordingly; database CSVs become a folder of pages with properties plus a saved query (NS-7B) showing them as a table |
| OneNote | Sections exported from OneNote desktop as `.mht` (single file web page) or `.docx` | `.mht`: the MIME parts decoded, HTML converted with the NS-9A pipeline, images saved as attachments, one page per OneNote page. `.docx`: converted with `mammoth` to HTML, then the same pipeline |

## 2. What the user sees

**Import…** in the palette and on a notebook: pick the source type and files, pick the target notebook and folder, see a preview list of pages to be created (with name clashes resolved by a suffix), then import. Progress shows per page; the final report lists warnings per page and can be saved as a page.

## 3. Design

- Rust parsing for large inputs: `quick-xml` (streaming ENEX), `zip` (Notion), a small MIME multipart reader for `.mht` (quoted-printable and base64 parts); HTML to Markdown runs in the webview with the NS-9A pipeline; `mammoth` (lazy) for `.docx`.
- Writes go through `file_create` (never overwriting) inside the chosen notebook; the import is one history group so it can be undone by deleting the created files (listed in the report).
- Input caps: 2 GB per archive, 50 MB per resource, 20,000 pages per import, with clear messages.

## 4. Tests and exit

cargo: ENEX streaming on a generated file, Notion id stripping and link fixing, `.mht` part decoding. vitest: conversion fixtures per source. Exit: each importer produces readable pages from a real export and a report of what it dropped; Memory regression pass.

## 5. Shipped

### OneNote (DOCOS-1F, 2026-11-30)

- **Entry points:** **Import from OneNote…** in the palette, the notebook menu and a folder's context menu (`src/features/import/ImportDialog.tsx`). Steps: format and files, then notebook, folder and a page preview, then progress, then the report with **Save report as page** and **Undo import**.
- **Rust (`src-tauri/src/import/`):**
  - `import_pick` opens the native dialog and reads the files, at most 2 GB in all.
  - `mht.rs` splits the MIME parts (folded headers, nested multipart, quoted-printable, base64) and decodes HTML by its charset, else by a `chardetng` guess.
  - Pictures stay in a session until `import_attach` saves one through the paste attach path, so the 25 MB picture cap applies, not 50 MB. `import_docx` returns a picked `.docx`; `import_close` frees the session.
- **Webview:**
  - `onenote.ts` splits a section at `page-break-before:always` (or mammoth's page break marker) and titles each page from its first heading or line.
  - It also matches `img` and uncommented VML `v:imagedata` sources to parts by `cid:`, by location, or by a unique file name.
  - `docx.ts` runs `mammoth` (lazy chunk) with `br[type='page'] => hr.hm-page-break`.
  - `run.ts` writes one folder per section and one `.md` page per OneNote page with `htmlToMarkdown` (the NS-9A paste pipeline), never overwriting.
- **Undo import:** trashes, newest first, every file whose SHA-256 still matches what the import wrote, and lists the files it kept. Folders stay. The receipt lives only in the open report.
- **Not checked against a real export:** no OneNote export was available. Page splitting and picture matching follow Office HTML conventions, and a section with no page break becomes one page with a warning.
