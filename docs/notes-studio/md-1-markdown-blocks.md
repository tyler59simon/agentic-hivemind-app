# MD-1: Markdown as the only page format

Read [phase-3c-hmdoc.md](phase-3c-hmdoc.md) and [phase-3d-embeds-drawing.md](phase-3d-embeds-drawing.md) first. MD-1 moves what `.hmdoc` pages can do into Markdown pages, then deletes `.hmdoc`. It has six stages, A to F. Stages A and B are built; C to F are planned.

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

### B. Nested blocks in Live (built)

Live drew only top-level blocks. This stage draws five kinds of block when they sit inside a list item or a quote, as Reading view already does. The container marks (`> `, the list indent and the marker on the item's first line) stay part of the text. Scope: Live only.

**What is drawn nested**

- **Callouts** (`> [!type] Title`): inside a list item, inside a quote, and inside another callout. Callouts stay line decorations, not widgets, so their body edits as text. `callout`, `walk` and `quote` in `src/features/editor/rich/blocks.ts` find them from the top-level `Blockquote`, `BulletList` or `OrderedList` node. A callout in a list item hides its prefix (the list marker shows as a bullet or number through `NestMarkWidget`) and is drawn with a left margin of the item's indent. A callout inside a callout hides only its own quote mark; its lines carry the outer callout's classes plus `cm-callout-nest cm-callout-nest-<type>`, and `App.css` draws the inner bar and tint as backgrounds. The cursor anywhere in the outer callout shows the source of both. A folded callout draws nothing inside it.
- **Tables, `$$` blocks, Mermaid fences, pictures and page embeds**: `leaf` in `blocks.ts` draws the same widgets as at top level over the block's whole lines, so the container marks are inside the replaced range. The widget is wrapped by `NestedWidget` (`widgets.ts`), which draws boxes for the containers: a bar for a quote, the callout's colour for a callout, padding and the marker for a list item. A list item's first-line marker shows as a bullet or its number.
- **Which lines belong to a block:** `nested.ts` computes, for each line of a block, how many characters the containers take (`consumed`): a quote takes `^ {0,3}> ?`, a list item takes up to its content column in spaces, and a container that starts on the line takes everything up to its content. The first line takes everything before the block. When a line does not carry the marks (a lazy continuation) the block is left as source.
- **Under the cursor:** a nested block shows its source when the selection touches its lines, like a top-level block. `nestedActive` adds the nested blocks the selection touches to the field's `active` list, so moving the cursor between two tables in one list redraws the list.
- **`$$` in a list in a quote:** `opensMath` (`rich/syntax.ts`) measured the indent from the page margin, so `> - $$x$$` was not a block; it now uses `line.indent - line.baseIndent`. An unclosed `$$` block still runs to the next line ending in `$$`, as before: `PageView.rich.test.tsx` relies on a `$$` block in a list item continuing over a lazy line.

**Write-back keeps the marks**

- **Table:** `TableWidget` takes a `TablePrefix` (`lens`, the length of the marks on each line as the page has them; `first`, the marks of the header row; `rest`, the marks of the delimiter row). It parses the table with the marks cut off and, on every edit (a cell, a row or column operation, Tab or Enter adding a row), writes `first` before the header row and `rest` before every other row. A table in `> ` keeps `> ` on every row, including rows it adds; a table in a list item keeps the item's indent. The widget's `source` is the page's text of those lines, so `sourceAt` still finds it.
- **Picture width:** `PictureWidget` takes the `lead` (the marks in front of the picture) and writes the width after it.
- **Callouts, math, Mermaid and embeds** do not write back: a callout's body is page text, and the other three are read-only widgets that show the source under the cursor.

**Large pages:** `RICH_LIMIT` (`rich/context.ts`) is unchanged: a page over it keeps the plain preview and none of this runs.

**Not done**

- Toggles (`<details>`) are not drawn in Live; Reading folds them.
- Fenced code other than Mermaid inside a list item or quote keeps the plain look (top-level fences get the grey block).
- A picture or embed must be the whole paragraph; inside a task item (`- [ ] ![[Page]]`) or on a line with other text it stays inline or source. A picture alone in a list item is now drawn as a block picture, not inline.
- A table, math block, Mermaid fence, picture or embed that is in a callout does not hide the callout's marks around it; the callout's box is drawn by the widget's wrapper.
- The list indent of a callout is a margin in `ch` units, an approximation in a proportional font. This and the look of every nested box need the running app to check.

**Tests:** `src/features/editor/rich/nested.test.ts` (each kind in a list item and in a quote, nested callouts, a table in a callout, cursor shows source, a lazy line is left as source, incremental redraw equals a full redraw), two cases in `editor.test.ts` (a table edit in a quote writes `> ` on every row, a table in a list item keeps its indent, a picture's width keeps the list marker), and extra pieces in the random-edit test of `blocks.test.ts`.

### C. One embed system (planned)

One syntax and one set of widgets for live embeds in Markdown: PDF pages, Excalidraw drawings, galleries, code ranges, Living Memory note cards and Architecture Suite diagrams. It builds on `![[...]]` embeds (`phase-3d-embeds-drawing.md`). The syntax is decided in this stage.

### D. Columns (planned)

Side-by-side columns in a Markdown page, drawn in Live and Reading and written one column after another in Word export. The syntax is decided with the user in this stage.

### E. Table formulas and saved views (planned)

Formulas in Markdown tables and saved sort and filter views of a table, in Live and Reading. The syntax is decided with the user in this stage.

### F. Delete `.hmdoc` and the Word editor (planned)

Remove the `.hmdoc` format and its editor (Tiptap, `src/features/hmdoc/`, `src/features/rich/`), `toMarkdown.ts` and the Word editor. Keep the Word preview, Export to Word and the OneNote `.docx` import. Saved tabs of a removed kind are dropped by a workspace version bump, as in CON-18.
