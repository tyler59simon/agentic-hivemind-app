# DOCOS-1G: pop-out windows and tab moves

Read [phase-1a-workspace.md](phase-1a-workspace.md) first. A tab can leave the main window and live in a pop-out: a second window with its own tab strip and up to three panes. This document holds the decisions, the contract between the windows, and what each stage ships. Stages A and B are built; C and D are described so the pieces extend without a rewrite.

## 1. Decisions (the user, 2026-11-30)

- **Shape:** a pop-out is a workspace and nothing else: its own tab strip and up to three panes, no sidebar, rail or pages. Its layout is not restored after a restart.
- **Moves:** a real pointer drag (drop outside every window opens a pop-out at the cursor, drop on another Hivemind window moves the tab there) and, as the keyboard path, the tab menu items "Open in new window" and "Move to <window>".
- **Unsaved state:** everything moves, Word and PDF sessions included.
- **Closing a pop-out:** all its tabs, edits included, fold back into the main window.
- **Quit:** pop-out tabs are appended to the main window's saved layout, behind its own tabs.
- **One window per document:** opening a document another window holds raises that window and tab. Two sessions of one file never exist.
- **Rename, move, delete:** refused while another window holds the file; the message names the window.
- **Undo:** Word and text undo is lost on a move (it is already lost on a tab switch). PDF undo is kept.
- **Stage order:** A, B, C, D. Files dropped from Explorer onto a pop-out stay ignored for now.

## 2. What the code does

### 2.1 Windows and events

Each window is its own webview over the same bundle, so every store (`useWorkspace`, the documents store, the note sessions) is already per window. The pop-out URL is `index.html#window=doc-N`; `windowLabel()` in `src/lib/windows.ts` reads the hash on every call, so a test can switch it.

**`listen()` and `emit_to`, verified in the installed sources** (`@tauri-apps/api` 2.12.4, `tauri` 2.12.5):

- Rust `emit_to("main", ...)` sends to the event target `AnyLabel { label }` and filters listeners with `filter_target` (`tauri/src/manager/mod.rs`). `emit_js_filter` (`event/listener.rs`) then keeps a JS listener when `match_any_or_filter` is true, and that function returns true at once for a listener whose own target is `Any`.
- JS `listen(event, handler)` registers with the target `{ kind: "Any" }` (`event.js`), so **it receives every `emit_to` event in every window, whatever label was addressed.** An `emit_to("main")` alone does not keep an event out of a pop-out.
- A listener registered with `{ target: { kind: "WebviewWindow", label } }` receives `emit_to(label)` and plain `emit` (no filter), and not `emit_to(other)`.

So the rules are: a listener only the main window needs (`quit-requested`, `files-dropped`, `folder-dropped`, `open-requested`, `open-session`) is not mounted in a pop-out; a listener for something addressed to one window uses `listenHere()`, which passes the `WebviewWindow` target of its own label. Rust still sends the main-only events with `emit_to("main")`, which is tidier and costs nothing.

### 2.2 Rust: `src-tauri/src/windows.rs`

| Piece | What it does |
| --- | --- |
| `is_popout`, `is_app_window` | `doc-` and digits; main or a pop-out. The capture window is not an app window. |
| `Popouts` (in `AppState`) | The last label number (labels are never reused), the document keys each window holds, the stash, and the connection main made (`Linked`). |
| `window_open(at)` | Builds `index.html#window=doc-N` hidden, like `capture.rs`, applies the zoom, places it (at `at`, else cascaded from main; clamped into the monitor under it by `clamp_origin`), then shows it. Returns the label. |
| `windows_list`, `window_focus` | Every app window with its title; show, unminimize and focus one. |
| `window_boot` | For a new window: its label, the main window's connection (null before main connected) and the transfer ids already waiting for it. A pop-out never calls `connect`. |
| `window_docs_set`, `window_docs_all` | A window publishes the document keys its tabs hold; Rust broadcasts `window-docs { label, keys }`; `window_docs_all` gives a new window the full table. |
| `transfer_put`, `transfer_take`, `transfer_cancel`, `transfer_done` | The stash (2.4). |
| `on_destroyed` | A pop-out closed: its keys are cleared (`window-docs` with no keys), moves addressed to it fail, and each source is told with `transfer-done { ok: false }`. |

