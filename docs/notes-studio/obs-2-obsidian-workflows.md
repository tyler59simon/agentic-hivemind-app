# OBS-2: Obsidian workflows

Read [md-1-markdown-blocks.md](md-1-markdown-blocks.md), [obs-1-obsidian-daily-use.md](obs-1-obsidian-daily-use.md), [phase-4a-index-search.md](phase-4a-index-search.md), [phase-7b-tasks-queries.md](phase-7b-tasks-queries.md) and [docos-1h-obsidian-parity.md](docos-1h-obsidian-parity.md) first. On 2026-12-02 the user set the priority to Obsidian parity, with Markdown as the only page format. OBS-1 closed the first-day gaps (previews, aliases, search, tags). OBS-2 closes the gaps of an Obsidian user who runs a vault on plugins: Dataview, Tasks, Periodic Notes, Calendar, core Templates, Properties and Bases.

Status: Stage A is built (see "Stage A: what was built"). Stages B to I are not started.

## Scope

1. Query blocks in Live and Reading, with inline `key:: value` fields and LIST and TASK views (Dataview without JavaScript).
2. Tasks plugin parity: scheduled and start dates, recurrence, custom statuses, `tasks` query blocks.
3. Periodic notes (daily, weekly, monthly) and a calendar view.
4. Templates without scripts: insert into the current page, date offsets, prompts, folder templates.
5. Vault-wide property types.
6. Bases depth: formulas, typed comparisons, summaries, list view, embedding a base in a page.

## Audit of what exists

Read on 2026-12-02 against `main` at `c6b455a`. Most of the plumbing exists; what is missing is mostly syntax and breadth.

### The index

- **Schema:** `src-tauri/src/notes_index/schema.rs`, `VERSION = 7`. Tables `pages`, `fts`, `links`, `tags`, `tasks`, `aliases`, `heads`, `props`, `units`, `vectors`, `meta`.
- **`tasks`:** `page, line, done, text, due, owner, priority`. Read by `props::tasks` (`notes_index/props.rs`): a `- [ ]` or `- [x]` line outside fenced code and the front matter, at most 500 a page. `due` comes from the tail `(due: 2026-12-01, owner: ana, priority: high)`, else `📅 date`, else `due:: date`; priority from the tail or the five Tasks priority emojis. `src/features/notes/tasks.ts` is the TypeScript twin (`parseTask`, `fieldsOf`, `displayText`, `setTaskDone` line edit), and `src/features/notes/fixtures/task_lines.json` is checked by Rust, TypeScript and Living Memory.
- **`props`:** `page, key, value`: the flat front matter keys (a list is one row per item), at most 50 a page, values as text. Everything else about a page's fields (kind, nested maps) is read from the file.
- **Queries:** `index_query` (`notes_index/structured.rs`, `run`): `from` (notebooks, folder, one tag), up to 10 conditions (`eq ne lt le gt ge contains exists missing`), up to 5 sort keys, a limit. Numbers compare as numbers, text by lower case. The webview side is `src/features/notes/queries.ts` (`QuerySpec`, `runQuery`, `sortRows`).
- **Index search operators:** `notes_index/syntax.rs` and `query.rs` (OBS-1 stage B).

### Query blocks

- **Exists:** a `query` fence holding JSON (`version: 1`, `from`, `where`, `sort`, `view` table or board, `columns`, `groupBy`, `limit`). Reading draws it: `PageView.tsx` sends the `language-query` fence to `QueryBlock` (`QueryView.tsx`), which runs `runQuery` through react-query under the key `[INDEX_KEY, "query", spec]` and draws a table or a board whose cells write back through `writes.ts`. The same JSON is a saved view in the Views page (`ViewsPage.tsx`, `QueryForm.tsx`).
- **Gap:** Live shows a `query` fence as source (`rich/blocks.ts` draws only `mermaid`, `note`, `code` and `diagram` fences). The format is a private JSON, not the Dataview DQL a vault from Obsidian holds. There are no inline fields, no LIST or TASK view, no `WHERE` expression language.
- **Obsidian (Dataview):** a `dataview` fence with a DQL query: `LIST`, `TABLE`, `TASK` or `CALENDAR`, then `FROM`, `WHERE`, `SORT`, `GROUP BY`, `FLATTEN`, `LIMIT`. Inline fields `key:: value`, `[key:: value]` and `(key:: value)`. Inline queries (`` `= expr` ``) and `dataviewjs` blocks.

