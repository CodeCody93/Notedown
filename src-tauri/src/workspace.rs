//! Multi-window workspace state and commands.
//!
//! Notedown's main window is labelled `main`; every additional document window
//! is labelled `doc-<n>`. This module owns the shared state that cannot live in
//! a single webview:
//!
//! - per-window bootstrap documents staged before a new window loads;
//! - file-path ownership claims (so the same file is not edited in two windows
//!   at once);
//! - pending cross-window document transfers (tab drag between windows);
//! - the active/last-focused Notedown window label (used for OS "open with"
//!   routing and drop-target preference).
//!
//! Window lifecycle events (`Focused`, `Destroyed`) are forwarded here from the
//! global `Builder::on_window_event` handler in `lib.rs`.
//!
//! Coordinate assumptions for `resolve_tab_drop`: the frontend passes the drop
//! point and the source window's outer rect in PHYSICAL screen pixels (the
//! shell converts CSS pixels using the caller window's scale factor). Rust
//! compares those against each window's `outer_position`/`outer_size`, which
//! are physical pixels too. The returned logical position for a new window is
//! `physical / scale_factor` (logical/CSS pixels). On Wayland, where window
//! positioning/outer geometry may be unsupported, the drop still falls back to
//! creating the window at the compositor's default position.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, EventTarget, Manager, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, Window, WindowEvent,
};

use crate::open;

/// Event emitted to the target window when a document transfer is offered.
pub const DOCUMENT_OFFER_EVENT: &str = "notedown:document-offer";
/// Event emitted back to the source window with `{ id, accepted }`.
pub const TRANSFER_RESULT_EVENT: &str = "notedown:transfer-result";

const MAIN_WINDOW_LABEL: &str = "main";
const DOC_WINDOW_PREFIX: &str = "doc-";

const NEW_WINDOW_WIDTH: f64 = 1100.0;
const NEW_WINDOW_HEIGHT: f64 = 750.0;
const MIN_WINDOW_WIDTH: f64 = 360.0;
const MIN_WINDOW_HEIGHT: f64 = 400.0;

/// Document payload transferred between windows or staged as a new window's
/// bootstrap. Matches `WindowDocument` in `src/platform/shell.ts` (serde
/// camelCase).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowDocument {
    pub id: String,
    pub path: Option<String>,
    pub name: String,
    pub content: String,
    pub saved_content: String,
    pub dirty: bool,
    pub line_ending: String,
    pub encoding: String,
    pub mode: String,
    pub cursor: WindowCursor,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct WindowCursor {
    pub line: u32,
    pub col: u32,
}

/// Window summary returned by `list_windows`. Matches `WindowInfo` in
/// `src/platform/shell.ts`.
#[derive(Debug, Clone, Serialize)]
pub struct WindowInfo {
    pub label: String,
    pub title: String,
}

/// Result of hit-testing a tab drop. Matches `TabDropResult` in
/// `src/platform/shell.ts`.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind")]
pub enum TabDropResult {
    #[serde(rename = "none")]
    None,
    #[serde(rename = "new-window")]
    NewWindow { x: f64, y: f64 },
    #[serde(rename = "moved")]
    Moved { label: String, accepted: bool },
}

#[derive(Debug, Clone, Serialize)]
struct DocumentOfferPayload {
    id: String,
}

#[derive(Debug, Clone, Serialize)]
struct TransferResultPayload {
    id: String,
    accepted: bool,
}

struct PendingTransfer {
    source: String,
    target: String,
    doc: WindowDocument,
}

#[derive(Default)]
struct WorkspaceInner {
    bootstraps: HashMap<String, WindowDocument>,
    /// Normalized path -> owning window label.
    claims: HashMap<String, String>,
    transfers: HashMap<String, PendingTransfer>,
    /// Labels reserved for windows that are currently being built (so two
    /// concurrent creates cannot race on the same `doc-<n>` or steal a claim).
    reserved_labels: HashSet<String>,
    /// Last-focused/active Notedown window label.
    active_label: Option<String>,
    next_window_id: u64,
    next_transfer_id: u64,
}

/// Managed Tauri state for multi-window coordination.
pub struct WorkspaceState {
    inner: Mutex<WorkspaceInner>,
}

