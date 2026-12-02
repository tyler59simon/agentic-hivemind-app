# OBS-1: Obsidian daily use

Read [md-1-markdown-blocks.md](md-1-markdown-blocks.md) and [phase-4a-index-search.md](phase-4a-index-search.md) first. On 2026-12-02 the user set the priority to Obsidian parity plus a Markdown and PDF suite. MD-0 and MD-1 are done, so Markdown is the only page format. OBS-1 closes the gaps a daily Obsidian user hits first: previews of links, aliases, search operators, the quick switcher, tags and the counts in the status line.

## Scope

1. Hover preview of `[[links]]`, reusing `HoverPreview.tsx`.
2. Front matter `aliases` in link resolution, completion, the quick switcher and unlinked mentions.
3. Search operators (stage B, built; `fts_query` still serves unlinked mentions): `path:`, `file:`, `tag:`, `line:`, `section:`, `[prop:value]`, `-`, `OR` and `/regex/`.
4. A quick switcher that creates pages, jumps to headings and blocks, and lists recent pages first.
5. Nested tags and page tag rename.
6. Word, character and selection counts in the status line.
7. A Link button on unlinked mentions.
8. Tags drawn and clickable in Live and Reading.

## Audit of what exists

Read on 2026-12-02 against `main` at `f8dc5cf`.

### 1. Hover preview

- **Exists:** `src/features/preview/HoverPreview.tsx` previews Living Memory notes (`PreviewCard`, keyed by a note ref) and the graph's page cards. Both are fixed cards with `pointer-events: none`. Live draws `[[links]]` as `cm-wikilink` spans with `data-wikilink` (`src/features/editor/livePreview.ts`); Reading draws `a.wikilink` (`src/features/notes/PageView.tsx`, `src/features/viewer/remarkWikilinks.ts`). Neither shows anything on hover except a `title` hint.
- **Gap:** no preview of a notebook page; the link markup does not carry the heading or block (`clickTarget` drops it, because opening a page does not need it).
- **Obsidian:** the Page preview core plugin shows the target page after a short rest of the pointer. In the editor it needs Ctrl (Cmd on macOS) held; in Reading it shows on a plain hover. `[[Page#Heading]]` and `[[Page#^block]]` show that part. A page that does not exist shows nothing.
- **Files:** `HoverPreview.tsx`, `PageView.tsx`, `CodeEditor.tsx`, `livePreview.ts`, `remarkWikilinks.ts`, `src/lib/note.ts`.

### 2. Aliases

- **Exists:** the Rust scanner reads front matter `tags` and the flat properties (`notes_index/props.rs`, table `props`), so `aliases` was stored as property rows but nothing used it. Link resolution is one function, `resolveLink` in `src/features/links/resolve.ts`, over a `PageEnv` that `buildEnv` makes from the index's page list (`src/features/links/env.ts`). Completion is `wikilinkSource` in `CodeEditor.tsx`, fed `titles()` from the notebook's file list in `FileTab.tsx`. The switcher is the notes mode of `src/features/palette/Palette.tsx` (`fuzzy` over the page name). Backlinks and unlinked mentions come from `index_links` (`notes_index/commands.rs`, `query::incoming`, `query::unlinked`); the webview keeps the links its resolver sends to the page (`confirmBacklinks`).
- **Gap:** none of these knew an alias. `props` rows are capped at 50 per page and keep key case, so they are not a safe source.
- **Obsidian:** `aliases` (a list) or `alias` (one string) in the front matter. Obsidian offers aliases in `[[` completion and the switcher and writes `[[Page|Alias]]`; it does not resolve a typed `[[Alias]]` by itself. The user asked for resolution, so Hivemind does resolve it.
- **Files:** `notes_index/links.rs`, `extract.rs`, `schema.rs`, `writer.rs`, `query.rs`, `commands.rs`, `src/lib/noteindex.ts`, `env.ts`, `resolve.ts`, `CodeEditor.tsx`, `FileTab.tsx`, `Palette.tsx`.

### 3. Search operators