Other Rust changes: `connect` records the connection and emits `bridge-connected { version, root, generation }` at its end; the window-state plugin saves the main window only (`with_filter`); `assets.rs` serves `hmfile` to `main` and `doc-N` and still refuses `capture` and every other label; `capabilities/default.json` lists `doc-*`; `notify::main_active` counts any app window as "the user is looking". A destroyed pop-out calls `on_destroyed`; a destroyed main window still exits the app.

### 2.3 Frontend

- `src/lib/windows.ts`: `windowLabel`, `isPopout`, `listenHere`, command wrappers, `docKeysOfTab`, the mirror of the other windows' keys (`useOtherWindows`, `startWindowMirror`, `ownerOf`, `ownerUnder`), `refuseWhenOpenElsewhere`, and `askWindows` / `answerWindows`.
- `src/lib/transfer.ts`: the envelope, `sendTabs`, `receiveTransfer`, `startTransferListeners`, `foldBack`, `useMoving`.
- `src/popout/PopoutApp.tsx` (the window), `src/popout/quit.ts` (what main asks pop-outs), `src/documents/useDocumentEvents.ts` (the file, notes and store listeners App and PopoutApp share), `src/documents/useKeepDrafts.tsx`.
- `src/store.ts`: `safeStorage` is window-aware. In a pop-out `hivemind.workspace` reads null and writes to `hivemind.workspace`, `.nav`, `.layout`, `.sidebar` and `.terms` are dropped; `hivemind.docZoom` stays shared and `src/lib/docZoom.ts` reloads it on the `storage` event. In a pop-out `go()` sends `route-requested` to main and focuses it.
- `src/workspace/store.ts`: window-prefixed `newId`, `showTab` does nothing in a pop-out, `openTab` hands off to the owning window, `insertTabs` and `takeTab`.
- `src/workspace/Workspace.tsx`: `chrome="popout"` (no rail button, + is New note), the tab menu, the "Moving" placeholder.

### 2.4 The transfer contract

A move is two steps, so a tab is never in no window and never in two.

```mermaid
sequenceDiagram
  participant S as Source window
  participant R as Rust stash
  participant T as Target window
  S->>S: freeze tabs (Moving placeholder)
  S->>R: transfer_put(to, envelope bytes)
  R-->>T: tab-transfer { id, from }
  T->>R: transfer_take(id)
  T->>T: forget stale drafts, insertTabs (same ids)
  T->>R: transfer_done(id, ok)
  R-->>S: transfer-done { id, ok, error }
  S->>S: takeTab (close quietly), or unfreeze and toast
```

- **Envelope:** `"HMTX"`, `u32` version (1), `u32` JSON length, the JSON, then each blob as `u32` length and bytes (little endian). The JSON names a blob as `{"$blob": i}`. `pack` and `unpack` in `transfer.ts` handle any value with `Uint8Array`s inside. A move is `{ kind: "tabs", tabs, sessions?, dirty?, sessionsVersion? }`. Stage B carries its sessions in the JSON and sends no blobs. A newer envelope version is refused with a message, and so is a newer `sessionsVersion`. The envelope version stays 1 because the Stage B fields are optional.
- **Stash:** raw bytes (`InvokeBody::Raw`, like `pdf_save`; read with `ipc::Response`, like `pdf_bytes`). Addressed to one label; taken once; a wrong label is refused and leaves the bytes; 120 s expiry; 256 MB for the whole stash. The id reaches the target by `tab-transfer`, and also through `window_boot`'s `pending` list, so a window that starts after the put still gets it. The target takes each id once (`received` set).
- **Source side:** waits 10 s for `transfer-done`. On no answer it calls `transfer_cancel`: if the bytes were still waiting they are withdrawn (safe to unfreeze); if the target had taken them, it waits up to 60 s more for the answer it is owed. A failure closes a window the move had just opened.
- **Tabs that move together:** every tab that shares a document key with a moved tab moves too (`withTwins`), so a document is never held by two windows.
- **Ids:** a moved tab keeps its id (draft keys such as `new-<tab id>` depend on it). Pop-out ids contain the window label, so two windows never make the same id.
- **Drafts:** the per-window draft cache never expires, so a receiving window calls `forgetDrafts` for the moved documents before it opens them, and the source calls it after a move succeeded (a stale entry there would be served if the page came back later).

