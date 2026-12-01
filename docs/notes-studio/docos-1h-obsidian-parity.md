# DOCOS-1H: Obsidian parity

Read [phase-3d-embeds-drawing.md](phase-3d-embeds-drawing.md) first. This document covers five features Obsidian users expect: block transclusion, bookmarks, named workspaces, CSS snippets and Bases. It holds the decisions, what each stage ships and what stays out. Stages A to D are built; E is planned.

## Decisions

The user decided these on 2026-12-01.

- **Bases:** a `.base` file is an Obsidian-compatible YAML subset. Formulas and expressions Hivemind does not support are kept in the file and never dropped.
- **Bookmarks:** one sidebar section. Bookmarks of notebook items live in the notebook's sidecar under the key `bookmarks`. Memory notes, memory searches and loose files live in `app_data/bookmarks.json`.
- **Named workspaces:** a workspace saves the main window, with pop-out tabs folded in the way quit does. Restoring a workspace never recreates pop-outs. Workspaces are stored in `app_data/workspaces.json`.
- **CSS snippets:** one app-wide folder, `app_data/snippets/`. The user turns each snippet on or off in Settings > Appearance. An enabled snippet is injected as an inline style element.

## Stages

### A. Block transclusion (built)

`![[Page#^id]]` shows the paragraph or list item that ends with `^id`. Every page embed (a heading, a block or a whole page) also redraws when the embedded page changes.

- **Block ids:** a block id is whitespace, `^`, then letters, digits or hyphens, at the end of a paragraph. `block(text, id)` in `src/features/editor/rich/parse.ts` finds it with the same Markdown parser `section()` uses, matches ids without regard to case, and returns the block without the id. For a list item it returns the whole item with its nested children. A paragraph that is only `^id` names the block before it, which is Obsidian's form for tables, quotes and code blocks. A missing id shows "has no block ^id", as a missing heading does.
- **Renderers:** Live (`EmbedWidget`), Reading (`Embed` in `PageView.tsx`, with `data-block` set by `remarkEmbeds`) and the rich `.hmdoc` editor (`src/features/rich/views.ts`) all use `block()`.
- **Showing the id:** Live shows a trailing `^id` dimmed (`cm-block-id`). Reading hides it.
- **Refresh:** `watchPage` in `src/documents/watch.ts` calls back, after a 300 ms pause, when the page's unsaved text changes in the documents store or when `files-changed` names the page or a folder holding it. `RichContext.watchEmbed` resolves an embed's target and uses it. A Live embed asks the editor to redraw with `richRefresh`; a Reading embed reads the page again. Each embed holds one subscription and drops it when it is removed. A page that embeds itself is not watched. The recursion guard is unchanged: an embed inside an embed shows as a link.
- **Completion:** after `[[Page#` the editor offers that page's headings, and after `[[Page#^` its block ids. It reads the page the way an embed does. No index changed.

### B. Bookmarks (built)

A Bookmarks section in the Notes sidebar, between the Tasks/Views/Tags rows and the memory tree. It looks like a notebook section, collapses, and is hidden while there are no bookmarks.

- **Kinds:** `file`, `folder`, `heading`, `block`, `search` and `note`. A bookmark is `{ kind, title, notebook?, path?, sub?, query?, ref? }` (`src/lib/bookmarks.ts`): `sub` is the heading text or the block id, `query` the search words and `ref` a memory note (`domain:id`). Two bookmarks are the same when everything but the title matches, so adding twice keeps one.
- **Where they live:** items of a notebook go in that notebook's sidecar under `bookmarks` (`.hivemind/notebook.json`), so they travel with the folder. A sidecar item carries no notebook id: a registration id changes when the folder is added again or opened on another machine, so on read every item takes the id of the notebook that holds the list, and a stored `notebook` is ignored and never written. Memory notes, searches and loose files go in `app_data/bookmarks.json`, `{ "version": 1, "items": [...] }`, written atomically and capped at 1 MB (`src-tauri/src/bookmarks.rs`, commands `bookmarks_get` and `bookmarks_set`). Changes to one list run one after another in the webview, and `notebook_meta_set` holds a lock across its whole read, merge and replace, so quick changes do not lose each other. After a write the window emits `bookmarks-changed` (`{ store }`), and every window, pop-outs included, reads that list again. An unreadable file reads as an empty list and is left alone until the next explicit save, as the recent files list does. Settings stay out of `settings.json`, which drops keys it does not know.
- **Loose files:** the brief named an absolute path. The webview never holds one, so a loose file is bookmarked by its recent-list grant (`notebook: "@<grant>"`, `path` the file name). If the grant leaves the recent list the row shows as missing.
- **Order:** the list is the app's bookmarks first, then each notebook's in the order the notebooks are listed. Rows keep their place in the DOM when moved, so focus stays on the moved row's menu button; after Remove the next row (else the previous, else the section toggle) takes focus, and after a rename ends the row's open button does. Move up and Move down act inside one store, so the first row of a group cannot move up and the last cannot move down. There is no dragging (WCAG 2.5.7).
- **Rows:** click opens the target (a file or note tab; a heading or block opens the page and puts the cursor on it, in the tab it opened, when the heading or `^id` is still there; the text read is the open page's, unsaved edits included, and a block is found by the Markdown parser, so an id inside a code fence does not count; a folder is expanded and focused in its tree, through the rows that are really there (a folder held by a page of the same name is shown by that page's row); a search fills the search box). Ctrl or Cmd click and the menu's Open in split open beside the current tab. The menu also has Rename bookmark (title only), Move up, Move down and Remove bookmark.
- **Missing:** a file or folder that is not in the notebook's tree (or a loose file that is not in the recent list) shows dimmed with a "missing" badge. Clicking it explains; the menu still removes it. A heading or block counts as present while its page is. Nothing is checked while a tree is still loading or was cut short. Trashing a page leaves its bookmark, which then shows as missing.
- **Renames:** `movePath` rewrites the paths of the notebook's bookmarks after a rename or move through Hivemind, including everything inside a renamed folder. When a rename lands on a path another bookmark already names, the first of the two stays. Changes made outside Hivemind are not tracked.
- **Entry points:** Bookmark or Remove bookmark in the file tab's Page actions menu, the notebook tree's context menu (files and folders) and the memory note's Note actions menu; Bookmark this search in the search panel; palette commands Bookmark current tab, Show bookmarks, and Bookmark heading or block at cursor (a Markdown file in an editor; it takes the block (paragraph or list item, innermost first) with an `^id` that holds the cursor, as the parser reads the page, else the heading above it). The Word, PDF and drawing tabs have their own headers and no bookmark item; use the tree menu or the palette for them.
- **Not done:** renaming a heading or block id does not update its bookmark (the page still opens, without moving the cursor).