impl Default for WorkspaceState {
    fn default() -> Self {
        Self {
            inner: Mutex::new(WorkspaceInner {
                bootstraps: HashMap::new(),
                claims: HashMap::new(),
                transfers: HashMap::new(),
                reserved_labels: HashSet::new(),
                active_label: Some(MAIN_WINDOW_LABEL.to_string()),
                next_window_id: 1,
                next_transfer_id: 1,
            }),
        }
    }
}

impl WorkspaceState {
    fn lock(&self) -> MutexGuard<'_, WorkspaceInner> {
        match self.inner.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn is_notedown_label(label: &str) -> bool {
    label == MAIN_WINDOW_LABEL || label.starts_with(DOC_WINDOW_PREFIX)
}

fn window_sort_key(label: &str) -> (u8, u64, String) {
    if label == MAIN_WINDOW_LABEL {
        (0, 0, label.to_string())
    } else {
        let n = label
            .strip_prefix(DOC_WINDOW_PREFIX)
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(u64::MAX);
        (1, n, label.to_string())
    }
}

/// True when `owner` is a window that currently exists or is being created.
fn owner_is_live(app: &AppHandle, inner: &WorkspaceInner, owner: &str) -> bool {
    inner.reserved_labels.contains(owner) || app.get_webview_window(owner).is_some()
}

fn document_window_title(doc: &WindowDocument) -> String {
    format!(
        "{}{} — Notedown",
        if doc.dirty { "• " } else { "" },
        doc.name
    )
}

/// Allocate a unique `doc-<n>` label and reserve it in state.
fn allocate_window_label(app: &AppHandle, inner: &mut WorkspaceInner) -> String {
    loop {
        let n = inner.next_window_id;
        inner.next_window_id = inner.next_window_id.saturating_add(1);
        let label = format!("{DOC_WINDOW_PREFIX}{n}");
        if !inner.reserved_labels.contains(&label)
            && !inner.bootstraps.contains_key(&label)
            && app.get_webview_window(&label).is_none()
        {
            inner.reserved_labels.insert(label.clone());
            return label;
        }
    }
}

fn build_document_window(
    app: &AppHandle,
    label: &str,
    title: &str,
    x: Option<f64>,
    y: Option<f64>,
) -> Result<WebviewWindow, String> {
    let mut builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title(title)
        .inner_size(NEW_WINDOW_WIDTH, NEW_WINDOW_HEIGHT)
        .min_inner_size(MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT);
    if let (Some(x), Some(y)) = (x, y) {
        if x.is_finite() && y.is_finite() {
            builder = builder.position(x, y);
        }
    }
    builder
        .build()
        .map_err(|e| format!("create window '{label}': {e}"))
}

fn lexical_normalize(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                let can_pop = matches!(
                    normalized.components().next_back(),
                    Some(Component::Normal(_))
                );
                if can_pop {
                    normalized.pop();
                } else if !normalized.has_root() {
                    normalized.push("..");
                }
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

#[cfg(windows)]
fn strip_windows_verbatim_prefix(path: &str) -> String {
    if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = path.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        path.to_string()
    }
}

/// Canonicalize an existing path, otherwise fall back to an absolute lexical
/// normalization. Windows paths are lowercased for case-insensitive matching.
/// URI-looking paths (mobile) are returned unchanged.
fn normalize_path(raw: &str) -> String {
    if raw.is_empty() || raw.contains("://") {
        return raw.to_string();
    }
    let path = PathBuf::from(raw);
    let absolute = if path.is_absolute() {
        path
    } else {
        match std::env::current_dir() {
            Ok(cwd) => cwd.join(&path),
            Err(_) => path,
        }
    };
    let resolved = match fs::canonicalize(&absolute) {
        Ok(canonical) => canonical,
        Err(_) => lexical_normalize(&absolute),
    };
    let text = resolved.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        strip_windows_verbatim_prefix(&text).to_lowercase()
    }
    #[cfg(not(windows))]
    {
        text
    }
}

fn point_in_rect(px: f64, py: f64, x: f64, y: f64, width: f64, height: f64) -> bool {
    px >= x && px < x + width && py >= y && py < y + height
}

