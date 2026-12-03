# OBS-2: Obsidian workflows

Read [md-1-markdown-blocks.md](md-1-markdown-blocks.md), [obs-1-obsidian-daily-use.md](obs-1-obsidian-daily-use.md), [phase-4a-index-search.md](phase-4a-index-search.md), [phase-7b-tasks-queries.md](phase-7b-tasks-queries.md) and [docos-1h-obsidian-parity.md](docos-1h-obsidian-parity.md) first. On 2026-12-02 the user set the priority to Obsidian parity, with Markdown as the only page format. OBS-1 closed the first-day gaps (previews, aliases, search, tags). OBS-2 closes the gaps of an Obsidian user who runs a vault on plugins: Dataview, Tasks, Periodic Notes, Calendar, core Templates, Properties and Bases.

Status: OBS-2 is complete. Stages A to I are built (see the "Stage X: what was built" sections).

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
6. **`tasks` block language is the Tasks plugin's subset** (Stage D): `done`, `not done`, `due before|after|on DATE`, `no due date`, `has due date`, same for scheduled and start, `path includes X`, `path does not include X`, `description includes X`, `tags include #t`, `priority is high`, `sort by due|priority|path|description`, `group by path|folder|filename|due`, `limit N`, `hide ...` (parsed, applied for `hide edit button` and ignored for the rest), `short mode`. One instruction per line, and every filter line must hold. `OR`, `AND` and `NOT` with each operand in parentheses are the Tasks plugin's boolean form. Relative dates (`today`, `tomorrow`, `next week`, `in 3 days`) are read. The list above is the plan; "Stage D: what was built" is the list as built.
7. **Recurrence** (Stage C): ticking a task with `🔁 every N days|weeks|months|years`, `every weekday`, `every month on the 15th`, `when done` suffix, adds the next occurrence on the line above the ticked one, as the Tasks plugin does, with its dates moved by the interval, and writes `✅ today` on the ticked line.
8. **Periodic notes** (Stage E): the Periodic Notes plugin's settings (`.obsidian/plugins/periodic-notes/data.json`: `daily`, `weekly`, `monthly` each with `format`, `folder`, `template`, and `enabled`) are read as the fallback, in the order Hivemind sets, then the vault's, as for daily notes. The weekly format token set adds `gggg` and `ww` (Moment's locale week and week-year; ISO weeks when the week starts on Monday); the first day of the week is a setting, Sunday unless set.
9. **Templates** (Stage F): the core Templates variables (`{{title}}`, `{{date}}`, `{{time}}`, with `{{date:FORMAT}}`) stay. Offsets use the Templater call `<% tp.date.now("YYYY-MM-DD", 7) %>`, `<% tp.date.tomorrow() %>`, `<% tp.date.yesterday() %>`, `<% tp.date.weekday("YYYY-MM-DD", 0) %>`, and prompts use `<% tp.system.prompt("Question") %>` and `<% tp.system.suggester([...], [...]) %>` (the suggester was added at build time), `<% tp.file.title %>` and `<% tp.file.cursor() %>`. These are read as a fixed list of calls, never run as JavaScript; any other `<% ... %>` is left as written. Folder templates map a folder to a template in the notebook's settings, as Templater's "folder templates" does.
10. **Property types** (Stage G) are `.obsidian/types.json` (`{"types": {"name": "number"}}`) in an Obsidian vault, and the notebook sidecar for a folder that is not a vault. Names are matched as written. The kinds are `text`, `multitext` (list), `number`, `checkbox`, `date`, `datetime`. As built, Hivemind reads both and writes only the sidecar (see "Stage G: what was built").
11. **Bases** (Stages H and I) keep the `.base` YAML. Formulas use the Bases expression language over the values the index holds, with typed comparisons (a number is a number, `"001"` is text, a date is a date). `summaries` use the built-in names (`Average`, `Sum`, `Min`, `Max`, `Count`, `Earliest`, `Latest`, `Checked`, `Unchecked`). The view type `list` is drawn. An embed is `![[name.base]]` or `![[name.base#View name]]`.

## Left out, and why

- **`dataviewjs` and inline JavaScript queries** run code from a page. Hivemind does not run it. The fence is kept and drawn as source, with a one-line note that it is not run.
- **Templater scripts** (`<%* ... %>`, `tp.user`, anything not in the fixed list of "Stage F: what was built") for the same reason.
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
- **D. `tasks` query blocks.** The Tasks plugin filter language over the task index, drawn in Live and Reading with ticking. Built.
- **E. Periodic notes and the calendar.** Weekly and monthly settings, paths, commands and palette entries; the calendar gets week numbers, a month and week click, and marks for pages and open tasks of a day. Built.
- **F. Templates.** Insert into the current page (command and palette), offsets, prompts and the fixed `tp.` calls, folder templates. Built.
- **G. Property types.** The vault-wide type map, the All properties list, typed editing in the Properties panel, the type applied when a value is written. Built.
- **H. Bases formulas and summaries.** The formula evaluator, typed comparisons, summaries, the `list` view. Built.
- **I. Embedding a base.** `![[x.base]]`, `![[x.base#View]]` and a `base` fence in Live and Reading. Built.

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

## Stage B: what was built

Built whole, in Live and Reading, with the index change it needed, as one stage.

### Index

- **`pages.ctime_ms`:** the file's creation time, for `file.ctime` and `file.cday`. `writer::ctime_of` reads it from the file system when a page is indexed and falls back to the modified time where the file system does not keep one. `VERSION` is 10 (a version 9 index is dropped and read again).
- **`index_dql`:** each page also carries `ctimeMs` and `size` (`file.size`).
- **Inline fields in saved queries and Bases:** `structured::run` reads the inline fields that are not on a list item or task line (`fields.item = 0`) and merges them into each page's properties under their Dataview name (`structured::field_name`, the twin of `fieldName`: lower case, runs of spaces and `_` as `-`). Conditions, sorts and the page row see them, so a JSON `query` block and a Base filter or column can name `author` or `page-count`. A front matter key wins over an inline field with the same Dataview name (so front matter `Status` hides inline `status::`). A key given twice becomes a list. The row has `inline`, the names that came from inline fields, and the table cell of such a column is read-only (the text of the page holds the field, not its front matter). A field in a task, in code or in the front matter is not a page property.

### Webview

- **`src/features/notes/dqlDates.ts`:** `parseDur`, `addDur`, `formatDur`, `durIn`, `formatDate`, `bound`. A duration keeps whole months, days and the rest in milliseconds, so `date(2026-01-31) + dur(1 month)` is 28 February and `dur(30 days)` is 30 days.
- **`src/features/notes/dql.ts`:** `parseDql` reads `LIST`, `TABLE` and `TASK`, with `WITHOUT ID` and `TABLE expr AS "Name"` columns (a column with no `AS` is headed by its expression as written). `FROM` stays one clause. The other clauses (`WHERE`, `SORT`, `GROUP BY`, `FLATTEN`, `LIMIT`) are a list of steps that `evaluate` runs in the order written, as Dataview does, and may repeat. `DqlQuery` has `steps` where it had `where`, `sort` and `limit`.
- **`GROUP BY expr [AS name]`:** one row for each key, in key order (missing key last). A group row has `key`, `rows` (every row of the group as an object, with `file`) and the field's own name (or the `AS` name) for the key. A member of a list is the member of each item, so `rows.file.name` and `rows.file.link` are lists, and `length(rows)`, `sum(rows.x)` work. One `GROUP BY` a query. On a TASK query it groups the tasks, and the block shows each group under its key (a page link when the key is `file.link`).
- **`FLATTEN expr [AS name]`:** one row for each item of a list; a value that is not a list gives one row; an empty list leaves no row. A plain field is flattened in place; anything else needs `AS`. Not allowed on TASK.
- **`WITHOUT ID`:** a table has no first column; a list shows only the value (it needs an expression). A grouped table's first column is `Group`, else `File`.
- **Values:** `date(2026-12-01)`, `date("2026-12-01T09:05")`, `date(today|now|tomorrow|yesterday|sow|eow|som|eom|soy|eoy)` (weeks start on Monday), `dur(3 days)`, `dur("1 week, 2 hours")`, `dur(1d3h)`. `date + dur`, `dur + date`, `date - dur`, `dur +- dur`, `dur * n`, `n * dur`, `dur / n`, `-dur`, and `date - date` as a duration (two dates with no time are a whole number of days apart whatever the clocks did). Dates and durations compare by value (`dur(1 week) = dur(7 days)`; a month counts as 30 days and a year as 365 when durations are compared or shown). `.year .month .day .hour .minute .second .weekday` on a date; `.years .months .weeks .days .hours .minutes .seconds .milliseconds` on a duration give the whole duration in that unit (`dur(90 minutes).hours` is 1.5).
- **File fields:** `file.name path folder ext link size ctime cday mtime mday tags etags day` (Stage A had the first seven, `mtime`, `tags` and `day`). `file.link` knows its notebook, so a block can open it.
- **Functions:** Stage A's plus `econtains containsword replace regexreplace split substring truncate padleft padright dur typeof dateformat striptime trunc abs sum product average list array reverse sort unique flat slice join nonnull all any none firstvalue`. `dateformat` takes the Luxon tokens `yyyy yy MMMM MMM MM M dd d EEEE EEE E HH H hh h mm m ss s SSS a` and `'quoted text'`. Functions that take a function (`map`, `filter`, `reduce`) are unknown functions. A regular expression is read only if its pattern is at most 200 characters, as in Stage A.
- **Inherited names:** the function table, the unsupported-head table and the field lookups of `file`, dates and groups use own-property checks, so `constructor`, `toString` and `__proto__` are an unknown function or no field. This fixes the deferred Stage A finding about inherited names passing the allowlist.
- **`DataviewBlock.tsx`:** `TABLE` is a real `<table class="query-table dv-table">` in the page's table style, in a scroll box. `Value` draws a cell: a date as `December 01, 2026` (`9:05 AM - December 01, 2026` with a time), a duration as `1 week, 3 days`, a list joined with commas, a link as a button that opens the page when the answer knows it (`file.link`, or a `[[name]]` that matches a page the query read by path or file name; else plain text), and no value as a dash. LIST values and group keys use the same text. A task chip still shows the field's text as written. A grouped LIST shows `key: value`. `Showing the first N` follows a `LIMIT` that cut a LIST or TABLE. Headers are not sortable.
- **Live and Reading:** both draw the same `DataviewBlock`, so a TABLE needed no change to the widget.

### Tests

- Rust (`notes_index/mod.rs`): `a_dataview_page_carries_its_creation_time_and_size`, `a_saved_query_reads_inline_fields_as_properties_and_front_matter_wins` (conditions, sort, missing, list, task and code fields left out, `inline` names), `the_name_of_a_field_is_the_one_the_webview_reads`.
- `dqlTable.test.ts` (40): parsing of TABLE, AS, WITHOUT ID, clause order and errors, the inherited-name refusals; TABLE rows and headers; file fields; link resolution; GROUP BY (keys, `rows`, aggregates, WHERE/SORT/LIMIT after it, equal dates, LIST, TASK); FLATTEN; date and duration literals, arithmetic, comparison, parts and display; `dateformat`; the helpers; every new function.
- `DataviewTable.test.tsx` (12): a TABLE in Reading and in the Live widget (cursor shows source), links that open, WITHOUT ID, GROUP BY, FLATTEN, LIMIT note, the refusal, grouped LIST and TASK.
- `QueryView.test.tsx` and `FileTab.base.test.tsx`: an inline field is a column of a JSON query and of a Base, read-only, and a condition on it goes to the index.
- `dql.test.ts` and `DataviewBlock.test.tsx` follow the `steps` shape and the `CALENDAR` refusal (their TABLE refusals are gone).

### Not done

- `FROM [[page]]`, `outgoing()` and `incoming()` sources, `this`, inline `` `= expr` `` queries, and `CALENDAR`.
- Functions that take a function (`map`, `filter`, `reduce`, `sortby`), `object`, `elink`, `meta`, `currencyformat`, `durationformat`, `localtime`, and `file.inlinks`, `file.outlinks`, `file.tasks`, `file.lists`, `file.aliases`, `file.starred`.
- A field value is not read as a duration (`time:: 3 days` is text). A field date keeps dropping seconds and offsets (the Stage A limit).
- Sortable TABLE headers.
- TABLE over tasks, and a second `GROUP BY`.
- A Base reads an inline field by its Dataview name only (`page-count`, not `Page Count`), and `file.ctime` and `file.size` are not Base properties yet (Stage H).
- Still open from the Stage A review: regular expressions run on the UI thread (length-limited only), an inline `completed::` does not override a checkbox, field timestamps with seconds or offsets, the quadratic bracket scan, and exporting a page does not draw the block.

### Needs the running app

The first index of an existing vault after the version 10 bump (a re-index with `file.ctime` read from each file), the look of a wide TABLE in light and dark themes and in a narrow pane, a vault of real Dataview TABLE pages (their `GROUP BY` and `FLATTEN` forms and date formats), keyboard focus entering a Live table, a JSON `query` block and a Base over inline fields of real pages, and the creation time on a file system that does not keep one.

### Stage B: fixes from the review of 7e1bca4

- **FLATTEN is bounded:** a query holds at most 20,000 rows between clauses; a `FLATTEN` that would pass it stops with "FLATTEN would make more than 20,000 rows. Narrow the query with FROM or WHERE first".
- **Dates out of range:** `date + dur` and `date - dur` past the range of a date give null, and `formatDate`, `display` and `show` give an empty text for an invalid date instead of throwing.
- **Board moves:** a card whose group property is an inline field is not moved (the same read-only rule as a table cell); a message says to edit it in the page.
- **Hidden inline fields:** when front matter hides an inline field of the same Dataview name (`Status:` over `status::`), the front matter value is also a property under the Dataview name (`status`) so a query finds it. That name is in `inline` (read-only); the YAML key stays the one an edit writes.
- **`regexmatch`:** a missing pattern or text is null, and the 200 character limit applies to the pattern as written.
- **`dur(x)`:** an unquoted argument is a duration literal only when it starts with a number and a unit (`dur(3 days)`, `dur(-3 days)`, `dur(1d3h)`); otherwise it is an expression (`dur(estimate)`), and a text value is read as a duration when the query runs.
- **Years:** a duration keeps `years` apart from months: 365 days when compared or measured (`dur(1 year).years` is 1), 12 calendar months when added to a date.
- **`econtains`:** a case-sensitive piece of a text; a whole item of a list.
- **Smaller:** the rows of a flattened LIST have their own React keys; `containsword` on a list answers each item; `all`, `any` and `none` take scalar arguments (no predicates); `slice(list)` starts at 0.

## Stage C: what was built

The Tasks plugin fields, read and written, with the index change they needed. `tasks` query blocks are Stage D and read the columns added here.

### Index

- **`tasks` columns:** `status` (the character in the box), `status_type`, `scheduled`, `start_date`, `created`, `done_date`, `cancelled`, `recurrence`, next to `due`, `owner` and `priority`. `VERSION` is 11 (a version 10 index is dropped and read again).
- **Status table (`props::status_type`, `STATUSES` in `tasks.ts`):** space is `TODO`, `x` and `X` are `DONE`, `/` is `IN_PROGRESS`, `-` is `CANCELLED`. A line is a task only when its box holds one of these, as before for space, `x` and `X`; any other character (`- [?]`, `- [>]`) is not a task. `done` is the `DONE` type, so an in-progress or cancelled task has `done` false.
- **Marks (`props::marks_of`, `marksOf`):** `⏳` scheduled, `🛫` start, `➕` created, `✅` done, `❌` cancelled and `📅` due, each as the emoji (a variation selector and spaces may follow it) or as the Dataview field in brackets, parentheses or bare: `scheduled::`, `start::`, `created::`, `completion::`, `cancelled::`, `due::`. The field name must start a word (`unscheduled::` is not `scheduled::`). The first mark of each kind wins, and a date that is not a real date (`2026-02-30`) gives no date. Marks may come in any order. The recurrence is the words after `🔁` or `repeat::` (letters, digits, commas, spaces and `!`, spaces collapsed); it counts only when it starts with `every`. The words stop at the next field or mark: a last word followed by a colon after a space (`🔁 every week due:: 2026-12-07`) is a field name, not part of the rule. The index keeps the text; whether it is a rule the app can run is `parseRecurrence`'s to say. The `(due: ..., owner: ..., priority: ...)` tail still wins for the due date and stays read-only.
- **`index_tasks`:** each row carries `status`, `statusType`, `scheduled`, `start`, `created`, `doneDate`, `cancelled`, `recurrence`. `done: false` now means open: `done = 0` and not `CANCELLED`, so a cancelled task is in neither the open nor the done list.
- **`index_dql`:** the task rows carry the same fields.
- **Twins:** `fixtures/task_marks.json` (29 cases: every status, every mark in both forms, orders, bad dates, first wins, recurrence forms) is read by `props.rs` and `tasks.test.ts`. `fixtures/task_lines.json` is unchanged and still shared with Living Memory, which does not read the new statuses or marks.

### Recurrence (`src/features/notes/recurrence.ts`)

- **Rules read:** `every day`, `every N days`, `every week`, `every N weeks`, `every week on Monday` (a list of weekdays, full or three-letter names, joined by commas, `and` or `, and`), `every Monday`, `every weekday`, `every weekend`, `every month`, `every N months`, `every month on the 15th`, `every month on the last`, `every month on the 2nd Friday` (first to fifth, or `last`), `every year`, `every N years`, each with an optional `when done` suffix, in any case. Anything else is not a rule, and ticking such a task is a plain tick.
- **Next date:** as rrule (the Tasks plugin's library) counts it, from the reference date and strictly after it. A month with no such day has no occurrence: `every month` from 31 January gives 31 March, and `every year` from 29 February gives the next 29 February (2028, then 2104). `every month on the last` gives the last day of each month, 29 February included. Weeks start on Monday, so `every 2 weeks on Monday` from a Sunday skips the next day's Monday. With `when done` the count starts from the day of the tick, not from the task's own date.
- **Reference date:** the first of the due, scheduled and start dates written as a mark. A due date that only the `(due: ...)` tail gives is not one; a recurring task with no reference date ticks as a plain task.

### Ticking

- **`tickLines(line, done, today)`, `tickAnyLines`:** a plain task is the one line of `tickLine` (clearing a box still takes the `✅` date and any Dataview completion field (`[completion:: ...]`, `(completion:: ...)` or bare) away, and ticking a plain task still adds no done date). A recurring task that is not already `DONE` becomes two lines when ticked: its next occurrence, open (`[ ]`), above, and the line itself ticked with `✅ today` at its end (before a `^block-id`). The next occurrence moves its due, scheduled and start dates by the same days from the reference date, so their distances stay; it keeps everything else on the line, drops a done or cancelled date, and keeps created. A line that uses Dataview fields only gets `[completion:: today]` in place of `✅`. A `^block-id` at the end stays on the ticked line and is left off the new occurrence, so links to it keep pointing at the completed task. A quote prefix (`> `) and a line ending are kept on both lines. The next line appears above because the design said so; the Tasks plugin offers above or below as a setting, and no setting is read here.
- **One edit, one write path:** `setTaskDone` (`writes.ts`) splices both lines in through `changePage` with the hash precondition, so the Tasks view, the Dataview TASK block and Home's list tick through it; `tickTextLine` does the same on the text of an open page (Reading, via `FileTab`). Live (`CheckboxWidget` in `livePreview.ts`) dispatches one transaction: the new line inserted above and the ticked line changed only where it differs. Clearing a box in Live now also takes the `✅` date away, as the other paths already did.
- **Started and cancelled tasks:** ticking one gives `x`; clearing a box gives a space.

### Views

- **Tasks view:** `TaskChips` shows `in progress` or `cancelled` for those statuses, the recurrence, and the start, scheduled, created, done and cancelled dates (`starts`, `scheduled`, `created`, `done`, `cancelled` and the date) after the due date. `displayText` leaves the dates, the recurrence (when it is a rule) and the priority out of the task text. A cancelled task is struck through and listed only under "Open and done". An overdue chip needs an open task.
- **Dataview TASK block:** the same chips (a mark written as an inline field is shown once, as a field; an emoji due date has a due chip, as in the Tasks view). Task rows in `WHERE`, `SORT` and `GROUP BY` have `status` (the character), `checked` (any character but a space), `scheduled`, `start`, `created`, `completion`, `cancelled` as dates, and `repeat` as text, besides `due`, `completed` and the rest.

### Tests

- Rust: `every_shared_tasks_plugin_case_reads_the_same`, `the_status_table_maps_the_default_characters_and_nothing_else`, `marks_are_read_from_the_emoji_and_the_dataview_field`, `tasks_keep_their_status_dates_and_recurrence` (the index stores and returns the fields, the open and done filters, the Dataview answer); the task line test now reads `/` and `-` and refuses `?`.
- `recurrence.test.ts` (10): every rule form and the refusals; next dates for days, weeks, named weekdays, weekdays, months (month ends, the 31st, `last`), leap years, nth weekdays, week starts.
- `tasks.test.ts`: the shared `task_marks.json` cases, the status table, marks in both forms, display text, ticking a recurring task (the exact two lines for due only, `when done`, scheduled and start, month ends, leap years, Dataview form, block id, quotes and CRLF, started task, no reference date, a bad rule, clearing, one edit of a page).
- `writes.test.ts`: a recurring tick is one save on a CRLF page; a started task ticks. `taskList.test.ts`: status, marks and the cancelled rule. `TasksView.test.tsx`: chips, hidden cancelled and done, one save for a recurring tick. `DataviewBlock.test.tsx`: chips, `status`, `scheduled`, `start`, `repeat` and `checked` in `WHERE`, one save for a recurring tick. `livePreview.tasks.test.ts`: Live ticks a plain and a recurring task in one transaction, in a quote too.

### Not done

- The per-notebook list of custom statuses and the Tasks plugin's own status settings: the table is the four defaults. A character outside it is not a task, so `- [>]` and `- [?]` tasks are not indexed.
- Reading and Live draw a box only for space, `x` and `X` (the Markdown parsers do); a task with `[/]` or `[-]` shows its brackets as text there, and is ticked from the Tasks view or a Dataview block.
- The setting for the next occurrence below the ticked line, a done date on every tick of a plain task, the created date on a new line, and `🏁` on-completion.
- Recurrence by `every January`, `every year on ...`, `every N months on the last Friday` beyond the forms above, and rules with an end (`until`, `for N times`).
- The Dataview `[repeat:: ...]` form is read and kept, but the done date written for it is `[completion:: ...]` only when no emoji mark is on the line.
- The Tasks view has no filter for the new dates or statuses beyond the existing Open, Done and text filters; Stage D's `tasks` blocks use the columns and read the same fields.
- Living Memory's `docs_index.tasks` and its copy of `task_lines.json` do not read `/`, `-` or the new marks.

### Needs the running app

The first index of an existing vault after the version 11 bump, ticking a recurring task in Live with the cursor on and off its line, in Reading, in the Tasks view and in a Dataview block of a real vault (the next line above and the single undo step in Live), a vault of real Tasks plugin pages (their emoji order and `🔁` forms), and the chips in light and dark themes and in a narrow pane.

## Stage D: what was built

A `tasks` fence is a Tasks plugin query over the task index, drawn in Reading and Live with live ticking. It reuses the Dataview block machinery: `TasksBlock.tsx` is drawn by `PageView` (Reading, `language-tasks`) and by `DataviewWidget` (Live, which now carries the fence word and passes it to `RichContext.renderQuery(el, source, lang)`; `latestRich` forwards every argument).

### Language (`src/features/notes/tasksQuery.ts`)

One instruction per line. Blank lines and lines starting with `#` are skipped. Every filter line must hold (lines are ANDed). Keywords are read in any case; the text of `includes` is kept as typed and compared ignoring case. The first bad line stops the read.

- **Status:** `done` (status type `DONE` or `CANCELLED`, as the plugin documents: a cancelled task counts as done), `not done` (type `TODO` or `IN_PROGRESS`), `status.type is|is not TODO|IN_PROGRESS|DONE|CANCELLED` (`status.type is DONE` is completed tasks only).
- **Dates:** `due`, `scheduled`, `start` (or `starts`), `created`, `done`, `cancelled` and `happens`, each as `<field> before|after|on|on or before|on or after <date>`, `<field> <date>` (means `on`), `has <field> date`, `no <field> date`. A task with no date for the field is in no `before`, `after` or `on` filter, with one exception: a task with no start date can start at any time, so every comparison on `start` keeps it (`has start date` still needs one). `happens` holds when any of the start, scheduled and due dates satisfies the comparison; sorting and grouping by `happens` use the earliest of them.
- **Dates as typed:** `YYYY-MM-DD`, `today`, `tomorrow`, `yesterday`, `in 3 days` (or `in three days`; days, weeks, months, years), `2 weeks ago`, a weekday name (`monday`, `mon`: the first one from today on), `next monday` (the first after today), `last monday`. `this|next|last week`, `month` and `year` are ranges, a week running Monday to Sunday: `on` means inside the range, `before` is before its first day, `after` is after its last day, `on or before` is up to its last day and `on or after` from its first. A month or year move cuts the day back to the end of a shorter month. Dates are turned into days when the block is read, against the local today, and the block reads today again at local midnight and when the window is focused or shown again.
- **Other filters:** `priority is|is not|above|below highest|high|medium|none|low|lowest` (`priority is above X` and `priority is below X` are the same as `above` and `below`; none sits between medium and low, as in the plugin), `is recurring`, `is not recurring`, `path|folder|filename|description|heading includes|does not include TEXT`, `tag includes|does not include TEXT` (also `tags include`, `tags do not include`), `has tags`, `no tags`. A tag filter keeps its `#` as part of the text: `tags include #work` matches `#work` and `#work/sub` but not `#homework` or `#area/work` (write `#area/work` for that one); without a `#` the text is searched for anywhere in a tag, so `work` matches `#homework`. `description` is the task text without its dates, recurrence and priority; `filename` is the file name with its extension (`Plan.md`); `folder` is the page's folder with a trailing `/` (`/` at the root); `heading` is the nearest heading above the task (new in the index, below).
- **Boolean:** `(a) AND (b)`, `(a) OR (b)`, `NOT (a)`, `AND`, `OR` and `NOT` in upper case with each operand in parentheses, groups nested. `AND` binds tighter than `OR`. `XOR` and the plugin's quote-delimited form are not read.
- **Sort:** `sort by due|scheduled|start|created|done|cancelled|happens|priority|status|status.type|path|filename|description|heading`, with `reverse`. Several lines apply in order. After them come the defaults, as the plugin's default sort does: status type (in progress, to do, done, cancelled), due date (none last), path, then line. `reverse` turns the whole order round, so tasks with no value come first.
- **Group:** `group by` the same keys as sort plus `folder`, with `reverse`. Several lines nest (the second group inside the first). Labels: a date group is `2026-12-07 Monday` or `No due date`; `priority` is `High priority` and so on; `status` is `Todo` or `Done`; `status.type` is the type name; a task with no heading is in `(No heading)`. Groups are ordered by the key's value, nothing last (type and priority in the plugin's order).
- **Limit:** the order is filter, sort, `limit`, group, `limit groups`. `limit N` (or `limit to N tasks`) keeps the first N tasks of the sorted list before grouping, so groups hold only what survived and empty groups do not appear. `limit groups to N` (or `limit groups to N tasks`) keeps at most N tasks in each group (the innermost groups when they nest) and does nothing without a `group by`.
- **Display:** `hide|show` of `task count`, `backlink`, `priority`, `created date`, `start date`, `scheduled date`, `due date`, `done date`, `cancelled date`, `recurrence rule`, `edit button`, `tags` and `urgency`. All are drawn or hidden except `tags` and `urgency`: the task text keeps its tags, and Hivemind has no urgency, so those two are read and do nothing. The edit button is an `Edit` button that opens the page the task is in (there is no task editing dialog). `short mode` shows the backlink as the file name alone (otherwise `file > heading`); `full mode` turns it off. `ignore global query` is accepted and does nothing (there is no global query).
- **`explain`:** prints each instruction as it was read in a block above the answer, with relative dates as days (`due before 2026-12-03 (tomorrow)`, a range as `due on 2026-12-07 to 2026-12-13 (next week)`), `AND`/`OR`/`NOT` groups in parentheses, then sort, group, limit and hide lines. With no filters it says so.
- **Errors:** a line that is not an instruction, a date, status type, priority, sort key, group key or `hide` field it cannot read, or an unclosed parenthesis shows `This tasks query cannot run: line N, "the line": reason.` and nothing runs and the index is not asked.

### Index (`src-tauri/src/notes_index/`)

- **Heading column:** `tasks.heading` is the nearest heading above the task, as the page's headings read it (`scan_markdown` records each heading's source line; a heading inside a code fence is not one). `VERSION` is 12 (a version 11 index is dropped and read again). `index_tasks` rows carry `heading`.
- **Conditions:** `TaskFilters.conds` is a list of `{ field, op, value }` that all must hold, built by `indexConds` from the query's top-level filters (the parts of an `AND` group are opened): `done` as status type is not `TODO` and not `IN_PROGRESS`, `not done` as not `DONE` and not `CANCELLED`, `status.type`; the six date columns with `before`, `after`, `on`, `onOrBefore`, `onOrAfter`, `has`, `none` (a range is sent as its bound: two conditions for `on`, the first day for `before` and `on or after`, the last day for `after` and `on or before`); a comparison on `start` also keeps a task with no start date; `priority is|is not` a value or `none`; `recurrence has`; `path` and `heading` and `tag` `includes` (a `LIKE` with the wildcards escaped, which SQLite matches ignoring ASCII case as the webview does; a tag is a `LIKE` on the task text with its `#`, so it keeps every task with the tag and perhaps more). The column comes from a fixed list; an unknown field or operator, a missing value, or more than 40 conditions is refused with a message. What is not sent: `OR` and `NOT`, `happens`, `priority above|below`, `is not recurring`, `does not include`, `description`, `folder`, `filename`, and any text that is not plain ASCII (SQLite's `LIKE` ignores case for ASCII only). The webview runs every filter again over the rows it gets, so a condition the index keeps loosely cannot make an answer wrong. `description` is left out because the index holds the whole task text.
- **Cap:** a block asks for at most 5000 rows (`MAX_TASKS`), after the conditions, so a query that narrows well sees all its tasks in a large vault. When the index gives 5000 rows the block says that the answer may be short. `limit` and `limit groups` are applied in the webview and the block says `Showing N of M tasks.` when `limit` cut the list.

