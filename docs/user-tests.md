# Notedown — User Test Checklist

Focused manual QA for current features. Check `[ ]` after verifying; add a subtext `-#` below an item if anything deviates.

## Tester info

- Date:
- Platform (Windows 11 / macOS / Linux / Android / iOS):
- Build/version:
- Mode tested (browser dev / Tauri dev / built installer):
- Hotkey convention (Ctrl on Windows/Linux, Cmd on macOS):

## Test conventions

- `Mod` = **Ctrl** on Windows/Linux, **Cmd** on macOS.
- Test update checks against a real published release, or temporarily stub the GitHub API response.

---

## Check for updates

- [ ] **U1 — Manual check from the File menu.** File → Check for updates… opens the dedicated **Check for updates** dialog (it must **not** open the About dialog) and runs a fresh check. It finishes with either "you're up to date" (current version shown) or the newer version number plus a download action — never a blank/stuck state. Closing the dialog restores the editor caret and focus.

  - [ ] **U1b — About has no update controls.** File → About shows only the app name, version, summary, and the "Support Notedown" (GitHub Sponsors) link — no update status, installer/release-notes links, or auto-check toggle.

- [ ] **U2 — Update available → installer + release notes.** With a newer release published (or mocked), the Check for updates dialog shows the newer version and a download button/link. Clicking it opens the correct OS installer in the **external browser** — `.msi` on Windows, `.dmg` on macOS, `.AppImage` on Linux — and does not navigate the app webview or download in-app. The release-notes link opens the matching `github.com/CodeCody93/Notedown/releases/...` page. Verify the URL is `https://` and points at the Notedown repository (no arbitrary redirect).

- [ ] **U3 — Opt-in checkbox sync (default off).** Settings → Updates and the Check for updates dialog show the same "check automatically" checkbox. On a fresh profile it is **off** by default. Toggling it in either place updates the other immediately (reopen the other surface to confirm), persists across restart, and enabling it triggers exactly one immediate check even when the 24h throttle has not elapsed / the last check was recent. Disabling it stops future automatic checks.

- [ ] **U4 — 24h throttle + status-bar pill.** With auto-check on and a `lastUpdateCheckAt` older than 24h, startup runs one silent check; launching again within 24h runs none (confirm via the network panel). When a newer release is found, the status-bar pill appears reading `Update X.Y.Z available`. Clicking the pill opens the Check for updates dialog showing the **cached** result and performs no new network request.

- [ ] **U5 — Offline / rate-limited.** Disconnect the network (or exhaust the GitHub unauthenticated rate limit), then run a manual check: the Check for updates dialog shows a short, friendly error (no raw JSON/stack trace) and the app remains fully usable. An automatic/startup check fails silently — no dialog, no pill, and `lastUpdateCheckAt` is not advanced by the failure, so the next eligible startup retries.

- [ ] **U6 — CSP + web parity.** In the built desktop installer, the check succeeds under the production Tauri CSP and DevTools shows **no** `connect-src` / CSP violation for `https://api.github.com`. In the GitHub Pages web app the same check succeeds (public GitHub API, CORS allowed), and an available update's download/release link opens in a new tab rather than replacing the editor.

## Notes

- The app never downloads or installs updates itself; it only opens external URLs through the platform layer.
- GitHub's unauthenticated API is rate-limited per IP — repeated QA runs can hit the limit; wait or use another network before treating U5 as a bug.

---

## Embed toolbar

Exercise these in `examples/embed-demo/` (`npm run demo:embed`) or a host page
that mounts `@codecody93/notedown-editor`.

- [ ] **E1 — Full preset menus.** Create an editor with `toolbar: { preset: 'full' }`. The toolbar shows undo/redo, inline styles including underline, Header, List, and Extra dropdowns, and the mode toggle. Header lists Paragraph plus H1–H6; List lists bulleted, numbered (decimal/alpha/roman), and task lists; Extra includes the nested Graph submenu with pie, bar, and line leaves. The compact `toolbar: true` toolbar is not mixed in.