fn pick_fallback_window(app: &AppHandle, exclude: &str) -> Option<String> {
    if exclude != MAIN_WINDOW_LABEL && app.get_webview_window(MAIN_WINDOW_LABEL).is_some() {
        return Some(MAIN_WINDOW_LABEL.to_string());
    }
    let mut labels: Vec<String> = app
        .webview_windows()
        .keys()
        .filter(|label| label.as_str() != exclude && is_notedown_label(label.as_str()))
        .cloned()
        .collect();
    labels.sort_by(|a, b| window_sort_key(a).cmp(&window_sort_key(b)));
    labels.into_iter().next()
}

/// Create a new empty Notedown window (no bootstrap) and return its label.
/// Also used by `open.rs` when OS file-open arrives with no windows available.
pub fn create_empty_window_runtime(app: &AppHandle) -> Result<String, String> {
    let state = app
        .try_state::<WorkspaceState>()
        .ok_or_else(|| "workspace state unavailable".to_string())?;
    create_empty_window_internal(app, state.inner())
}

fn create_empty_window_internal(
    app: &AppHandle,
    state: &WorkspaceState,
) -> Result<String, String> {
    let label = {
        let mut inner = state.lock();
        allocate_window_label(app, &mut inner)
    };
    match build_document_window(app, &label, "Notedown", None, None) {
        Ok(new_window) => {
            {
                let mut inner = state.lock();
                inner.reserved_labels.remove(&label);
                inner.active_label = Some(label.clone());
            }
            crate::apply_platform_window_tweaks(&new_window);
            Ok(label)
        }
        Err(err) => {
            state.lock().reserved_labels.remove(&label);
            Err(err)
        }
    }
}

/// The current active/last-focused Notedown window label, falling back to
/// `main` and then any existing document window. `None` means the app has no
/// webview windows at all.
pub fn active_window_label(app: &AppHandle) -> Option<String> {
    let tracked = app
        .try_state::<WorkspaceState>()
        .and_then(|state| state.lock().active_label.clone());
    if let Some(label) = tracked {
        if is_notedown_label(&label) && app.get_webview_window(&label).is_some() {
            return Some(label);
        }
    }
    if app.get_webview_window(MAIN_WINDOW_LABEL).is_some() {
        return Some(MAIN_WINDOW_LABEL.to_string());
    }
    let mut labels: Vec<String> = app
        .webview_windows()
        .keys()
        .filter(|label| is_notedown_label(label.as_str()))
        .cloned()
        .collect();
    labels.sort_by(|a, b| window_sort_key(a).cmp(&window_sort_key(b)));
    labels.into_iter().next()
}

/// Global window-event hook (registered via `Builder::on_window_event`).
/// Tracks focus for OS file-open routing and cleans up state when a window is
/// destroyed.
pub fn handle_window_event(window: &Window, event: &WindowEvent) {
    let label = window.label().to_string();
    let app = window.app_handle();
    match event {
        WindowEvent::Focused(focused) => {
            if !*focused || !is_notedown_label(&label) {
                return;
            }
            if let Some(state) = app.try_state::<WorkspaceState>() {
                state.lock().active_label = Some(label);
            }
        }
        WindowEvent::Destroyed => {
            let rejections = {
                let Some(state) = app.try_state::<WorkspaceState>() else {
                    open::forget_window(app, &label);
                    return;
                };
                let mut inner = state.lock();
                inner.bootstraps.remove(&label);
                inner.reserved_labels.remove(&label);
                inner
                    .claims
                    .retain(|_, owner| owner.as_str() != label.as_str());

                let mut rejections: Vec<(String, String)> = Vec::new();
                let transfer_ids: Vec<String> = inner
                    .transfers
                    .iter()
                    .filter(|(_, transfer)| {
                        transfer.target.as_str() == label.as_str()
                            || transfer.source.as_str() == label.as_str()
                    })
                    .map(|(id, _)| id.clone())
                    .collect();
                for id in transfer_ids {
                    if let Some(transfer) = inner.transfers.remove(&id) {
                        // Target closed before accepting: reject back to source.
                        if transfer.target.as_str() == label.as_str()
                            && transfer.source.as_str() != label.as_str()
                        {
                            rejections.push((transfer.source, id));
                        }
                    }
                }

                if inner.active_label.as_deref() == Some(label.as_str()) {
                    inner.active_label = None;
                }
                rejections
            };

            open::forget_window(app, &label);

            let fallback = pick_fallback_window(app, &label);
            if let Some(state) = app.try_state::<WorkspaceState>() {
                let mut inner = state.lock();
                if inner.active_label.is_none() {
                    inner.active_label = fallback;
                }
            }

            for (source, id) in rejections {
                if app.get_webview_window(&source).is_some() {
                    if let Err(err) = app.emit_to(
                        EventTarget::labeled(source.as_str()),
                        TRANSFER_RESULT_EVENT,
                        TransferResultPayload { id, accepted: false },
                    ) {
                        eprintln!("emit {TRANSFER_RESULT_EVENT}: {err}");
                    }
                }
            }
        }
        _ => {}
    }
}