### Tasks

- **Exists:** the Tasks list (`TasksView.tsx`, `taskList.ts`, `useTaskItems.ts`): filters by notebook, due, done and text; grouping; ticking writes one line (`setTaskDone` in `writes.ts`, against the hash the list showed). Index fields: done, due, owner, priority. Statuses: space, `x` and `X` only (`task_line`). Home shows due tasks.
- **Gap:** no scheduled date (`⏳`), start date (`🛫`), created date (`➕`), cancelled date (`❌`), recurrence (`🔁`), no done-date on tick, no custom status characters (`/`, `-`, `>`, `?` and so on), no `tasks` code block, no query language over tasks, no inline fields on a task line (`[due:: 2026-12-01]` is read for `due` only, through `due::`).
- **Obsidian (Tasks plugin):** the emoji format (`📅 due`, `⏳ scheduled`, `🛫 start`, `➕ created`, `✅ done`, `❌ cancelled`, `🔁 recurrence`, priorities `🔺 ⏫ 🔼 🔽 ⏬`), the Dataview format (`[due:: date]`), custom statuses by the character in the box, ticking a recurring task adds the next one, and `tasks` blocks with filters (`not done`, `due before 2026-12-31`, `path includes x`, `tags include #t`, `sort by due`, `group by folder`, `limit 20`, `hide ...`).

### Periodic notes and the calendar

- **Exists:** daily notes (NS-7A, `daily.ts`, `dailyActions.ts`, `dailyPages.ts`, `DailyViews.tsx`): a folder, a date format (`formatDate` with the Moment tokens it knows), a template, `openToday`, `openDay`, previous and next day buttons (`DayNav`), `.obsidian/daily-notes.json` read as a fallback, and a month calendar in the right rail (`DailyCalendar`, `monthGrid`) that marks days with a page and opens or makes a day.
- **Gap:** no weekly or monthly notes (no settings, no path function, no commands, no week number or month marks on the calendar). The calendar has no week column and shows no counts of tasks or notes a day.
- **Obsidian (Periodic Notes, Calendar):** daily, weekly (`gggg-[W]ww`), monthly, quarterly and yearly notes, each with a folder, format and template; the Calendar plugin adds week numbers, dots for pages and tasks, and opens the note of a day or week.

### Templates

- **Exists:** `expandTemplate` (`daily.ts`): `{{title}}`, `{{date}}`, `{{date:FORMAT}}`, `{{time}}`, `{{time:FORMAT}}`, `{{notebook}}`, `{{project}}`, `{{cursor}}`. `NewFromTemplate` (`DailyViews.tsx`) asks for a template and a title and makes a page; `templatesIn` lists the templates folder; the daily page uses one template. `.obsidian/templates.json` is read for the folder.
- **Gap:** no "insert template into the current page" (a template can only start a page), no date offsets, no prompts, no per-folder template, `{{cursor}}` only, no `{{yesterday}}`.
- **Obsidian (core Templates, and Templater without scripts):** `{{title}}`, `{{date}}` and `{{time}}` with a Moment format, insert at the cursor of the open page. Templater adds `<% tp.date.now("YYYY-MM-DD", 7) %>` offsets, `tp.system.prompt`, and folder templates. The script parts of Templater are left out (see "Left out").

### Properties

- **Exists:** `frontmatter.ts` reads the front matter with the `yaml` Document (`readProps`, `setProp`, `removeProp`, `kindOf`), `PropertiesPanel.tsx` draws text, number, date, checkbox, list and link fields, and picks a field's kind from the value it holds. Adding a property asks for a kind from `NEW_KINDS`. `PropertiesForm.tsx` is the form in the new-note dialog.
- **Gap:** a property has no type of its own. Two pages that hold `year: 2026` and `year: "2026"` get different kinds, and a key with no value on a page cannot be shown with its kind. No vault-wide list of property names with their types, no `.obsidian/types.json` read or written.
- **Obsidian (Properties):** each property name has one type for the vault (text, list, number, checkbox, date, date and time), kept in `.obsidian/types.json` (`{"types": {"year": "number"}}`), and shown in the All properties view.