### 2.5 Quit and close

- `askWindows(event, payload, ms)` sends `{ request, from, payload }` to every other window with `emit_to` and collects `window-reply` events with the same request id. A window that does not reply in time comes back with `answered: false`, and the dialogs name it.
- The main window's `useQuitRequest` and `useCloseGuard` ask each pop-out `window-quit-probe` and get `{ untitled, binary, dirty, tabs }`; they merge it into the existing dialogs. Before quitting, `window-flush` makes each pop-out run `flushAllDrafts` and report what it could not keep, and the pop-outs' reopenable tabs (note and page tabs) are appended, not active, to the main window's saved layout.
- A pop-out closes by folding all its tabs back into main, unsaved text pages, notes, new notes and new files included (Stage B). Only a Word or PDF tab with unsaved edits stays behind, and the window asks first (those edits are lost, as at quit). The close still writes the window's drafts first and asks when one cannot be kept, although a page whose draft failed travels in the move and is reported again by main. A pop-out whose last tab leaves closes itself. Its error boundary does not hide the window on a crash, as the main window's does.

### 2.6 What the user sees

Right-click a tab, or press Shift+F10 or the Menu key on it: **Open in new window**, then one **Move to <window title>** per other window (the main window included, in a pop-out). The items are disabled only for a Word or PDF tab with unsaved edits (until Stage C) and for a note whose merge dialog is open, with a line saying why. Opening a page from the tree or a link while another window holds it shows that window and tab.

### 2.7 Moving unsaved state (Stage B)

`sendTabs` freezes the tabs (`useMoving` shows the "Moving" placeholder, which unmounts the editors, and `startMoving` tells new-note editors), waits one task for the unmount, and only then snapshots, so no keystroke lands between the snapshot and the send. Each kind has its own snapshot, read in `snapshotTabs` (`transfer.ts`) and carried in `sessions`:

| Tab | Source snapshot | Carried as | Target |
| --- | --- | --- | --- |
| text page (`file`, not Word or PDF), both files of a compare tab | `documents/store.ts` `snapshotForTransfer(key)`: waits for the load, save and draft write, throws while a move or delete holds the page, `flushDraft`, then builds the draft record from the text as it is (so a page over 12 MB, or one whose write failed, still travels whole) | `{ kind: "file", draft }` | `primeDraft(draft)` sets the cache entry (replacing a stale one), `insertTabs`, then `open(ref)` loads the page from the primed draft |
| Memory note | `noteSessions.ts` `flushNote(store, ref)`: persists, waits for every write, returns the draft (the one built for a failed write, else the cache or disk); throws while `merging` is set | `{ kind: "note", draft }` | `primeDraft`, `markArrived`: the first load shows no "restored from draft" banner (a note changed elsewhere still shows its banner) |
| new note | `newNoteFlush.ts` `snapshotNewNote(tabId)`: the editor hands its whole state (title, text, domain, type, tags, `tagsPicked`) over when it unmounts while frozen, also with nothing typed (it then writes no draft file) | `{ kind: "new-note", tab, draft }` under the draft key `new-<tab id>` | `primeDraft`; the tab keeps its id, so `NewNote` reads the state back from its draft |
| new file | the `untitled.ts` buffer of the tab id | `{ kind: "untitled", tab, text }` | `setUntitledText` before the tab is inserted |
| find | only the tab | none | none |

`dirty` lists the moved tab ids that had the unsaved dot, so a tab that is not in front shows it on arrival.

When the target confirms, the source does not close the tabs through the usual consequences of `closeTab`. `dropSessions` calls `afterTransferOut(key)` for each page (it forgets the session, timer and bookkeeping without writing or deleting a draft: `release` would write one, and for a page over 12 MB it would refuse and reopen the page) and `dropNoteSession` for each note. Then `forgetDrafts` clears the cache and `takeTab` removes the tabs. On a refusal, a timeout or an error none of that runs: the sessions are as they were and the tab is unfrozen. A new note's editor remounts from the state it handed over (also primed into this window's draft cache).

