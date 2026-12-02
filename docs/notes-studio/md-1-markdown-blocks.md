# MD-1: Markdown as the only page format

Read [phase-3c-hmdoc.md](phase-3c-hmdoc.md) and [phase-3d-embeds-drawing.md](phase-3d-embeds-drawing.md) first. MD-1 moves what `.hmdoc` pages can do into Markdown pages, then deletes `.hmdoc`. It has six stages, A to F. Stage A is built; B to F are planned.

## Decision

The user decided this on 2026-12-02.

- Markdown is Hivemind's only page format. `.hmdoc` is erased. There is no converter: `toMarkdown.ts` (the "Export to Markdown" report) stays until stage F and is deleted with the rest.
- The Word editor is removed. The Word preview, Export to Word (`exportDocx.ts`) and the OneNote `.docx` import stay.
- Features of `.hmdoc` that Markdown can carry are rebuilt as Markdown, in the stages below. Features it cannot carry are lost.

## What is rebuilt, by stage

| Feature of `.hmdoc` | Stage |
| --- | --- |
| Callouts | A and B |
| Toggles | A and B |
| Live embeds: PDF pages, Excalidraw drawings, galleries, code ranges, Living Memory note cards, Architecture Suite diagrams | C |
| Columns | D |
| Table formulas | E |
| Saved sort and filter views of a table | E |

## What is lost

These are the entries of `CLASSIFIED` in `src/features/hmdoc/toMarkdown.ts` that have no Markdown form and are not planned. Pages keep their text; the formatting goes.

- Text colours (`mark:textColor`).
- Highlight colours other than the default (`attr:highlight.color`).
- Callout icons (`attr:callout.icon`).
- Merged cells (`colspan` and `rowspan` of table cells).
- Column widths of a table (`colwidth`).
- Cell background colours.
- Cells holding more than one paragraph or another kind of block.
- Header columns (a header cell below the first row).
- List numbering that starts below 0.
- The page's cover image (`meta:cover`).
- The page's width setting (`meta:width`).
- Free-positioned blocks and their frames (`node:freeform`, `node:frame`).

## Stages

### A. Reading and export parity (built)

Reading view (`PageView.tsx`) did not colour code or draw HTML, and Live did the first. This stage makes Reading, and the exports that copy it, match Live for fenced code and gives pages a small, safe set of HTML tags. Live is not changed.

**Code highlighting**

- **Shared colours:** `src/features/editor/highlight.ts` holds `codeTokens`, the token groups (keyword, string, comment, number and atom, type, function and tag names) with their colours as CSS variables. Live's `editorHighlight` (re-exported from `CodeEditor.tsx`) is built from it, and Reading reads the same table, so a colour changed there changes both views.
- **Languages:** `fenceLanguage(name)` finds the language with `LanguageDescription.matchLanguageName(languages, name, true)` over `@codemirror/language-data`, the call Live's Markdown parser makes for a fence. The list and each grammar are loaded on first use, as separate chunks. No dependency was added.
- **Drawing:** `highlightCode(name, source)` parses the fence with the language's parser, walks the tree with `highlightTree` and returns parts, each with an inline style (`color`, and `font-weight` for keywords). `Fence` in `PageView.tsx` draws the plain text at once, then the coloured parts when they arrive. Rendering never waits for a language. A language that is unknown, fails to load or throws stays plain.
- **Cap:** a fence over `HIGHLIGHT_LIMIT` (100,000 characters) is not highlighted and does not load a language.
- **Unchanged:** `math` fences and inline math (`MATH_MARK`), `mermaid` and `query` fences keep their handling. A fence with no language, or an info word that is not a language, stays a plain `<pre>`.
- **Themes:** the colours are inline `var(--accent)`, `var(--syntax-string)` and the like, so they follow the theme of the place they are drawn in. A copy drawn for print or export sits in `[data-paper]`, which sets the light values under any theme.
- **Print and export:** `.print-root` waits for code: a fence waiting for its language carries `data-highlight="pending"`, and `stillDrawing` in `printPage.tsx` reports "code" until none is left. PDF, Print and HTML copy the drawn page, so they carry the colours. `buildHtml` in `exportHtml.ts` keeps `style` attributes on spans and copies the `:root` and `[data-paper]` rules that define the variables, so the HTML file shows the same colours.