### Bases

- **Exists:** DOCOS-1H stage E: `bases.ts` reads the YAML, compiles the subset (`file.hasTag`, `file.inFolder`, property comparisons with `== != > < >= <=` against string, number, boolean and `date("...")` literals, `and`, `or`, `not`), runs through `index_query` plus client filtering, and draws a table or cards (`BaseView.tsx`). Edits go through the `yaml` Document so comments and unknown keys survive. Formulas are kept and named as not computed. A `.base` is its own file tab, not an embed.
- **Gap:** formulas (columns and filters), typed comparisons (the index rules, so `"001"` equals `1`), summaries (the `summaries` key of a view), the `list` view type, `file.ctime`, `file.size`, `file.tags` and `file.hasLink`, method calls (`.contains()`, `.toLowerCase()`), `this`, and embedding (`![[x.base]]` in a page).
- **Obsidian:** the `.base` YAML with `filters`, `formulas`, `properties`, `summaries` and `views` (`table`, `cards`, `list`, `map`), a function library (`if`, `date`, `now`, `today`, `link`, string, number, date and list methods), and `![[x.base]]` or `![[x.base#View]]` to embed a view.

## Syntax decisions

The rule is the one MD-1 and OBS-1 set: prefer the Obsidian or community plugin syntax, so a vault moves both ways, and keep what Hivemind adds out of the page text.

