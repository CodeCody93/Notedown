# Tabs and multiple windows

Notedown keeps multiple documents open as tabs in every target (web and
desktop), and desktop builds can additionally open multiple native windows.
This guide covers user-facing behavior, the persistence model, the platform
architecture, security boundaries, known limitations, and a manual QA checklist.

Quick summary:

- **Tabs (web + desktop):** a persistent tab strip between the menubar and
  editor. Each tab keeps its own CodeMirror undo history, selection, scroll
  position, editing mode, and draft.
- **Multiple native windows (desktop only):** new windows, open-in-new-window,
  tab tear-off/drag between windows, per-window file claims, and OS file-open
  routing to the focused/last-focused window.
- **Open destination setting:** ordinary opens go to a new tab by default, or a
  new window when `Settings → Files → Open files in` is set to **New window**
  (desktop only). Explicit commands and OS startup behavior override it.

---

## Tabs (web and desktop)

### Tab strip behavior

- The tab strip (`#tab-bar`) sits between the menubar and the editor on both web
  and desktop.
- Each document gets a stable internal id (`doc-…`). A new untitled tab is named
  `untitled.md`, then `untitled-2.md`, `untitled-3.md`, and so on, so untitled
  tabs never share a name.
- A dirty tab shows a dirty dot (`●`) next to its title; the dot disappears when
  the document content matches its saved baseline (undoing back to the saved
  state clears both the dot and its draft).
- Actions:
  - **New tab:** the `+` button, **File → New**, or `Mod+N`.
  - **Activate:** click a tab, or keyboard `Enter`/`Space` on a focused tab.
  - **Close:** the tab's `×` button, middle-click, `Delete`/`Backspace` on a
    focused tab, `Mod+W`, or the tab context menu.
  - **Reorder:** drag a tab within the strip (a drop indicator appears between
    tabs).
  - **Keyboard navigation in the strip:** `ArrowLeft`/`ArrowRight` wrap between
    tabs, `Home`/`End` jump to the first/last tab, `Enter`/`Space` activate.
- The tab context menu (right-click a tab) offers **New tab**, **Close tab**,
  and — on desktop — **Move to New Window** and a **Move to Window** list of
  other open Notedown windows. The menu supports arrow/Home/End navigation,
  Escape (restores focus), outside click, scroll, resize, and window blur to
  close it. Window names are loaded asynchronously; while a transfer is in
  progress the tab is marked busy (`aria-busy`, close disabled) and the menu
  disables move actions.
- Closing the last tab:
  - On desktop, the window closes (layout is persisted first).
  - On web (and any single-window host), a fresh blank untitled tab is created
    so the editor never sits with zero tabs.

### Per-tab editor state

`src/editor/editor.ts` exposes an opaque, in-memory `EditorStateSnapshot`
containing the full CodeMirror `EditorState` (document, selection, undo/redo
history, state fields) plus the tab's mode, wrap value, and scroll position.

- Switching tabs captures the outgoing tab's snapshot and cursor, then restores
  the target tab's snapshot. Undo/redo stacks, selection, and scroll position
  are therefore per-tab: undo in tab B never undoes an edit made in tab A.
- If the workspace content no longer matches the parked snapshot (for example
  after an external change), the editor is reinitialized from the workspace
  content and the undo history is reset for that tab. `resetHistory()` also runs
  after full-document replacements such as new/open/recover.
- Window-level settings (line wrapping, font size/line height, spell check,
  read-only) are global and stay in effect across tab switches; read-only and
  wrap are reconfigured onto the restored state. Per-document mode is restored
  per tab (see below).

### Per-tab mode

Editing mode (`live` preview / `source`) is stored on each workspace document,
not globally. Toggling mode (`Mod+/` or the status-bar mode label) changes only
the active tab; parked tabs keep their own mode in their snapshots/workspace
records. New tabs start in `Settings → Editing → Default mode`, and changing the
default in settings updates the active document (other parked tabs keep their
own mode).

### Drafts and layout recovery

- **Drafts are keyed by stable document id**, not path:
  `workspaceDraftKey(id)` produces `d:doc:<encoded id>` where characters outside
  `[A-Za-z0-9._-]` are escaped as `_<4-digit hex>`, so untitled, renamed, and
  saved tabs keep their draft identity and keys remain filename-safe and
  collision-free. Path-based legacy drafts use a separate `d:<sanitized path>`
  namespace and never collide with `d:doc:`.
- Dirty documents autosave to their id draft after a 3 s debounce
  (`AUTOSAVE_DEBOUNCE_MS`), with an independent timer per document so inactive
  tabs can finish writing. Switching tabs flushes the outgoing dirty draft
  immediately. Clean documents clear their draft. Turning off
  `autosaveDrafts` cancels pending timers.
- **Layout persistence stores metadata only** (never content): version 1,
  ordered tabs with `id`, `path`, `name`, `dirty`, `mode`, `cursor`, plus
  `activeId`, under the key `__workspace_layout_v1__`. Writes are debounced
  (200 ms) and serialized through a write chain; the layout is also flushed
  before a window closes or the last tab closes a desktop window.