### C. Named workspaces (built)

Save the main window's layout under a name, list the saved layouts and open one.

- **What is saved:** `{ panes, focused, rail, railSplit }`, filtered by `savedLayout()` in `src/workspace/store.ts`, the same function `partialize` uses, so new-note, new-file, compare and find tabs are not kept. The tabs that sit in pop-outs when the user saves are asked for with `popoutTabs()` (`src/popout/quit.ts`, the question the quit path asks) and added behind the focused pane's tabs by `foldTabs()`, which quitting also uses. A window that does not answer within 1.5 s adds none.
- **Where:** `app_data/workspaces.json`, `{ "version": 1, "items": [{ name, saved, state }] }`, written atomically and capped at 1 MB (`src-tauri/src/workspaces.rs`, commands `workspaces_get` and `workspaces_set`). `state` is opaque to Rust. Items must be objects with a non-empty `name` and a `state`. An unreadable file reads as an empty list and is left alone until the next explicit save, as in Stage B.
- **Names:** trimmed, runs of spaces count as one, at most 80 characters. Names match without regard to case. Saving under an existing name replaces it in place (the dialog asks first); renaming onto another workspace's name is refused.
- **Writes:** `updateWorkspaces` (`src/workspace/named.ts`) runs changes one after another, reads the list fresh each time and emits `workspaces-changed`; `useDocumentEvents` refreshes the list in every window.
- **Opening:** `openWorkspace(name)` writes all drafts with `flushAllDrafts` and stops, naming the edits, if one could not be kept. It then cleans the saved state with `cleanedLayout()` (`withoutHostedTabs`, `knownKinds`, `normalizedSizes`, the helpers a restart uses), drops panes and tabs that are not well formed, drops tabs whose document another window holds (`ownerOfTab`, the check `openTab` makes; the document stays in its pop-out and a toast says how many tabs were left out), gives every pane and tab a new id for this window (`withFreshIds`) and replaces the layout. A pane the skipped tabs emptied goes; at most 3 panes are kept. Opening never recreates a pop-out. Closing the old tabs releases their documents through the existing sync.
- **Asking first:** when the current layout has a new-note or new-file tab with text, or unsaved Word or PDF edits, opening asks first: those are not kept in a workspace or as drafts.
- **UI:** palette commands Save workspace..., Open workspace..., Rename workspace... and Delete workspace... (the main window only), and a Workspaces list in Settings after Layout, with Open, Rename and Delete for each row (`src/features/workspaces/WorkspaceDialogs.tsx`, mounted once in `App.tsx`).
- **Not done:** no keyboard shortcut, no ordering of the list beyond save order, and opening does not restore which tab had the focus inside a skipped pane.

### D. CSS snippets (built)

One app-wide folder, `app_data/snippets/`. Each `.css` file is a snippet the user switches on in Settings > Appearance. Switched-on snippets apply to every window (main, quick capture and pop-outs).