// ---------------------------------------------------------------------------
// Commands — window lifecycle
// ---------------------------------------------------------------------------

/// Return and remove the bootstrap document staged for the calling window.
/// The `main` window (or any window created empty) returns `None`.
#[tauri::command]
pub fn take_window_bootstrap(
    window: WebviewWindow,
    state: State<'_, WorkspaceState>,
) -> Option<WindowDocument> {
    let label = window.label();
    state.lock().bootstraps.remove(label)
}

/// Create a new `doc-<n>` window with `doc` as its bootstrap document.
///
/// Path claim handling is atomic under the state lock:
/// - caller owns `doc.path` → transfer the claim to the new window;
/// - path is unowned (or stale) → claim it for the new window;
/// - path is owned by another live window → error.
#[tauri::command(async)]
pub fn create_document_window(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, WorkspaceState>,
    doc: WindowDocument,
    x: Option<f64>,
    y: Option<f64>,
) -> Result<String, String> {
    let caller = window.label().to_string();
    let title = document_window_title(&doc);
    let path_key = doc.path.as_deref().map(normalize_path);

    let (label, prior_claim) = {
        let mut inner = state.lock();
        let mut prior_claim: Option<String> = None;
        if let Some(key) = &path_key {
            if let Some(owner) = inner.claims.get(key).cloned() {
                if owner == caller {
                    prior_claim = Some(caller.clone());
                } else if owner_is_live(&app, &inner, &owner) {
                    return Err(format!(
                        "This file is already open in another window ('{owner}')."
                    ));
                }
            }
        }
        let label = allocate_window_label(&app, &mut inner);
        inner.bootstraps.insert(label.clone(), doc);
        if let Some(key) = &path_key {
            inner.claims.insert(key.clone(), label.clone());
        }
        (label, prior_claim)
    };

    match build_document_window(&app, &label, &title, x, y) {
        Ok(new_window) => {
            {
                let mut inner = state.lock();
                inner.reserved_labels.remove(&label);
                inner.active_label = Some(label.clone());
            }
            crate::apply_platform_window_tweaks(&new_window);
            Ok(label)
        }
        Err(err) => {
            let mut inner = state.lock();
            inner.bootstraps.remove(&label);
            inner.reserved_labels.remove(&label);
            if let Some(key) = &path_key {
                match &prior_claim {
                    Some(owner) => {
                        inner.claims.insert(key.clone(), owner.clone());
                    }
                    None => {
                        inner.claims.remove(key);
                    }
                }
            }
            Err(err)
        }
    }
}

/// Create a new empty `doc-<n>` window. The frontend creates a blank tab on
/// startup because no bootstrap is staged.
#[tauri::command(async)]
pub fn create_empty_document_window(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, WorkspaceState>,
) -> Result<String, String> {
    let _caller = window.label();
    create_empty_window_internal(&app, state.inner())
}

/// List all Notedown windows (main + doc-*), including the caller.
#[tauri::command(async)]
pub fn list_windows(app: AppHandle, window: WebviewWindow) -> Vec<WindowInfo> {
    let _caller = window.label();
    let mut infos: Vec<WindowInfo> = app
        .webview_windows()
        .into_iter()
        .filter(|(label, _)| is_notedown_label(label.as_str()))
        .map(|(label, win)| WindowInfo {
            title: win.title().unwrap_or_default(),
            label,
        })
        .collect();
    infos.sort_by(|a, b| window_sort_key(&a.label).cmp(&window_sort_key(&b.label)));
    infos
}