1. **Inline fields are Dataview's.** A field is `key:: value` at the start of a line (the line may start with a list marker or a quote mark), or `[key:: value]` or `(key:: value)` anywhere in a line. The value of the bare form runs to the end of the line; the bracketed form ends at its closing bracket. Code spans, fenced code, the front matter and wikilink text do not hold fields. The key is the text before `::` with surrounding spaces removed, at most 64 characters, with no `[`, `]`, `(`, `)`, backtick or `::` in it. A query reads a key by its Dataview name: lower case, runs of spaces and `_` turned into `-` (so `Due Date::` is read as `due-date`, and `file.name` style dotted names are not keys). A field on a list item or task line belongs to that item. A field on any other line belongs to the page. The same key given twice on a page makes a list. Front matter keys win over an inline key of the same name.
2. **Query fence is `dataview`, with Dataview's DQL.** The existing JSON `query` fence stays (it is Hivemind's saved-view format). The first line is the view: `LIST [expression]` or `TASK`, then clauses in any order of `FROM`, `WHERE`, `SORT`, `LIMIT` (Stage A), and `TABLE`, `GROUP BY`, `FLATTEN`, `WITHOUT ID` (Stage B). Keywords are case-insensitive. Evaluation follows Dataview: a `WHERE` on a missing field is false, `null` compares unequal to anything but `null`, text compares case-sensitively, numbers by value, dates as dates.
3. **`FROM` sources:** `"folder"` (a path prefix, `"folder/sub"`; a name that is a page path, with `.md`, is that page), `#tag` (nested tags included, as Dataview does), `[[page]]` (Stage B), `-` to exclude, `and`, `or`, parentheses. With no `FROM` every page of every folder notebook is the source.
4. **Expressions (Stage A):** numbers, strings in double quotes, `true`, `false`, `null`, fields by name, `file.name`, `file.path`, `file.folder`, `file.ext`, `file.link`, `file.mtime`, `file.tags`, `file.day` (when the page name is a date in `YYYY-MM-DD`), `date(today)`, `date(now)`, `date("YYYY-MM-DD")`, `dur("1 day")` is Stage B, comparison `= != < > <= >=`, `and`, `or`, `!`, parentheses, `+ - * /`, and the functions `contains`, `icontains`, `startswith`, `endswith`, `length`, `lower`, `upper`, `default`, `choice`, `regextest`, `link`. A task row adds `text`, `completed`, `checked`, `status`, `line`, `path`, `link` and the task's own inline fields. An unknown function makes the whole block show "Unknown function X" and nothing else.
5. **Tasks plugin markers are the Tasks plugin's** (Stage C): `📅` due, `⏳` scheduled, `🛫` start, `➕` created, `✅` done, `❌` cancelled, `🔁 every week` recurrence, priority emojis as today. The Dataview form `[due:: date]` is read too, as it is now for `due`. Hivemind's own tail `(due: ..., owner: ..., priority: ...)` stays read-only for notes already written with it; new writes use the Tasks markers.
6. **`tasks` block language is the Tasks plugin's subset** (Stage D): `done`, `not done`, `due before|after|on DATE`, `no due date`, `has due date`, same for scheduled and start, `path includes X`, `path does not include X`, `description includes X`, `tags include #t`, `priority is high`, `sort by due|priority|path|description`, `group by path|folder|filename|due`, `limit N`, `hide ...` (parsed, applied for `hide edit button` and ignored for the rest), `short mode`. Filters on one line are joined by `AND`; `OR`, `AND` and `NOT` lines in parentheses are the Tasks plugin's boolean form and are Stage D too. Relative dates (`today`, `tomorrow`, `next week`, `in 3 days`) are read.
7. **Recurrence** (Stage C): ticking a task with `🔁 every N days|weeks|months|years`, `every weekday`, `every month on the 15th`, `when done` suffix, adds the next occurrence on the line above the ticked one, as the Tasks plugin does, with its dates moved by the interval, and writes `✅ today` on the ticked line.
8. **Periodic notes** (Stage E): the Periodic Notes plugin's settings (`.obsidian/plugins/periodic-notes/data.json`: `daily`, `weekly`, `monthly` each with `format`, `folder`, `template`, and `enabled`) are read as the fallback, in the order Hivemind sets, then the vault's, as for daily notes. The weekly format token set adds `gggg` and `ww` (ISO week with Monday as the first day, which the Calendar plugin uses by default); the first day of the week is a setting.
9. **Templates** (Stage F): the core Templates variables (`{{title}}`, `{{date}}`, `{{time}}`, with `{{date:FORMAT}}`) stay. Offsets use the Templater call `<% tp.date.now("YYYY-MM-DD", 7) %>`, `<% tp.date.tomorrow() %>`, `<% tp.date.yesterday() %>`, `<% tp.date.weekday("YYYY-MM-DD", 0) %>`, and prompts use `<% tp.system.prompt("Question") %>`, `<% tp.file.title %>` and `<% tp.file.cursor() %>`. These are read as a fixed list of calls, never run as JavaScript; any other `<% ... %>` is left as written. Folder templates map a folder to a template in the notebook's settings, as Templater's "folder templates" does.
10. **Property types** (Stage G) are `.obsidian/types.json` (`{"types": {"name": "number"}}`) in an Obsidian vault, and the notebook sidecar for a folder that is not a vault. Names are matched as written. The kinds are `text`, `multitext` (list), `number`, `checkbox`, `date`, `datetime`.
11. **Bases** (Stages H and I) keep the `.base` YAML. Formulas use the Bases expression language over the values the index holds, with typed comparisons (a number is a number, `"001"` is text, a date is a date). `summaries` use the built-in names (`Average`, `Sum`, `Min`, `Max`, `Count`, `Earliest`, `Latest`, `Checked`, `Unchecked`). The view type `list` is drawn. An embed is `![[name.base]]` or `![[name.base#View name]]`.

## Left out, and why

- **`dataviewjs` and inline JavaScript queries** run code from a page. Hivemind does not run it. The fence is kept and drawn as source, with a one-line note that it is not run.
- **Templater scripts** (`<%* ... %>`, `tp.user`, `tp.system.suggester`, anything not in the fixed list above) for the same reason.
- **Tasks plugin custom JavaScript statuses and `presets`** (settings in plugin data) are not read. Custom status characters are supported as symbols, with Obsidian's default four (`/` in progress, `-` cancelled, and so on) and a per-notebook list.
- **Dataview `CALENDAR` view and `dv.*`** are not drawn. The `CALENDAR` query shows "not supported". The Calendar of OBS-2 is the periodic-notes calendar, not the Dataview view.
- **Quarterly and yearly notes**: Periodic Notes has them. Not asked for; the settings shape allows adding them later.
- **Bases `map` view and Bases formulas that call plugins**: out of scope.
- **Writing formulas into pages**: inline query output is never written into the page text; a block draws a live result and keeps only its source.