- **Rust:** `src-tauri/src/snippets.rs`. `snippets_list` returns `{ name, size, modified }` for each `.css` file (sorted by name, at most 100) and makes the folder on first call. `snippet_read(name)` returns the text. A name must be a plain file name ending in `.css`: no `/`, `\`, `:`, `..` or leading dot; a Windows device name such as `NUL.css` is refused too (the plain-name rules of `files/contain.rs`). A symbolic link is neither listed nor read, the file's canonical parent must be the snippets folder, and the read stops one byte past 256 KB, so a file over the cap is refused with an error that says so without being read whole. A file that is not UTF-8 is refused too. `snippets_open_folder` opens the folder with the opener plugin from Rust, so the webview's opener scope (`**/.views/**/*.html`) is unchanged.
- **Setting:** `css_snippets` (the enabled file names) in `settings.json`, lenient like the other appearance fields, empty by default. It changes through `appearance_set` (at most 100 distinct valid names; the list may be empty), through `snippet_set_enabled(name, on)`, which changes one name inside the settings lock and tells every window (the switches use it, so quick toggles add up and the screen follows the file), and through `snippets_turn_off`. A Settings form save keeps it. A saved list is normalized on read: valid names only, each once, the first 100.
- **Webview:** `src/lib/snippets.ts`. `applySnippets(names)` reads each enabled file and keeps one `<style data-snippet="name">` per file at the end of `<head>`, in name order, so snippets win over the app's own styles (the elements are moved to the end on every apply, so lazily loaded app styles do not end up after them). Styles of disabled or deleted files are removed. A file that cannot be read is skipped and reported once with a toast. A newer call wins over a read still on its way, and only the newest call reports failures. Stylesheets that load later (KaTeX, Excalidraw) are added after the snippets, so a `MutationObserver` on `<head>` moves the snippet styles back to the end without reading the files again. `initSnippets()` runs at start in every window (`src/main.tsx`) and follows the setting with `followAppearance`, so a toggle in one window reaches the others. There is no first-paint copy in localStorage: snippets come from files, so they appear a moment after the first paint.
- **Reload:** there is no file watcher. The Reload button emits `snippets-reload`, which every window hears and answers by reading the enabled files again; a window also reads them again when it gains focus. This is simpler than a second `notify` watcher and is reliable on every platform, at the cost of an edit showing on the next focus or Reload instead of at once.
- **Settings:** `SnippetsSection` (`src/features/settings/SnippetsSection.tsx`) lists the files with a checkbox each, Open snippets folder, Reload, and a line saying where to put files when there are none. A snippet can hide the whole app, Settings included, and it is applied again at the next start. The way out is Turn off CSS snippets in the tray menu (`capture.rs`) or in the command palette; both save an empty list and tell every window. A snippet that is on but whose file is gone stays listed as "(file not found)" so it can be switched off. Changes apply at once and need no Save.
- **Limits:** the CSP (`style-src 'self' 'unsafe-inline'`) allows inline `<style>` but not a `<link>` to the folder. `font-src 'self' data:` and the `img-src` list mean remote fonts and images in a snippet do not load; embed them as `data:` URLs or use the app's fonts. `@import` of a remote URL is blocked for the same reason.

#### For snippet authors

These are kept stable; other class names may change.

- **Where:** `<html data-theme="emerald | emerald-light">`; Purple, the default, sets no `data-theme` attribute (`src/lib/theme.ts`). `data-density="compact | comfortable"`, `data-doc-width="narrow | normal | wide | full"`, and the `mac` class on `<html>` on macOS.
- **Notes:** a page renders as `article.note.page-view.doc-column`. A document pane on white paper carries `[data-paper]`.
- **Colour tokens** (set on `:root`, overridden per theme): `--bg`, `--bg-alt`, `--bg-hover`, `--bg-sidebar`, `--bg-topbar`, `--bg-input`, `--bg-code`, `--bg-active`, `--fg`, `--muted`, `--border`, `--border-soft`, `--border-strong`, `--accent`, `--accent-soft`, `--primary`, `--teal`, `--error`, `--warn`, `--success`, `--mark`.
- **Typography variables** (set inline on `<html>` from Settings, so a `:root` rule does not beat them; set them on a descendant such as `.doc-column`, or use `!important`): `--font-ui`, `--font-doc`, `--font-mono`, `--doc-line-height`, `--doc-width`, `--doc-size`.
- **Example:** the Emerald themes set the tokens on `:root[data-theme="emerald"]` and `:root[data-theme="emerald-light"]`, which are more specific than `:root`, so a plain `:root { --accent: ... }` loses there. Match them: `:root, :root[data-theme="emerald"], :root[data-theme="emerald-light"] { --accent: #f59e0b; }`. A document on white paper takes light tokens from `[data-paper]`, so add `[data-paper]` to the list to change those too. Typography: `.doc-column { --doc-width: 44rem; }`

### E. Bases (planned)

Open and edit `.base` files as tables and boards over the notebook's pages, using the YAML subset decided above.

## Out of scope

- Formulas are not computed. A Base keeps its formulas and shows them as text.
- Renaming a heading or a block id does not rewrite the links to it. Renaming a page still keeps the `#heading` and `^id` part of its links.