- **Exists:** `fts_query` quotes every word and phrase, so `-`, `OR`, `NEAR` and `:` are plain text by design (test `operators_quotes_and_punctuation_are_only_text`). Filters live outside the query string: `Filters` (notebook, folder, tag, kind, modified) from the filter row in `src/features/search/NotesSearch.tsx`. Structured queries over properties are a separate path (`structured.rs`, saved Views). The FTS table has columns `title`, `headings`, `body` and `tags`. Pages store their title, headings, tags and properties; lines of text are not stored per line, only the cut units (`units`).
- **Gap:** no operators. `line:` and `section:` need text with line numbers and heading structure: `units` has headings but not line numbers, so `line:(a b)` (all words on one line) means scanning page bodies of the candidate pages, not an FTS expression. `/regex/` has no FTS form either; it also scans candidates.
- **Obsidian:** `path:`, `file:`, `tag:`, `line:(a b)`, `section:(a b)`, `[prop:value]`, `-term`, `a OR b`, `/regex/`, quoted phrases, parentheses.
- **Files:** `query.rs` (`fts_query`, `search`, `Filters`), `commands.rs` (`index_search`), `src/lib/noteindex.ts` (`queryTerms`, `markWords` read the query the same way and must change with it), `NotesSearch.tsx`.

### 4. Quick switcher

- **Exists:** Ctrl+O is `Palette.tsx` in notes mode: Living Memory notes and every indexed page, fuzzy on the name, files opened from disk newest first. Open pages are not ranked by recency.
- **Gap:** no page creation from a name that matches nothing, no `Page#Heading` or `Page^block` jump, no recent pages (only recent files from disk), no alias match (done in stage A).
- **Obsidian:** typing `#` after a name lists that page's headings, `^` its blocks; Shift+Enter or a "Create" row makes a missing page; an empty query lists recent pages first.
- **Files:** `Palette.tsx`, `src/features/notes/actions.ts` (`createMissingPage`, `openPage`), `headingList` and `blockIds` in `src/features/editor/rich/parse.ts`, `src/workspace/store.ts` (recent tabs).

### 5. Nested tags and tag rename

- **Exists:** tags are flat strings in table `tags` (`#a/b` is stored as the single tag `a/b`; `NotesSearch.tsx` filters by exact tag). `src/features/taxonomy/TaxonomyView.tsx` (the Tags view) lists page tags with counts next to Living Memory's note tags, flat, and manages only the note tags.
- **Gap:** no hierarchy (searching `a` does not find `a/b`, no tree), no rename.
- **Obsidian:** `#a/b` is a child of `a`; searching or clicking `a` includes children; the tag pane is a tree. Renaming is a core-plugin-free community feature (Tag Wrangler); the user asked for it, so a rename rewrites every page that uses the tag, in front matter and in the text.
- **Files:** `notes_index/query.rs` (`tags`, the tag filter), `links.rs` (`front_tags`, `tag_at`), `TaxonomyView.tsx`, `src/features/links/rewrite.ts` and `plan.ts` (the rename plan with hash preconditions is the model for a tag rename).

### 6. Counts in the status line

- **Exists:** `src/features/power/StatusLine.tsx` shows encoding, line endings, indentation, language and size. No word, character or selection counts.
- **Gap:** all three counts.
- **Obsidian:** the status bar shows words and characters; a selection shows the counts of the selection.
- **Files:** `StatusLine.tsx`, `src/features/power/registry.ts` (`editorOf`, to read the selection), `FileTab.tsx`.

### 7. Link button on unlinked mentions

- **Exists:** `Backlinks` in `src/features/links/BacklinksPanel.tsx` lists unlinked mentions with a snippet; clicking opens the page. The index returns the page and a snippet, not the position of the mention.
- **Gap:** no way to turn the mention into a link.
- **Obsidian:** each unlinked mention has a Link button that wraps that text in `[[ ]]`.
- **Files:** `BacklinksPanel.tsx`, `query::unlinked`, `rewrite.ts` (writing to another page needs the hash precondition the rename plan uses), `src/documents/store.ts`.

### 8. Tags drawn and clickable in Live and Reading

- **Exists:** the index sees `#tags` in text; neither Live (`livePreview.ts`, `rich/inline.ts`) nor Reading (`rich/reading.ts`, `PageView.tsx`) styles or links them.
- **Gap:** a tag is plain text.
- **Obsidian:** a tag is a pill; clicking runs a search for it.
- **Files:** `livePreview.ts`, `rich/inline.ts`, `reading.ts`, `PageView.tsx`, `src/features/search/store.ts` (`useNotesSearch`), and the scanner's tag rule (`is_tag_char`, `tag_at` in `links.rs`) as the one rule for what a tag is.

## Stages

