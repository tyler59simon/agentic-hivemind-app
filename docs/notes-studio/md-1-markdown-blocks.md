# MD-1: Markdown as the only page format

Read [phase-3c-hmdoc.md](phase-3c-hmdoc.md) and [phase-3d-embeds-drawing.md](phase-3d-embeds-drawing.md) first. MD-1 moves what `.hmdoc` pages can do into Markdown pages, then deletes `.hmdoc`. It has six stages, A to F, all built. `.hmdoc` was removed on 2026-12-02 (stage F).

## Decision

The user decided this on 2026-12-02.

- Markdown is Hivemind's only page format. `.hmdoc` is erased. There is no converter: `toMarkdown.ts` (the "Export to Markdown" report) was deleted with the rest in stage F.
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

These are the entries of `CLASSIFIED` in `src/features/hmdoc/toMarkdown.ts` (deleted in stage F; see git history before `MD-1 Stage F`) that have no Markdown form and were not carried over. Pages keep their text; the formatting goes.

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

### C. One embed system (built)

One syntax and one set of drawings for live embeds in Markdown pages: PDF pages, Excalidraw drawings, galleries, Living Memory note cards, code ranges and Architecture Suite diagrams. The user decided the syntax on 2026-12-02. Outside Hivemind each form shows as a plain link, callout or labelled code block, which is intended.

**Syntax**

| Embed | Markdown | Keys |
| --- | --- | --- |
| PDF page | `![[x.pdf#page=3]]`, or with a region `![[x.pdf#page=3&rect=x,y,w,h]]` | `page` (whole number from 1, default 1), `rect` (four numbers: left, bottom, width, height in PDF user space of that page; only that crop is drawn). Another key after `#` is ignored. |
| Drawing | `![[x.excalidraw]]` | none |
| Gallery | `> [!gallery] Title`, then one picture embed per line (`> ![[a.png]]` or `> ![](a.png)`) | The title is optional. No other keys. |
| Note card | a ` ```note ` fence | `ref` (a note title or `domain:id`, required), `title` (shown until the note is read) |
| Code range | a ` ```code ` fence | `file` (required), `lines` (`10-40`, or `12`; required; at most 200 lines), `sha256` (the hash of those lines joined with LF, the same hash `.hmdoc` stores; written by the dialog and by Update), `title` |
| Diagram | a ` ```diagram ` fence | `system` (the system slug, required), `view` (the diagram's path in the system's Architecture Suite manifest, required), `title` |

Fence lines are `key: value`; keys are not case sensitive; the first of a repeated key wins. A key that is not listed is kept when the dialog writes the fence again and is otherwise ignored, and so is any other line. A `note`, `code` or `diagram` fence is an embed only when its body has the line of the kind's required key (`ref`, `file`, `system`) with a value. Without it the fence is an ordinary code block in Live, Reading and every export, because people write plain ```code fences. When the required key is there but another key is missing or unreadable (a `code` fence without `lines`, a bad `lines`, a diagram without `view`), the block shows a short message in its place; it never throws. A bad `page` or `rect` shows its message in the PDF block.

Files are named as other embeds name them: a file name found anywhere in the notebook, or a path from the notebook's root (`findFile`, `src/features/notes/pictures.ts`). A new embed written by a dialog uses the file name when no other file has it, else the path. `.hmdoc` stored a code range's copy of its lines; a `code` fence does not, so a file that is missing or has fewer lines shows only the message.

**Where the code is**