- [ ] **E2 — Extra menu in a short editor.** Give the mount a 220 px height (the minimum) and open Extra. The menu stays fully visible — it scrolls or flips above the button as needed — with no clipped items and no menu hidden behind the editor edge. Repeat near the right edge of the window.

- [ ] **E3 — Themes style popovers.** Switch through `light`, `dark`, `system` (with the OS toggled both ways), and `inherit` (with host variables overridden on `.notedown-editor-root`). Open a dropdown in each: the panel background, text, borders, hover state, and nested submenu arrow all match the theme, with readable contrast. No panel keeps the previous theme's colors.

- [ ] **E4 — Menus dismiss.** Open a dropdown, then press Escape, click outside the toolbar, scroll the page, and resize the window in separate runs. Each action closes the open menu (including an open nested submenu) and leaves no stray popover behind. After closing, the editor remains usable and no focus trap blocks typing.

- [ ] **E5 — Commands edit content and keep selection.** Select a word, then apply bold, underline, H2, bulleted list, numbered list, blockquote, inline code, and code block from the toolbar. Each changes the Markdown/source content (verify in source mode) and the original selection or caret context remains usable; pressing a toolbar button never collapses or loses the selection before the command runs. The table item inserts a 3×3 GFM table template, and the graph leaves insert starter chart syntax (no app-style builder dialogs appear).

- [ ] **E6 — Emoji picker.** Open the emoji picker from Extra, type a search term (for example "smile"), and insert a result. The emoji is inserted at the caret, the editor keeps the document content otherwise intact, and clicking outside or pressing Escape closes the picker.

- [ ] **E7 — Multiple embeds stay scoped.** Mount two editors with full toolbars on one page. Commands and mode changes apply only to the editor whose toolbar was used; each dropdown positions against its own toolbar; opening a popover in one editor closes another editor's open popover (single-popover behavior), and no listener or menu state leaks between them.

- [ ] **E8 — Destroy with a menu open.** Open a dropdown (or the emoji picker), then call `editor.destroy()`. The popover and toolbar disappear immediately, no error is thrown, and interacting with the page afterward (click, keydown, scroll, resize) triggers no stale listeners or console errors. Calling `destroy()` again stays a no-op.

- [ ] **E9 — Compact toolbar unchanged.** Create an editor with `toolbar: true`. The toolbar still renders exactly the original six groups — undo/redo, bold/italic/strikethrough, H1/H2, bulleted/numbered list, link/inline code, mode — with no dropdown buttons.

---

## Tabs and multiple windows

Manual QA for the multi-tab workspace (web **and** desktop) and the desktop-only
multiple-window feature. See [`docs/tabs-multiwindow.md`](tabs-multiwindow.md)
for behavior, architecture, and the full QA checklist. `Mod` = Ctrl on
Windows/Linux, Cmd on macOS. Items marked **desktop only** do not apply to the
web app (the web app has tabs but no separate windows).

### Tabs (web + desktop)

- [ ] **T1 — Tab strip markup and basics.** A tab strip appears between the menubar and the editor. The `+` button, **File → New**, and `Mod+N` add tabs named `untitled.md`, `untitled-2.md`, `untitled-3.md`, … (unique names). The active tab is highlighted; clicking a tab activates it. Dirty tabs show a dot that appears on edit and disappears after save or after undo returns to the saved content.

- [ ] **T2 — Close and reorder.** Close tabs with the `×` button, middle-click, `Mod+W`, the tab context menu, and `Delete`/`Backspace` on a focused tab. Drag a tab within the strip: a drop indicator shows where it will land and the order updates; a click without drag does not reorder. Closing the last tab opens a fresh blank tab on web and closes the window on desktop (desktop-only check).

- [ ] **T3 — Per-tab undo, selection, scroll, and mode.** Edit in tab A, switch to tab B, edit, switch back and press `Mod+Z`. Only tab B's edit undoes in B; tab A keeps its own undo stack, selection, and scroll position. Toggle live/source mode (`Mod+/` or status bar) per tab: each tab keeps its own mode across switches. Window-level settings (wrap, font size/line height, spellcheck, read-only) stay global across tabs.