| Stage | Contents | Why here |
| --- | --- | --- |
| A | Hover preview of `[[links]]`; aliases in resolution, completion, the switcher, unlinked mentions and backlinks. | Done in this commit. Aliases touch the index schema, so they go first, before B changes the same query file. |
| B | Search operators for notebook pages, and the nested-tag match for `tag:`. | Done, see "Stage B design". One Rust area (`syntax.rs`, `scan.rs`, `query.rs`) and the search UI. `tag:a` includes `a/b`, so the nested-tag rule is fixed here and D reuses it. |
| C | Quick switcher (create, headings and blocks, recent first) and the Link button on unlinked mentions. | Both are small UI over data that exists. The Link button needs the position of the mention, which the switcher does not. |
| D | Tags drawn and clickable in Live and Reading, the nested tag tree, tag rename, and the word, character and selection counts. | Tag rename is the largest piece (it writes many pages) and may become its own stage D2 after the review of D1 (tags drawn, clickable and nested). The counts are independent and small, so they ride with D1. |

The plan's order for B to D is kept. One change: the nested-tag rule moves from D to B, because `tag:` needs it. If the audit of `line:` and `section:` in stage B shows that the regex and line scans are too slow on large notebooks, those two operators scan only the pages the other terms already matched, and a query made only of them is refused with a message.

## Stage A design

### Hover preview

- **Default:** as Obsidian. Live shows the preview only while Ctrl (Cmd on macOS, `linkClick` in `src/lib/platform.ts`) is held over the link; Reading shows it on a plain hover. The delay is `HOVER_DELAY` (400 ms), the same as the other cards.
- **Where it lives:** `src/features/preview/LinkPreview.tsx`. `useLinkPreview(from, own, follow)` returns `request(target, rect | null)` and the card `node`. `FileTab.tsx` passes `request` to `CodeEditor` (`onPreviewLink`) and to `PageView` (`onPreview`) and renders `node`.
- **Content:** the link is resolved by `resolveLink` (one resolver) with the world `loadEnv` builds. A page is read from the open tab when there is one (unsaved edits show), else from disk, then cut by `section` or `block` from `src/features/editor/rich/parse.ts` and drawn by `PageView` with `nested`, so it looks as Reading does. A heading or block the page lacks shows the start of the page with a note. A memory note shows its `PreviewCard`. Other files (pictures, PDFs, canvases) show their name and "no preview for this kind of file". A missing page shows "No page named X".
- **Heading and block:** Live carries the full target in `data-preview` (`previewTarget` in `src/lib/note.ts`); Reading carries it through the remark node's `dataPreview` property, so `href` and click targets stay as they were.
- **Keys and focus:** Escape closes the card (a capture listener on `window` that does not stop the key). A mouse press outside closes it. The card is not focusable and nothing calls `focus()`. The pointer may move into the card (it scrolls, and its links work) and the card closes 200 ms after the pointer leaves both.
- **Out of scope:** `![[embeds]]` already draw the page; previews inside previews; previews in the graph or backlinks rail.

### Aliases

- **Parsing:** `front_aliases` in `notes_index/links.rs` reads `aliases` or `alias` in any letter case, from a list (`[a, b]` or `- a` lines) or a single string. A single string is one alias, not a comma list. Blank names and repeats (ignoring case) are dropped.
- **Index:** table `aliases (page, alias, key)` with `key` the trimmed lowercase name; schema `VERSION` 6 (the next start rebuilds the index once). `PageRow.aliases` and `IndexedPage.aliases` carry them to the webview, so one page list serves resolution, completion and the switcher. `index_pages` is stale for up to 30 seconds after a front matter edit (the query's `staleTime`).
- **Resolution rule (`resolveLink`):** 1. a page named like the link in the page's own notebook; 2. a page with that name in another notebook; 3. an alias in the own notebook; 4. an alias in another notebook; 5. a memory note. So an exact page name always wins over an alias, in any notebook, and aliases win over memory notes. Two pages with one alias are a tie and show the existing picker. A link names a `#heading`, `^block` or `|text` freely; only the page part is matched. When the caller passes the notebook's file list, aliases of pages not in it are ignored.
- **Completion:** after the titles, `[[` offers each alias with the detail `alias of Page`, and picking one writes `[[Page|Alias]]`. A vault notebook's own link style (`pageLinks`) keeps its titles only; aliases are not offered there yet.
- **Switcher:** a page is found by its name or any alias (`Entry.also` in `Palette.tsx`); a match by alias shows `alias <name>` in the detail and ranks just below the same match on the page's own name.
- **Unlinked mentions:** `query::unlinked` searches the page name and every alias as phrases (names under three letters or digits are skipped) and leaves out pages that link through any of those names.
- **Backlinks:** `query::incoming_named` adds the alias keys to the candidate links; the webview's resolver then confirms each, so a link written with an alias counts and one that reaches another page does not. The rename plan (`index_incoming`) still looks at the file name only: a link written with an alias keeps working after a rename and needs no rewrite.

### Tests

- Rust (`cargo test`): `frontmatter_aliases_in_a_list_a_string_or_the_singular_key` in `links.rs`; `aliases_are_listed_with_the_page_and_count_for_backlinks_and_unlinked_mentions` in `notes_index/mod.rs`.
- Vitest: `src/features/links/resolve.aliases.test.ts`, `BacklinksPanel.aliases.test.tsx`, `src/features/palette/Palette.alias.test.tsx`, `src/features/editor/CodeEditor.alias.test.tsx` (completion and the Live modifier rule), `src/features/preview/LinkPreview.test.tsx` (delay, heading and block, alias, missing page, Escape, pointer into the card, Live and Reading).

### Needs the running app

The delay and placement of the card against a real pointer, Ctrl held while the pointer is already over a link, the card's scrolling and its links, pictures inside a preview (they load through the page's `hmfile` grant), and the index rebuild on first start after the version bump.