## Stages

Each stage is one commit plus a review and its own "what was built" section below.

- **A. Inline fields and DQL LIST and TASK blocks.** Index: inline fields in a `fields` table (`VERSION` 8), a `index_dql` command that returns the pages and tasks of a source with their fields. Webview: the field parser, the DQL parser and evaluator for `LIST` and `TASK` with `FROM`, `WHERE`, `SORT` and `LIMIT`, the `dataview` fence drawn in Reading and Live, inline fields drawn in Reading and Live, task checkboxes in a TASK result that write the source line, live refresh when pages change. May split into A1 (index, parser, engine, Reading) and A2 (Live).
- **B. TABLE, GROUP BY, FLATTEN, WITHOUT ID, more functions, dates and durations.** Inline fields available to saved queries and Bases (`props` merge on the webview side). Inline `` `= expr` `` for `this` fields.
- **C. Tasks plugin fields.** Index columns for scheduled, start, created, done and cancelled dates, recurrence, status character; the Tasks view filters and chips for them; ticking writes `✅` and the next recurrence; custom statuses.
- **D. `tasks` query blocks.** The Tasks plugin filter language over the task index, drawn in Live and Reading with ticking.
- **E. Periodic notes and the calendar.** Weekly and monthly settings, paths, commands and palette entries; the calendar gets week numbers, a month and week click, and marks for pages and open tasks of a day.
- **F. Templates.** Insert into the current page (command and palette), offsets, prompts and the fixed `tp.` calls, folder templates.
- **G. Property types.** The vault-wide type map, the All properties list, typed editing in the Properties panel, the type applied when a value is written.
- **H. Bases formulas and summaries.** The formula evaluator, typed comparisons, summaries, the `list` view.
- **I. Embedding a base.** `![[x.base]]` in Live and Reading.

## Reuse, so nothing is rebuilt

- **Index and queries:** `index_query` filters pages by notebook, folder and tag; Stage A reuses its `Source` and page row, and adds the fields next to it instead of a second page scan.
- **Writes:** ticking a task is `setTaskDone` in `writes.ts` over `changePage` in `pageWrite.ts` (a hash check, an open page keeps unsaved edits). Stage A uses it as is.
- **Refresh:** `refreshLists` (`pageWrite.ts`) invalidates `[INDEX_KEY]`; the index updates when the watcher or a save reports a page. A block uses a react-query key under `INDEX_KEY`, as `QueryRun` does.
- **Drawing:** Reading draws a fence in `PageView.tsx` `pre`; Live draws a fence widget in `rich/blocks.ts` (`MdEmbedWidget`, `NestedWidget`). Tags are the model for inline marks: `tagSpans` is one rule used by Live, Reading and the index.
- **Bases:** `bases.ts` already compiles filters; Stages H and I extend it instead of a second evaluator. The DQL evaluator of Stage A is separate because DQL has its own grammar; a shared value type (`Value`: null, boolean, number, string, date, list) is the one thing Stage H takes from it.

## Stage A design

### Index

- **Table:** `fields (page INTEGER, line INTEGER, item INTEGER, key TEXT, value TEXT)` and an index on `page`. `line` is the 1-based line, `item` is 1 when the line is a list item or task, else 0. `key` is stored as written, trimmed. At most 200 fields a page, a value cut at 500 characters.
- **Reading:** `props::fields(lines, skip)` in `notes_index/props.rs`, next to `tasks`, with the same fence rule. `src/features/notes/inlineFields.ts` is the TypeScript twin for drawing and for task text, and `src/features/notes/fixtures/inline_fields.json` holds cases both are checked against.
- **Version:** 8, a new table, so existing indexes read again.
- **Command:** `index_dql` takes `{ from: { notebooks, folder, tag }, tasks: bool, limit }` and returns pages (notebook, path, title, hash, mtime, tags, props, fields) and, when `tasks` is true, their tasks (page, line, done, text, fields of that line). Page and task caps: 1,000 pages, 5,000 tasks, said in the block when reached.

### Webview