### Drawing and ticking

- **Rows:** a checkbox, the task text (`displayText`, without the dates, recurrence and priority the chips show, in the emoji form and in the Dataview form `[due:: 2026-12-01]`, `[repeat:: ...]`), priority and due chips, the same `TaskChips` as the Tasks view for status and the other dates and recurrence, a backlink to the page, an `Edit` button, and a count line (`N tasks`). A done task is struck through; a cancelled one too, with its box clear. The Dataview TASK block keeps its own fields in the text, because it draws them apart.
- **Ticking:** the box calls `tickTask`, the Tasks view's write (`setTaskDone` through `changePage`, with the page hash the answer showed), so a recurring task gets its next occurrence and `✅ today` in one save, and a changed page refuses the tick. The block is read again when the index changes (`[INDEX_KEY, "tasks-block", conds]`), so a saved page, a tick elsewhere or an edit in Live moves its rows.
- **Live:** the widget is the Dataview one (`cm-rich-dataview`), so the fence shows its source while the cursor is in it and has the Source button.

### Tests

- Rust (`mod.rs`): `task_conditions_narrow_the_rows_in_the_index_and_a_task_knows_its_heading` (headings, every date operator, status type, priority, recurrence, path, heading and tag, a `%` in a value, an unknown field, a missing value, an unknown operator, 41 conditions).
- `tasksQuery.test.ts` (67): relative dates against a fixed Wednesday, week, month and year ranges, month ends, every instruction, boolean grouping and precedence, every error with its line, the evaluator over fixture tasks (status, dates, ranges, `happens`, `start` with no date, priority order, text, tags with their `#`, headings), sort keys and reverse and the default order, groups and nesting, `limit` before grouping and `limit groups to N tasks`, the conditions sent to the index (and what is left out), `explain`.
- `TasksBlock.test.tsx` (24): the conditions sent, filters checked again, chips, a description without its Dataview marks, `hide` and `short mode`, sort and group and limit, `explain`, the error line, an index error, the cap note, refresh when the index changes, today read again at midnight and on focus (and a `due today` block asking the index for the new day), ticking a plain and a recurring task, refusing a stale tick, Reading through `PageView`. `tasks.test.ts` covers the Dataview form of the marks in `displayText`; `mod.rs` also has `a_start_comparison_keeps_tasks_with_no_start_date_and_path_matching_ignores_case`.
- `rich/dataview.test.ts`: a `tasks` fence in Live (top level, list item, quote), the language passed to `renderQuery`, source under the cursor, plain code where blocks are not run, redraw on change. `latestRich.test.ts` passes the language through.