## Stage B design

Built on 2026-12-02. Only notebook page search changed. Living Memory note search has its own syntax and still gets the text as typed; when the top bar searches both, the operators apply to the notebook part only (the help says so).

### Grammar as built

- **Words:** all words must match (AND). The last positive word still matches as a prefix, as before. A word ending in `*` is a prefix. Stemming and accents work as before, because plain words stay in the full-text index.
- **Phrase:** `"exact phrase"`. An unclosed quote runs to the end.
- **Exclusion:** `-word`, `-"phrase"`, `-tag:x`, `-path:x`, `-[prop:v]`, `-line:(a b)`, `-/re/`, `-(a b)`. A `-` inside a word (`a-b`) is text, and a `-` followed by a space is dropped. A query of only exclusions lists the pages without the term.
- **OR:** upper case `OR` between terms. AND binds tighter than OR, so `a b OR c` is `(a b) OR c`. An `OR` with nothing on one side is dropped; lower case `or` is a word.
- **Groups:** parentheses, nested up to 6 levels (`MAX_DEPTH` in `syntax.rs`). A `(` deeper than that is ignored and its words join the enclosing group. An unclosed `(` runs to the end and a stray `)` is dropped.
- **`path:`** substring of the page path (folders and file name), `/` or `\` as separator. **`file:`** substring of the file name only. Both ignore ASCII letter case (SQLite `LIKE`); a value with spaces is quoted.
- **`tag:`** `tag:#a` or `tag:a`, case-insensitive, matches `a` and `a/b` but not `ab`. The same nested rule now applies to the tag filter of the filter row (`TAG_MATCH` in `query.rs`), so stage D can reuse it. The tag list in the filter row and the Tags view are still flat.
- **`[prop:value]` and `[prop]`:** front matter property with a case-insensitive key; the value is a substring (ASCII case-insensitive). `[prop]` needs only the key. Properties come from the `props` table, so the 50-per-page cap of that table applies. `[[wikilink]]` text is not read as a property.
- **`content:`** `content:word`, `content:"a phrase"` or `content:(a OR b)`: the page text (the `body` column, which includes heading lines) and not the title, front matter tags or file name.
- **`line:(a b)`:** all terms on one line of the page text; also `line:word` and `line:"a phrase"`. Inside the parentheses there are words, phrases, `-`, `OR`, groups and `/regex/`; other operators are plain text there. Terms match as case-insensitive substrings (not stemmed), as Obsidian does.
- **`section:(a b)`:** the same, over the text under one heading up to the next heading of any level. Text before the first heading is its own section.
- **`/regex/`:** case-insensitive, `^` and `$` at every line, run over the page text. The closing `/` is the first unescaped one followed by a space, `)` or the end, so `/usr/bin` is words, not a regex.
- **Degrading:** `parse` in `syntax.rs` never fails. An unknown operator (`a:b`, `match-case:`), an operator with no value (`tag:`), an unclosed bracket and a regex the engine refuses are read as plain words. Every word and phrase reaches FTS5 inside double quotes, so `"`, `*`, `:`, `^`, `NEAR`, `AND`, `OR` and `-` in user text can never be FTS syntax.