- **Recovery on startup (main window and web):** the layout is validated
  (`parseWorkspaceLayout` drops malformed entries, keeps the first duplicate id,
  and falls back to the first surviving tab for `activeId`; invalid JSON,
  unknown versions, and empty layouts return null). Each tab is restored in
  order:
  - **Path tab with a draft:** claims the path (skips and focuses the owner if
    another window owns it), loads the disk file as the saved baseline when
    readable (otherwise the draft itself is the baseline), restores draft
    content, and marks the tab dirty.
  - **Path tab without a draft:** reads the file from disk; missing/unreadable
    files are skipped with a console warning; claims the path and skips if
    another live window owns it.
  - **Untitled tab:** content exists only in a draft. A clean untitled tab with
    no meaningful content is skipped; a recovered untitled tab is restored
    dirty until saved.
  - Missing files and claimed-by-other-window tabs are skipped; if nothing
    survives, a fresh untitled tab opens.
  - If the new layout key is absent/invalid, Notedown falls back to the legacy
    single-document `SESSION_KEY` recovery flow (prompting to recover unsaved
    changes) and migrates it into a workspace tab/draft.
- **Desktop secondary windows are live-session only.** Main and web persist to
  `__workspace_layout_v1__`; a secondary desktop window (`doc-N`) writes to its
  own key `__workspace_layout_v1__:doc-N` so it can never clobber the main
  window's layout. However, secondary windows themselves are not recreated on a
  full app restart, so only the main window restores its tabs/active selection
  after restarting the app. Secondary window layout keys are non-clobbering;
  their documents are not reopened automatically.

---

## Multiple windows (desktop only)