/// Raise, unminimize, and focus a Notedown window by label.
#[tauri::command(async)]
pub fn focus_window(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    label: String,
) -> Result<(), String> {
    let window = app
        .get_webview_window(&label)
        .ok_or_else(|| format!("Window '{label}' is not available."))?;
    #[cfg(desktop)]
    {
        let _ = window.unminimize();
    }
    let _ = window.show();
    window
        .set_focus()
        .map_err(|e| format!("focus window '{label}': {e}"))?;
    state.lock().active_label = Some(label);
    Ok(())
}

// ---------------------------------------------------------------------------
// Commands — document transfers
// ---------------------------------------------------------------------------

/// Stage a document transfer to `target` and notify that window with
/// `notedown:document-offer` `{ id }`. Claims are not changed until the target
/// finishes the transfer.
#[tauri::command(async)]
pub fn offer_document_transfer(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    target: String,
    doc: WindowDocument,
) -> Result<String, String> {
    let source = window.label().to_string();
    if target == source {
        return Err("Cannot move a document into the same window.".to_string());
    }
    if !is_notedown_label(&target) || app.get_webview_window(&target).is_none() {
        return Err(format!("Window '{target}' is not available."));
    }

    let id = {
        let mut inner = state.lock();
        let id = loop {
            let n = inner.next_transfer_id;
            inner.next_transfer_id = inner.next_transfer_id.saturating_add(1);
            let candidate = format!("transfer-{n}");
            if !inner.transfers.contains_key(&candidate) {
                break candidate;
            }
        };
        inner.transfers.insert(
            id.clone(),
            PendingTransfer {
                source,
                target: target.clone(),
                doc,
            },
        );
        id
    };

    if let Err(err) = app.emit_to(
        EventTarget::labeled(target.as_str()),
        DOCUMENT_OFFER_EVENT,
        DocumentOfferPayload { id: id.clone() },
    ) {
        state.lock().transfers.remove(&id);
        return Err(format!("offer document to window '{target}': {err}"));
    }
    Ok(id)
}

/// Claim the offered document payload. Only the recorded target window may
/// accept; the transfer stays pending until `finish_document_transfer`.
#[tauri::command(async)]
pub fn accept_document_transfer(
    window: WebviewWindow,
    state: State<'_, WorkspaceState>,
    id: String,
) -> Result<WindowDocument, String> {
    let caller = window.label();
    let inner = state.lock();
    let transfer = inner
        .transfers
        .get(&id)
        .ok_or_else(|| "Document transfer is no longer available.".to_string())?;
    if transfer.target.as_str() != caller {
        return Err("This window is not the target of the document transfer.".to_string());
    }
    Ok(transfer.doc.clone())
}

/// Finish a document transfer. Only the target window may finish. When
/// accepted, the source's path claim is transferred to the target. The source
/// window is notified with `notedown:transfer-result` `{ id, accepted }`.
#[tauri::command(async)]
pub fn finish_document_transfer(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    id: String,
    accepted: bool,
) -> Result<(), String> {
    let caller = window.label().to_string();
    let source = {
        let mut inner = state.lock();
        let is_target = inner
            .transfers
            .get(&id)
            .map(|transfer| transfer.target.as_str() == caller.as_str())
            .ok_or_else(|| "Document transfer is no longer available.".to_string())?;
        if !is_target {
            return Err("This window is not the target of the document transfer.".to_string());
        }
        let transfer = inner
            .transfers
            .remove(&id)
            .ok_or_else(|| "Document transfer is no longer available.".to_string())?;
        let source = transfer.source.clone();

        if accepted {
            if let Some(path) = transfer.doc.path.as_deref() {
                let key = normalize_path(path);
                if !key.is_empty() {
                    match inner.claims.get(&key).cloned() {
                        Some(owner) if owner == source => {
                            inner.claims.insert(key, caller.clone());
                        }
                        Some(owner) if owner == caller => {
                            // Target already owns the path; keep it.
                        }
                        Some(_) => {
                            // Owned by a third window; leave that claim alone.
                        }
                        None => {
                            inner.claims.insert(key, caller.clone());
                        }
                    }
                }
            }
        }
        source
    };

    // The source may already be gone; emit errors are non-fatal.
    if let Err(err) = app.emit_to(
        EventTarget::labeled(source.as_str()),
        TRANSFER_RESULT_EVENT,
        TransferResultPayload {
            id: id.clone(),
            accepted,
        },
    ) {
        eprintln!("emit {TRANSFER_RESULT_EVENT}: {err}");
    }
    Ok(())
}