**Safe HTML**

- **Allowed:** `details` (with `open`), `summary`, `kbd`, `sub`, `sup`, `u`, `br`, `mark`, `ins`, `del`, `small`, `abbr` (with `title`), and `span` and `div` with no attributes.
- **The rule:** everything else is shown as the text it was written as. A tag that is not on the list, an allowed tag with an attribute that is not allowed for it (`class`, `style`, `onclick`, a `title` on anything but `abbr`), a self-closing form of a non-void tag, and a tag that is never closed or closes something never opened all appear in the page as literal text, and the text between them stays. Nothing is dropped silently and nothing off the list becomes an element, so `<script>`, `<style>`, `<iframe>`, `<img>`, `<a>`, event attributes and `style` attributes can never run or load. The one exception is an HTML comment (`<!-- ... -->`), which is dropped, as in other Markdown tools.
- **How:** `remarkSafeHtml` in `src/features/notes/safeHtml.ts` is a remark plugin. It reads each `html` node of the Markdown tree, splits it into tags and text, and rebuilds the tree with allowed tags as elements (through `data.hName`). It pairs an opening tag with a later closing tag across sibling nodes, which is how `<details>`, a Markdown paragraph and `</details>` work. No HTML parser, `rehype-raw` or `innerHTML` is involved. `rehype-raw` and `rehype-sanitize` are not installed; `dompurify` is, but the allowlist is small enough that a plugin on the Markdown tree is simpler and has no parsing to get wrong.
- **Markdown inside HTML:** CommonMark ends an HTML block at a blank line. `<details>` followed by a blank line, Markdown, a blank line and `</details>` renders the Markdown. Text written inside the same HTML block is literal.
- **Toggles:** `<details>` folds in Reading. Its open state is not saved; the page starts closed unless it has `open`. A copy drawn for print and export (`eager`) opens every toggle, foldable callouts included, so no text is hidden in a PDF, printed page or HTML file.
- **Entities:** `&lt;` and other entities inside an HTML block are shown as written.
- **Not changed:** Live shows HTML as source, as before. Word export (`exportDocx.ts`) is unchanged.

**Tests:** `PageView.highlight.test.tsx`, `PageView.html.test.tsx`, `exportHtml.highlight.test.tsx` and a case in `printPage.test.ts`.

### B. Nested blocks in Live (planned)

Callouts and toggles in Live get nested blocks (a list, a table or a code block inside a callout or a `<details>` body) that edit in place. Scope: Live only; Reading already draws them.

### C. One embed system (planned)

One syntax and one set of widgets for live embeds in Markdown: PDF pages, Excalidraw drawings, galleries, code ranges, Living Memory note cards and Architecture Suite diagrams. It builds on `![[...]]` embeds (`phase-3d-embeds-drawing.md`). The syntax is decided in this stage.

### D. Columns (planned)

Side-by-side columns in a Markdown page, drawn in Live and Reading and written one column after another in Word export. The syntax is decided with the user in this stage.

### E. Table formulas and saved views (planned)

Formulas in Markdown tables and saved sort and filter views of a table, in Live and Reading. The syntax is decided with the user in this stage.

### F. Delete `.hmdoc` and the Word editor (planned)

Remove the `.hmdoc` format and its editor (Tiptap, `src/features/hmdoc/`, `src/features/rich/`), `toMarkdown.ts` and the Word editor. Keep the Word preview, Export to Word and the OneNote `.docx` import. Saved tabs of a removed kind are dropped by a workspace version bump, as in CON-18.