Multi-window is available only in the Tauri desktop app
(`PlatformShell.multiWindow === true`). The browser build reports
`multiWindow: false` and every window operation degrades to a no-op or a clear
desktop-only message. Mobile builds have no multi-window UI or capability (see
[Known limitations](#known-limitations-and-current-scope)).

### Creating and opening windows

- **File → New window** (`Mod+Shift+N`) creates an empty native window labelled
  `doc-1`, `doc-2`, … (the original window is `main`). The new window is
  1100×750 logical pixels with a 360×400 minimum, title `Notedown`, and starts
  with one blank untitled tab.
- **File → Open in New Window…** opens a picked file in a new native window.
  The document is staged as the new window's bootstrap document before the
  window loads; the frontend consumes it with `take_window_bootstrap` and seeds
  the workspace from it (writing a draft if it is dirty). The window title
  reflects the document and dirty state (`• name — Notedown`).
- **File → Open in New Tab…** always opens into the current window regardless of
  the open-destination setting.
- **Open Recent** entries: normal click honors the open-destination preference;
  right-clicking a recent entry offers explicit **Open in New Tab** and (desktop)
  **Open in New Window** actions.

### Moving tabs between windows

There are two supported ways to move an open document to another window, plus
tear-off to a new window:

1. **Tab context menu (reliable fallback):**
   - **Move to New Window** creates a new window containing the tab's document.
   - **Move to Window** lists all other live Notedown windows (excluding the
     caller); choosing one offers the document to that window.
2. **Drag a tab:**
   - Dragging within the tab strip reorders tabs in the current window.
   - Dragging outside the strip (beyond a 6 px margin) tears off or moves the
     tab. On release, the Tauri shell converts the drop point and source window
     geometry from CSS pixels to physical screen pixels (using the source
     window's scale factor, preferring OS outer position/size) and asks Rust
     `resolve_tab_drop`:
     - inside the source window → no-op;
     - over another visible, non-minimized Notedown window → move to that
       window (if multiple overlap, the active/last-focused window wins);
     - outside every Notedown window → create a new window at the drop position
       (logical coordinates; `physical / scale_factor`).
   - Pointer capture is best-effort (document-level pointer listeners and
     `setPointerCapture` when available); a synthetic/already-released pointer
     still falls back cleanly.
   - There is **no native titlebar-drag-to-merge**: dragging a window by its OS
     titlebar cannot merge it into another window. Use the tab drag or the
     context-menu commands instead.

### Cross-window transfer protocol

Transfers are staged through Rust `WorkspaceState` so both sides agree on
ownership:

1. Source offers `WindowDocument` (id, path, name, content, savedContent, dirty,
   lineEnding, encoding, mode, cursor) to the target label via
   `offer_document_transfer`. Rust rejects self-targets and unknown targets,
   stores a pending transfer with a `transfer-N` id, and emits
   `notedown:document-offer` to the target.
2. Target fetches the payload with `accept_document_transfer` (only the recorded
   target may accept). The target's offer handler rejects if the document id or
   path is already present in its workspace; otherwise it adds the document as a
   new active tab, writes a draft if dirty, and focuses the editor.
3. Target calls `finish_document_transfer` with `accepted`. Only the recorded
   target may finish. On acceptance, a path claim owned by the source moves to
   the target; if the path is unowned or already owned by the target it is
   handled safely, and a claim owned by a third window is left untouched. Rust
   emits `notedown:transfer-result` `{ id, accepted }` to the source.
4. The source closes/removes its tab only when `accepted` is true. On rejection
   the source keeps the tab and its draft and shows
   “The other window could not accept this tab.” A 10 s timeout is treated as
   rejection; if the target window is destroyed before finishing, Rust rejects
   the pending transfer back to the source. Transfer results that arrive before
   the offer response are buffered briefly to avoid IPC ordering races.

The tab shows a busy/transferring style while an offer is pending, and its close
button/context actions are disabled during the transfer.

### File ownership and duplicates

Rust `WorkspaceState` tracks normalized path → owning window label.

- **Path normalization:** empty paths and URI-looking paths (`://`) are returned
  unchanged (mobile); relative paths resolve against the current directory;
  existing paths are canonicalized, otherwise lexically normalized; Windows
  strips `\\?\` / `\\?\UNC\` prefixes and lowercases for case-insensitive
  matching.
- A claim held by a closed (non-live) window is stale and can be reclaimed.
- **Claims prevent the same file being open in two live windows at once:**
  - Opening into a tab when another window owns the path focuses that window
    and reports `owner-focused` instead of opening a duplicate.
  - Opening in a new window when another live window owns the path is rejected
    atomically by `create_document_window` with an “already open in another
    window” error.
  - Restoring tabs claims each path; paths owned elsewhere are skipped and the
    owner window is focused.
  - A path claim transfers to a new window when created with `doc.path`, and to
    the target window when a move transfer is accepted. Claims are released when
    a tab closes, when a window closes, and when Save As changes a document's
    path (only if the caller still owns the claim; `release_file` is a no-op
    otherwise).
  - Windows with the same file already open in another tab in the *same*
    workspace are deduplicated by path (activating the existing tab).
- **Save As preflight:** Save As now passes a `beforeWrite` hook to
  `io.saveFile(..., { alwaysPick: true, beforeWrite })`; the hook runs after the
  picker and before bytes are written (in both the Tauri and browser I/O
  implementations). It:
  1. blocks a destination already used by another tab in this workspace;
  2. claims the destination path before writing, blocking (and focusing the
     owner window for) a path claimed by another window;
  3. re-checks the workspace after the async claim to close race windows;
  4. releases any fresh claim if the picker is cancelled, the write fails, the
     tab closes mid-save, or a duplicate is found;
  5. performs defense-in-depth duplicate/claim checks after the write and
     releases the previous path's claim when the path changed.

### Closing tabs and windows

- **Close tab:** if the document is dirty, Notedown asks
  `Discard unsaved changes to <name>?` (native confirm dialog / browser confirm)
  with **OK = discard** and **Cancel**. There is no Save button in this prompt —
  save first if you want to keep changes. Cancelling keeps the tab. Confirming
  removes the tab, clears its draft, releases its path claim, and selects the
  next tab (right, else left).
- **Close window (titlebar X / OS close shortcut such as Alt+F4):** Notedown
  intercepts the close request, confirms each dirty document in the workspace in
  turn (discard/cancel; cancelling any one aborts the whole close), then cancels
  draft timers, clears the dismissed dirty drafts, releases all path claims,
  persists the window's layout, and destroys the window. In the browser a
  `beforeunload` guard warns when any tab is dirty.
- After a confirmed discard/close, drafts for the discarded documents are
  cleared and are not recovered on the next launch.

---

## Opening files: destination preference

`Settings → Files → Open files in` stores `settings.openDestination`:

- `'tab'` — default. Ordinary opens open a new tab in the current window.
- `'window'` — desktop only. Ordinary opens open a new document window.

How the preference is applied (`resolveOpenDestination` in `src/app/app.ts`):

| Action | Behavior |
| --- | --- |
| Plain **Open…** (`Mod+O`) | Uses `openDestination` (desktop); web always tab |
| Normal **Open Recent** click | Uses `openDestination` (desktop); web always tab |
| **Open Recent** context menu | Explicit **Open in New Tab** / **Open in New Window** (overrides preference; window action desktop only) |
| **Open in New Tab…** menu | Explicit tab (overrides preference) |
| **Open in New Window…** menu | Explicit window (desktop only; web shows a desktop-only alert) |
| OS file open after launch (file association / second instance / `RunEvent::Opened`) | Uses `openDestination`; targeted to the active/last-focused window; falls back to tab on non-desktop |
| Startup OS file open | Always opens as a tab in the initial window (`forceTabForInitialPass`) |
| Web app | Always tab; the **New window** radio is disabled and shows “Separate windows are desktop-only.”; a stored `'window'` value is displayed/treated as `'tab'` |

Additional open rules:

- **File already open:** if the path is already a tab in the current window,
  that tab is activated and focused instead of creating a duplicate. If another
  live window owns the path, tab/OS opens focus that window
  (`owner-focused`). An explicit open-in-new-window while another live window
  owns the path fails with an “already open in another window” error (no
  duplicate window/tab). Opening an already-open file in the current window via
  **Open in New Window** activates the existing tab in the current window.
- **Pristine blank reuse:** when opening a file into a tab, a current active
  tab that is untitled, clean, and has empty content/savedContent is replaced by
  the opened file. This also applies to the blank tab a newly created empty
  window starts with. Opening into a new window seeds that new window directly
  from the bootstrap document instead of creating an extra blank tab.
- **OS-open routing (desktop):** `src-tauri/src/open.rs` buffers targeted
  batches per window. New requests go to the active/last-focused Notedown window
  (`WorkspaceState.active_label`, updated on `Focused`), falling back to `main`,
  then any live document window; if no Notedown window exists (for example
  macOS after closing every window), a new empty window is created and targeted.
  The target window is unminimized/shown/focused and receives the payload-less
  `notedown:open-file` wake-up; `take_pending_open_paths` returns only batches
  targeted at the caller plus untargeted startup batches (atomically drained
  once). Second launches forward argv through `tauri-plugin-single-instance`;
  macOS file associations arrive as `RunEvent::Opened` URLs. Paths are filtered
  to existing Markdown files (md/markdown/mdown/mkd/mkdn/mdwn); relative args
  resolve against the launching process's cwd.

---

## Menus, settings, and keyboard shortcuts

### File menu additions

- **New window** (`Mod+Shift+N`)
- **Open in New Tab…**
- **Open in New Window…**

(The existing **New** action remains the new-tab action, `Mod+N`.)

### Tab context menu

- New tab
- Close tab
- Move to New Window (desktop only; disabled when already transferring)
- Move to Window → other live Notedown window titles (desktop only; shows
  “No other windows” when none, “Loading windows…” while fetching, and
  “Unavailable while transferring” while busy)

### Settings

- **Files → Open files in:** **New tab** (default) / **New window**. The window
  choice is disabled on hosts without multi-window support (web, mobile) with
  the hint “Separate windows are desktop-only.” Changing settings in one window
  broadcasts to other live windows (`notedown:settings-changed` from Rust when
  settings are written; browser uses `localStorage` `storage` events for
  `notedown.settings`/`notedown.recents`) and is applied live without writing
  back, so there is no event loop.

### Keyboard shortcuts

All chords come from `src/app/shortcuts.ts` (`Mod` = Ctrl on Windows/Linux, Cmd
on macOS):

| Action | Shortcut | Scope |
| --- | --- | --- |
| New tab (`new`) | `Mod+N` | Web + desktop |
| New window (`new-window`) | `Mod+Shift+N` | Desktop only (web shows desktop-only alert) |
| Close tab (`close-tab`) | `Mod+W` | Web + desktop |
| Next tab (`next-tab`) | `Mod+Tab` | Web + desktop |
| Previous tab (`prev-tab`) | `Mod+Shift+Tab` | Web + desktop |
| Open in New Tab / New Window | Menu actions (no default chord) | Tab both; window desktop only |

**Web caveat:** browsers may reserve chords such as `Ctrl+W` (close browser
tab), `Ctrl+Tab`/`Ctrl+Shift+Tab` (switch browser tab), and `Ctrl+Shift+N`
(private window). Those shortcuts can be intercepted by the browser before the
page sees them; use the tab strip, menus, and buttons on web. On macOS,
`Cmd+Tab` is the OS application switcher and `Cmd+W` may be handled by the
window manager/browser; use the in-app controls when a chord does not reach the
page. The web app never creates separate windows.

---

## Security and capabilities

- **Capability windows:** `src-tauri/capabilities/desktop.json` is scoped to
  `windows: ["main", "doc-*"]` with minimal permissions: `core:default`,
  `core:window:default`, `core:window:allow-close`, `core:window:allow-destroy`,
  `core:window:allow-set-title`, `opener:default`, `dialog:allow-open`,
  `dialog:allow-save`, `dialog:allow-message`. There is no broad `$HOME` or
  filesystem scope; all file I/O stays in Rust commands. `mobile.json` covers
  only `["main"]` — mobile has no multi-window capability.
- **Dialogs:** dialog-using Rust commands remain `#[tauri::command(async)]` and
  are parented to the calling window (`.set_parent(&window)` / `.parent(&window)`)
  so a dialog never blocks the GTK main thread and modal parenting follows the
  originating window.
- **Transfer validation:** `offer_document_transfer` rejects self-targets and
  unknown/non-Notedown labels; `accept_document_transfer` and
  `finish_document_transfer` verify the caller is the recorded target; path
  claims only move on acceptance from the source owner. `resolve_tab_drop` only
  considers visible, non-minimized Notedown windows (never the caller).
  `release_file` only drops a claim when the caller still owns it. Target close
  auto-rejects pending transfers back to the source; source close cleans up
  pending transfers/bootstraps/reserved labels.
- **DOM safety:** the tab strip and tab context menu are built with
  `document.createElement` and `textContent` (no `innerHTML` of user content);
  user document content continues to go through the existing CodeMirror live
  preview and DOMPurify pipeline unchanged.
- **Bootstrap/offer payloads:** the window bootstrap and offered document are
  plain JSON `WindowDocument` values validated by the workspace store on add
  (duplicate path/id checks, cursor/mode normalization, BOM stripping).

---

## Architecture file map

### Frontend

| File | Responsibility |
| --- | --- |
| `src/app/workspace.ts` | `WorkspaceStore` per-window source of truth: ordered `docs` + `activeId`; each `WorkspaceDoc` holds stable `id` (`doc-…`), path/name, content/savedContent/dirty, lineEnding/encoding, per-tab `mode`, cursor. Handles add/dedupe by path, updateContent dirty derivation from saved baseline, markSaved, setActive, close, move reorder, replaceAll, rename, unique untitled names. |
| `src/app/workspacePersistence.ts` | Metadata-only layout serialization/validation (`WORKSPACE_LAYOUT_KEY = '__workspace_layout_v1__'`), per-doc draft keys (`workspaceDraftKey` → `d:doc:<escaped id>`), draft read/write/clear. |
| `src/app/tabs.ts` | Plain-DOM tab strip controller: tablist/tab rendering (title, dirty dot, close button), new-tab button, click/middle-click/keyboard activation and close, pointer drag reorder with drop indicator, outside-strip detach callback, accessible tab context menu with async window list and busy state. |
| `src/app/app.ts` | Orchestration: active-tab mirror into `appState`, `EditorStateSnapshot` map and tab-switch capture/restore, per-doc draft autosave timers and layout persistence, open destination resolution (`resolveOpenDestination`), pristine blank reuse, file claim calls, Save As `beforeWrite` preflight, close-tab/window discard guards, restore/bootstrap/legacy migration, drag/detach/move/offer transfer handlers, settings/recents shell sync. |
| `src/editor/editor.ts` | `EditorStateSnapshot`, `captureState()`, `restoreState(snapshot, modeOverride)` (reconfigures read-only/mode/wrap, restores state and scroll without firing onChange), `resetHistory()`, per-tab editor state handoff. |
| `src/platform/shell.ts` | `PlatformShell` interface and shared types (`WindowDocument`, `WindowInfo`, `TabDropPoint`, `TabDropResult`): bootstrap, offer handler, new window/open, move, dropTab, list/focus windows, claim/release file, settings/recents broadcasts. `getPlatformShell()` picks Tauri vs browser at call time. |
| `src/platform/tauriShell.ts` | Desktop implementation via Tauri `invoke`/`listen`: transfer offer/result event bridging with early-result buffering and 10 s timeout, drop coordinate conversion (CSS→physical using `scaleFactor`, OS outer rect preferred), window ops, claims, settings/recents listeners. Event names mirror Rust (`notedown:document-offer`, `notedown:transfer-result`, `notedown:settings-changed`, `notedown:recents-changed`). |
| `src/platform/browserShell.ts` | Browser implementation: `multiWindow: false`, no-op/unsupported window operations (throw desktop-only messages for new window), cross-tab settings/recents broadcast via `storage` events. |
| `src/app/settings.ts` | `Settings.openDestination: 'tab' | 'window'` (default `'tab'`), merge/normalize stored values. |
| `src/app/settingsUI.ts` | **Files → Open files in** radio group, disables **New window** and shows the desktop-only hint when `supportsWindows()` is false. |
| `src/app/menu.ts` | File menu entries `new-window`, `open-new-tab`, `open-new-window`; hotkey hints from `shortcuts.ts`. |
| `src/app/shortcuts.ts` | Canonical chord map: `new` (`Mod-n`), `new-window` (`Mod-Shift-n`), `close-tab` (`Mod-w`), `next-tab` (`Mod-Tab`), `prev-tab` (`Mod-Shift-Tab`); `findDuplicateChords()` guard. |
| `src/app/helpContent.ts` | Help entries for the new menu/shortcut actions. |
| `src/app/app.ts` / `src/main.ts` / `index.html` | `#tab-bar` mount between `#menubar` and `#editor-area`; window title mirrors the active tab's dirty state and name. |
| `src/styles/tabs.css` | Tab strip, dirty dot, close/new buttons, drag feedback/drop indicator, transferring state, context menu styling. |

### Rust backend (`src-tauri/`)

| File | Responsibility |
| --- | --- |
| `src-tauri/src/workspace.rs` | Managed `WorkspaceState` + commands. Window labels `main` and `doc-<n>`; state holds `bootstraps` (bootstrap docs staged before a window loads), `claims` (normalized path → owner label), `transfers` (pending `transfer-N` offers), `reserved_labels` (races during window creation), `active_label` (last focused, OS routing), counters. Commands: `take_window_bootstrap`, `create_document_window` (atomic claim transfer/claim/error + rollback on build failure), `create_empty_document_window`, `list_windows`, `focus_window`, `offer_document_transfer`, `accept_document_transfer`, `finish_document_transfer`, `resolve_tab_drop`, `claim_file`, `release_file`. `handle_window_event` tracks `Focused` and cleans `Destroyed` (removes bootstraps/reserved labels/claims, rejects pending transfers to/from a destroyed window, updates active label fallback, forgets pending open paths). New windows are 1100×750 with 360×400 minimum. |
| `src-tauri/src/open.rs` | Targeted `PendingOpenPaths` batches (`PendingOpenBatch { target, paths }`), `queue_and_notify` routes to active window / fallback `main` / new empty window, raises and focuses target, emits payload-less `notedown:open-file`; `take_pending_open_paths` returns targeted batches to the matching caller and untargeted startup batches once; `forget_window` drops batches for destroyed windows; argv/URL filtering to existing Markdown files. |
| `src-tauri/src/io.rs` | File/settings/recents/draft commands and dialogs (async, parented to caller window). Writing settings emits `notedown:settings-changed`; writing recents emits `notedown:recents-changed` to all windows. |
| `src-tauri/src/lib.rs` | Registers `PendingOpenPaths`, `WorkspaceState`, single-instance forwarding (`paths_from_args` → `queue_and_notify`), `Builder::on_window_event` → `workspace::handle_window_event`, platform window tweaks (Linux WebKitGTK smooth scrolling disabled) for every created window, macOS `RunEvent::Opened`, and the full command list. |
| `src-tauri/capabilities/desktop.json` | Desktop capability covering `main` + `doc-*` window labels with minimal window/dialog/opener permissions (no broad FS scope). |
| `src-tauri/capabilities/mobile.json` | Mobile capability covering only `main`; mobile has no separate-window support. |

---

## Known limitations and current scope

Be aware of these when testing or extending the feature:

- **No native titlebar-drag-to-merge.** Dragging a window by its OS titlebar
  does not merge windows or tabs. The supported merge/rearrange gestures are
  dragging a tab within/outside the strip and the tab context menu **Move to New
  Window** / **Move to Window** (the most reliable fallback, especially on
  Wayland or mixed-DPI setups).
- **Drag hit-testing is best-effort.** Pointer capture is best-effort, and drop
  coordinates use the source window's scale factor. On Wayland (and mixed-DPI
  multi-monitor setups) OS window geometry/positioning may be unsupported or
  approximate: moving onto another window is approximate, and creating a new
  window at the drop position may fall back to the compositor's default
  position.
- **Secondary windows do not restore across a full app restart.** Main window
  and web restore their tabs/active tab from persisted layout + drafts. Desktop
  secondary windows (`doc-N`) only live for the current session; their layout
  keys are written per-window (non-clobbering) but are not re-opened on restart.
- **Mobile has no multi-window.** `mobile.json` only grants the `main` window,
  and the multi-window experience is designed for desktop.
- **Browser has no separate windows.** All open-in-new-window actions explain
  that separate windows are desktop-only; the setting's **New window** option is
  disabled and shown as tab. Browsers may intercept `Ctrl+W`, `Ctrl+Tab`,
  `Ctrl+Shift+Tab`, and `Ctrl+Shift+N` before the page receives them.
- **Close prompts are discard/cancel only.** Closing a dirty tab or window asks
  whether to discard unsaved changes; there is no **Save** button in the prompt.
  Save first. Confirming discard clears that document's draft; cancelling aborts
  the close.
- **The last tab closes the window on desktop.** On web/single-window hosts the
  last tab is replaced with a blank untitled tab instead.
- **Explicit Open in New Window of a file owned by another live window reports
  an error** (“already open in another window”) rather than focusing the owner;
  tab opens, Open Recent, OS opens, and Save As focus the owning window.
- **Untitled recovered tabs stay dirty** until saved (their saved baseline is
  the recovered draft), which is intentional so unsaved content is not silently
  treated as saved.
- **Tab strip is app-shell only.** The embeddable `@codecody93/notedown-editor`
  package and Node renderer do not include tabs, multi-window, or this app-shell
  state.

---

## Verification

Run these from the repository root; for `cargo check`, run in `src-tauri/`:

```sh
npm run typecheck
npm test
npm run build:web
(cd src-tauri && cargo check)
npm run tauri build
```

`npm run verify` chains version check, typecheck, tests, web/embed build, and the
desktop bundle. Manual QA should cover Windows, macOS, and Linux (plus browser
web app); use the checklist below.

---

## Manual QA checklist

Mark items after verifying; add `-#` subtext if anything deviates.

### Setup

- [ ] Build both surfaces: web (`npm run dev` or `npm run build:web`) and
      desktop (`npm run tauri dev` or the `npm run tauri build` bundle). Record
      platform, display server on Linux (`X11` / `Wayland`), and scaling.

### Tabs (web and desktop)

- [ ] **Tab strip placement.** The tab strip renders between the menubar and the
      editor, is scrollable when many tabs are open, and the `+` button creates a
      tab.
- [ ] **Unique untitled tabs.** Creating several new tabs names them
      `untitled.md`, `untitled-2.md`, `untitled-3.md`, … with no duplicates.
- [ ] **Dirty dot.** Typing shows the dot on that tab and in the status bar;
      saving clears it; undoing back to the saved content clears the dot and the
      draft.
- [ ] **Close actions.** Close via `×`, middle-click, `Mod+W`, the context menu,
      and `Delete`/`Backspace` on a focused tab. Closing the last tab creates a
      fresh blank tab on web and closes the window on desktop.
- [ ] **Reorder.** Drag a tab within the strip; a drop indicator shows the
      insertion point and the order updates. Pressing a tab without dragging
      activates it (no accidental reorder).
- [ ] **Keyboard navigation.** With focus in the tab strip, `ArrowLeft`/
      `ArrowRight` wrap between tabs, `Home`/`End` reach first/last, `Enter`/
      `Space` activate, and focus stays in the tab strip after re-render.
- [ ] **Per-tab undo/selection/scroll.** Edit in tab A, switch to tab B, edit,
      switch back and press `Mod+Z`: only B's edit undoes in B; A's undo history,
      selection, and scroll position are preserved independently. Repeat with
      live/source mode toggled per tab (mode stays per tab; window settings such
      as wrap/font/spellcheck apply across tabs).
- [ ] **Context menu.** Right-click a tab: **New tab**, **Close tab**, and
      desktop move entries appear; arrow keys/Escape work; Escape restores
      focus; outside click/scroll/resize/blur closes it.

### Drafts and reload/recovery (web and desktop)

- [ ] **Autosave + reload.** In each of two tabs, type distinct content; wait
      past the 3 s debounce; reload/reopen. Both tabs return in order with the
      same active tab, content, per-tab mode, cursor, and scroll; dirty tabs are
      restored dirty with their draft.
- [ ] **Clean untitled tabs.** A pristine untitled blank tab is not restored as
      content; a non-empty untitled dirty tab is recovered dirty.
- [ ] **Missing file handling.** Open a file, quit cleanly, delete/move the file
      on disk, relaunch: the missing tab is skipped (console warning) and other
      tabs restore. If no tab survives, a single blank untitled tab opens.
- [ ] **Flush on switch.** Type in tab A and immediately switch to tab B before
      the debounce fires; reload — A's draft contains the latest text.
- [ ] **Primary window vs secondary windows (desktop).** Add tabs in the main
      window and in a secondary `doc-*` window, then fully quit and relaunch.
      Main restores its tabs/active tab; the secondary window is not recreated
      and does not clobber main's restored state. (Web: the browser reload
      restores the workspace like main.)

### Open destination preference and overrides (desktop + web)

- [ ] **Default tab.** Fresh profile: `Settings → Files → Open files in` shows
      **New tab** selected. Plain `Mod+O`, normal Open Recent click, and an OS
      open go to tabs in the current window.
- [ ] **Window preference (desktop).** Select **New window**. Plain `Mod+O` and
      a normal Open Recent click open a new `doc-N` window; an OS open after
      launch also opens a new window. Reopen Settings in a second window and
      confirm the setting mirrored live (settings broadcast), and that changing
      it in the second window mirrors back to the first without loops.
- [ ] **Explicit overrides.** With preference **New window**, **File → Open in
      New Tab…** and the recent context menu's **Open in New Tab** open a tab in
      the current window. With preference **New tab**, **File → Open in New
      Window…** and **Open in New Window** open a new window.
- [ ] **Startup OS open.** Launch Notedown by opening a `.md` file (file
      association / second instance) with preference **New window** set from a
      prior session: the initial startup file still opens as a tab in the
      window that launches.
- [ ] **Duplicate file focus.** With a file open in tab/window A, opening the
      same file again (Open, Open Recent, OS open) activates/focuses tab or
      window A instead of creating a second copy; **Open in New Window** on a
      file owned by another window reports “already open in another window”.
- [ ] **Pristine blank reuse.** With a single clean empty untitled tab (or a
      newly created empty window), open a file: the blank tab is replaced by the
      opened file rather than leaving an extra `untitled.md` tab.
- [ ] **Web force-tab.** In the web app, Settings shows **New window** disabled
      with the desktop-only hint; all opens go to tabs; **Open in New Window…**
      / **New Window** actions show the desktop-only alert.

### Save As and file claims (desktop; same-window checks also on web)

- [ ] **Duplicate tab blocked.** Open `a.md`, use Save As on another tab and
      choose `a.md`: an “already open in another tab” alert appears and no file
      is written/overwritten.
- [ ] **Other-window claim blocked.** Open `b.md` in window 1; in window 2 use
      Save As and pick `b.md`: an “already open in another window” alert appears,
      window 1 is focused, and no write occurs. On Windows, test a different
      letter case for the same path.
- [ ] **Cancel/failure cleanup.** Start Save As, pick a new path, then cancel or
      trigger a write failure: the fresh claim is released (another window can
      now open/save to that path). Closing a tab/window releases its claims so
      other windows can open the file.
- [ ] **Save As moves claim.** Save As a file to a new path in window 1; from
      window 2 open the old path (allowed) and attempt the new path (blocked and
      focuses window 1).

### Multiple windows, transfers, and drag/detach (desktop)

- [ ] **New window.** **File → New window** / `Mod+Shift+N` creates `doc-N`
      (list windows from a tab context menu to confirm labels/titles), sized
      ~1100×750, min ~360×400, with one blank untitled tab. The new window's
      editor is focused.
- [ ] **Move to New Window (context menu).** Right-click a tab → **Move to New
      Window**: a new window opens with that document (dirty content and mode
      preserved), and the source tab is removed. With a dirty document, the
      target keeps the dirty state.
- [ ] **Move to Window + accept.** With two windows open, right-click a tab in
      window 1 → **Move to Window** → window 2: the tab appears active in window
      2 and disappears from window 1; window title updates in both.
- [ ] **Rejection retains source.** Offer a document that window 2 already has
      (same id or same path): window 2 rejects, window 1 keeps the tab and shows
      “The other window could not accept this tab.” Also verify the 10 s timeout
      path (e.g. a hung/unresponsive target in devtools) treats the transfer as
      rejected and leaves the source tab intact.
- [ ] **Busy state.** While a transfer is pending, the tab shows the
      transferring style, has `aria-busy="true"`, and its close button/context
      move actions are disabled until the transfer resolves.
- [ ] **Drag reorder vs detach.** Drag a tab within the strip (reorders, no
      window created). Drag a tab outside the strip and release over another
      window (moves there) and outside all windows (creates a new window near
      the drop position and removes the source tab). Dragging out and releasing
      over the same window leaves the tab in place.
- [ ] **Target-closed race.** Close the target window while a transfer is
      pending: the source receives a rejection and keeps its tab.
- [ ] **Titlebar merge is not supported.** Confirm dragging the native OS
      titlebar of a window does not merge tabs/windows, then use the tab context
      menu **Move to Window** / **Move to New Window** as the reliable fallback.

### Close behavior

- [ ] **Close dirty tab.** Closing a dirty tab prompts “Discard unsaved changes
      to <name>?”; Cancel keeps the tab/content; OK discards, clears the draft,
      and releases the claim. There is no Save button in the prompt (document
      this as expected).
- [ ] **Close dirty window.** With multiple dirty tabs, window close prompts
      once per dirty document; cancelling any prompt aborts the whole close
      (window stays, tabs intact). Confirming all closes the window, clears
      dismissed dirty drafts, releases claims, and persists layout. Reopen the
      app: the main window restores clean path tabs only (discarded docs are not
      recovered); a closed secondary window does not return.
- [ ] **Last tab closes window (desktop) / blank tab (web).** Close the final
      tab in a desktop window: the window closes (no zero-tab state) and layout
      is saved. On web, a new blank `untitled.md` tab appears.
- [ ] **Browser unload guard.** On web with a dirty tab, reload/close the page
      triggers the browser's leave-site warning.

### OS open routing and single instance (desktop)

- [ ] **Focused/last-focused routing.** With `main` and `doc-1` open, focus
      `doc-1` and open a Markdown file from the OS (double-click / file
      association / second launch with a path argument): the file opens in
      `doc-1` (following `openDestination`) and `doc-1` is raised/focused. Focus
      `main` and repeat: it opens in `main`.
- [ ] **Second-instance forwarding.** Launch another Notedown process with a
      file path argument while the app is running: no second app instance
      appears; the path is routed to the active window and focused.
- [ ] **macOS all-windows-closed.** Close every Notedown window (if the app
      stays running), then open a file from Finder: a new empty window is
      created and shows the file as a tab.
- [ ] **No windows / startup paths.** Launch fresh with a file path (Windows/
      Linux argv, macOS `RunEvent::Opened`): the file opens as a tab in the main
      window even if `openDestination` is `'window'`, with no extra blank window.

### Cross-window sync and platform specifics

- [ ] **Settings/recents broadcast.** Change theme/settings in one window:
      other live windows update live without writing back. Open a file in one
      window: Open Recent in other windows updates.
- [ ] **Linux Wayland caveat.** On Wayland, drag-to-move onto another window
      may be approximate and tear-off to a new window may place the window at
      the compositor's default position instead of the drop coordinates. Record
      whether X11 behaves accurately and note Wayland deviations as expected
      current limitations; verify the context-menu move fallback works.
- [ ] **Mixed-DPI multi-monitor.** With windows on displays of different scale
      factors, test drag-to-window and tear-off coordinates; note approximate
      placement as expected. Confirm command-based moves still work.
- [ ] **Web multi-tab sync.** Open two browser tabs of the web app: settings and
      recents changes mirror via `storage` events; no separate OS windows are
      created; `Ctrl+W`/`Ctrl+Tab` browser behavior is noted (browser may
      intercept in-app chords; tab strip remains usable).
- [ ] **Mobile (out of scope).** Confirm mobile builds still expose only the
      `main` window capability and do not present multi-window UI as supported
      (mobile multi-window is not implemented).