- [ ] **T4 — Keyboard and context menu.** With focus in the tab strip, `ArrowLeft`/`ArrowRight` wrap between tabs, `Home`/`End` jump to first/last, and `Enter`/`Space` activate. Right-click a tab: **New tab** / **Close tab** open the menu; Arrow keys/Home/End navigate; Escape closes and restores focus; outside click, scroll, resize, and window blur dismiss it. On desktop the menu also shows **Move to New Window** and **Move to Window**; on web those move entries are absent/disabled.

- [ ] **T5 — Shortcuts and web caveat.** `Mod+N` new tab, `Mod+W` close tab, `Mod+Tab` next tab, `Mod+Shift+Tab` previous tab. On desktop `Mod+Shift+N` opens a new window; on web it shows the desktop-only alert. **Web:** verify the tab strip/buttons/menu work even if the browser intercepts `Ctrl+W`, `Ctrl+Tab`, `Ctrl+Shift+Tab`, or `Ctrl+Shift+N` (browser-reserved chords may never reach the page). On macOS note that `Cmd+Tab` is the OS app switcher.

- [ ] **T6 — Drafts and reload recovery (web + desktop main).** Type distinct content in two tabs, wait past the 3 s autosave debounce, then reload (web) or quit/relaunch (desktop). Both tabs return in order with the same active tab, content, per-tab mode, cursor, and scroll. Dirty tabs restore dirty; an empty clean untitled tab is not restored; a non-empty untitled dirty tab is recovered dirty. Missing files are skipped with a console warning, and if nothing survives a blank untitled tab opens.

- [ ] **T7 — Dirty close prompt.** Closing a dirty tab prompts “Discard unsaved changes to <name>?” with discard/cancel only (no Save button); Cancel keeps the tab/content, OK discards, clears the draft, and releases any file claim. Closing a dirty window prompts once per dirty document; cancelling any prompt aborts the close. After a confirmed close, discarded docs are not recovered on relaunch.

### Open destination, duplicates, and Save As

- [ ] **T8 — Open destination setting.** Fresh profile: **Settings → Files → Open files in** has **New tab** selected. On web the **New window** radio is disabled and shows the desktop-only hint, and all opens stay in tabs. On desktop select **New window**: plain `Mod+O`, a normal Open Recent click, and OS opens after launch create a new `doc-N` window (desktop only). Reopen Settings in another window to confirm the setting mirrored live.

- [ ] **T9 — Explicit overrides and startup OS open.** With preference **New window**, **File → Open in New Tab…** and the recent context menu's **Open in New Tab** open a tab in the current window. With preference **New tab**, **Open in New Window…** / **Open in New Window** open a new window (desktop only; web shows the desktop-only alert). Launching the app by opening a file (file association / second instance) always opens that startup file as a tab in the initial window, even when the preference is **New window** (desktop only).

- [ ] **T10 — Duplicate focus and pristine blank reuse.** With a file already open in tab/window A, opening it again (Open, Open Recent, OS open) activates/focuses tab or window A instead of duplicating it. On desktop, **Open in New Window…** on a file owned by another live window reports “already open in another window”. With a single clean blank untitled tab (or a freshly created empty desktop window), opening a file replaces the blank tab rather than leaving an extra `untitled.md`.

- [ ] **T11 — Save As preflight and claims (desktop; same-window duplicate check on web).** Save As to a path already open in another tab is blocked with an “already open in another tab” alert and writes nothing. On desktop, Save As to a path open in another window is blocked, focuses that window, and writes nothing (also test a different case on Windows). Cancel/failure/close-mid-save releases any fresh claim. Saving under a new path releases the old claim so another window can open the old file.

### Multiple windows (desktop only)