- **`src/features/notes/dql.ts`:** `parseDql(source)` returns a query or a plain error (with the offending text); `evalPages` and `evalTasks` run it over the rows. No other state.
- **`src/features/notes/DataviewBlock.tsx`:** `DataviewBlock({ source })`: parse, run through react-query under `[INDEX_KEY, "dql", source]`, draw LIST as a list of links (with the expression value after a colon) and TASK as checkboxes grouped by page. Ticking calls `tickTask`.
- **Reading:** `PageView.tsx` sends a `language-dataview` fence to `DataviewBlock`; inline fields are drawn by a remark plugin as a muted key and value.
- **Live:** `rich/dataviewWidget.ts` is a block widget over the fence (not when the cursor is in it, as other fences) that mounts `DataviewBlock` in a React root, with the app's `QueryClient`. Inline fields get a decoration in `livePreview.ts`.

### Tests

- Rust: `props::fields` cases (bare, bracket, paren, list item, task, code, front matter, key forms), the index stores and removes fields, `index_dql` filters by folder and tag and returns task fields, VERSION bump drops an old index.
- TypeScript: the fixture for `inlineFields.ts`; `dql.ts` parsing (clauses, errors) and evaluation (FROM, WHERE, SORT, LIMIT, null rules, task rows); `DataviewBlock` LIST and TASK in Reading; the Live widget; refresh when a matching page changes; ticking a task writes its source line.

### Needs the running app

Live widget focus and cursor entry, the look of fields and blocks in the dark theme, a real vault of Dataview pages, and refresh after an external edit.

## Stage A: what was built

Built whole, in Live and Reading, as one stage (no A1 and A2 split was needed).

### Index

- **Table and version:** `fields` in `notes_index/schema.rs`, `VERSION` 8 (a version 7 index is dropped and read again; test `an_index_made_before_inline_fields_is_made_again`).
- **Reading fields:** `props::fields` in `notes_index/props.rs` (`Field`, `MAX_FIELDS` 200, `FIELD_CHARS` 500), called from `links::scan_markdown`, carried through `Scanned` and `Extracted`, written and removed in `writer.rs` with the page's other rows. The same fence rule as `tasks`, front matter skipped.
- **Command:** `index_dql` (`notes_index/commands.rs`) over `structured::dql`, which reuses the source filter that `structured::run` now shares (`source_filter`). It returns pages (tags, front matter props, every inline field with its line and `item` flag) and, when asked, their task lines. Caps: 5,000 pages and 20,000 tasks, with `truncated` set when reached.
- **Dataview rule differences:** a field on a list item or task belongs to that item (`item`), as Dataview does. A heading line is not a bare field. A bold key (`**Key**:: v`) loses its marks. A field with no value is skipped. A value is one scalar: a comma does not make a list.

### Webview