- `src/features/embeds/`: the format-independent part, moved out of `src/features/hmdoc/blocks/` so `.hmdoc` keeps using it until stage F.
  - `views.ts`: each embed drawn as `(box, attrs, env) => cleanup` (`drawNoteCard`, `drawDiagram`, `drawCodeRange`, `drawPdfPage`, `drawGallery`, `drawDrawing`), plus `cardLines`, `openLightbox` and `lightboxKey`. `env` carries the notebook's files, whether the page is editable, and the page's own controls (`edit` for a drawing, `update` for a code range, `pictureUrl` for a gallery, `eager` for an export copy). It is the code of `.hmdoc`'s `embedViews.ts`, which is now a thin wrapper that gives each draw the Tiptap node's attributes.
  - `syntax.ts`: the pure parsing and writing of the syntax above (`parsePdfFragment`, `pdfTarget`, `parseFence`, `parseKeys`, `setKeys`, `fenceFor`, `galleryLines`, `wikiName`).
  - `markdown.ts`: `drawMarkdownEmbed(box, spec, resolver, env)`, which looks the names up in the notebook and calls the draws in `views.ts`; used by Live, Reading and the exports. `EmbedBox.tsx` hosts it in React.
  - Moved unchanged apart from imports: `codeRange.ts`, `hash.ts`, `pdf.ts`, `drawing.ts`, `excalidrawLoader.ts`, `DrawingDialog.tsx`, `EmbedDialogs.tsx` and their tests. `limits.ts` holds the constants `hmdoc/rules.ts` shares (`MAX_RANGE_LINES`, `MAX_GALLERY`, `PICTURE_PATH`, `SLUG`). The canvas imports `cardLines` and `NoteCardDialog` from here.
  - `pdf.ts` `drawPage` takes an optional region and draws only that crop at the width (`PageViewport.convertToViewportPoint` turns the region into pixels, `render` gets a translating `transform`).
  - `codeRange.ts` `rangeState`: a range with no `sha256` has nothing to compare and shows the file as it is.
- `src/features/editor/rich/parse.ts`: `parseEmbed` returns `{ kind: "pdf", file, page, rect?, problem? }` and `{ kind: "drawing", file }`. Before, `![[x.pdf#page=3]]` was a page embed and said "No page is named x.pdf".

**Live**