### Not done

- `XOR`, quoted filter text, regular expressions (`path regex matches`), `filter by function`, `sort by function`, `group by function`, `group by tags`, `urgency` (value and sort), `status.name`, `recurrence includes`, `due in or before`, date ranges, `tree` and `hide tree`, placeholders such as `{{query.file.path}}`, and `ignore global query` doing anything.
- Task lines whose status is not in the four-character table are not indexed, so a `tasks` block never sees them (Stage C).
- Only folder notebook pages are read; Living Memory action items are not in a `tasks` block.
- The block does not edit a task (no dialog), and `Edit` opens the page, not the line.
- A block that filters only by `OR`, `NOT`, `happens` or `description` reads up to 5000 tasks and filters them in the webview.

### Needs the running app

The first index of an existing vault after the version 12 bump, a `tasks` fence in Live (drawn, source under the cursor, ticking with the cursor in another place, the undo step) and in Reading, a vault of real Tasks plugin queries (their `group by` and `sort by` lines), a vault with thousands of tasks (time of a narrowed query, the cap note), the block redrawing when a task is edited in another pane, and the chips and `explain` block in light and dark themes and a narrow pane.

## Stage E: what was built

Weekly and monthly notes with Obsidian's settings as the fallback, commands, and a calendar with week numbers, a month link, and due-task counts. Quarterly and yearly notes are left out (the settings shape allows adding them).