### How a search runs

- `src-tauri/src/notes_index/syntax.rs`: `parse` (text to `Node` tree), `fts_pure`, `fts_expr` (the safe MATCH expression), `positive_words`, `has_operators`, `needs_scan`.
- `src-tauri/src/notes_index/query.rs`: `search_found` and `search_capped` build one SQL statement. Words and phrases joined by AND at the top level are one `MATCH` on the joined index, which keeps bm25 ranking and the marked snippet as before. Every other term is a condition: an `OR` or group of words is one `fts MATCH` subselect, `path:`, `file:`, `tag:` and `[prop]` are SQL, `NOT (...)` is exclusion. The `Filters` of the filter row are ANDed in as before. When the words are not one top-level `MATCH` (an `OR` beside a `tag:`, say), results are ordered newest first and `mark_words` marks the words in a second query.
- `src-tauri/src/notes_index/scan.rs`: `line:`, `section:` and `/regex/` are the SQL function `hm_post`, registered for the one query (this needed the `functions` feature of the `rusqlite` crate already in use, no new crate). It reads the page's `body` and `headings` from the index, not from disk, and is placed after the other conditions so it reads only the pages they let through. The index stores the body line of each heading in the `heads` table (schema `VERSION` 7, the next start rebuilds the index once), so a paragraph that repeats a heading's words does not move a boundary.
- **Scan cap:** 5000 pages per search (`MAX_SCANNED`). A page past the cap is left out of the results, even for an exclusion (`-/re/` never lists a page it did not read): `hm_admit` gives NULL for it, so neither the test nor its negation passes, and its text is not fetched. A page that another branch of an `OR` matches still shows, and `SearchResult.scan_cap` carries the cap so the panel says "read only the first 5000 pages" and suggests `path:`, `tag:` or more words. A query made only of these operators is not refused: it reads the first 5000 pages in index order and says so when it hits the cap. This replaces the "refuse" idea from the audit.
- **Regex engine:** the `regex` crate (1.13, already a dependency). It is linear time with no look-around or back-references, so a pattern like `(?=a)` is not a regex here and is read as words. A pattern over 1 MB compiled is refused the same way.
- **Meaning search:** a query with any operator skips the meaning fusion (pages found by meaning would ignore the operators). The search then reports the meaning state `operators`, and the panel says so instead of showing the model install prompt. Plain word queries fuse as before.
- **Results:** `Hit.matches` (up to 3 per page) carries `line`, `section` (with its heading) or `regex` matches, the matched words marked with the index's marks and the line cut to about 160 characters. The panel shows them under the snippet (`NotesSearch.tsx`, `ResultRow.matches` in `groups.ts`).
- **UI:** a "?" button in the search panel (`src/features/search/SyntaxHelp.tsx`) lists the operators and says Memory notes keep their own syntax.

### Tests

- Rust: parser tests in `syntax.rs` (each operator, negation, OR, groups and the depth limit, quotes, malformed input, FTS quoting of `"`, `*`, `:`, `^`, `NEAR`, `AND`); `scan.rs` (line, section, regex, marks, the cap); `notes_index/mod.rs` `operators_path_file_tag_property_and_exclusion_and_or`, `line_section_and_regex_read_the_pages_the_rest_of_the_query_lets_through`, `the_scan_of_page_text_is_capped_and_says_so`. `-word` now excludes, so `nothing_the_user_types_can_break_the_query` was updated.
- Vitest: `src/features/search/NotesSearch.operators.test.tsx` (the help, matches drawn, the cap note).

### Not done

- `match-case:` and `ignore-case:`: skipped. FTS is always case-insensitive, so honouring them would need a second pass over every candidate; they are read as plain words.
- Regex flags and look-around; `/regex/` is case-insensitive only.
- Non-ASCII case folding in `path:`, `file:` and property values (SQLite `LIKE` folds ASCII only).
- Operator autocompletion (out of scope), and `tag:` in the filter row's list as a tree (stage D).
- Memory notes: they get the query as typed, so `tag:x` or `-word` are plain text to Living Memory and its results are not filtered by the operators.

### Needs the running app

The "?" popover layout in the real panel, the feel of `line:`, `section:` and `/regex/` on a large notebook (the cap is 5000 pages; timing is untested above the test corpus), the cap note, and that typing a half-written operator (`line:(a`, `/(`, `[st`) never shows an error toast.