/// Hit-test a draggable tab drop.
///
/// `screen_x`/`screen_y` are in physical screen pixels. `source_*` are the
/// caller window's outer rect in physical pixels (optional; Rust computes it
/// itself when absent/invalid). Returns:
/// - `none` when the point is inside the caller window;
/// - `moved` with the matching target window label (preferring the active /
///   last-focused window if multiple overlap);
/// - `new-window` with logical coordinates when outside every Notedown window.
#[tauri::command(async)]
pub fn resolve_tab_drop(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    screen_x: f64,
    screen_y: f64,
    source_x: Option<f64>,
    source_y: Option<f64>,
    source_width: Option<f64>,
    source_height: Option<f64>,
) -> Result<TabDropResult, String> {
    let caller = window.label().to_string();

    let source_rect = match (source_x, source_y, source_width, source_height) {
        (Some(x), Some(y), Some(w), Some(h)) if w > 0.0 && h > 0.0 => Some((x, y, w, h)),
        _ => match (window.outer_position(), window.outer_size()) {
            (Ok(pos), Ok(size)) if size.width > 0 && size.height > 0 => {
                Some((pos.x as f64, pos.y as f64, size.width as f64, size.height as f64))
            }
            _ => None,
        },
    };
    if let Some((x, y, w, h)) = source_rect {
        if point_in_rect(screen_x, screen_y, x, y, w, h) {
            return Ok(TabDropResult::None);
        }
    }

    let active_label = state.lock().active_label.clone();
    let mut matches: Vec<String> = Vec::new();
    for (label, win) in app.webview_windows() {
        if label == caller || !is_notedown_label(&label) {
            continue;
        }
        if win.is_minimized().unwrap_or(false) || !win.is_visible().unwrap_or(true) {
            continue;
        }
        let (pos, size) = match (win.outer_position(), win.outer_size()) {
            (Ok(pos), Ok(size)) => (pos, size),
            _ => continue,
        };
        if size.width > 0
            && size.height > 0
            && point_in_rect(
                screen_x,
                screen_y,
                pos.x as f64,
                pos.y as f64,
                size.width as f64,
                size.height as f64,
            )
        {
            matches.push(label);
        }
    }

    if !matches.is_empty() {
        let target = match active_label {
            Some(ref active) if matches.iter().any(|label| label == active) => active.clone(),
            _ => matches.remove(0),
        };
        return Ok(TabDropResult::Moved {
            label: target,
            accepted: true,
        });
    }

    let scale = window.scale_factor().unwrap_or(1.0);
    let scale = if scale > 0.0 && scale.is_finite() { scale } else { 1.0 };
    Ok(TabDropResult::NewWindow {
        x: screen_x / scale,
        y: screen_y / scale,
    })
}

// ---------------------------------------------------------------------------
// Commands — file path ownership
// ---------------------------------------------------------------------------

/// Claim `path` for the calling window. If another live window already owns
/// the path, returns that window's label without changing ownership; otherwise
/// claims it for the caller and returns `None`.
#[tauri::command(async)]
pub fn claim_file(
    window: WebviewWindow,
    state: State<'_, WorkspaceState>,
    path: String,
) -> Option<String> {
    let caller = window.label().to_string();
    let key = normalize_path(&path);
    if key.is_empty() {
        return None;
    }
    let app = window.app_handle().clone();
    let mut inner = state.lock();
    if let Some(owner) = inner.claims.get(&key).cloned() {
        if owner != caller && owner_is_live(&app, &inner, &owner) {
            return Some(owner);
        }
    }
    inner.claims.insert(key, caller);
    None
}

/// Release `path` if (and only if) the caller currently owns it.
#[tauri::command(async)]
pub fn release_file(window: WebviewWindow, state: State<'_, WorkspaceState>, path: String) {
    let caller = window.label();
    let key = normalize_path(&path);
    if key.is_empty() {
        return;
    }
    let mut inner = state.lock();
    if inner
        .claims
        .get(&key)
        .map(|owner| owner.as_str() == caller)
        .unwrap_or(false)
    {
        inner.claims.remove(&key);
    }
}