### Settings and precedence (`src/features/notes/periodic.ts`, `periodicPages.ts`)

- **Per notebook, per kind (`weekly`, `monthly`):** `enabled`, `folder`, `format`, `template`, plus one `weekStart` (`monday` or `sunday`). Stored in the notebook sidecar as `periodic` (`.hivemind/notebook.json`), edited in Notebook settings under "Weekly and monthly notes".
- **Who wins, field by field:** a value set in Hivemind, then the Periodic Notes plugin's value from `.obsidian/plugins/periodic-notes/data.json` (`weekly` and `monthly` objects with `format`, `folder`, `template`, `enabled`), then the default. A blank or wrong-kind Hivemind field counts as not set. The plugin's empty folder means the notebook's top level. `enabled` follows the same order, so a vault whose plugin has weekly notes on has them on in Hivemind until Hivemind says otherwise. `weekStart` is read from Hivemind, then the Calendar plugin's `.obsidian/plugins/calendar/data.json` (`weekStart`: `sunday` or `monday`; `locale` and other days are not read), then Obsidian's `.obsidian/app.json` `firstDayOfWeek` (0 or 1; the shape of this key is not confirmed against a real vault), then Sunday, which the calendar always used. The Periodic Notes file has no week start. Both extra files are read through `obsidian_setting` (`calendar.json` maps to the Calendar plugin path, as `periodic-notes.json` does).
- **Defaults:** both kinds off; weekly folder `Weekly`, format `gggg-[W]ww`; monthly folder `Monthly`, format `YYYY-MM`; no template. (The plugin's own default folder is the vault root; Hivemind uses a folder to match `Daily`.)
- **Daily notes are unchanged:** Hivemind, then `.obsidian/daily-notes.json`, then the default. The plugin's `daily` object is not read.
- **Reading the plugin file:** the Rust command `obsidian_setting` takes the new name `periodic-notes.json`, which maps to the one path above (`obsidian_rel` in `studio.rs`). It keeps the existing rules (64 KB cap, no links, not valid JSON is an error, a missing file is none). The webview treats an error as no setting. The file is never written.
- **Refresh:** the `["periodic-settings", notebook]` query is invalidated with `daily-settings` when the sidecar changes or settings are saved. A change to the plugin's file is read the next time the query reloads (the app does not watch `.obsidian`).

### Names and parsing

- **Tokens:** `formatDate` gains `gggg` (week-year) and `GGGG` (ISO week-year) and takes a week start: `ww` and `gggg` count weeks from Monday (week 1 holds January 4, ISO) or from Sunday (week 1 holds January 1, Moment's English default); `WW` and `GGGG` are always ISO. This also makes `ww` right for the last days of December from Sunday, which the old count put in week 53 and Moment puts in week 1. A daily page named with the old count (`YYYY-MM-DD-[W]ww` for 2025-12-28 was `-W53`, now `-W01`) is still that day's page: `dailyPathLegacy` gives the old path, `ensureDaily` opens it when the new path is missing and the old one exists (no duplicate), the calendar dot counts it, and `dailyDateOf` reads it so Previous and Next work from it.
- **A period's page** is named from its first day (Monday or Sunday of the week, the first of the month): `periodPath`. The date a path names is found by turning the format into a pattern and checking that the period found writes the same path back (`periodDateOf`), so `2025-W53` (a 52-week year) and `2026-13` are not periodic pages. An ISO token format (`GGGG-[W]WW`) with weeks that start on Sunday is named by the ISO week of the Sunday (the week of 2026-06-07 is `2026-W23`), and parsing reads it back to that Sunday; creation and parsing agree for Sunday or Monday weeks with `gggg-[W]ww` or `GGGG-[W]WW` on every day around two year ends (tested). A format with `YYYY` and `ww` can fail that check in the first and last week of a year (calendar year against week-year); use `gggg`.
- **Templates:** `{{date}}`, `{{date:FORMAT}}`, `{{time}}` and the week tokens resolve against the period's first day, not today (`TemplateContext.weekStart` carries the week start). `{{title}}` is the page name.

### Commands and calendar

- **Commands (`periodicActions.ts`):** `openPeriod` (open, making the page from the template when missing; if the kind is off it says so and does nothing), `openThisPeriod`, `stepPeriodic` (the period before or after the open weekly or monthly note). Palette entries: "This week's note", "This month's note", "Previous weekly or monthly note", "Next weekly or monthly note" (the last two only with a notebook page focused; they say so when the page is not a periodic note).
- **Previous and next buttons:** `PeriodNav` beside `DayNav` in the page header, on a weekly or monthly note of a kind that is on ("Previous week", "Next month" and so on).
- **Calendar (`DailyCalendar`):** the week starts on the `weekStart` setting. With weekly on, a week-number column ("Wk"): each number opens, and makes, the week's note and is marked when the note exists. With monthly on, the month title is a button for the month's note; otherwise plain text. A dot for each day with a daily page (as before). A small number on each day with open tasks due (from `index_tasks`, `done: false`, a `due` range of the shown month under `[INDEX_KEY, "calendar-due", ...]`, so it refreshes with the index), also in the day's accessible name. Keyboard: one tab stop in the grid, week numbers included (today, or the last focused day), arrow keys move by day and week and cross into the next or previous month, Page Up and Page Down change month, Enter and Space open the day. The calendar is Sunday-first unless a week start is set (Hivemind, the Calendar plugin or `app.json`). The week-number buttons are not tab stops: Left from the first day of a row moves to its week number, Right from the number to the row's first day, Up and Down between week numbers.

### Tests

- `periodic.test.ts` (20): ISO and Sunday week numbers around the new year (`2026-W53`, `2025-W01`, `2020-W53`), period starts and neighbours, path formatting, parsing and refusing look-alikes, which kind a page is, resolution (defaults, plugin only, Hivemind over plugin per field, bad kinds) and the stored patch.
- Fixes from the review of cf3bac2: the week start default and fallbacks, a name and parse round trip for Sunday or Monday weeks with `gggg-[W]ww` or `GGGG-[W]WW` over two year ends, the old daily week count (`daily.test.ts`, `dailyPages.test.ts`, a calendar dot), and week buttons in the arrow key order with one tab stop.
- `periodicPages.test.ts` (6): sidecar over plugin file over defaults, no plugin or a damaged file, template dates for a week (Thursday in ISO week 53) and a month and a Sunday week, an existing page, a missing template.
- `DailyCalendar.test.tsx` (11): Monday-first grid when set, Sunday-first by default, the week column and its numbers, week click creates and opens `Weekly/2026-W53.md`, the title opens `Monthly/2026-12.md`, daily-page dots and due counts with the index conditions sent, arrow keys across months and one tab stop, month buttons, and the off state.
- Rust: `the_obsidian_settings_read_reaches_only_the_three_files` also reads the plugin file and still refuses `plugins/x/data.json`.

### Not done

- Quarterly and yearly notes; the plugin's `daily` settings; the plugin's "Calendar" settings such as locale week start; creating a note by clicking an empty week of another month's overflow (the grid shows only days of the month).
- Due counts count open tasks from folder notebooks' index only (not Living Memory action items), and only tasks with a `due` date.
- When a daily, weekly or monthly setting overlaps another (same folder and a format that fits both), the page gets both pairs of Previous and Next buttons.

### Needs the running app

The calendar in the rail with a real vault that has the Periodic Notes plugin (its folder, format and template picked up; enabled state), clicking a week number and the month title (page created in the right folder, template dates, cursor placement), the Previous and Next buttons across a year end, the palette entries, Notebook settings (fields, placeholders showing the plugin's values, saving), the week-number column width and due badges in the narrow rail and in light, dark and forced-colors themes, and keyboard focus rings in the grid.


## Stage F: what was built

Templates without scripts: a template can be inserted into the open page, dates can be offset, a template can ask questions, and a folder can have a template for its new pages. Templater calls are read as data against a fixed list (`src/features/notes/templates.ts`); no template text is run as JavaScript.

### Syntax as built

Core variables (as before, now through `expandTemplate` in `templates.ts`): `{{title}}`, `{{date}}`, `{{date:FORMAT}}`, `{{time}}`, `{{time:FORMAT}}`, `{{notebook}}`, `{{project}}`, `{{cursor}}`. New: `{{yesterday}}` and `{{tomorrow}}` (with `:FORMAT`, default `YYYY-MM-DD`). `{{date}}` and `{{time}}` without a format use the notebook's date and time format (see settings below), else `YYYY-MM-DD` and `HH:mm`. A variable that is unknown, or given a format it does not take, stays as written.

Templater calls, inside `<% ... %>`:

| Call | Result |
| --- | --- |
| `tp.date.now(format?, offset?)` | the date, moved by `offset`: a whole number of days (`7`, `-1`) or an ISO 8601 duration string (`"P1M"`, `"-P1W2D"`; years, months, weeks, days; a month offset stops at the last day of a shorter month). The reference date arguments are not read. Default format `YYYY-MM-DD`. |
| `tp.date.tomorrow(format?)`, `tp.date.yesterday(format?)` | the next and previous day |
| `tp.date.weekday(format, n)` | the first day of the week plus `n` days (`0` is the first day, `7` the same day next week, `-7` last week); the week starts on the Stage E week start |
| `tp.file.title` | the page name (a property: no parentheses) |
| `tp.file.folder(relative?)` | the folder's own name, or its path in the notebook with `true` (`/` for the top level) |
| `tp.file.creation_date(format?)` | when the page was made, default `YYYY-MM-DD HH:mm`; only for a page Hivemind is making now |
| `tp.file.cursor(n?)` | the caret position; with several, the lowest `n` wins; `{{cursor}}` counts as `1` |
| `tp.frontmatter.key`, `tp.frontmatter["key"]` | a property of the page the template goes into (for a new page, of the template itself); a list is joined with commas; a missing key is empty |
| `tp.system.prompt(question, default?, throw_on_cancel?, multiline?)` | the reply from a small dialog |
| `tp.system.suggester(labels, values, throw_on_cancel?, placeholder?, limit?)` | the value that goes with the label picked in a small dialog (`labels` and `values` must be lists of the same length) |

Arguments are literals only: strings in single or double quotes, numbers, `true`, `false`, `null`, `undefined` and lists of those. Anything else is not read: a name, a nested call, an operator, a function. `<%_`, `_%>` take the white space around the tag with them; `<%-` and `-%>` take one line break. A caret saved before white space that a later trim takes moves back with it. A tag with `<%*`, `<%+` or `<%=`, a call not in the table, or a call whose arguments are not in the allowed forms is left exactly as written, never run, and listed once in a toast ("N Templater calls are not supported and were left as written (nothing was run): ..."). Expansion is one pass over the template, so a reply, a title or a property that looks like a tag or variable is not expanded again.

In a daily, weekly or monthly note the date calls start from the note's day (the period's first day, as `{{date}}` does), not from today. Date moves keep the time of day (`tp.date.now("HH:mm", 7)` is the current time, not `00:00`); a period's first day is at midnight. The Stage E week start (Hivemind, then the Calendar plugin, then `app.json`) is passed to every entry point: daily pages, folder templates, new page from template and insertion.

### Insert template into the current page

- **Commands:** "Insert template…" in the command palette (shown when the focused tab is a Markdown page of a notebook that is open for editing) and the editor key `Mod+Alt+T` (`editor.insert-template`, listed in the shortcut sheet). Both open a picker of the notebook's templates (the pages under its templates folder; two templates with the same name in different folders show their path under the templates folder), then call `insertTemplate` (`templateActions.ts`). The pop-out window mounts the picker and the question dialogs too. The key does nothing for a file opened from outside a notebook. The editor key works in Live and source mode of a Markdown file tab; it does nothing in a read-only page.
- **One undo step:** the whole insertion is one CodeMirror transaction (`userEvent: "input.template"`): the text at the selection (a selection is replaced) and any front matter change together. Undo returns the page as it was. The caret goes where `{{cursor}}` or `tp.file.cursor()` was, else after the inserted text.
- **Questions first:** the prompts and suggesters of the template are asked in order, before anything changes. Escape or Cancel on any of them cancels the whole insertion: no edit, no toast, the caret and selection stay.
- **Front matter merge (the rule used, since the plan did not state one):** the template's front matter block is not inserted as text. Its keys are merged into the page's properties: a key the page has keeps the page's value; when both values are lists the result is the page's items followed by the template's items the page lacks; a key the page lacks is added at the end of its front matter, and a page with none gets a block at the top. Only the lines of those keys change. The template's body goes at the selection, or at the first line after the front matter when the selection starts inside it; a page that is only front matter with no line break after the closing line gets one before the body. When the destination is an existing daily, weekly or monthly note, `{{date}}` and the `tp.date` calls start from its day or period start (`dailyDateOf`, `periodOfPage`), any other page from now. The insertion is isolated in the undo history (`isolateHistory`), so typing right after it undoes separately. A cursor placed in the template's front matter is ignored. If the page's properties cannot be read as YAML, the template's properties are not added (a warning says so); if the template's cannot be read, it goes in as plain text (a warning says so).

### New pages and folder templates

- **Setting:** `templating` in the notebook sidecar (`.hivemind/notebook.json`): `{ dateFormat, timeFormat, folders: [{ folder, template }] }`, edited in Notebook settings under "Templates" (`TemplatingFields`). A blank `folder` means the whole notebook. When folders overlap, the deepest folder that holds the page wins (as Templater does); folder names compare without regard to case.
- **Fallbacks, field by field:** Hivemind's own value, then the vault's. Date and time format: `dateFormat` and `timeFormat` of `.obsidian/templates.json` (the core Templates settings). Folder templates: `folder_templates` of the Templater plugin (`.obsidian/plugins/templater-obsidian/data.json`, entries of `folder` and `template`), unless the plugin has `enable_folder_templates` set to false; a folder Hivemind lists keeps Hivemind's template. The template folder keeps its earlier rule (Hivemind, then `templates.json`). The Rust command `obsidian_setting` takes a new name `templater.json` for the plugin file (`obsidian_rel` in `studio.rs`) with the same rules as the other plugin files; the placeholder text in Notebook settings shows the format in use.
- **Where it applies:** a new page made by Ctrl+N, the notebook tree's New page, or the palette's Create row (`newPage` and `createNamedPage` in `actions.ts`, through `folderStart`). A page made with "New page from template" uses the template picked there (its questions are asked too; cancelling leaves the dialog open and makes no page). Daily, weekly and monthly pages use their own template, not a folder template. If the folder's template page is missing the page is made empty and a toast says so. `{{title}}` and `tp.file.title` are the name the page got (`Name 2` when `Name` was taken).
- **Moved code:** `expandTemplate` and `TemplateContext` moved from `daily.ts` to `templates.ts`, and `placeCursor` from `dailyActions.ts` to `placeCursor.ts` (still re-exported there) so `actions.ts` can use it without an import cycle.

### Tests

- `templates.test.ts` (30): variables and formats at a fixed Sunday 22 November 2026, `{{yesterday}}` and `{{tomorrow}}`, no second expansion, offsets (days, negative, ISO durations, month clamp), tomorrow, yesterday and weekday for both week starts, a periodic date base, `tp.file` and `tp.frontmatter` calls, cursor numbering, a list of unsupported calls left as written with a sentinel proving nothing runs (`globalThis`, `<%*`, `tp.user`, nested expressions, reference dates, a fractional offset), `tp.file.creation_date` without a creation time, white space trimming, prompt and suggester listing, defaults and replies, a reply that looks like a tag, settings resolution and patching, folder matching, front matter splitting and merging (page wins, lists join, block made, one change for an empty page, cursor inside the page's properties, unreadable YAML on either side).
- `templateActions.test.tsx` (22): inserting into a real editor view (one undo step, selection replaced, caret from the cursor call, front matter merged and undone together, questions asked and answered, cancel changes nothing and asks no more, unsupported calls reported once and not run, `tp.frontmatter` and `tp.file.folder` from the page, vault date format, read-only page and a missing template), folder templates (deepest folder, none, a missing template warns, Templater plugin fallback and Hivemind precedence, questions and cancel), settings resolution through `loadNotebookInfo`, the dialog host (order, Enter answers with the default, suggester picks a value, Escape and Cancel cancel), and pages made through `newPage`, `createNamedPage` and `newPageFromTemplate` (template text, next free name, cancel makes no file).
- `CodeEditor.power.test.ts`: `Mod+Alt+T` opens the picker for a Markdown file tab and does nothing in a note, a read-only page or a text file.
- Review fixes (c375cb2): regression tests in `templates.test.ts` (front-matter-only page, time of day kept, caret after a trim, picker labels), `templateActions.test.tsx` (isolated undo step, daily and period dates on insertion, the week start through insertion, daily pages, folder templates and new page from template), `CodeEditor.power.test.ts` (loose file) and `PopoutApp.test.tsx` (pop-out hosts).
- Rust: `the_obsidian_settings_read_reaches_only_the_named_files` (renamed from `..._the_three_files`) also reads the Templater plugin file.

### Not done

- Questions in daily, weekly and monthly pages: a template with `tp.system.prompt` or `tp.system.suggester` used for those pages takes the default (the first value for a list) without asking, because the pages are made from the calendar and the quick capture window with no dialog. Calls left as written there are not reported in a toast.
- Templater parts outside the list: `tp.date.now` with a reference date, `tp.file.path`, `tp.file.last_modified_date`, `tp.file.include`, `tp.file.move`, `tp.web`, `tp.user`, `tp.hooks`, `<%*` script blocks, `tR`, the file-templates (regex) setting and "trigger on file creation" for pages made outside Hivemind. `throw_on_cancel` and `limit` are accepted and ignored: a cancel always cancels the whole insertion.
- Core Templates variables other than the list, and date offsets in the core syntax (`{{date+1d}}` is not a thing in Obsidian's core Templates; Templater's calls are the offsets).
- `tp.file.creation_date` is not available when inserting into an existing page (Hivemind does not read the page's creation time), so that call stays as written there.
- Moment tokens beyond those `formatDate` knows (for example `LL`, `x`, `Do`) are unchanged by this stage.
- The `tp.file.folder` result for a page at the top level (empty name, `/` for the path) is from Templater's documentation, not checked against a vault.
- Insertion into a page open in Reading mode, a note (Living Memory) or a text file; the picker is for Markdown file tabs in an editor.

### Needs the running app

The palette entry and `Ctrl+Alt+T` in Live and in source mode (picker, focus returning to the page, caret after the insert, one Ctrl+Z), the question dialogs over the picker and over "New page from template" (focus, Enter, Escape, a long suggester list, a multi-line prompt with Ctrl+Enter), Notebook settings "Templates" (rows, placeholders showing the vault's formats and folder templates, saving, removing a row), a real vault with the Templater plugin's `folder_templates` and core `templates.json` formats, Ctrl+N and the tree's New page in a folder with a template (cursor placement, page name in `{{title}}`), the toast for unsupported calls, and a page whose front matter is rendered by the properties panel while a template merges into it.

## Stage G: what was built

### The type map (`src/features/notes/propertyTypes.ts`)

- **Types:** `text`, `multitext` (shown as "List"), `number`, `checkbox`, `date`, `datetime` ("Date and time"), and the fixed `tags` and `aliases`. `cssclasses` is fixed as `multitext`, as in Obsidian. Names are matched as written.
- **Where it is kept and the precedence** (`resolveTypes`, `loadTypes`): the notebook's sidecar `propertyTypes` (`.hivemind/notebook.json`, `{ "name": "type" }`) wins over a vault's `.obsidian/types.json`, and a fixed name keeps its fixed type over both. A name with no entry keeps the old behaviour: the panel guesses from the value (`guessType`) and queries compare as before. An unknown type name or a damaged `types.json` adds nothing.
- **Write rule:** Hivemind writes only the sidecar. `setPropertyType` calls the Rust command `notebook_property_type_set` (`sidecar::set_property_type`), which merges that one key into `propertyTypes` under the sidecar write lock, so two changes at once keep each other. It never writes `.obsidian/types.json`: the earlier rule that Hivemind does not write into `.obsidian` stands, so a type changed in Hivemind does not show in Obsidian and a type set in Obsidian is read the next time the map loads (the app does not watch `.obsidian`). The doc's earlier wording for a plain folder (sidecar) and a vault (`types.json`) became "read both, write the sidecar".
- **Rust:** `obsidian_setting` accepts the name `types.json` (`OBSIDIAN_FILES` in `studio.rs`, read-only, 64 KB, no links). The index `VERSION` is unchanged (no schema change).
- **Query maps:** `typesFor(notebooks)` merges the maps of the notebooks a query reads (every notebook when it names none); a name counts only when the notebooks that type it agree. It never throws.

### The Properties panel (`PropertiesPanel.tsx`)

- **Editors by type:** text (and a `[[link]]` with Open), number input, checkbox, date picker, date and time picker (`datetime-local`, written as `YYYY-MM-DDTHH:mm`), and chips for list, tags and aliases (Enter or a comma adds, the x removes, tags drop a leading `#`).
- **Property type menu:** a select on each key sets its type for the whole notebook and saves at once, with a toast. A key with no type shows the guess as a disabled first option (for example "Text (guessed)"); choosing any real type, the guessed one included, saves it. `tags` and `aliases` are disabled. The menu, the Add button and the add form's type are disabled until the notebook's map has loaded, so a typed key is never treated as untyped. Adding a property with a name that has no type gives that name the chosen type for the notebook (as Obsidian does); a name that has one uses it and the form follows it.
- **Mismatch:** a value that does not fit its key's type (a quoted `"2026"` under Number, a list under Text, `yes` under Checkbox, a non-list under List, a bad date) is shown as written in a plain text box with a warning icon and a note under the row. The page is not rewritten; typing a fitting value writes it. Leaving a box without editing writes nothing, but Enter writes the text as the type reads it even when the text is unchanged, so a value stored as `"2026"` under Number is repaired by entering 2026 and pressing Enter. The box is keyed on its editor type as well as its value, so a change of type never keeps the old type's text (a date and time with seconds shown as Text keeps its seconds). An empty value fits every type.

### Typed values in queries

- **JSON queries (`index_query`):** `Query` has `types` (key to type) for the keys the conditions and sorts read; `matches_typed`, `typed_number` and `date_value` in `notes_index/structured.rs` compare by it: text kinds as lower-case text (so `001` is not `1` and `10` sorts before `9`), `number` as a number, `checkbox` as false before true, `date` and `datetime` by moment. A value that does not parse under its type falls back to lower-case text, after the ones that do in a sort. The webview adds the types in `runQuery` (it loads them with `typesFor` when the query has a condition or a sort, and sorts again with `sortRows(rows, sort, types)`); the field is left out when no key is typed.
- **Table and board edits:** a cell written from a saved query or a Base table (`setPageCell`) and a card dropped on a board column read the text by the destination notebook's type (`valueForType`): `1e3` in a Number column is the number 1000, `12` in a Text column stays text, a checkbox column takes `true` or `false` in any case, a List column splits at commas. A key with no type keeps the old reading (`fromText`).
- **Bases:** `runBase` loads the notebook's map and passes it to the index query and to the client side filter (`evalFilter`, `keeps`) and sort (`sortBase`). `file.*` properties and formulas are not typed.
- **DQL:** `runDql` loads the map of each notebook in the answer and `pageScope(page, types)` reads front matter values through `typedValue`: a text kind stays text (so `2026` is not a number and `true` is not a boolean), a checkbox is a boolean whatever its case, a number accepts exponent notation. Inline fields are not typed. A link stays a link.

### The properties list (`PropertyTypeFields.tsx`)

- **Where:** Notebook settings, under "Templates". It lists each front matter key the index has for the notebook with its type (a select that saves at once) and the number of pages that have it, most used first, up to 2,000 keys. A key with no type reads "Not set".
- **Index:** `structured::property_keys` and the command `index_property_keys(notebook)` (`SELECT key, COUNT(DISTINCT page) FROM props`). The index keeps at most 50 properties a page and flat keys only.

### Tests

- `propertyTypes.test.ts` (9): resolution (sidecar over vault, unknown types, fixed names, names as written), the guess, loading with a damaged vault file, writing the sidecar and refusing a fixed name, the merge across notebooks, the key list, typed numbers and ordering, and the mismatch messages.
- `PropertiesPanel.test.tsx` (10, 4 new): editors by type from the sidecar, a vault file and the guess, mismatch notes with the page unchanged and then fixed, the type menu writing the sidecar and no page, fixed tags and aliases, and a new property's type for the notebook.
- `PropertyTypeFields.test.tsx` (3): the key list with types and counts, a type saved at once, an empty list and an index error.
- `queries.test.ts`, `bases.test.ts`, `dql.test.ts`: typed sorting and conditions (10 after 9 as a number, before as text, dates, checkboxes, text `001`).
- Rust: `a_property_type_decides_how_values_compare`, `property_types_order_a_query_and_the_key_list_counts_pages` (a real index), and `types.json` in `the_obsidian_settings_read_reaches_only_the_named_files`.

### Not done

- Writing `.obsidian/types.json`, so a type set in Hivemind is not seen by Obsidian. Renaming a property across pages is not part of this stage (the doc did not include it). Removing a type (back to "guess") has no control; the type menu only sets one.
- Typing of inline fields, `file.*` properties and Bases formulas. Grouping in a base sorts its groups untyped.
- The Properties form of the new note dialog (`PropertiesForm.tsx`) does not know the map yet.
- A query over several notebooks that type the same name differently compares that name untyped.
- The type map is read each time a query runs (two reads a notebook), with no cache.

### Needs the running app

The look of the type select, chips and warning note in the dark theme and at a narrow width, the native date and `datetime-local` pickers, a real vault's `.obsidian/types.json` showing in the panel and in queries, Notebook settings with a notebook of many keys, and queries, bases and Dataview blocks refreshing after a type change (the `property-types` and index queries are invalidated).

## Stage H: what was built

Bases formulas, typed filter expressions, summaries and the `list` view. Embedding a base in a page is Stage I (built).

### The expression language (`src/features/notes/basesExpr.ts`)

- **Grammar:** numbers, strings in single or double quotes, `true`, `false`, `null`, lists `[a, b]`, properties, `+ - * / %`, `== != > < >= <=`, `&& || !`, unary `-`, parentheses, `x.method(args)`, `x.field` and `x[index]`. `&&` and `||` return an operand, as in JavaScript. A source is at most 2,000 characters and nests at most 64 levels. It is a fixed grammar and a fixed function list: nothing is evaluated as JavaScript, and `constructor` or `__proto__` read as missing properties.
- **Properties:** a bare name and `note.name` or `note["a b"]` are the page's front matter or inline field (typed by Stage G: a `number` property is a number, `checkbox` a boolean, `date` and `datetime` a date, `multitext`, `tags` and `aliases` a list, `text` stays text so `"001"` does not equal `1`; with no type a value is a number or a boolean when it looks like one, otherwise text). `file.name`, `file.basename`, `file.path`, `file.folder`, `file.ext`, `file.mtime`, `file.ctime` and `file.size` come from the index row. `formula.name` and `formula["name"]` read another formula, with a cycle named as an error. `file` alone is a link to the page.
- **Functions as built:** global `if` (lazy), `now`, `today`, `date`, `duration`, `number`, `list`, `link`, `min`, `max`. Methods on any value: `isTruthy`, `isType`, `toString`, `isEmpty`. Text: `contains`, `containsAll`, `containsAny`, `startsWith`, `endsWith`, `lower`, `upper`, `title`, `trim`, `replace` (plain text, every occurrence), `repeat`, `reverse`, `slice`, `split` and `length`. Numbers: `abs`, `ceil`, `floor`, `round(digits)`, `toFixed`. Dates: `date()`, `time()`, `format(moment tokens)` (the `formatDate` of `daily.ts`), `relative()` and the fields `year`, `month`, `day`, `hour`, `minute`, `second`, `millisecond`. Lists: `contains`, `containsAll`, `containsAny`, `join`, `reverse`, `slice`, `sort`, `unique`, `flat`, `sum`, `mean`, `min`, `max`, `length`, and `filter`, `map` and `reduce` with `value`, `index` and (reduce) `acc` in scope. Durations: the fields `years` to `milliseconds` as the whole duration in that unit (`(now() - file.ctime).days`). File: `file.inFolder`, `file.hasProperty`, `file.asLink`.
- **Dates and durations:** a date is local time. `date + "1M"`, `date - "2w"`, `date + duration("1 year and 2 months")` move it by the calendar (`dqlDates.addDur`; `M` is a month and `m` a minute, parsed by `parseDuration`, which wraps `parseDur`). `date - date` is a duration (shown as `1 week, 2 days`). A date and a text that reads as a date compare as dates, so an untyped `due < today()` works.
- **Comparison rule:** numbers by value, text without regard to case (the index's rule), booleans, dates and durations by value, lists by items. Values of different kinds are unequal and not ordered, so `1 == "1"` is false and `1 < "a"` is false. A missing property is null and `null == null`.
- **Budget:** one row's evaluation (all its formulas together) has 200,000 steps (nodes run and list items made), so nested `filter`, `map` and `reduce` end with the cell error "The expression is too large to compute"; a text longer than 100,000 characters is an error, and `repeat` needs a finite whole count of at most 10,000 characters of output.
- **Sort order:** `compareVal` orders by kind first (null, booleans, numbers and durations, dates, text, links, lists) and then within the kind (NaN last), so it is transitive and a sort or limit gives one answer.
- **Errors:** an error is an `ExprError` with a short message: a cell shows `Error: Division by zero` (at most about 70 characters), never throws into React. A formula that does not parse is shown the same way and named in the "not supported" note. In a filter an error makes that page not match. `Unavailable` (a subclass) is for what a Base does not have: `file.tags`, `file.links`, `file.hasTag()`, `file.hasLink()`, `this`, and a function or method outside the lists above. A filter that needs one decides nothing for any page (it keeps all, as the other unsupported filters do), the view names it and says the results can be wider (`staticProblems`). That includes `file["tags"]` and an unavailable value read through a formula (`formula.x` or `formula["x"]`, found when the base is read).

### Filters, sorts and columns (`bases.ts`)

- **Two forms of a filter:** a comparison of one property with a literal, `file.hasTag(...)` and `file.inFolder(...)` keep their Stage E forms (`parseSimple`: the index answers them, with the property type). Any other filter string that parses becomes an expression leaf (`Expr` kind `x`, `parseExpr`) that is run over the rows with the formulas and the property types (`evalFilter(node, row, types, formulas)`). A filter that cannot be read at all is still kept in the file and named, with the parser's message.
- **Formulas as columns:** `compileView` carries the base's `formulas`; a `formula.x` column is drawn from `cellText(row, id, formulas)`. A column that names no formula and a formula that does not parse are named in the note. A column header is the `displayName` from the base's top-level `properties:` (keyed `formula.name` or the property name) when set, otherwise the formula's name (`score`) or the property's key; a file property keeps its id (`file.name`). Cards and list labels use the same rule.
- **Sort and group by a formula:** `sortBase(rows, sort, types, formulas)` sorts by the computed value (`compareVal`), a row with no value or an error last; `groupRows(rows, by, formulas)` groups by its text. Both run over the rows (the index does not sort by a formula). A formula that the base does not define is still "not applied".
- **File properties:** `file.ctime`, `file.size` and `file.basename` are columns, sorts and expression values. The index row (`index_query`, `structured::QueryRow`) gained `ctimeMs` and `size` (no schema change, both already stored). `file.tags` and `file.hasLink` stay unavailable.

### Summaries (`basesSummary.ts`, `summaryRow` in `bases.ts`)

- **Where:** `summaries:` in a view maps a property to a summary name (`price: Sum`, `formula.ppu: Average`). `Table` draws a footer row (`tfoot`, "Summary" under the page column) with each value named by its summary (`Average 4`, `Sum 16`; the canonical built-in name, or the custom name) when any column has one, over the rows shown, so a filter, a limit or a group changes it (a grouped view has a footer for each group). Cards and the list view show none.
- **Built in (any case):** `Count` (rows), `Sum`, `Average`, `Min`, `Max`, `Median`, `Range`, `Stddev` (population), `Empty`, `Filled`, `Unique` (distinct non-empty values, text without regard to case), `Earliest`, `Latest`, `Checked`, `Unchecked`. Number summaries read the number values only; with none they are empty text (`Sum` is 0). `Range` of dates is a duration. `Earliest`, `Latest` and `Range` also read text that is a day.
- **Custom:** a top-level `summaries:` map of a name to a formula that reads the column as `values` (`values.sum() * 2`, `values.filter(value > 1).length`), used by name in a view. An unknown name or a custom formula that fails is named in the note, and a failing one shows a short error in the footer.

### The list view

`type: list` is drawn as a bulleted list: a link to the page, then each property of `order` (not `file.name`) as a muted label and its value. The view's filters, sort, limit and grouping apply as for a table (`PageList` in `QueryView.tsx`). A list whose `order` is only `file.name` shows links only, even when it filters or sorts by a property: the resolved column list is passed in, with no fallback to inferred columns.

### Editing and round trip

The controls (Edit view) have a Summaries field (`property: Name, ...`), a list of the base's formulas with Remove, and a Save formula row. `setFormula`, `removeFormula` and `setSummaries` in `bases.ts` use the same text surgery as the other edits: only the bytes of the changed node are written, unknown keys, comments, key order and line endings stay, and an edit that would not read back as meant, or would lose a comment or touch an anchor, is refused with a reason and the text is left alone. A formula must parse and its name must be a plain key.

### Tests

- `basesExpr.test.ts` (25): grammar and precedence, syntax errors with their place, no JavaScript, properties by type, file properties, every function group, `if` laziness, `filter`, `map`, `reduce`, dates and durations (calendar months, units, relative, format), comparison rules, errors per formula, cycles.
- `basesSummary.test.ts` (7): every summary kind with empty, mixed and date values, case of names, custom summaries and their errors.
- `bases.formulas.test.ts` (25): formula columns with an error cell, formula filters, sorts and groups, typed filter comparisons (numbers, text `001`, dates, booleans, lists), file properties, unavailable data, summary rows, the list view, and the edits with a round trip of a file holding unknown keys, comments and CRLF.
- `bases.test.ts` and `FileTab.base.test.tsx` updated for the supported subset; new tab tests draw a formula column with a footer and a sort, the list view, and add a formula from the controls (and refuse a bad one).
- Rust: `a_saved_query_reads_inline_fields_as_properties_and_front_matter_wins` checks that a row carries `ctimeMs` and `size`.

### Not done

- `file.tags`, `file.links`, `file.hasTag()` inside an expression, `file.hasLink()`, `this`, and the `map` view stay unsupported. A plain `file.hasTag("x")` filter still works through the index.
- No regular expressions, `html`, `image`, `icon` or `escapeHTML`, objects, or `file(path)`.
- Formula and summary controls add and replace; there is no control for custom (top-level) summaries, which are edited in Source. The Columns field is still where a new formula is shown as a column.
- A sort or group by a formula runs over the 1,000 rows the index returns, so a notebook of more pages says the results may be incomplete.
- A custom summary has no `values` of other columns, and a summary is not computed for Cards.
- A `.base` formula that Obsidian reads as a different type (for example text compared case-sensitively with `==`) can differ: here text compares without regard to case, as the index does.
- Embedding (`![[x.base]]`) was built in Stage I.

### Needs the running app

The look of the footer row, the list view and the formula controls in both themes and at a narrow width; a real vault's `.base` files with formulas written in Obsidian (their date and duration forms); a notebook large enough to hit the 1,000 row note with a formula sort; and a `.base` edited in Hivemind and then opened in Obsidian.

## Stage I: what was built

Embedding a base in a page. This closes OBS-2: Stages A to I are built.

### Syntax and drawing

- **Embeds:** `![[Books.base]]` draws the base's first view; `![[Books.base#List]]` draws the view named `List` (matched without regard to case). The file is found in the page's notebook: `baseFile` in `BaseEmbed.tsx` tries the page's folder first (`Projects/Plan.md` embedding `![[Books.base]]` gets `Projects/Books.base` before `Books.base`), then `findFile` (the root, then any folder by suffix). A name or view with underscores (`![[_Archive_.base#By _Status_]]`) is recognized in Reading from the paragraph's source span, because Markdown has already turned the underscores into emphasis. A `|label` after the target is ignored. An embed is block level, as for PDFs and drawings: a line that holds only the embed, at the top level or in a list item or quote. Inside other text it stays text.
- **Fence:** a ` ```base ` fence holds the `.base` YAML and draws its first view. It has no file, so it has no Open base button.
- **Parsing:** `parseEmbed` (`src/features/editor/rich/parse.ts`) returns `{ kind: "base", file, view?, target }`. A name that only contains `.base` (`Notes.based`, `a.base notes`) is still a page embed.
- **Reading:** `walkEmbeds` (`reading.ts`) turns the embed into `div[data-base-embed]` and `PageView.tsx` draws `BaseEmbed` for it and for a `language-base` fence.
- **Live:** `blocks.ts` draws the lone embed and the fence with the existing `DataviewWidget`, through the page's `renderQuery`, with two new languages: `base` (the source is the YAML) and `baseEmbed` (the source is the target). The `RichContext` gained no member (only the `QueryLang` type), so `latestRich` forwards it as before; `latestRich.test.ts` checks both languages. `richPage.tsx` resolves the file from the page's notebook, files and folder. The widget shows the line as typed under the cursor, as for a `dataview` block. A lone embed's widget compares the refresh stamp (`richRefresh`, sent when the notebook's files change), so a base that was missing is drawn once the file is created.
- **`BaseEmbed` (`src/features/notes/BaseEmbed.tsx`):** reads the base (an open tab's unsaved text if the file is open, else the file), parses it with `parseBase`, picks the view and draws `BaseBody` (exported from `BaseView.tsx`) with the new props `fixed` (the view index: no view picker, no Add view) and `onOpen` (the Open base button, which opens the `.base` tab).

### Behaviour

- **Read-only definition:** `readOnly` is on, so there is no Edit view panel and nothing writes the `.base` file. **Cells and boards behave as in the Base tab:** a table cell edit writes the page's property (`useWriteProp`) and a card move works as it does there, because the same `Table` and `Cards` are drawn. This is the rule the design doc did not state; it follows Obsidian, where an embedded base is editable.
- **Refresh:** the file is watched with `watchPage` (saved changes on disk and unsaved text in an open tab, 300 ms), and the answer runs under `INDEX_KEY`, so it is read again when the index changes. A view that changes while the file is read again shows "Loading the base" or "Running the view" briefly.
- **Errors, in plain text:** no base of that name ("No base named X is in this notebook."), a file that cannot be read, a text that is not a base ("This base cannot be shown: ..."), an unknown view ("X has no view named Y. Its views: A, B."), and a page that is not in a notebook. None throws. The Open base button is offered with the file errors.
- **No loop:** a base's answer is a list of links and cells, never an embed, so a base that lists the page that embeds it shows a link to that page and nothing is drawn twice. A page embedded in another page (`renderEmbed`) draws its base embeds the same way.
- **`this` is not available.** Obsidian lets an embedded base read `this.file` (the embedding page). Stage H leaves `this` unavailable (a filter that needs it keeps all pages and says so), and Stage I does not change that. A base that uses `this` shows the same "not supported" note as in its tab.
- **Exports:** HTML and PDF from Reading copy the drawn DOM, so the table is exported as drawn, without the Open base button (`eager`). `stillDrawing` in `printPage.tsx` waits for "Loading the base" and "Running the view" to finish. A wide table prints whole: the print rules in `App.css` remove the scroll clipping of `.base-embed` and let headers and cells wrap. Word (`exportDocx.ts`) is unchanged: an embed shows as its target name in italics (counted with the embedded pages) and a `base` fence as a code block.

### Tests

- `src/features/editor/rich/parsing.test.ts`: both embed forms, the view as written, the label dropped, `Notes.based` still a page.
- `src/features/editor/rich/baseEmbed.test.ts` (5): Live draws a lone embed, an embed in a list item and a quote, a fence at top level and in a list item, shows the line under the cursor, stays text where blocks are not run and inside other text.
- `src/features/notes/BaseEmbed.test.tsx` (8): Reading draws the first view found by name without edit controls and with Open base; a named view in any case and an unknown view naming the views; a missing base, an invalid base and a loose file; a fence; refresh on a file change on disk and on an open tab's unsaved text; refresh on an index change; no loop; no Open button in an export copy.
- `src/features/editor/latestRich.test.ts`: `base` and `baseEmbed` pass through `renderQuery`.

### Not done

- `this` in an embedded base (see above); the `map` view; embedding a base in a `.canvas`.
- An inline `![[x.base]]` inside a sentence stays text. Only a line of its own is drawn.
- A base in an embedded page is drawn in Live and Reading through the same component, but a base embed inside a page embedded in Live was not exercised in the running app.
- The Word export does not draw the base.

### Needs the running app

The look of an embed (the frame, the table width inside a narrow page, in both themes); editing a cell and moving a card from inside a page; a `.base` edited in its own tab while a page that embeds it is open beside it (the 300 ms refresh); a PDF and an HTML export of a page with a base, and that the table is complete in the file; a real vault's `.base` files with several views and `#View` names with spaces.
