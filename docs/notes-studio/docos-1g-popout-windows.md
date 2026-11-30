# DOCOS-1G: pop-out windows and tab moves

Read [phase-1a-workspace.md](phase-1a-workspace.md) first. A tab can leave the main window and live in a pop-out: a second window with its own tab strip and up to three panes. This document holds the decisions, the contract between the windows, and what each stage ships. Stages A to D are built.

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
| `window_hit`, `window_move` | Stage D (2.9): the OS cursor and the app window under it; move a pop-out to a point. |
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

- **Envelope:** `"HMTX"`, `u32` version (2), `u32` JSON length, the JSON, then each blob as `u32` length and bytes (little endian). The JSON is `{"strs": [...], "value": ...}`. In `value` a blob is `{"$blob": i}`, and a string of 200 characters or more (`STR_MIN`) is `{"$str": i}`, an index into `strs`, so a long string that appears in many places travels once. A literal object whose only key is `$blob`, `$str` or `$lit` is written as `{"$lit": object}` and unwrapped on arrival, so data never reads as a reference. `pack` and `unpack` in `transfer.ts` handle any value with `Uint8Array`s and long strings inside. A move is `{ kind: "tabs", tabs, sessions?, dirty?, sessionsVersion? }`. Stage B carries its sessions in the JSON; Stage C carries session bytes in blobs. A different envelope version is refused with a message, and so is a newer `sessionsVersion`. Stage C raised the envelope version from 1 to 2 because `strs` changes the JSON layout (a window running Stage B would misread it). `SESSIONS_VERSION` stays 1: a window that does not know the `docx` and `pdf` kinds already refuses them ("holds unsaved edits this version does not know").
- **Stash:** raw bytes (`InvokeBody::Raw`, like `pdf_save`; read with `ipc::Response`, like `pdf_bytes`). Addressed to one label; taken once; a wrong label is refused and leaves the bytes; 120 s expiry; 256 MB for the whole stash. The id reaches the target by `tab-transfer`, and also through `window_boot`'s `pending` list, so a window that starts after the put still gets it. The target takes each id once (`received` set).
- **Source side:** waits 10 s for `transfer-done`. On no answer it calls `transfer_cancel`: if the bytes were still waiting they are withdrawn (safe to unfreeze); if the target had taken them, it waits up to 60 s more for the answer it is owed. A failure closes a window the move had just opened.
- **Tabs that move together:** every tab that shares a document key with a moved tab moves too (`withTwins`), so a document is never held by two windows.
- **Ids:** a moved tab keeps its id (draft keys such as `new-<tab id>` depend on it). Pop-out ids contain the window label, so two windows never make the same id.
- **Drafts:** the per-window draft cache never expires, so a receiving window calls `forgetDrafts` for the moved documents before it opens them, and the source calls it after a move succeeded (a stale entry there would be served if the page came back later).

### 2.5 Quit and close

- `askWindows(event, payload, ms)` sends `{ request, from, payload }` to every other window with `emit_to` and collects `window-reply` events with the same request id. A window that does not reply in time comes back with `answered: false`, and the dialogs name it.
- The main window's `useQuitRequest` and `useCloseGuard` ask each pop-out `window-quit-probe` and get `{ untitled, binary, dirty, tabs }`; they merge it into the existing dialogs. Before quitting, `window-flush` makes each pop-out run `flushAllDrafts` and report what it could not keep, and the pop-outs' reopenable tabs (note and page tabs) are appended, not active, to the main window's saved layout.
- A pop-out closes by folding all its tabs back into main, unsaved text pages, notes, new notes, new files, Word and PDF sessions included (Stages B and C), and asks nothing. Quit keeps its warning for unsaved Word and PDF edits, because they still have no drafts. The main window reads its own tabs after the pop-outs answered the quit probe, and a pop-out answers only once its moves have settled, so a tab folding in while the main window asks is seen on one side or the other. A fold that cannot be made (for example a PDF too large for the stash) says why and the window stays open. The close still writes the window's drafts first and asks when one cannot be kept, although a page whose draft failed travels in the move and is reported again by main. A pop-out whose last tab leaves closes itself. Its error boundary does not hide the window on a crash, as the main window's does.