- [ ] **T12 — New window and Open in New Window.** **File → New window** / `Mod+Shift+N` creates a new native window labelled `doc-N` (~1100×750, min ~360×400) with one blank untitled tab; the tab context menu's **Move to Window** list shows the other live windows (excluding the caller). **File → Open in New Window…** creates a new window seeded with the chosen file, with the title reflecting name/dirty state, and no extra blank tab.

- [ ] **T13 — Move to New Window / Move to Window.** Right-click a tab → **Move to New Window** creates a new window with that document and removes the source tab. Right-click a tab → **Move to Window** → another window moves the tab there (active in target, removed from source, dirty/mode preserved). Offering a document the target already has (same id or path) is rejected: the source keeps the tab and shows “The other window could not accept this tab.” While a transfer is pending, the tab shows a busy state and its close/move actions are disabled.

- [ ] **T14 — Drag detach/move, merge fallback, and Wayland caveat.** Drag a tab within the strip to reorder. Drag a tab outside the strip and release over another window (moves it there) or outside every window (creates a new window near the drop point and removes the source tab); releasing back over the source window is a no-op. Confirm dragging the native OS titlebar does **not** merge windows/tabs, then use the context-menu **Move to Window** / **Move to New Window** as the fallback. **Linux Wayland:** drag drop coordinates/new-window placement may be approximate or fall back to the compositor's default position; verify the context-menu fallback works. Mixed-DPI multi-monitor coordinates may also be approximate (desktop only).

- [ ] **T15 — Close dirty window and secondary-window restart.** Close a window with dirty tabs: each dirty doc prompts discard/cancel and cancelling any aborts the close. Confirming closes the window, clears dismissed drafts, releases claims, and persists layout. Fully quit and relaunch: the main window restores its tabs/active tab, but secondary `doc-N` windows are not recreated and their layout does not overwrite main's restored state. Closing the last tab in a desktop window closes that window.

- [ ] **T16 — OS open routing and single instance (desktop only).** With `main` and `doc-1` open, focus `doc-1` then open a Markdown file from the OS (file association / second launch with path arg): it opens in `doc-1` following `openDestination` and the window is focused; repeat with `main` focused. Verify a second launch does not create a second app instance. On macOS, after closing all windows, opening a file from Finder creates a new window showing the file as a tab.

- [ ] **T17 — Cross-window sync and web/mobile limitations.** Change settings in one desktop window: other live windows update live without a write loop; opening a file updates Open Recent in other windows. **Web:** two browser tabs of the web app mirror settings/recents via `storage` events, but there are no separate windows. **Mobile:** confirm mobile still has no multi-window UI/support (only the `main` window capability is granted).

- [ ] **T18 — Single-tab Tab Bar visibility.** Fresh profile shows the tab strip by default, and **Settings → Panels** has the checkbox "Show Tab Bar when only 1 tab is open" checked. Unchecking hides the strip while one tab is open (the editor still fills the window and the status bar is not stretched); re-checking shows it again. With 2+ tabs the strip always stays visible regardless of the setting. The setting persists across reload/restart. On desktop, another open window mirrors the change live.

### Notes

- No native titlebar-drag-to-merge exists; supported merge/rearrange gestures are tab drag and the tab context menu **Move to New Window** / **Move to Window**.
- Desktop secondary windows are live-session only; only the main window (and web) restores tabs across a full app restart.
- Close-tab/window prompts are discard/cancel only — save before closing if you want to keep changes.
- Web browsers may reserve `Ctrl/Cmd+W`, `Ctrl/Cmd+Tab`, and `Ctrl/Cmd+Shift+N`; the web app has no separate windows, and mobile has no multi-window support.
- Wayland and mixed-DPI multi-monitor drag drops are approximate; command-based moves are the reliable fallback.

---

## Linux scrolling

- [ ] **L1 — Wheel scrolling stays crisp when maximized.** On Kubuntu 25.10 (WebKitGTK/Wayland), maximize Notedown with a long document, wheel-scroll one notch at a time: text must stay sharp after every step (not blurry on alternating steps). Check the editor plus a scrollable dialog/Navigator; verify touchpad two-finger scrolling still feels native. Also check the embed demo on WebKitGTK if available.
