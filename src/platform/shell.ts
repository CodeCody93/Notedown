import { isTauri } from '@tauri-apps/api/core'
import { browserShell } from './browserShell'
import { tauriShell } from './tauriShell'

/**
 * Snapshot of a document transferred between windows (tab moved to another
 * window, or staged as a new window's bootstrap document).
 */
export interface WindowDocument {
  id: string
  path: string | null
  name: string
  content: string
  savedContent: string
  dirty: boolean
  lineEnding: 'LF' | 'CRLF'
  encoding: string
  mode: 'live' | 'source'
  cursor: { line: number; col: number }
}

/** A Notedown window as seen from the shell (label + live OS window title). */
export interface WindowInfo {
  label: string
  title: string
}

/**
 * A tab drop point in CSS pixels.
 *
 * - `screenX` / `screenY`: pointer position in screen coordinates (typically
 *   `DragEvent.screenX` / `DragEvent.screenY` in the source window's CSS
 *   coordinate space).
 * - `windowX` / `windowY` / `windowWidth` / `windowHeight`: the source window's
 *   OUTER bounds (top-left position and size) in the same CSS screen coordinate
 *   space. The Tauri shell prefers OS-provided geometry when available and uses
 *   these bounds as a fallback.
 *
 * The Tauri shell converts these to physical screen pixels using the source
 * window's scale factor before asking the Rust resolver which window (if any)
 * is under the pointer. Mixed-DPI multi-monitor setups are resolved using the
 * source window's scale factor, so coordinates may be approximate on monitors
 * with a different DPI scale.
 */
export interface TabDropPoint {
  screenX: number
  screenY: number
  windowX: number
  windowY: number
  windowWidth: number
  windowHeight: number
}

/**
 * Result of dropping a tab:
 * - `none`: dropped inside the source window (or unsupported in browser mode);
 * - `new-window`: opened in a new window at logical screen position `x`/`y`
 *   (the source tab should be closed);
 * - `moved`: offered to another window's `onDocumentOffered` handler; `accepted`
 *   is true when the target accepted the document (close the source tab only
 *   when accepted is true).
 */
export type TabDropResult =
  | { kind: 'none' }
  | { kind: 'new-window'; x: number; y: number }
  | { kind: 'moved'; label: string; accepted: boolean }

/**
 * Multi-window shell abstraction (`src/platform/shell.ts`).
 * - Desktop (Tauri) implementation calls Rust window/transfer commands.
 * - Browser implementation is a safe single-window no-op surface.
 */
export interface PlatformShell {
  /** True when the platform supports multiple native windows (desktop only). */
  readonly multiWindow: boolean
  /** Take the bootstrap document staged for this window, if any. */
  takeBootstrap(): Promise<WindowDocument | null>
  /**
   * Register the handler for documents offered to this window by another
   * window. The handler returns true to accept the document (the tab is added
   * by the handler) or false to reject. Resolves to an unsubscribe function.
   */
  onDocumentOffered(handler: (doc: WindowDocument) => boolean | Promise<boolean>): Promise<() => void>
  /** Open `doc` in a new native window, optionally at a logical screen position. */
  openInNewWindow(doc: WindowDocument, position?: { x: number; y: number }): Promise<void>
  /** Create a new empty native window (the frontend creates a blank tab). */
  createEmptyWindow(): Promise<void>
  /** Offer `doc` to the target window and resolve true when accepted. */
  moveToWindow(doc: WindowDocument, targetLabel: string): Promise<boolean>
  /** Hit-test a tab drop and perform the resulting window action. */
  dropTab(doc: WindowDocument, point: TabDropPoint): Promise<TabDropResult>
  /** List all Notedown windows (including the caller). */
  listWindows(): Promise<WindowInfo[]>
  /** Raise/focus a window by label. */
  focusWindow(label: string): Promise<void>
  /**
   * Claim ownership of a file path for the calling window. Returns the owning
   * window label if another live window already owns it; otherwise claims the
   * path for the caller and returns null.
   */
  claimFile(path: string): Promise<string | null>
  /** Release a file path claim owned by the calling window. */
  releaseFile(path: string): Promise<void>
  /** Subscribe to settings changes written by any window. */
  onSettingsChanged(handler: (json: string) => void): Promise<() => void>
  /** Subscribe to recents changes written by any window. */
  onRecentsChanged(handler: (json: string) => void): Promise<() => void>
}

let instance: PlatformShell | null = null

export function getPlatformShell(): PlatformShell {
  // Decide at call-time via isTauri() — the cached `runtime` const in
  // detect.ts may be stale if evaluated before Tauri internals were ready.
  if (instance === null) instance = isTauri() ? tauriShell : browserShell
  return instance
}