Before the snapshot the move waits (up to 15 s, then it fails and unfreezes) for a Memory note save and a new note capture that were under way (`trackNoteSave`, `trackCapture`), then reads the tabs again: a captured new note is a note tab by then, and a tab that shows the same note joins the move. A new note editor leaves its whole form in memory (`rememberForm`) whenever it unmounts, so a tab switch with only a domain, type or tags chosen loses nothing; its debounced draft writes are tracked, and a draft written for a body that is back to the template is deleted. A Memory note or new note draft the source could not write travels with `unwritten`, and the target writes it at its next flush (`oweNoteDraft`, `oweNewNote`) and reports it until it succeeds. A page whose draft failed opens dirty and not kept, so the target `flushAllDrafts` writes it.

A Word or PDF tab with unsaved edits is refused; Stage C moves those.

## 3. Stages

### Stage A (built): infrastructure and clean tabs

Everything in section 2. A pop-out holds clean tabs of any kind. Compare tabs carry both files; a comparison whose file another window holds is refused with a toast.

### Stage B (built): text, Memory notes, new notes and untitled files

Section 2.7. `documents/store.ts` has `snapshotForTransfer(key)` and `afterTransferOut(key)`; `lib/drafts.ts` has `primeDraft(record)`; `noteSessions.ts` has `flushNote`, `dropNoteSession` and `markArrived`; `newNoteFlush.ts` has `snapshotNewNote`; `NewNote` hands its whole state over while its tab is frozen and restores `tagsPicked`; the pop-out close folds every tab but a dirty Word or PDF one. `refusal()` in `transfer.ts` now refuses a dirty Word or PDF tab and a note being merged, and nothing else.

### Stage C: Word and PDF sessions

`exportDocxSession` / `adoptDocxSession` and the PDF pair put bytes in envelope blobs (`baseBytes`, `mergedSources`, media), with long strings stored once. The source releases after the target confirms. The "will be lost" wording for binary edits leaves the pop-out close dialog; quit keeps it.

### Stage D: pointer drag

`windows::window_hit` (cursor position, then `WindowFromPoint` and `GetAncestor` on Windows) says which app window is under the pointer. The tab pill drags with pointer capture; the same window reorders, another window receives a transfer with the drop point, and no window calls `window_open({ at })`. `window_open` already takes `at`, and the envelope's JSON can carry the drop point.

## 4. Tests

- Rust (`windows.rs`): label rules, label allocation, per-window keys, stash (taken once, wrong label refused, expiry, size cap, withdraw, done, a closed target), monitor clamp; `assets.rs`: `doc-N` served, `doc-` and `capture` refused.
- Vitest: `lib/windows.test.ts`, `lib/transfer.test.ts` (envelope round trip, move, timeout, receive), `documents/sync.windows.test.ts`, `popout/PopoutApp.test.tsx`, `workspace/store.persist.test.ts` (storage isolation), `workspace/store.test.ts` (hand-off, `insertTabs`, `takeTab`), `workspace/Workspace.tabs.test.tsx` (menu, Shift+F10), `App.quit.test.tsx` (pop-out replies, a window that does not answer), `lib/drafts.test.ts` (`forgetDrafts`), `features/notes/actions.guard.test.ts`, `shell/useBudget.popout.test.tsx`.
- Stage B: `lib/transfer.sessions.test.ts` (envelope with sessions; a dirty page moves, the target restores the same text and the source writes and deletes nothing afterwards; a stale cache entry is replaced; a page over 12 MB moves through the envelope and is not reopened by the source; a compare tab; a held page; a refused and a timed-out move leave the session intact; a Word tab stays; a Memory note is flushed and awaited, arrives without a banner, and is refused during a merge; a new note and a never-saved file arrive with their ids), `features/editor/NewNote.move.test.tsx` (domain, type and tags survive a freeze with no text typed), `popout/PopoutApp.test.tsx` (a dirty page and a new file fold back with their state; only a dirty Word tab asks and stays).
- By hand (the dev app, `scripts/drive_ui.py --window doc-N`): Open in new window, the tab leaves main, opening the same page from main raises the pop-out, main's saved layout excludes it, tray Quit with an unsaved Word tab in a pop-out warns.