- `blocks.ts` draws each embed as a block widget (`MdEmbedWidget`, `embedWidget.ts`) at top level and inside lists, quotes and callouts, through Stage B's `nestedBlock` and `NestedWidget`. A lone `![[x.pdf...]]` or `![[x.excalidraw]]` paragraph, a `note`, `code` or `diagram` fence, and a `[!gallery]` callout are drawn. A gallery callout whose body holds anything but picture embeds, and one with the cursor in it, stays an ordinary callout (Reading applies the same rule: only a picture-only body gets the grid). With the cursor in a block's lines the source shows, as for other blocks.
- The widget has two buttons, shown on hover or focus: Edit (opens the dialog of that embed: `EmbedDialogs.tsx`, mounted by `embedDialogs.tsx`) and Source (puts the cursor in the block). A drawing has no Edit button of its own in the bar: its image and its "Edit drawing" button open `DrawingDialog`.
- A dialog's pick is written back over the block's lines with the container marks of the first and the second line (`marks`, as Stage B tables do): a fence in `> ` keeps `> ` on every line, a fence in a list item keeps the indent. A fence keeps its unknown keys and their order (`setKeys`). A PDF embed keeps its `rect` when the file is the same. A gallery is rewritten as `> [!gallery] Title` and one `> ![[name]]` per picture.
- Update on a code range whose lines changed writes the new `sha256` line.
- A drawing shows the PNG preview that stands for the scene, found as the picture beside the scene that has its name (`previewOf`, `isOwnPreview`), or the one made this session. Saving in the drawing editor writes a new preview and scene as `.hmdoc` does (`commitDrawing`), then redraws the block; the page text does not change, since the embed names only the scene.
- Slash menu (`slash.ts`): PDF page, Drawing, Gallery, Note card, Code range and Diagram open their dialog and insert the syntax. A new drawing writes the `.excalidraw` scene and its PNG preview in the attachments folder (the page's attach path chooses it) and inserts `![[Drawing <time>.excalidraw]]`. A page that is not in a folder notebook has no files to embed: the dialogs say so.

**Reading and exports**

- `PageView.tsx`: `remarkEmbeds` (`reading.ts`) turns a lone PDF or drawing embed into a `div[data-md-embed]`; `pre` turns a `note`, `code` or `diagram` fence into `EmbedBox`; `remarkCallouts` marks a `[!gallery]` callout with `callout-gallery`, drawn as a three-column grid whose pictures open the lightbox. `Pictures` has a new `notebook` field (the notebook's id) so Reading can read the files an embed names; `FileTab.tsx` and `richPage.tsx` set it.
- Print, PDF and HTML: an embed that is still drawing carries `data-embed-state="drawing"`, and `stillDrawing` in `printPage.tsx` reports "an embed" until none is left. An export copy (`eager`) draws a PDF page at once, without waiting to scroll into view, and replaces its canvas with a PNG picture so a copy of the DOM keeps it. The HTML export keeps a PDF page as that picture, a drawing as its preview inlined as a data URL, a diagram as a data URL, and a note card and a code range as text.
- Word export (`exportDocx.ts`): one placeholder line per embed (`[PDF page: x.pdf, page 3]`, `[Drawing: x.excalidraw]`, `[Memory note: ...]`, `[Code range: file, lines a-b]`, `[Architecture diagram: system, view]`) and the report line "Embeds (n: ...) are written as a placeholder line". A gallery is a callout of pictures, so Word gets the pictures.

**Fixes after review (bd42ac2)**

- The editor's context (`latestRich` in `CodeEditor.tsx`) now forwards `notebook`, `folder`, `attachPath`, `attachDroppedPath` and `attachNear`; before, Live embeds saw no files and reported "No file is named x.pdf".
- A code range drawn for export or print is a static, highlighted `pre` (`hm-range-static`) instead of a CodeMirror view, which draws only the lines on screen. An embed's drawing marker clears only after the file read and the colouring have both finished. A PDF page in an unlaid-out box draws at 700 px.
- Editing a drawing from Markdown never trashes the old preview (a page may show it as a picture) and saves the new preview in the scene's folder (`attachNear`). Drawings made in a session are remembered per notebook and path.
- Reading draws the gallery grid only for a picture-only callout, as Live does. Reading gallery pictures are labelled buttons. A click on a drawing's picture in Live opens the drawing editor. The PDF and gallery dialogs of a Markdown page leave out the PDF title and the gallery columns, which Markdown does not save. A fence's container marks come from a line with text, so a blank first line in a list item does not drop later lines out of the item. The HTML export keeps a button that holds only a picture.

**Attachments:** nothing in Rust changed. The scene file is read and saved as text through the existing file commands, its preview is a PNG, and PDFs and pictures are already served (`assets.rs` `content_type`). No audio or video.

**Not done**

- A gallery has no column setting (Reading and Live draw three columns); `.hmdoc` had two to four. The dialog's column choice is dropped.
- A gallery edited through its dialog is rewritten from the pictures it chose; text lines in the callout that are not pictures are not kept (such a callout is not drawn as a gallery at all, so they are never lost without the user opening the dialog).
- A `code` fence stores no copy of the lines, so a missing file shows no code.
- `rect` is written and read by hand; there is no way to pick a region in a dialog or on the drawn page.
- A note card, PDF page or drawing inside a task item (`- [ ] ![[x.pdf]]`) or on a line with other text is not a block, as for other embeds.
- Reading shows a drawing's saved preview only; it has no edit control.
- The look of the new boxes (the hover bar, the gallery grid in Reading, a PDF crop), the drawing editor opened from Live and the dialogs mounted on the page need the running app to check.

**Tests:** `src/features/embeds/syntax.test.ts` (each syntax, the PDF region, bad input, fence writing), `pdf.test.ts` (a region of a page), `src/features/editor/rich/embeds.test.ts` (each embed drawn at top level, in a list item and in a quote, the source under the cursor, errors, write-back with container marks, Update, the drawing redraw, the slash entries), `src/features/notes/PageView.embeds.test.tsx` (each embed in Reading and the export marker), `exportHtml.embeds.test.tsx`, a case each in `printPage.test.ts` and `exportDocx.test.ts`. The `.hmdoc` and canvas tests pass with the moved files.

### D. Columns (built)

Side-by-side columns in a Markdown page, drawn in Live and Reading, kept by the exports and written one column after another in Word. The user decided the syntax on 2026-12-02: the Obsidian community multi-column callout. Outside Hivemind it shows as nested callouts, which is intended.

**Syntax**

```
> [!multi-column] Optional caption
>
> > [!note] Left
> > Text in the left column.
>
> > [!tip] Right
> > Text in the right column.
```

**Rules as built**

- **Columns:** the direct child callouts of the `[!multi-column]` callout, in order. Blank `>` lines between them are layout. Two to four child callouts make a grid of that many columns.
- **More than four:** the grid is four wide and the rest wrap onto a new row of the same grid (five child callouts: four columns and the fifth alone in the first cell of the second row).
- **Not a layout:** anything else directly inside the outer callout (text, a list, a table, a plain quote), or fewer than two child callouts, makes it an ordinary callout (a note-coloured box titled "Multi-column") in Live, Reading and Word. Child callouts that touch with no blank line between them are one column, as Markdown reads them.
- **A column** draws as the callout it is: type colour, icon, title, `-` and `+` folds, and a body that holds anything a callout body holds, including Stage B nested blocks and Stage C embeds.
- **The outer callout** has no title bar or colour. A title after `[!multi-column]` is a small caption above the grid. A fold mark on the outer callout is ignored.
- **Narrow panes:** the layout is a CSS container; below a container width of 560 px the columns stack into one. A container query is used, not a measured width, so the same rule works in Live, Reading, the exports and print.

**Where the code is**

- `src/features/editor/rich/parse.ts`: `parseColumns(lines)` (the layout of a callout's lines with the outer quote mark removed, or null), `columnCount(n)`, `COLUMNS_PER_ROW`, `COLUMNS_MIN`.
- Live: `columns` in `src/features/editor/rich/blocks.ts`, called from `quote` beside `gallery`, draws one block widget over the whole outer callout while the selection is outside it: `NestedWidget(ColumnsWidget)`, so a layout in a list item or quote works as other nested blocks do. `ColumnsWidget` (`src/features/editor/rich/columnsWidget.ts`) draws a grid; each column is a small read-only `EditorView` over the column's own callout text, built from the extensions of the Live preview (`richColumns` facet in `context.ts`, set by `richPreview` in `index.ts`). A column is therefore drawn by the same code as any callout in Live, and its fold button, tables, pictures and embeds work as elsewhere. With the cursor on any line of the outer callout the widget is not drawn and the source shows as ordinary nested callouts (Stage B).
- Reading and exports: `walkCallouts` in `src/features/editor/rich/reading.ts` turns a layout into `div.callout-columns` holding an optional `div.callout-columns-caption` and `div.callout-columns-grid[data-columns]` of the child callouts. The grid is in `src/App.css` (`.callout-columns-grid`, `.cm-columns-grid`, with `@container (max-width: 559px)` to stack). PDF and Print copy Reading and keep columns side by side when the page is 560 px or wider, else stack them. `matchingRules` in `src/features/notes/exportHtml.ts` now keeps `@container` rules so the HTML file stacks too. `stillDrawing` needed no change: an embed drawing inside a column is found like any other.
- Word: `quote` in `src/features/notes/exportDocx.ts` writes the caption (bold, when there is one) and then each child callout as the titled, shaded quote callouts are written as. The report gains "Columns (n) are written stacked, one after another as titled quotes".
- Slash menu: "Columns" (`insertColumns` in `commands.ts`) inserts a two-column template with the cursor in the first column's body.

**Not done**

- A column is not edited in its drawn form. Clicking a column (anywhere but its fold button, a link or a control) puts the cursor in that column's first line, which shows the layout's source. A table, a drawing or an embed inside a column is read-only there, and an embed's Edit and Source bar is hidden.
- A column's fold state is not kept when the layout is drawn again (the cursor left and entered it, or the page text changed).
- There is no setting for column widths or for the stacking width; a column cannot be dragged.
- The slash entry has no column-count choice; add or remove a child callout by hand.
- Live draws the caption and the columns only while the cursor is outside the layout; a heading or text cannot sit between columns.
- The look of the grid, the height of a column that holds a picture or diagram that loads late (the widget watches its size and asks the editor to measure again), the click into source, and the stacking at 560 px need the running app to check.

**Tests:** `src/features/editor/rich/columns.test.ts` (parsing of 2 to 5 columns, blank lines, caption and fallbacks; Live draws the widget when inactive and the source when the cursor is in the layout; the grid with titles and colours; a table and a PDF embed in a column; a click and the fold button; the slash entry), `src/features/notes/PageView.columns.test.tsx` (Reading grid and column count, caption, folds, fallbacks, the export copy and the HTML file), and two cases in `src/features/notes/exportDocx.test.ts`.

### E. Table formulas and saved views (built)

Formulas in Markdown tables and saved sort and filter views of a table, in Live and Reading. The user decided the syntax on 2026-12-02. Outside Hivemind the formula text and the `^id` line show as written, which is intended.

**Syntax**

- **Formula:** the cell text is the formula, for example `=SUM(B2:B3)`. Numbers, `+ - * /`, parentheses, unary minus, A1 references and ranges, and `SUM`, `AVG`, `MIN`, `MAX` and `COUNT` (the engine of `.hmdoc`, unchanged).
- **A1 rule:** the header row is row 1. `A1` is the first header cell, `B2` is the second column of the first body row, and `SUM(B2:B4)` adds the first three body rows of column B. The alignment row (`| --- |`) is not part of the grid. Columns are lettered from the left (`A`, `B`, ... `Z`, `AA`).
- **Not a formula:** a cell that starts with `=` but does not parse (`=hello`, `= 5 5`) is shown as text. A cell that starts with `\=` shows a literal `=` and is never a formula.
- **Errors:** the engine's text (`#REF!`, `#CYCLE!`, `#VALUE!`, `#DIV/0!`) is shown in the cell, in the error colour, with the formula as the tooltip.
- **Saved views:** the table has an Obsidian block id as the next paragraph after it, and the views are in the front matter under `table-views.<id>`:

```
---
table-views:
  costs:
    - name: By amount
      sort: [{ column: Amount, dir: desc }]
      filter: [{ column: Status, op: equals, value: open }]
---

| Item | Amount | Status |
| ---- | -----: | ------ |
| a    |     10 | open   |

^costs
```

- **The id line:** it must come after one blank line. A `^costs` line that touches the table is read by Markdown as one more row of the table (as in Obsidian), so it is not an id. The id is only read on a top-level table.
- **Operators:** the set of `matches`: `contains`, `equals`, `greater`, `less`, `empty`, `filled`. The example the user gave used `is`; the operator is `equals`. A filter with another operator is ignored, so is a sort with a direction that is not `asc` or `desc`, and a sort or filter that names a column the table has no header for. A view with no name is dropped. Nothing throws.
- **Columns** are named by their header text (compared without case). `sort` and `filter` may each list several entries (filters all apply; sorts apply in order); `sort` or `filter` written as a single map is read as a list of one.

**Rules as built**

- **Formulas compute over the stored rows**, in the order the page has them, never over a view's order. A formula in a view's copy shows the value it has in the stored table.
- **Live:** a table drawn as a grid shows each formula cell's result, with the formula as the tooltip. The cell being edited (focus) shows the text, formula included; leaving it shows the result again. Every other formula cell is worked out again as a cell changes. A view draws a read-only copy of the grid (sorted and filtered, results shown) in place of the editable one. Source shows the formula text as written.
- **Reading:** `remarkTables` (`src/features/editor/rich/reading.ts`) reads the table's cells from the page text by position, replaces each formula cell's content with its result and sets `title` to the formula. `prepare` keeps a `^id` paragraph that follows a table as a private-use marker so the plugin can read the id, then the plugin removes the paragraph (the id is never shown). `ReadTable` in `PageView.tsx` draws the picker and the reordered rows.
- **The picker:** a small select above the table, "All rows" and each view's name, only when the table has an id with at least one valid view. The choice is state of the table component in Reading and of the editor view in Live (`chosenViews` in `widgets.ts`). It is not saved and starts at "All rows".
- **Creating and deleting a view (Live only):** a "View..." button above a top-level table (visible on hover or focus) opens a form: name, sort column and direction, filter column, operator and value. Save writes the view (a view of the same name is replaced) and shows it. With a view chosen the form is filled with its values and has Delete view. Both write the page's front matter through `src/features/notes/frontmatter.ts` (`setStructured`, `removeProp`), which changes only the lines of `table-views`. A table with no `^id` gets one in the same edit: a slug of its first header cell (`newId`), made unique among the ids and the `table-views` keys of the page, as its own paragraph after one blank line. A page whose front matter is not valid YAML is not changed and the error goes to the page's failure message.
- **Redraw:** a change to the front matter redraws every table in Live (`update` in `blocks.ts`); a change to the paragraph after a table redraws that table.
- **Exports:** PDF, Print and HTML copy a fresh Reading render with `eager`, which has no picker and shows every row, so they show all stored rows with formula results, whatever view the reader had chosen. Word (`exportDocx.ts`) writes each formula's result as the cell text, every stored row, and leaves out the `^id` paragraph after a table.

**Where the code is**

- `src/features/tables/formulas.ts` (moved from `src/features/hmdoc/formulas.ts` with its test; `.hmdoc` imports it from there until stage F), `sheet.ts` (`cellsOfModel`, `cellsOfMdast`, `showCells`), `views.ts` (`parseViews`, `readViews`, `writeViews`, `idAfter`, `newId`, `idsOf`, `matches`, `viewRows`).
- `src/features/notes/frontmatter.ts`: `readStructured`, `setStructured` (nested YAML under a key, the maps under `sort` and `filter` in flow style), and `pairLines` shared with `removeProp`.
- `src/features/editor/rich/widgets.ts`: `TableWidget` with `TableMeta`, `viewTable`, `viewBar`, `viewForm`, `saveViews`. `blocks.ts`: `tableMeta`, `frontEnd`.
- `src/App.css`: `.cm-rich-table-bar`, `.cm-rich-table-form`, `.cm-rich-table-view`, `.formula-error`, `.md-table-views`.

**Not done**

- A table inside a list item or quote has no views and no View button in Live; its formulas work. Reading shows views for any table that has an id.
- The `^id` line must be separated from the table by a blank line; a touching line is a table row.
- There is no rename: saving under a new name adds a view, and the old one is deleted by choosing it and pressing Delete view. There is no reorder.
- The Live form edits one sort and one filter per view. A view with several of each, written by hand, is drawn correctly, but opening the form on it shows the first of each and saving replaces the view with that one sort and filter.
- Writing a view rewrites the whole `table-views` value: comments written inside it are lost, and an entry of a view that was malformed (and so left out) is dropped for that table. Other front matter keys are not touched.
- A view's sort compares the shown text, so a column of formulas sorts by result.
- Formulas in the header row work like any other cell. There are no names for columns in formulas, no `IF` or other functions, and no cross-table references.
- Merged cells, column widths and header columns of `.hmdoc` have no Markdown form (see "What is lost").
- The look of the picker, the View form, the read-only copy and the error colour, the focus swap between formula and result while typing, and a front matter edit while a table is drawn need the running app to check.

**Tests:** `src/features/tables/formulas.test.ts` (the moved engine tests), `src/features/tables/sheet.test.ts` (the grid adapter: header row, alignment row skipped, escaped pipes, cell positions; formulas, the A1 rule, errors, bad formulas, `\=`; view parsing with valid, missing, unknown-column and bad-operator cases; writing front matter; the id line; slugs; sort and filter), `src/features/editor/rich/tables.test.ts` (Live results and formulas while edited, errors, `\=`, the picker, a view's read-only copy with the stored text unchanged, formulas over stored rows, saving a view with and without a `^id`, deleting, invalid YAML), `src/features/notes/PageView.tables.test.tsx` (Reading results and titles, errors, `\=`, the picker and the copy, the export copy and the HTML file), and two cases in `src/features/notes/exportDocx.test.ts`.

### F. Delete `.hmdoc` and the Word editor (built)

Built on 2026-12-02. Markdown is the only page format. There is no converter and no migration of `.hmdoc` files.

**Removed**

- `src/features/hmdoc/` (the editor, the envelope and its rules, `convert.ts`, `toMarkdown.ts`, the fixtures and their tests).
- The Tiptap parts of `src/features/rich/` (schema, editing, views, toolbar, slash menu, popovers, block handle, Markdown import and export of documents). Kept there: `markdown.ts` and `micromark/obsidian.ts`, which Export to Word reads Markdown with (`src/features/notes/exportDocx.ts`).
- The `@tiptap/*` dependencies in `package.json`.
- The Word editor: `DocxEditor.tsx`, `schema.ts`, the Edit mode of `DocxTab.tsx`, the edit and save half of `src/features/docx/store.ts` (a Word session now holds only the file's stamp, its read-only reason and a reload counter), `saveDocxSession` and its call in `saveFileTab`, the Word editor's part of window moves in `src/lib/transfer.ts`, and "New Word document" in the notebook and section menus. A tab saved in Edit mode opens the preview.
- Rust: `patch_docx`, `blank_docx`, the `docx_save` and `docx_create` commands (all of `src-tauri/src/docx/write.rs`) and the `.hmdoc` file association in `src-tauri/tauri.conf.json`. The reader (`docx_read`, `docx_raw`, `binary_restore`) stays.
- The `.hmdoc` paths of the index (`extract.rs`, `links.rs`, `writer.rs`, `query.rs`) and `PAGE_EXT` in `src-tauri/src/notebooks/mod.rs`. The index `VERSION` went from 4 to 5, so the next start drops the database and reads the notebooks again without `hmdoc` rows (the same mechanism as the earlier bumps).
- The `.hm-` and `.rich-` rules of `src/App.css` that only `.hmdoc` or Tiptap drew. The Markdown embeds keep `hm-embed`, `hm-pdf`, `hm-gallery-*`, `hm-code-range`, `hm-range-*`, `hm-embed-missing`, `hm-lightbox-*`, `hm-drawing-*`, `hm-pick-*`, `hm-view-row` and `rich-missing`, and the canvas keeps the `--pal-*` colour variables.
- "Convert to rich page" and "Export to Markdown" in the page and tree menus, "New rich page", the rich page icon on tabs, and the Rich page filter of notes search.

**Not carried over** (the list under "What is lost" above): text colours, highlight colours other than the default, callout icons, merged cells, column widths and cell backgrounds, cells of several blocks, header columns, list numbering below 0, free-positioned blocks, cover image and page width.

**A `.hmdoc` file left in a notebook** is an ordinary text file: it shows in the tree, opens in Source as JSON, is not indexed, and has no page actions. It is not a page, so links resolve to it only by its full name (`[[Plan.hmdoc]]`). Saved tabs need no workspace version bump, because they open as text files.

**Tests:** `src/features/notes/FileTab.print.test.tsx` (a `.hmdoc` file opens as plain text with no export), `src/features/notes/NotebookTree.test.tsx` (no Word document or rich page in the menu), `src/features/docx/docx.test.tsx` (a tab left in Edit mode shows the preview, stays clean, follows a rename, and is released on close), `src/lib/transfer.binary.test.ts` and `src/popout/PopoutApp.test.tsx` (a Word tab moves with no session), `src/features/links/resolve.test.ts`, and in Rust `an_index_made_before_hmdoc_pages_were_removed_is_made_again_without_their_rows` in `notes_index/mod.rs`, the tree and extract tests, and the reader tests in `docx/mod.rs`.

**Needs the running app:** opening an existing notebook that has `.hmdoc` files and a version 4 index (the index rebuilds once), a Word document in Preview and History, Export to Word opened in Word, and the look of the tree, tabs and Markdown embeds after the CSS cleanup.