### 2.6 What the user sees

Right-click a tab, or press Shift+F10 or the Menu key on it: **Open in new window**, then one **Move to <window title>** per other window (the main window included, in a pop-out). The items are disabled only for a note whose merge dialog is open and for a Word or PDF file that is still opening, with a line saying why. Opening a page from the tree or a link while another window holds it shows that window and tab.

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

### 2.8 Moving Word and PDF sessions (Stage C)

Word and PDF edits have no draft, so they move as the session the window holds. The tab is frozen and the move waits first, as in 2.7; `settleSaves` also waits (up to 15 s) for `waitDocxSave(key)` / `waitPdfSave(key)`, the save of each Word or PDF tab that is under way. A save that succeeded leaves a clean session, which carries nothing (the target reads the file); a save with newer edits leaves a dirty one, which moves. Nothing is lost to the unmount: `DocxEditor` writes `getJSON()` to the store on every update and `PdfViewer` only reads the store, so the store is current once the placeholder has replaced the viewer.

| Kind | Source export | Carried as | Target |
| --- | --- | --- | --- |
| Word (`docx`) | `exportDocxSession(key)`: the session when its status is `dirty` or `stale`; null for a clean, read-only or missing one; throws while it is loading or saving | `{ kind: "docx", session: { ref, session } }`: `doc` (ProseMirror JSON), the status fields (`status`, `rev`, `stamp`, `readOnly`, `warnings`, `hasHeadersFooters`, `error`, `changedOnDisk`), and each `media` data URL and `newMedia` base64 as a blob (`head` keeps the text before the comma) when it rebuilds to exactly the same text, else as the text itself | `adoptDocxSession`: rebuilds the data URLs and base64 text, keeps `stale` and `changedOnDisk`, sets `version` to the next one so the editor loads the carried document; Word undo history is not carried |
| PDF (`pdf`) | `exportPdfSession(key)`: as above; also null for a `tooLarge` or byte-less session | `{ kind: "pdf", session: { ref, session } }`: `baseBytes` and each of `mergedSources` as blobs; `edits`, `past`, `future`, `formFields`, `stamp` and the status fields as JSON, long strings once in `strs` | `adoptPdfSession`: copies the bytes (`slice`) so the envelope can be collected, keeps `past` and `future` (PDF undo works), sets the next `version` |

A `tooLarge` PDF (over 64 MB, opened read-only by range streaming) and an encrypted one are read-only, so they never hold edits and nothing is sent for them: the target opens the file itself, and an encrypted PDF asks for the password again. The unsaved dot of a moved tab is set from the `dirty` list and from the adopted session.

Order in the target (`takeMove` in `transfer.ts`): `insertTabs`, then every Word and PDF session is adopted, with no await between them. The document sync (`documents/sync.ts`) releases a session that no tab shows, so a session adopted before its tab would be released at once; adopted right after, it is shown, and the tab that mounts later finds the session and does not read the file. In the source, `dropSessions` calls `releaseDocx` / `releasePdf` after the target confirmed; they write nothing. On a refusal, a timeout or an error the session is untouched and the tab is unfrozen. `refusal()` now refuses only a note being merged and a Word or PDF file whose session is still loading ("Wait for <name> to finish opening, then move it.").

**Memory.** A 64 MB PDF exists in the source store, in the envelope, in Rust and in the target, then in pdf.js. The source builds the envelope before a window is opened for it and drops its reference as soon as `transfer_put` has been called (the store keeps its copy until the target confirms, so a failure leaves the session intact). The target unpacks in `takeMove`, a function of its own, so the envelope is unreachable before `transfer_done` is sent, and the adopted bytes are copies.

**Size.** The Rust stash holds at most 256 MB in total (`STASH_CAP` in windows.rs), checked in `put` against what is already waiting. This was not changed: a larger stash only moves the problem into the other windows' memory. A move that carries a Word or PDF session and is over `TRANSFER_CAP` (the same 256 MB, checked in the source before anything is sent), or that Rust refuses with "too large to move", fails with "Save <name> first: it is too large to move unsaved." and the session stays.