- **`src/features/notes/inlineFields.ts`:** `lineFields`, `inlineFields`, `fieldName`; the twin of the Rust reader, both checked against `fixtures/inline_fields.json` (24 cases).
- **`src/features/notes/dql.ts`:** `parseDql` (LIST, TASK, FROM, WHERE, SORT, LIMIT; a plain error for TABLE, CALENDAR, GROUP BY, FLATTEN, WITHOUT ID, `FROM [[page]]` and unknown functions), `evaluate` (pure, over what `index_dql` returns), `runDql`. Functions: `contains icontains startswith endswith length lower upper default choice regextest regexmatch link date number string round floor ceil min max`. Beyond the design: a bare `YYYY-MM-DD` is a date literal, `row["Field name"]` reads a field by a name that is not a plain word, and `date(today)`, `date(now)`, `date(tomorrow)`, `date(yesterday)` work. `.year`, `.month`, `.day`, `.hour`, `.minute` read a date. A TASK query inherits the page's fields and gets `text`, `completed`, `checked`, `status`, `line`, `path`, `link`, `due` (the index's, from the Tasks marker or `due::`), `owner`, `priority` and the task's own inline fields. `LIMIT` on a TASK query limits tasks. A missing value sorts last whichever way the order runs, as the rest of Hivemind does.
- **`src/features/notes/DataviewBlock.tsx`:** `DataviewBlock` (list of page links with the `LIST expression` value, or tasks grouped under their page, with each task's inline fields as chips) and `InlineField`. Reads under `[INDEX_KEY, "dql", source]`, so the index's refresh and `refreshLists` redraw it. A task checkbox calls `tickTask`, the Tasks view's write.
- **Reading:** `PageView.tsx` sends a `language-dataview` fence to `DataviewBlock`; `rich/reading.ts` `fieldEdits` turns inline fields of paragraphs and tasks into marked code spans (`FIELD_MARK`, `FIELD_SEP`), drawn by `InlineField`. A field with math or a comment in its value is left as text.
- **Live:** `rich/dataviewWidget.ts` (`DataviewWidget`) is a block widget over the fence at top level and inside list items and quotes (`rich/blocks.ts`), made only when the page context offers `renderQuery` (`rich/context.ts`, supplied by `richPage.tsx`). The cursor in the fence shows its source; a Source button does the same. `livePreview.ts` `addFields` marks inline fields as pills outside the cursor, and a `[key:: value]` with no address is no longer drawn as a link.
- **Query client:** `src/lib/queryClient.ts` holds the app's one `QueryClient` (`main.tsx` uses it). A block drawn in a React root of its own (the Live widget, an embedded page from `renderEmbed`) wraps itself in the same provider, so it shares the cache. The embedded-page change also fixes a `query` block inside an embedded page, which had no provider.

### Tests

- Rust: `every_shared_inline_field_case_reads_the_same`, `fields_skip_the_frontmatter_lines_and_cap_at_the_most_a_page` (`props.rs`); `inline_fields_are_indexed_with_the_page_and_follow_its_edits` (storage, `index_dql` source filter and tasks, edit and removal), `an_index_made_before_inline_fields_is_made_again` (`mod.rs`).
- `inlineFields.test.ts`: the shared fixture, caps, spans, names.
- `dql.test.ts` (23): parsing and refusals, value typing, FROM (folder, page path, nested tags, and, or, not), push-down folder, LIST (WHERE, null rules, SORT, LIMIT, file fields, functions, lists, dates), TASK (inheritance, filters, sort and grouping, shown text and fields).
- `DataviewBlock.test.tsx` (15): LIST and TASK drawn, a link opens the page, a refusal asks the index nothing, refresh when a page starts to match and when a task is ticked elsewhere, a tick writes only its source line against the hash shown, a stale page is refused, and Reading draws the fence and every field form.
- `rich/dataview.test.ts` (10): the Live widget at top level, in a list item and in a quote, source under the cursor, Source button, cleanup, plain code without `renderQuery`, field pills, cursor shows source, code and front matter left alone.

### Not done

- `TABLE`, `GROUP BY`, `FLATTEN`, `WITHOUT ID`, `FROM [[page]]` and `outgoing`/`incoming` sources, durations (`dur()`), `this`, inline `` `= expr` `` queries, and `CALENDAR` (Stage B or left out).
- Inline fields are not visible to saved JSON queries or Bases (Stage B merges them on the webview side).
- A comma in a field value does not make a list.
- A `dataview` block in a page that is open as an embed of another page in Live draws through `renderEmbed`, which uses Reading; it was not exercised in the running app.
- Exporting a page to DOCX or PDF does not draw the block.

### Needs the running app

The look of the pill, the block and the task chips in light and dark themes; keyboard focus moving into and out of the Live widget; a vault of real Dataview pages (field and query forms from other users); the block refreshing after an edit on disk by another program; the first index of an existing vault after the version 8 bump.

### Stage A: fixes from the review of b1c02d1

- `latestRich` in `CodeEditor.tsx` now forwards `renderQuery`; `latestRich.test.ts` checks every `RichContext` member is forwarded.
- `[text](address)` is a link, not a field (Rust and TypeScript readers). The 500 character cap applies only when indexing; drawing shows the whole value.
- Fence tracking for fields follows quote depth, the opening run length and its character, as CommonMark does.
- `index_dql` keeps a page named like a folder (`"Books/Dune"`), pushes the first folder and tag of an `and` source into the index before the page cap (a tag holds the tags under it), and reads tasks, tags, props and fields only for the pages kept, so the task budget counts those pages alone. An `or` or negated source narrows nothing and the block says when the cap cut the answer.
- `props.list` (VERSION 9) keeps a front matter list of one item a list, so `length` and `contains` treat it as one.
