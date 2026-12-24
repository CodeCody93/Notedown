//! OS "open with" / file-association plumbing.
//!
//! Windows and Linux pass the document path in argv; macOS delivers it through
//! `RunEvent::Opened` file URLs. If an instance is already running, the
//! single-instance plugin forwards the second process's argv here instead of
//! letting it open a second window.
//!
//! Paths are buffered in `PendingOpenPaths` because a request can arrive before
//! the webview has registered its event listener. In multi-window mode the
//! buffer tracks the target window label: a request is routed to the active /
//! last-focused Notedown window (falling back to `main`, or creating a new
//! empty document window when no window exists). The frontend drains the queue
//! with `take_pending_open_paths`, which only returns batches targeted at the
//! calling window (or untargeted legacy startup batches, atomically drained
//! once). `notedown:open-file` is only a wake-up signal and carries no payload.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use tauri::{AppHandle, Emitter, EventTarget, Manager, State, WebviewWindow};

use crate::workspace;

/// Wake-up signal emitted whenever new paths are buffered. The payload is
/// always `()`; callers must drain via [`take_pending_open_paths`].
pub const OPEN_FILE_EVENT: &str = "notedown:open-file";

const MARKDOWN_EXTS: &[&str] = &["md", "markdown", "mdown", "mkd", "mkdn", "mdwn"];

struct PendingOpenBatch {
    /// Target window label. `None` is used for legacy/startup paths that are
    /// not tied to a specific window; the first caller to drain them wins.
    target: Option<String>,
    paths: Vec<String>,
}

/// Paths requested by the OS that the frontend has not consumed yet.
///
/// Stores `String`s rather than `PathBuf`s because the values cross the IPC
/// boundary as JSON string arrays. The mutex may be poisoned if a thread
/// panicked while holding it; all accessors recover the inner value instead of
/// unwrapping so a single panic cannot permanently break "open with".
#[derive(Default)]
pub struct PendingOpenPaths(Mutex<Vec<PendingOpenBatch>>);

impl PendingOpenPaths {
    pub fn new(paths: Vec<String>) -> Self {
        let batches = if paths.is_empty() {
            Vec::new()
        } else {
            // Startup paths predate targeted routing; main drains them on init.
            vec![PendingOpenBatch {
                target: None,
                paths,
            }]
        };
        Self(Mutex::new(batches))
    }
}

fn lock_pending(state: &PendingOpenPaths) -> MutexGuard<'_, Vec<PendingOpenBatch>> {
    match state.0.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

/// True when `path` is an existing regular file with a markdown extension
/// (case-insensitive).
fn is_markdown_document(path: &Path) -> bool {
    path.is_file()
        && path
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| MARKDOWN_EXTS.contains(&ext.to_ascii_lowercase().as_str()))
            .unwrap_or(false)
}

/// Filter a raw argv list (executable already removed) down to existing
/// markdown documents. Flags and non-files are ignored.
///
/// Relative paths are resolved against `cwd`. That matters on Windows, where
/// the shell's working directory — not the executable's — is what relative
/// arguments refer to.
pub fn paths_from_args(args: impl IntoIterator<Item = String>, cwd: &Path) -> Vec<String> {
    args.into_iter()
        .filter(|arg| !arg.is_empty() && !arg.starts_with('-'))
        .filter_map(|arg| {
            let path = PathBuf::from(&arg);
            let resolved = if path.is_absolute() { path } else { cwd.join(path) };
            is_markdown_document(&resolved).then(|| resolved.to_string_lossy().into_owned())
        })
        .collect()
}

/// Queue newly requested paths for the active/last-focused window, wake that
/// window's frontend, and raise/focus it.
///
/// The buffer is updated before the event is emitted on purpose: if the webview
/// is still booting, the event is lost but the paths survive until the
/// frontend's startup drain runs. If the app has no webview windows at all
/// (e.g. macOS with every window closed), a new empty document window is
/// created and used as the target.
pub fn queue_and_notify(app: &AppHandle, new_paths: Vec<String>) {
    if new_paths.is_empty() {
        return;
    }

    let target = match workspace::active_window_label(app) {
        Some(label) => label,
        None => match workspace::create_empty_window_runtime(app) {
            Ok(label) => label,
            Err(err) => {
                eprintln!("open: could not create a window for requested files: {err}");
                return;
            }
        },
    };

    {
        let state = app.state::<PendingOpenPaths>();
        let mut pending = lock_pending(state.inner());
        pending.push(PendingOpenBatch {
            target: Some(target.clone()),
            paths: new_paths,
        });
    }

    if let Some(window) = app.get_webview_window(&target) {
        #[cfg(desktop)]
        {
            let _ = window.unminimize();
        }
        let _ = window.show();
        let _ = window.set_focus();
    }
    if let Err(err) = app.emit_to(EventTarget::labeled(target.as_str()), OPEN_FILE_EVENT, ()) {
        eprintln!("emit {OPEN_FILE_EVENT}: {err}");
    }
}

/// Drop pending batches targeted at a window that has been destroyed.
pub fn forget_window(app: &AppHandle, label: &str) {
    if let Some(state) = app.try_state::<PendingOpenPaths>() {
        let mut pending = lock_pending(state.inner());
        pending.retain(|batch| batch.target.as_deref() != Some(label));
    }
}

/// Drain paths buffered since the last call for the calling window. Called by
/// the frontend on startup and whenever `notedown:open-file` fires.
///
/// Targeted batches are only returned to their target window. Untargeted
/// (startup) batches are returned to the first caller and removed atomically
/// so two windows can never drain the same paths twice.
#[tauri::command]
pub fn take_pending_open_paths(
    window: WebviewWindow,
    state: State<'_, PendingOpenPaths>,
) -> Vec<String> {
    let caller = window.label();
    let mut pending = lock_pending(state.inner());
    let mut taken = Vec::new();
    let mut remaining = Vec::with_capacity(pending.len());
    for batch in pending.drain(..) {
        let matches = batch
            .target
            .as_deref()
            .map(|target| target == caller)
            .unwrap_or(true);
        if matches {
            taken.extend(batch.paths);
        } else {
            remaining.push(batch);
        }
    }
    *pending = remaining;
    taken
}

/// macOS file-association opens arrive as file:// URLs on `RunEvent::Opened`.
#[cfg(target_os = "macos")]
pub fn paths_from_urls(urls: &[tauri::Url]) -> Vec<String> {
    urls.iter()
        .filter_map(|url| url.to_file_path().ok())
        .filter(|path| is_markdown_document(path))
        .map(|path| path.to_string_lossy().into_owned())
        .collect()
}