### 2.9 Dragging a tab (Stage D)

A tab pill is dragged with pointer events (HTML5 drag and drop is swallowed by Tauri's file-drop handling in WebView2, as the terminal tabs found). `startTabDrag` (`workspace/tabDrag.ts`) runs on `pointerdown` with the left button, never on the close mark or a tab that is moving.

```mermaid
flowchart TD
  P[pointerdown on the tab: setPointerCapture] --> M{moved DRAG_PX?}
  M -- no --> C[pointerup: a click]
  M -- yes --> G[ghost at the pointer, mark at the slot]
  G -- Escape, pointercancel, lostpointercapture --> X[cancelled, nothing moves]
  G -- pointerup --> H[window_hit: ask Rust where the cursor is]
  H -- this window --> L[moveTabTo: reorder or another pane]
  H -- another window --> S[sendTabs with the drop point]
  H -- no window, last tab of a pop-out --> W[window_move to the cursor]
  H -- no window, otherwise --> N[sendTabs to new at the cursor]
```

- **Capture.** The tab (`.tab-main`, not the pill around it: the click after a press goes to the element that holds the pointer) takes pointer capture, so `pointermove` and `pointerup` keep arriving when the cursor leaves the webview. Their coordinates are trusted only inside this window. At `pointerup` the window asks Rust where the cursor is.
- **Threshold and click.** Under `DRAG_PX` (6 CSS pixels) a press is a click and nothing shows. After a drag the click that follows is swallowed (`dragClickSwallowed`, cleared on the next task). Escape cancels at once (the ghost goes, the `keydown` is stopped); the button is still down, so the drag ends at its `pointerup`, which drops nothing and also swallows its click. `pointercancel` and `lostpointercapture` end the drag the same way. A second pointer is ignored.
- **Feedback.** A ghost with the tab's name follows the pointer (`.tab-ghost`), the dragged pill is dimmed, a bar marks the slot in a strip (`drop-before` on the tab it lands before, `drop-end` after the last one), and a dashed outline marks another pane's body (`drop-body`). Nothing is drawn for another window.
- **Where it lands in this window.** `dropSpot.ts`: the pane under the point (`data-ws-pane`) and, over its strip (`data-ws-strip`), the slot before the first pill (`data-tab-id`) whose middle is right of the point, else last. Over the body of another pane the tab goes last; over its own pane's body nothing happens. `moveTabTo(tabId, paneId, index)` counts the slot with the tab still in place, holds it to the pane's tabs, shows the tab, focuses the pane and removes a pane the move empties (as `closeTab` does). It never adds a pane, so `MAX_PANES` holds; there is no drop target that makes a new pane.
- **`window_hit`** returns `{ screen, window }`: the OS cursor in physical screen pixels (`app.cursor_position()`), and the app window under it as `{ label, x, y }` with the position from the top-left of that window's page (negative over its title bar), or null over none. On Windows `WindowFromPoint` and `GetAncestor(GA_ROOT)` are compared with each shown app window's `hwnd()`; a window of another program on top means no window. On other systems, and on Windows when `WindowFromPoint` finds nothing, `hit_rect` decides: the first window of the list whose outer rectangle holds the cursor, the list being the focused window, then pop-outs newest first, then main (Tauri has no stacking order). Hidden and minimized windows and the capture window never count. It returns the cursor too (and not null for no window) because the outside case needs the screen point.
- **`window_move(label, at)`** moves a pop-out so its top-left is at `at`, with the same monitor clamp as `window_open` (`place_window`). The main window is refused.
- **Own window.** The slot is read again from the `pointerup` coordinates. If Rust says another window is on top at that point, the tab goes there instead, although the pointer still reports a spot here.
- **Another window.** `sendTabs([id], label, { at: { x, y } })`. For an existing window `at` is the drop point in physical pixels from the top-left of its page; for `"new"` it is the screen point where the new window's top-left goes. The envelope carries it as `drop` (only for an existing window; no version change, an older window ignores it). `takeMove` divides by `devicePixelRatio` (as `notes/drops.ts` does for file drops), asks `document.elementFromPoint` for the pane (`paneAtPoint`) and passes it to `insertTabs`; with no pane under the point (another page showing, the title bar) the tabs go to the focused pane.
- **Outside every window.** `sendTabs([id], "new", { at: screen })`. When the tab and its twins are every tab of a pop-out, `window_move` moves that pop-out instead; the main window always opens a new window.
- **No answer from Rust.** The pointer's own report is trusted inside this window and nothing happens outside it.
- **Keyboard.** The tab menu items stay the way to move a tab without a pointer (WCAG 2.5.7).

**Pointer capture in WebView2 (not verified in the app).** Nothing in the code or in this document says WebView2 withholds captured `pointermove` and `pointerup` outside the window; the splitters (`ui/Splitter.tsx`) already capture the pointer. The design does not depend on the coordinates of those events outside the window, only on the `pointerup` arriving. If a build shows the drag hanging (ghost stuck, no drop) when the button is let go outside the window, check that first.

## 3. Stages

### Stage A (built): infrastructure and clean tabs

Everything in section 2. A pop-out holds clean tabs of any kind. Compare tabs carry both files; a comparison whose file another window holds is refused with a toast.

### Stage B (built): text, Memory notes, new notes and untitled files

Section 2.7. `documents/store.ts` has `snapshotForTransfer(key)` and `afterTransferOut(key)`; `lib/drafts.ts` has `primeDraft(record)`; `noteSessions.ts` has `flushNote`, `dropNoteSession` and `markArrived`; `newNoteFlush.ts` has `snapshotNewNote`; `NewNote` hands its whole state over while its tab is frozen and restores `tagsPicked`; the pop-out close folds every tab but a dirty Word or PDF one. `refusal()` in `transfer.ts` now refuses a dirty Word or PDF tab and a note being merged, and nothing else.

### Stage C (built): Word and PDF sessions

Section 2.8. `docx/store.ts` has `exportDocxSession`, `adoptDocxSession` and `waitDocxSave`; `pdf/store.ts` has `exportPdfSession`, `adoptPdfSession` and `waitPdfSave`; `lib/base64.ts` has the exact base64 codec; `transfer.ts` has the `docx` and `pdf` kinds, the `$str` table and the size check; `refusal(tabs)` no longer takes the dirty map. The pop-out close dialog for unsaved Word and PDF edits is gone; quit keeps its warning.

### Stage D (built): pointer drag

Section 2.9. `windows::window_hit` and `window_move` in Rust, `workspace/tabDrag.ts` and `workspace/dropSpot.ts` in the frontend, `moveTabTo` in the workspace store, and a `drop` point in the move envelope.

## 4. Tests

- Rust (`windows.rs`): label rules, label allocation, per-window keys, stash (taken once, wrong label refused, expiry, size cap, withdraw, done, a closed target), monitor clamp; `assets.rs`: `doc-N` served, `doc-` and `capture` refused.
- Vitest: `lib/windows.test.ts`, `lib/transfer.test.ts` (envelope round trip, move, timeout, receive), `documents/sync.windows.test.ts`, `popout/PopoutApp.test.tsx`, `workspace/store.persist.test.ts` (storage isolation), `workspace/store.test.ts` (hand-off, `insertTabs`, `takeTab`), `workspace/Workspace.tabs.test.tsx` (menu, Shift+F10), `App.quit.test.tsx` (pop-out replies, a window that does not answer), `lib/drafts.test.ts` (`forgetDrafts`), `features/notes/actions.guard.test.ts`, `shell/useBudget.popout.test.tsx`.
- Stage B: `lib/transfer.sessions.test.ts` (envelope with sessions; a dirty page moves, the target restores the same text and the source writes and deletes nothing afterwards; a stale cache entry is replaced; a page over 12 MB moves through the envelope and is not reopened by the source; a compare tab; a held page; a refused and a timed-out move leave the session intact; a Word tab stays; a Memory note is flushed and awaited, arrives without a banner, and is refused during a merge; a new note and a never-saved file arrive with their ids), `features/editor/NewNote.move.test.tsx` (domain, type and tags survive a freeze with no text typed), `popout/PopoutApp.test.tsx` (a dirty page and a new file fold back with their state; only a dirty Word tab asks and stays).
- Stage D: Rust `windows.rs` (`hit_rect`: the first window in front wins, client coordinates, edges, hidden and minimized windows excluded, the capture window never hit); `workspace/store.moveTab.test.ts` (`moveTabTo`: reorder with the shifted slot, a slot beside the tab, another pane, the source's active tab, slot clamping, an emptied pane removed, no pane added, unknown ids); `workspace/Workspace.drag.test.tsx` (capture taken, click under the threshold, drag from the threshold, ghost and marks, reorder, another pane, click swallowed, Escape, `pointercancel` and `lostpointercapture`, one pointer, another window with the point, a new window, a pop-out's last tab moves the window, no answer from Rust); `lib/transfer.test.ts` (the `drop` point travels only to an existing window; the target picks the pane under it after converting to CSS pixels; no pane or a bad point uses the focused pane).
- Stage C: `lib/transfer.binary.test.ts` (the `$str` table; a PDF with bytes, merged sources, `past`, `future` and `stale` kept and its image data URL in the envelope once; a `tooLarge` and an encrypted PDF sending no bytes; a loading session refused; a failed move leaving the session intact; the source releasing only after confirmation; the stash refusal turned into "Save <name> first"; two tabs of one PDF with one session; a Word session with `media` and `newMedia` rebuilt as identical text and `stale` kept; base64 that does not rebuild kept as text; a move during a save waiting for it), `popout/PopoutApp.test.tsx` (a dirty Word tab folds back with its session and nothing asks), `lib/transfer.test.ts` (a Word tab still opening is refused), `workspace/Workspace.tabs.test.tsx` (the menu is enabled for a dirty Word tab). Not covered by a test: the source-side check for an envelope over 256 MB (it needs a 257 MB envelope); the refusal from Rust is tested instead.
- By hand (the dev app, `scripts/drive_ui.py --window doc-N`): Open in new window, the tab leaves main, opening the same page from main raises the pop-out, main's saved layout excludes it, tray Quit with an unsaved Word tab in a pop-out warns. Stage C: annotate and rotate a PDF and edit a Word tab, move both, check the unsaved dot, undo in the PDF, and save in the target.


### Manual checklist for Stage D

For a person with a real mouse; the tests cannot move the OS cursor.

1. **Reorder.** Open three tabs in one pane. Drag the first over the right half of the last: a bar shows after the last tab and the tab moves there. Drag it back: the bar follows the pointer between tabs.
2. **Click and drag.** Press and release on a tab without moving: it is picked. Press, move 2 pixels and release: still a click. After a real drag the tab under the pointer is not picked.
3. **Escape.** Start a drag, press Escape: the ghost goes at once. Let go: nothing moved and the tab was not picked.
4. **Panes.** With two panes, drag a tab onto the other pane's body (dashed outline) and onto its strip between two tabs. An emptied pane goes away. With three panes the count never grows.
5. **Another window.** Open a pop-out (tab menu, Open in new window). Drag a tab from main onto the pop-out's body: it arrives in the pane under the pointer and the pop-out comes forward. Drag one from the pop-out onto main's second pane. Overlap the pop-out and main and let go over the overlap: the window on top wins.
6. **Outside.** Drag a tab out of the window onto the desktop (or another monitor): a new window opens with its top-left at the cursor, kept inside the monitor. With one tab in a pop-out, drag it onto the desktop: the same pop-out moves there and stays open. With one tab in main: a pop-out opens and main is left with no tab.
7. **Over another program.** Let go while a window of another program covers the spot: a new window opens (it counts as no Hivemind window).
8. **Leaving the window.** Press on a tab, move out of the window and let go outside it: the drop happens and nothing hangs. If it hangs, WebView2 is not delivering the captured `pointerup`; report it.
9. **Scale.** On a monitor with 150% scaling, and with the UI zoom changed, drop onto another window's second pane: the pane under the pointer takes it.
10. **Unsaved tabs.** Drag a tab with unsaved text, a Word tab and a PDF tab with edits to another window: each keeps its unsaved dot and text, as with the menu.
