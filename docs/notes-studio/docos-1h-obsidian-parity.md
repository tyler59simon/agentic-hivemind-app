# DOCOS-1H: Obsidian parity

Read [phase-3d-embeds-drawing.md](phase-3d-embeds-drawing.md) first. This document covers five features Obsidian users expect: block transclusion, bookmarks, named workspaces, CSS snippets and Bases. It holds the decisions, what each stage ships and what stays out. Stage A is built; B to E are planned.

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

### B. Bookmarks (planned)

A bookmarks section in the sidebar for notebook pages, folders, memory notes, memory searches and loose files, stored as decided above.

### C. Named workspaces (planned)

Save the main window's layout under a name, list the saved layouts and restore one.

### D. CSS snippets (planned)

Read `app_data/snippets/`, list the files in Settings > Appearance with a switch each, and inject the enabled ones.

### E. Bases (planned)

Open and edit `.base` files as tables and boards over the notebook's pages, using the YAML subset decided above.

## Out of scope

- Formulas are not computed. A Base keeps its formulas and shows them as text.
- Renaming a heading or a block id does not rewrite the links to it. Renaming a page still keeps the `#heading` and `^id` part of its links.
