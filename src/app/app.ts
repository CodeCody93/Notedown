import { getCurrentWindow } from '@tauri-apps/api/window'
import { isTauri } from '@tauri-apps/api/core'
import type { KeyBinding } from '@codemirror/view'
import type { EditorController, EditorStateSnapshot } from '../editor/editor'
import { getFileIO } from '../platform'
import { getPlatformShell } from '../platform/shell'
import type { PlatformShell, TabDropResult, WindowDocument } from '../platform/shell'
import type { FileIO, OpenResult } from '../platform/types'
import {
  SESSION_KEY,
  clearDraft,
  clearSession,
  draftKey,
  parseSession,
  shouldRecover,
} from './draft'
import { createTabs } from './tabs'
import type { TabDragRelease } from './tabs'
import {
  WORKSPACE_LAYOUT_KEY,
  clearWorkspaceDocDraft,
  parseWorkspaceLayout,
  readWorkspaceDocDraft,
  serializeWorkspaceLayout,
  writeWorkspaceDocDraft,
} from './workspacePersistence'
import type { PersistedWorkspace } from './workspacePersistence'
import {
  createWorkspace,
  newDocId,
  type DocMode,
  type DocumentSeed,
  type WorkspaceDoc,
  type WorkspaceState,
  type WorkspaceStore,
} from './workspace'
import { classifyImageSrc, inlineMarkdownImagesDetailed, markdownToDocxBytes, markdownToPdfBytesWithImages, markdownToRtf, renderStandaloneHtml } from './export'
import type { ExportFormat } from './export'
import { chooseExportFormat, isExportDialogOpen, wireExportDialog } from './exportDialog'
import { convertToMarkdown, detectFormat, lossSummaryFor } from './import'
import { confirmImportLosses, isImportDialogOpen, wireImportDialog } from './importDialog'
import { addRecent, parseRecents, removeRecent } from './recent'
import { applyTheme, loadSettings, mergeSettings, resolveTheme } from './settings'
import type { Settings } from './settings'
import { appState } from './state'
import type { CurrentDoc } from './state'
import { detectLineEnding, resolveAgainstDocDir, stripBom } from './text'
import { copySelection, cutSelection, pasteImage, pasteText } from './clipboard'
import { FORMATTING_COMMANDS, markdownListKeymap } from './formatting'
import { formattingHotkeyMap, openEmojiPicker, renderMenubar } from './menu'
import { createNavigator } from './navigator'
import type { NavigatorController } from './navigator'
import { isSettingsOpen, openSettingsModal, wireSettingsModal } from './settingsUI'
import { isAboutOpen, openAboutModal, wireAboutModal } from './about'
import { isUpdatesOpen, openUpdatesModal, wireUpdatesModal } from './updatesUI'
import { checkForUpdates, shouldAutoCheck, subscribeUpdateState, type UpdateState } from './updates'
import { isHelpOpen, openHelpModal, wireHelpModal } from './help'
import { isGraphBuilderOpen, openGraphBuilder } from './graphDialog'
import { isTableBuilderOpen, openTableBuilder } from './tableDialog'
import type { TableBuilderResult } from './tableDialog'
import { findBalancedTableSpans, parseHtmlTable, serializeHtmlTable } from './tableDialog'
import type { TableModel } from './tableDialog'
import { clearSelectedHtmlTableCell, findHtmlTableRangesInText, peekSelectedHtmlTableCell } from '../editor/livePreview'
import type { HtmlCellStep } from '../editor/livePreview'
import { SHORTCUTS, getPlatform, matches } from './shortcuts'

const AUTOSAVE_DEBOUNCE_MS = 3000
const LAYOUT_PERSIST_DEBOUNCE_MS = 200

let io: FileIO
let shell: PlatformShell | null = null
let workspace: WorkspaceStore | null = null
let tabs: ReturnType<typeof createTabs> | null = null
let editor: EditorController | null = null
let navigator: NavigatorController | null = null

// Per-document editor snapshots (CM state/undo/selection/scroll/mode) parked
// while another tab is active.
const editorSnapshots = new Map<string, EditorStateSnapshot>()

// Per-document draft autosave timers + bookkeeping (debounced independently per
// document id so inactive tabs can finish saving their own drafts).
const draftTimers = new Map<string, number>()
const draftPendingContent = new Map<string, string>()
const dirtyDraftIds = new Set<string>()

let activeEditorDocId: string | null = null
let currentMirrorDocId: string | null = null
let switchingEditor = false
let suppressEditorContentSync = false
let lastKnownMode: DocMode = 'live'

// Layout persistence (metadata only) is debounced and serialized so concurrent
// writes can never land out of order.
let layoutStorageKey: string | null = null
let layoutWriteTimer: number | null = null
let layoutWriteChain: Promise<void> = Promise.resolve()

// Serialize recents writes too, so rapid opens cannot land out of order.
let recentsWriteChain: Promise<void> = Promise.resolve()

let windowDestroying = false
let closeGuardBusy = false
let systemOpenBusy = false
let systemOpenQueued = false

let recentsMenuCleanup: (() => void) | null = null

// Last value of the extra-pinned menubar setting, so the subscribe re-renders the
// menubar only when the setting actually changes (not on every keystroke/state change).
let lastExtraPinned = false

// Last serialized recents, so the subscribe re-renders the recent list only
// when the list actually changes (not on every keystroke/state change).
let lastRecentsJson = ''

// Cache of resolved image URLs keyed by `${docPath}::${absPath}` — resolving a
// local image to a data: URL is expensive, and the same image typically appears
// many times in a live-preview doc.
const imageCache = new Map<string, string>()

function basename(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? path
  return base || path
}

function byId(id: string): HTMLElement {
  const node = document.getElementById(id)
  if (node === null) throw new Error(`Missing element #${id}`)
  return node
}

/**
 * Platform message dialog. FileIO.alert is the native dialog in Tauri
 * (window.alert is a no-op inside the webview — user-results C9); the local
 * fallback keeps this compiling/running even if a FileIO implementation lacks
 * `alert`.
 */
async function showAlert(message: string): Promise<void> {
  const alertFn = (io as FileIO & { alert?: (message: string) => Promise<void> }).alert
  if (alertFn !== undefined) {
    await alertFn(message)
  } else {
    window.alert(message)
  }
}

export function getEditor(): EditorController | null {
  return editor
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function currentDefaultMode(): DocMode {
  return appState.get().settings.defaultMode === 'source' ? 'source' : 'live'
}

function isMultiWindow(): boolean {
  return shell?.multiWindow === true
}

function currentWindowLabel(): string | null {
  if (!isTauri()) return null
  try {
    return getCurrentWindow().label
  } catch {
    return null
  }
}

/** Best-effort focus of another window; never throws. */
function focusWindowSafe(label: string): void {
  const sh = shell
  if (sh === null || label === '') return
  try {
    void Promise.resolve(sh.focusWindow(label)).catch((err) => {
      console.warn('focusWindow failed', err)
    })
  } catch (err) {
    console.warn('focusWindow failed', err)
  }
}

// ---------------------------------------------------------------------------
// Active-document mirror: WorkspaceDoc -> appState.doc/mode
// ---------------------------------------------------------------------------

function emptyCurrentDoc(): CurrentDoc {
  return {
    path: null,
    name: 'untitled.md',
    content: '',
    savedContent: '',
    dirty: false,
    lineEnding: 'LF',
    encoding: 'utf-8',
  }
}

function toCurrentDoc(doc: WorkspaceDoc): CurrentDoc {
  return {
    path: doc.path,
    name: doc.name,
    content: doc.content,
    savedContent: doc.savedContent,
    dirty: doc.dirty,
    lineEnding: doc.lineEnding,
    encoding: doc.encoding,
  }
}

function currentDocsEqual(a: CurrentDoc, b: CurrentDoc): boolean {
  return (
    a.path === b.path &&
    a.name === b.name &&
    a.content === b.content &&
    a.savedContent === b.savedContent &&
    a.dirty === b.dirty &&
    a.lineEnding === b.lineEnding &&
    a.encoding === b.encoding
  )
}

/**
 * Mirror the workspace's active document (or a harmless blank doc when the
 * workspace is transiently empty) into appState.doc / appState.mode. Skips
 * redundant notifications so existing status/title/navigator subscribers stay
 * quiet on unrelated updates.
 */
function publishActiveMirror(activeOverride?: WorkspaceDoc | null): void {
  const active = activeOverride !== undefined ? activeOverride : (workspace?.active() ?? null)
  currentMirrorDocId = active !== null ? active.id : null
  const nextDoc = active !== null ? toCurrentDoc(active) : emptyCurrentDoc()
  const nextMode: DocMode = active !== null ? active.mode : lastKnownMode
  if (active !== null) lastKnownMode = active.mode
  const current = appState.get()
  if (current.mode !== nextMode || !currentDocsEqual(current.doc, nextDoc)) {
    appState.set({ doc: nextDoc, mode: nextMode })
  }
}

// ---------------------------------------------------------------------------
// Draft autosave (per document id)
// ---------------------------------------------------------------------------

function cancelDraftTimer(id: string): void {
  const timer = draftTimers.get(id)
  if (timer !== undefined) {
    clearTimeout(timer)
    draftTimers.delete(id)
  }
  draftPendingContent.delete(id)
}

function flushDraftNow(doc: WorkspaceDoc): void {
  cancelDraftTimer(doc.id)
  if (!doc.dirty) return
  dirtyDraftIds.add(doc.id)
  void writeWorkspaceDocDraft(io, doc).catch((err) => {
    console.warn('Draft save failed', err)
  })
}

function clearDraftNow(id: string): void {
  cancelDraftTimer(id)
  dirtyDraftIds.delete(id)
  void clearWorkspaceDocDraft(io, id).catch((err) => {
    console.warn('Draft clear failed', err)
  })
}

function scheduleDraftSave(docId: string): void {
  const doc = workspace?.getDoc(docId)
  if (doc === undefined || !doc.dirty) return
  const existing = draftTimers.get(docId)
  // Cursor-only or metadata-only notifications leave the content unchanged:
  // keep the existing timer instead of pushing the deadline forever.
  if (existing !== undefined && draftPendingContent.get(docId) === doc.content) return
  if (existing !== undefined) clearTimeout(existing)
  draftPendingContent.set(docId, doc.content)
  dirtyDraftIds.add(docId)
  const timer = window.setTimeout(() => {
    draftTimers.delete(docId)
    draftPendingContent.delete(docId)
    const current = workspace?.getDoc(docId)
    if (current === undefined || !current.dirty) return
    void writeWorkspaceDocDraft(io, current).catch((err) => {
      console.warn('Draft save failed', err)
    })
  }, AUTOSAVE_DEBOUNCE_MS)
  draftTimers.set(docId, timer)
}

function syncDraftSchedulingForActive(doc: WorkspaceDoc | null): void {
  if (doc === null) return
  const autosave = appState.get().settings.autosaveDrafts
  if (doc.dirty) {
    if (autosave) scheduleDraftSave(doc.id)
    else cancelDraftTimer(doc.id)
    return
  }
  cancelDraftTimer(doc.id)
  if (dirtyDraftIds.has(doc.id)) {
    dirtyDraftIds.delete(doc.id)
    void clearWorkspaceDocDraft(io, doc.id).catch((err) => {
      console.warn('Draft clear failed', err)
    })
  }
}

// ---------------------------------------------------------------------------
// Layout persistence (per window, metadata only)
// ---------------------------------------------------------------------------

function writeLayoutSnapshot(): void {
  const key = layoutStorageKey
  if (key === null) return
  layoutWriteChain = layoutWriteChain
    .then(async () => {
      const ws = workspace
      if (ws === null) return
      try {
        await io.writeDraft(key, serializeWorkspaceLayout(ws.getState()))
      } catch (err) {
        console.warn('Workspace layout save failed', err)
      }
    })
    .catch(() => {
      // Errors are already logged inside the chain.
    })
}

function scheduleLayoutPersist(): void {
  if (layoutStorageKey === null) return
  if (layoutWriteTimer !== null) clearTimeout(layoutWriteTimer)
  layoutWriteTimer = window.setTimeout(() => {
    layoutWriteTimer = null
    writeLayoutSnapshot()
  }, LAYOUT_PERSIST_DEBOUNCE_MS)
}

async function persistLayoutNow(): Promise<void> {
  if (layoutWriteTimer !== null) {
    clearTimeout(layoutWriteTimer)
    layoutWriteTimer = null
  }
  writeLayoutSnapshot()
  try {
    await layoutWriteChain
  } catch {
    // Errors are already logged inside the chain.
  }
}

// ---------------------------------------------------------------------------
// WindowDocument conversion helpers (tab transfers / new-window opens)
// ---------------------------------------------------------------------------

function toWindowDocument(doc: WorkspaceDoc): WindowDocument {
  return {
    id: doc.id,
    path: doc.path,
    name: doc.name,
    content: doc.content,
    savedContent: doc.savedContent,
    dirty: doc.dirty,
    lineEnding: doc.lineEnding === 'CRLF' ? 'CRLF' : 'LF',
    encoding: doc.encoding,
    mode: doc.mode === 'source' ? 'source' : 'live',
    cursor: { line: doc.cursor.line, col: doc.cursor.col },
  }
}

function windowDocumentFromContent(opts: {
  content: string
  path: string | null
  name: string
  dirty?: boolean
  mode?: DocMode
  id?: string
}): WindowDocument {
  const { text, hadBom } = stripBom(opts.content)
  return {
    id: opts.id ?? newDocId(),
    path: opts.path,
    name: opts.name,
    content: text,
    savedContent: text,
    dirty: opts.dirty === true,
    lineEnding: detectLineEnding(text),
    encoding: hadBom ? 'utf-8-bom' : 'utf-8',
    mode: opts.mode === 'source' ? 'source' : 'live',
    cursor: { line: 1, col: 1 },
  }
}

function documentSeedFromWindowDocument(doc: WindowDocument): DocumentSeed {
  return {
    id: doc.id,
    path: doc.path,
    name: doc.name,
    content: doc.content,
    savedContent: doc.savedContent,
    dirty: doc.dirty,
    lineEnding: doc.lineEnding === 'CRLF' ? 'CRLF' : 'LF',
    encoding: typeof doc.encoding === 'string' && doc.encoding !== '' ? doc.encoding : 'utf-8',
    mode: doc.mode === 'source' ? 'source' : 'live',
    cursor: { line: doc.cursor.line, col: doc.cursor.col },
  }
}

// ---------------------------------------------------------------------------
// Editor switching
// ---------------------------------------------------------------------------

function applyEditorWindowSettings(settings: Settings): void {
  if (editor === null) return
  editor.setWrapping(settings.lineWrapping)
  editor.setFontSize(settings.fontSize)
  editor.setLineHeight(settings.lineHeight)
  editor.setSpellCheck(settings.spellCheck ?? true)
}

function captureEditorSnapshot(id: string): void {
  if (editor === null) return
  editorSnapshots.set(id, editor.captureState())
}

/**
 * Switch the shared editor to `target` (or park the editor when null). Captures
 * the outgoing snapshot + cursor, flushes its draft, publishes the target mirror
 * with content sync suppressed, then restores the target snapshot (or
 * initializes fresh content/history/cursor).
 */
function handleActiveChange(target: WorkspaceDoc | null): void {
  const ws = workspace
  if (ws === null) return
  const ed = editor
  switchingEditor = true
  suppressEditorContentSync = true
  try {
    const prevId = activeEditorDocId
    if (ed !== null && prevId !== null && prevId !== (target?.id ?? null)) {
      const prevDoc = ws.getDoc(prevId)
      if (prevDoc !== undefined) {
        try {
          ws.setCursor(prevId, ed.getCursor())
          captureEditorSnapshot(prevId)
          const latestPrev = ws.getDoc(prevId) ?? prevDoc
          flushDraftNow(latestPrev)
        } catch (err) {
          console.warn('Capturing tab state failed', err)
        }
      } else {
        editorSnapshots.delete(prevId)
        cancelDraftTimer(prevId)
      }
    }
    if (target === null) {
      activeEditorDocId = null
      publishActiveMirror(null)
      return
    }
    activeEditorDocId = target.id
    lastKnownMode = target.mode
    publishActiveMirror(target)
    if (ed !== null) {
      const snap = editorSnapshots.get(target.id)
      let restored = false
      if (snap !== undefined && snap.state.doc.toString() === target.content) {
        try {
          ed.restoreState(snap, target.mode)
          restored = true
        } catch (err) {
          console.warn('Restoring tab state failed; reinitializing', err)
          editorSnapshots.delete(target.id)
        }
      }
      if (!restored) {
        editorSnapshots.delete(target.id)
        ed.setMode(target.mode)
        ed.setContent(target.content)
        ed.resetHistory()
        ed.setCursor(target.cursor.line, target.cursor.col)
      } else {
        ed.setMode(target.mode)
      }
      applyEditorWindowSettings(appState.get().settings)
      try {
        ws.setCursor(target.id, ed.getCursor())
      } catch (err) {
        console.warn('Cursor sync failed', err)
      }
    }
  } finally {
    suppressEditorContentSync = false
    switchingEditor = false
  }
}

function applyWorkspaceState(state: WorkspaceState): void {
  const activeDoc = state.docs.find((d) => d.id === state.activeId) ?? state.docs[0] ?? null
  const targetId = activeDoc !== null ? activeDoc.id : null
  if (targetId !== activeEditorDocId) {
    handleActiveChange(activeDoc)
  } else if (activeDoc !== null) {
    if (appState.get().mode !== activeDoc.mode) {
      editor?.setMode(activeDoc.mode)
    }
    publishActiveMirror(activeDoc)
    const ed = editor
    if (
      ed !== null &&
      !suppressEditorContentSync &&
      !switchingEditor &&
      ed.getContent() !== activeDoc.content
    ) {
      suppressEditorContentSync = true
      try {
        if (ed.setContent(activeDoc.content)) ed.resetHistory()
      } finally {
        suppressEditorContentSync = false
      }
    }
  } else {
    publishActiveMirror(null)
  }
  syncDraftSchedulingForActive(activeDoc)
  syncTabBarVisibility()
  scheduleLayoutPersist()
}

// Re-entrancy loop: workspace notifications can fire while applyWorkspaceState
// (or handleActiveChange) is mid-flight (e.g. cursor sync). Coalesce to the
// latest state and apply once more after the current pass completes.
let syncingWorkspace = false
let pendingWorkspaceState: WorkspaceState | null = null

function onWorkspaceState(state: WorkspaceState): void {
  if (syncingWorkspace) {
    pendingWorkspaceState = state
    return
  }
  syncingWorkspace = true
  let current: WorkspaceState | null = state
  try {
    while (current !== null) {
      pendingWorkspaceState = null
      applyWorkspaceState(current)
      current = pendingWorkspaceState
    }
  } finally {
    syncingWorkspace = false
  }
}

function activateWorkspaceDoc(id: string): void {
  const ws = workspace
  if (ws === null) return
  if (ws.getState().activeId === id) {
    publishActiveMirror()
    return
  }
  ws.setActive(id)
}

function newTab(): void {
  const ws = workspace
  if (ws === null) return
  ws.createUntitled(undefined, currentDefaultMode())
  editor?.focus()
}

function cycleTab(delta: number): void {
  const ws = workspace
  if (ws === null) return
  const { docs, activeId } = ws.getState()
  if (docs.length === 0) return
  const index = docs.findIndex((d) => d.id === activeId)
  const nextIndex =
    index === -1 ? (delta > 0 ? 0 : docs.length - 1) : (index + delta + docs.length) % docs.length
  const target = docs[nextIndex]
  if (target !== undefined && target.id !== activeId) {
    ws.setActive(target.id)
    editor?.focus()
  }
}

function removeWorkspaceTab(id: string): void {
  const ws = workspace
  if (ws === null) return
  editorSnapshots.delete(id)
  clearDraftNow(id)
  ws.close(id)
}

// ---------------------------------------------------------------------------
// Recents
// ---------------------------------------------------------------------------

function persistRecents(json: string): Promise<void> {
  recentsWriteChain = recentsWriteChain
    .then(() => io.writeRecents(json))
    .catch((err) => {
      console.warn('Recents save failed', err)
    })
  return recentsWriteChain
}

function recordRecent(path: string, name: string): void {
  const entryName = name.trim() !== '' ? name : basename(path)
  const recents = addRecent(appState.get().recents, { path, name: entryName })
  appState.set({ recents })
  void persistRecents(JSON.stringify(recents))
}

// ---------------------------------------------------------------------------
// Save / Save As (scoped to a captured document id)
// ---------------------------------------------------------------------------

async function afterDocumentSaved(
  id: string,
  savedContent: string,
  savedPath: string | null,
  savedName: string | null,
  previousPath: string | null,
  updatePath: boolean,
): Promise<void> {
  const ws = workspace
  if (ws === null) return
  if (ws.getDoc(id) === undefined) {
    // Tab closed while the save was in flight: release a newly claimed path so
    // it does not stay owned by this window with no tab referencing it.
    if (
      updatePath &&
      savedPath !== null &&
      previousPath !== savedPath &&
      shell !== null
    ) {
      try {
        await shell.releaseFile(savedPath)
      } catch (err) {
        console.warn('releaseFile failed', err)
      }
    }
    return
  }
  const currentBefore = ws.getDoc(id)
  if (currentBefore !== undefined && currentBefore.content !== savedContent) {
    // Edits happened while the save was in flight: update savedContent (and
    // path/name for Save As) while keeping dirty true. Workspace.updateContent
    // short-circuits when the content string is unchanged, so rebuild through
    // replaceAll with the target doc explicitly dirty (all other docs keep their
    // flags/baseline).
    const docs = ws.getState().docs.map((d) => {
      if (d.id !== id) return d
      const next: WorkspaceDoc = {
        ...d,
        savedContent,
        dirty: true,
        path: updatePath && savedPath !== null ? savedPath : d.path,
        name: updatePath && savedName !== null ? savedName : d.name,
      }
      return next
    })
    ws.replaceAll(docs, ws.getState().activeId)
  } else {
    const payload: { content: string; path?: string | null; name?: string } = { content: savedContent }
    if (updatePath && savedPath !== null) {
      payload.path = savedPath
      if (savedName !== null) payload.name = savedName
    }
    ws.markSaved(id, payload)
  }
  const latest = ws.getDoc(id)
  if (latest !== undefined) {
    if (latest.dirty) {
      flushDraftNow(latest)
    } else {
      cancelDraftTimer(id)
      dirtyDraftIds.delete(id)
      try {
        await clearWorkspaceDocDraft(io, id)
      } catch (err) {
        console.warn('Draft clear failed', err)
      }
    }
  }
  if (
    updatePath &&
    previousPath !== null &&
    savedPath !== null &&
    previousPath !== savedPath &&
    shell !== null
  ) {
    try {
      await shell.releaseFile(previousPath)
    } catch (err) {
      console.warn('releaseFile failed', err)
    }
  }
  if (latest !== undefined && savedPath !== null) {
    recordRecent(savedPath, savedName ?? latest.name)
  }
}

async function saveDoc(targetId?: string): Promise<void> {
  const ws = workspace
  if (ws === null) return
  const id = targetId ?? ws.getState().activeId
  const doc = ws.getDoc(id)
  if (doc === undefined) return
  if (doc.path === null) {
    await saveAsDoc(id)
    return
  }
  const originalPath = doc.path
  const savedContent = doc.content
  let saved: string | null = null
  try {
    saved = await io.saveFile(originalPath, savedContent)
  } catch (err) {
    await showAlert(`Save failed: ${errMessage(err)}`)
    return
  }
  if (saved === null) return
  await afterDocumentSaved(id, savedContent, originalPath, null, originalPath, false)
}

async function saveAsDoc(targetId?: string): Promise<void> {
  const ws = workspace
  if (ws === null) return
  const id = targetId ?? ws.getState().activeId
  const doc = ws.getDoc(id)
  if (doc === undefined) return
  const originalPath = doc.path
  const savedContent = doc.content
  const suggestedName = doc.name
  // Path newly claimed for this window by beforeWrite (never originalPath,
  // which the window already owns). Released on any failure before the save
  // commits, unless afterDocumentSaved takes over releasing savedPath.
  let claimedPath: string | null = null
  const releaseFreshClaim = async (): Promise<void> => {
    const fresh = claimedPath
    if (fresh === null) return
    claimedPath = null
    const sh = shell
    if (sh === null) return
    try {
      await sh.releaseFile(fresh)
    } catch (err) {
      console.warn('releaseFile failed', err)
    }
  }

  const beforeWrite = async (candidate: string): Promise<boolean> => {
    const wsNow = workspace
    if (wsNow === null) return false
    // a. Never write to a path another tab in this workspace already owns.
    const duplicate = wsNow
      .getState()
      .docs.find((d) => d.id !== id && d.path !== null && d.path === candidate)
    if (duplicate !== undefined) {
      await showAlert(`"${basename(candidate)}" is already open in another tab.`)
      return false
    }

    // b. Claim the path before any bytes are written so another window cannot
    // own it while this window overwrites it.
    const sh = shell
    if (sh !== null) {
      let owner: string | null = null
      let claimSucceeded = false
      try {
        owner = await sh.claimFile(candidate)
        claimSucceeded = true
      } catch (err) {
        console.warn('File claim failed', err)
      }
      if (owner !== null) {
        await showAlert(`"${basename(candidate)}" is already open in another window.`)
        focusWindowSafe(owner)
        return false
      }
      const freshClaim = claimSucceeded && candidate !== originalPath
      if (freshClaim) claimedPath = candidate

      // The workspace may have gained a duplicate while claimFile was in
      // flight. Release a freshly acquired claim if so (originalPath is
      // already owned by this window and must not be released).
      const wsAfterClaim = workspace
      const duplicateAfter =
        wsAfterClaim === null
          ? undefined
          : wsAfterClaim
              .getState()
              .docs.find((d) => d.id !== id && d.path !== null && d.path === candidate)
      if (wsAfterClaim === null || duplicateAfter !== undefined) {
        if (freshClaim) await releaseFreshClaim()
        if (duplicateAfter !== undefined) {
          await showAlert(`"${basename(candidate)}" is already open in another tab.`)
        }
        return false
      }
    }
    return true
  }

  let saved: string | null = null
  try {
    saved = await io.saveFile(originalPath, savedContent, suggestedName, {
      alwaysPick: true,
      beforeWrite,
    })
  } catch (err) {
    // The backend may have claimed a fresh path before failing to write.
    await releaseFreshClaim()
    await showAlert(`Save failed: ${errMessage(err)}`)
    return
  }
  if (saved === null) {
    // Cancelled/failed after beforeWrite (e.g. unexpected error): release any
    // fresh claim that is not backing the document.
    await releaseFreshClaim()
    return
  }
  const newName = basename(saved)

  const wsNow = workspace
  if (wsNow === null) return
  if (wsNow.getDoc(id) === undefined) {
    // Tab closed while the save was in flight; release the fresh claim.
    await releaseFreshClaim()
    return
  }
  // Defense-in-depth for backends/mocks that did not run beforeWrite: never
  // mark the doc saved to a duplicate path or a path owned elsewhere.
  const duplicate = wsNow
    .getState()
    .docs.find((d) => d.id !== id && d.path !== null && d.path === saved)
  if (duplicate !== undefined) {
    if (claimedPath === saved) await releaseFreshClaim()
    await showAlert(`"${newName}" is already open in another tab.`)
    return
  }

  if (shell !== null && claimedPath !== saved) {
    if (claimedPath !== null) await releaseFreshClaim()
    let owner: string | null = null
    let claimSucceeded = false
    try {
      owner = await shell.claimFile(saved)
      claimSucceeded = true
    } catch (err) {
      console.warn('File claim failed', err)
    }
    if (owner !== null) {
      await showAlert(`"${newName}" is already open in another window.`)
      focusWindowSafe(owner)
      return
    }
    if (claimSucceeded && saved !== originalPath) claimedPath = saved
  }

  const wsAfterClaim = workspace
  if (wsAfterClaim === null) return
  if (wsAfterClaim.getDoc(id) === undefined) {
    // Tab closed while the claim was in flight; release the fresh claim.
    await releaseFreshClaim()
    return
  }
  const duplicateAfter = wsAfterClaim
    .getState()
    .docs.find((d) => d.id !== id && d.path !== null && d.path === saved)
  if (duplicateAfter !== undefined) {
    if (claimedPath === saved) await releaseFreshClaim()
    await showAlert(`"${newName}" is already open in another tab.`)
    return
  }
  await afterDocumentSaved(id, savedContent, saved, newName, originalPath, true)
}

// ---------------------------------------------------------------------------
// Discard confirmation / window closing
// ---------------------------------------------------------------------------

async function confirmDiscardDoc(doc: { name: string; dirty: boolean }): Promise<boolean> {
  if (!doc.dirty) return true
  try {
    return await io.confirm(`Discard unsaved changes to ${doc.name}?`)
  } catch (err) {
    console.warn('Confirm dialog failed', err)
    return false
  }
}

function hasDirtyDocs(): boolean {
  const ws = workspace
  if (ws === null) return appState.get().doc.dirty
  return ws.getState().docs.some((d) => d.dirty)
}

async function destroyCurrentWindow(reason: string): Promise<void> {
  if (windowDestroying) return
  windowDestroying = true
  try {
    await getCurrentWindow().destroy()
  } catch (err) {
    windowDestroying = false
    console.warn(
      `[close-guard] destroy failed (${reason}) — check desktop.json window permissions`,
      err,
    )
  }
}

async function closeTab(id: string): Promise<void> {
  const ws = workspace
  if (ws === null) return
  const doc = ws.getDoc(id)
  if (doc === undefined) return
  if (!(await confirmDiscardDoc(doc))) return
  const wsNow = workspace
  if (wsNow === null) return
  const current = wsNow.getDoc(id)
  if (current === undefined) return
  const wasActive = wsNow.getState().activeId === id
  const pathToRelease = current.path
  editorSnapshots.delete(id)
  clearDraftNow(id)
  if (pathToRelease !== null && shell !== null) {
    try {
      void Promise.resolve(shell.releaseFile(pathToRelease)).catch((err) => {
        console.warn('releaseFile failed', err)
      })
    } catch (err) {
      console.warn('releaseFile failed', err)
    }
  }
  const result = wsNow.close(id)
  if (result === null) return
  if (wasActive && result.activeId !== '') editor?.focus()
  if (wsNow.getState().docs.length === 0) {
    if (isMultiWindow() && isTauri()) {
      await persistLayoutNow()
      await destroyCurrentWindow('last-tab-closed')
    } else {
      wsNow.createUntitled(undefined, currentDefaultMode())
      editor?.focus()
    }
  }
}

async function confirmDiscardAllDocs(): Promise<boolean> {
  const docs = workspace?.getState().docs ?? []
  for (const doc of docs) {
    if (!doc.dirty) continue
    const ok = await confirmDiscardDoc(doc)
    if (!ok) return false
  }
  return true
}

async function prepareForWindowClose(): Promise<void> {
  const docs = workspace?.getState().docs ?? []
  for (const doc of docs) {
    cancelDraftTimer(doc.id)
    dirtyDraftIds.delete(doc.id)
    editorSnapshots.delete(doc.id)
    if (doc.dirty) {
      try {
        await clearWorkspaceDocDraft(io, doc.id)
      } catch (err) {
        console.warn('Draft clear failed', err)
      }
    }
    if (doc.path !== null && shell !== null) {
      try {
        await shell.releaseFile(doc.path)
      } catch (err) {
        console.warn('releaseFile failed', err)
      }
    }
  }
  await persistLayoutNow()
}

// ---------------------------------------------------------------------------
// Workspace restore (bootstrap / persisted layout / legacy session)
// ---------------------------------------------------------------------------

async function seedFromBootstrap(doc: WindowDocument): Promise<WorkspaceStore> {
  const ws = createWorkspace()
  try {
    const added = ws.addDocument(documentSeedFromWindowDocument(doc))
    if (added.doc.dirty) {
      dirtyDraftIds.add(added.doc.id)
      void writeWorkspaceDocDraft(io, added.doc).catch((err) => {
        console.warn('Draft save failed', err)
      })
    } else {
      clearDraftNow(added.doc.id)
    }
  } catch (err) {
    console.warn('Bootstrap document failed', err)
    ws.createUntitled(undefined, currentDefaultMode())
  }
  if (ws.getState().docs.length === 0) ws.createUntitled(undefined, currentDefaultMode())
  return ws
}

async function restoreLayout(layout: PersistedWorkspace): Promise<WorkspaceStore | null> {
  const ws = createWorkspace()
  const missing: string[] = []
  for (const tab of layout.tabs) {
    let draft: string | null = null
    try {
      draft = await readWorkspaceDocDraft(io, tab.id)
    } catch (err) {
      console.warn('Draft read failed', err)
      draft = null
    }

    if (tab.path !== null) {
      let diskContent: string | null = null
      let diskReadFailed = false
      try {
        diskContent = await io.readFile(tab.path)
      } catch {
        diskReadFailed = true
      }
      if (draft !== null) {
        // Recovered dirty document; disk content (when readable) is the saved
        // baseline, otherwise the draft itself is the baseline and dirty stays true.
        if (shell !== null) {
          try {
            const owner = await shell.claimFile(tab.path)
            if (owner !== null) {
              focusWindowSafe(owner)
              continue
            }
          } catch (err) {
            console.warn('File claim failed', err)
          }
        }
        ws.addDocument({
          id: tab.id,
          path: tab.path,
          name: tab.name,
          content: draft,
          savedContent: diskContent ?? draft,
          dirty: true,
          mode: tab.mode,
          cursor: tab.cursor,
        })
        continue
      }
      if (diskReadFailed || diskContent === null) {
        missing.push(tab.path)
        continue
      }
      if (shell !== null) {
        try {
          const owner = await shell.claimFile(tab.path)
          if (owner !== null) {
            focusWindowSafe(owner)
            continue
          }
        } catch (err) {
          console.warn('File claim failed', err)
        }
      }
      ws.addDocument({
        id: tab.id,
        path: tab.path,
        name: tab.name,
        content: diskContent,
        dirty: false,
        mode: tab.mode,
        cursor: tab.cursor,
      })
      continue
    }

    // Untitled tabs: content lives only in a draft. A clean untitled tab with
    // no meaningful content has nothing to restore and is skipped.
    if (draft === null) continue
    if (draft === '' && !tab.dirty) continue
    ws.addDocument({
      id: tab.id,
      path: null,
      name: tab.name,
      content: draft,
      savedContent: draft,
      dirty: true,
      mode: tab.mode,
      cursor: tab.cursor,
    })
  }

  if (missing.length > 0) {
    console.warn('Skipped missing files while restoring workspace:', missing.join(', '))
  }
  if (ws.getState().docs.length === 0) return null
  if (ws.getDoc(layout.activeId) !== undefined) {
    ws.setActive(layout.activeId)
  } else {
    const first = ws.getState().docs[0]
    if (first !== undefined) ws.setActive(first.id)
  }
  return ws
}

async function restoreLegacyWorkspace(): Promise<WorkspaceStore | null> {
  let session: ReturnType<typeof parseSession> = null
  try {
    session = parseSession(await io.readDraft(SESSION_KEY))
  } catch (err) {
    console.warn('Legacy session read failed', err)
    try {
      await clearSession(io)
    } catch {
      // Ignore cleanup failures.
    }
    return null
  }
  if (session === null) {
    try {
      await clearSession(io)
    } catch {
      // Ignore cleanup failures.
    }
    return null
  }
  let draft: string | null = null
  try {
    draft = await io.readDraft(draftKey(session.path))
  } catch (err) {
    console.warn('Legacy draft read failed', err)
  }
  try {
    if (shouldRecover(session, draft)) {
      let recover = false
      try {
        recover = await io.confirm(`Recover unsaved changes to ${session.name}?`)
      } catch (err) {
        console.warn('Recovery prompt failed', err)
        recover = false
      }
      if (recover) {
        if (session.path !== null && shell !== null) {
          try {
            await shell.claimFile(session.path)
          } catch (err) {
            console.warn('File claim failed', err)
          }
        }
        const ws = createWorkspace()
        const added = ws.addDocument({
          path: session.path,
          name: session.name,
          content: draft ?? '',
          savedContent: draft ?? '',
          dirty: true,
          mode: currentDefaultMode(),
          cursor: session.cursor ?? { line: 1, col: 1 },
        })
        dirtyDraftIds.add(added.doc.id)
        try {
          await writeWorkspaceDocDraft(io, added.doc)
        } catch (err) {
          console.warn('Draft save failed', err)
        }
        try {
          await clearDraft(io, session.path)
        } catch (err) {
          console.warn('Legacy draft clear failed', err)
        }
        try {
          await clearSession(io)
        } catch (err) {
          console.warn('Legacy session clear failed', err)
        }
        return ws
      }
      try {
        await clearDraft(io, session.path)
      } catch (err) {
        console.warn('Legacy draft clear failed', err)
      }
    }
    try {
      await clearSession(io)
    } catch (err) {
      console.warn('Legacy session clear failed', err)
    }
    return null
  } catch (err) {
    console.warn('Legacy recovery failed', err)
    try {
      await clearSession(io)
    } catch {
      // Ignore cleanup failures.
    }
    return null
  }
}

async function initializeWorkspace(
  bootstrap: WindowDocument | null,
  isMainWindow: boolean,
): Promise<WorkspaceStore> {
  try {
    if (bootstrap !== null) return await seedFromBootstrap(bootstrap)
    if (isMainWindow) {
      let rawLayout: string | null = null
      try {
        rawLayout = await io.readDraft(WORKSPACE_LAYOUT_KEY)
      } catch {
        rawLayout = null
      }
      const layout = parseWorkspaceLayout(rawLayout)
      if (layout !== null) {
        const restored = await restoreLayout(layout)
        if (restored !== null) return restored
      } else {
        const legacy = await restoreLegacyWorkspace()
        if (legacy !== null) return legacy
      }
    }
  } catch (err) {
    console.warn('Workspace initialization failed', err)
  }
  const ws = createWorkspace()
  ws.createUntitled(undefined, currentDefaultMode())
  return ws
}

// ---------------------------------------------------------------------------
// File open (tab / window destinations)
// ---------------------------------------------------------------------------

type OpenDestination = 'tab' | 'window'

interface OpenedFileContent {
  content: string
  path: string | null
  name: string
}

type OpenOutcome =
  | { status: 'opened' | 'activated' | 'owner-focused' }
  | { status: 'missing' }
  | { status: 'failed'; message: string }
  | { status: 'unsupported' }

function resolveOpenDestination(explicit?: OpenDestination): OpenDestination {
  if (!isMultiWindow()) return 'tab'
  if (explicit !== undefined) return explicit
  return appState.get().settings.openDestination === 'window' ? 'window' : 'tab'
}

async function openContentInTab(file: OpenedFileContent): Promise<OpenOutcome> {
  const ws = workspace
  if (ws === null) return { status: 'failed', message: 'Workspace is not ready.' }
  if (file.path !== null) {
    const existing = ws.findByPath(file.path)
    if (existing !== undefined) {
      activateWorkspaceDoc(existing.id)
      editor?.focus()
      recordRecent(file.path, existing.name !== '' ? existing.name : file.name)
      return { status: 'activated' }
    }
  }
  if (file.path !== null && shell !== null) {
    try {
      const owner = await shell.claimFile(file.path)
      if (owner !== null) {
        focusWindowSafe(owner)
        recordRecent(file.path, file.name)
        return { status: 'owner-focused' }
      }
    } catch (err) {
      console.warn('File claim failed', err)
    }
  }
  const newId = newDocId()
  try {
    await clearWorkspaceDocDraft(io, newId)
  } catch (err) {
    console.warn('Draft clear failed', err)
  }
  const wsNow = workspace
  if (wsNow === null) return { status: 'failed', message: 'Workspace is not ready.' }
  if (file.path !== null) {
    const existing = wsNow.findByPath(file.path)
    if (existing !== undefined) {
      activateWorkspaceDoc(existing.id)
      editor?.focus()
      recordRecent(file.path, existing.name !== '' ? existing.name : file.name)
      return { status: 'activated' }
    }
  }
  const active = wsNow.active()
  if (
    active !== null &&
    active.path === null &&
    !active.dirty &&
    active.content === '' &&
    active.savedContent === ''
  ) {
    removeWorkspaceTab(active.id)
  }
  const wsLatest = workspace
  if (wsLatest === null) return { status: 'failed', message: 'Workspace is not ready.' }
  let added: { doc: WorkspaceDoc; existing: boolean }
  try {
    added = wsLatest.addDocument({
      id: newId,
      path: file.path,
      name: file.name,
      content: file.content,
      dirty: false,
      mode: currentDefaultMode(),
    })
  } catch (err) {
    return { status: 'failed', message: errMessage(err) }
  }
  if (file.path !== null) {
    recordRecent(file.path, added.doc.name !== '' ? added.doc.name : file.name)
  }
  editor?.focus()
  return { status: added.existing ? 'activated' : 'opened' }
}

async function openPathInTab(path: string, preferredName?: string): Promise<OpenOutcome> {
  const ws = workspace
  if (ws === null) return { status: 'failed', message: 'Workspace is not ready.' }
  const existing = ws.findByPath(path)
  if (existing !== undefined) {
    activateWorkspaceDoc(existing.id)
    editor?.focus()
    recordRecent(path, preferredName !== undefined && preferredName.trim() !== '' ? preferredName : existing.name)
    return { status: 'activated' }
  }
  let content = ''
  try {
    content = await io.readFile(path)
  } catch (err) {
    console.warn('Open failed', err)
    return { status: 'missing' }
  }
  const name = preferredName !== undefined && preferredName.trim() !== '' ? preferredName : basename(path)
  return openContentInTab({ content, path, name })
}

async function openContentInNewWindow(file: OpenedFileContent): Promise<OpenOutcome> {
  const sh = shell
  if (sh === null || !sh.multiWindow) return { status: 'unsupported' }
  const ws = workspace
  if (ws === null) return { status: 'failed', message: 'Workspace is not ready.' }
  if (file.path !== null) {
    const existing = ws.findByPath(file.path)
    if (existing !== undefined) {
      activateWorkspaceDoc(existing.id)
      editor?.focus()
      recordRecent(file.path, existing.name !== '' ? existing.name : file.name)
      return { status: 'activated' }
    }
  }
  const newId = newDocId()
  try {
    await clearWorkspaceDocDraft(io, newId)
  } catch (err) {
    console.warn('Draft clear failed', err)
  }
  const wsNow = workspace
  if (wsNow !== null && file.path !== null) {
    const existing = wsNow.findByPath(file.path)
    if (existing !== undefined) {
      activateWorkspaceDoc(existing.id)
      editor?.focus()
      recordRecent(file.path, existing.name !== '' ? existing.name : file.name)
      return { status: 'activated' }
    }
  }
  const doc = windowDocumentFromContent({
    id: newId,
    content: file.content,
    path: file.path,
    name: file.name,
    dirty: false,
    mode: currentDefaultMode(),
  })
  try {
    await sh.openInNewWindow(doc)
  } catch (err) {
    return { status: 'failed', message: errMessage(err) }
  }
  if (file.path !== null) recordRecent(file.path, file.name)
  return { status: 'opened' }
}

async function openPathInNewWindow(path: string, preferredName?: string): Promise<OpenOutcome> {
  const sh = shell
  if (sh === null || !sh.multiWindow) return { status: 'unsupported' }
  const ws = workspace
  if (ws === null) return { status: 'failed', message: 'Workspace is not ready.' }
  const existing = ws.findByPath(path)
  if (existing !== undefined) {
    activateWorkspaceDoc(existing.id)
    editor?.focus()
    recordRecent(
      path,
      preferredName !== undefined && preferredName.trim() !== '' ? preferredName : existing.name,
    )
    return { status: 'activated' }
  }
  let content = ''
  try {
    content = await io.readFile(path)
  } catch (err) {
    console.warn('Open failed', err)
    return { status: 'missing' }
  }
  const name = preferredName !== undefined && preferredName.trim() !== '' ? preferredName : basename(path)
  return openContentInNewWindow({ content, path, name })
}

async function openDoc(explicit?: OpenDestination): Promise<void> {
  if (explicit === 'window' && !isMultiWindow()) {
    await showAlert('Opening files in new windows is only available in the Notedown desktop app.')
    return
  }
  const destination = resolveOpenDestination(explicit)
  let opened: OpenResult | null = null
  try {
    opened = await io.openFile()
  } catch (err) {
    await showAlert(`Open failed: ${errMessage(err)}`)
    return
  }
  if (opened === null) return
  const file: OpenedFileContent = { content: opened.content, path: opened.path, name: opened.name }
  const outcome =
    destination === 'window' ? await openContentInNewWindow(file) : await openContentInTab(file)
  if (outcome.status === 'failed') {
    await showAlert(`Open failed: ${outcome.message}`)
  } else if (outcome.status === 'unsupported') {
    await showAlert('Opening files in new windows is only available in the Notedown desktop app.')
  }
}

async function newWindow(): Promise<void> {
  const sh = shell
  if (sh === null || !sh.multiWindow) {
    await showAlert('Multiple windows are only available in the Notedown desktop app.')
    return
  }
  try {
    await sh.createEmptyWindow()
  } catch (err) {
    await showAlert(`Could not open a new window: ${errMessage(err)}`)
  }
}

async function handleRecentMissing(path: string): Promise<void> {
  const entry = appState.get().recents.find((r) => r.path === path)
  const label = entry?.name ?? path
  // C9: the entry must be removed from recents, and the user must SEE an error
  // (window.alert is a no-op in the Tauri webview → FileIO.alert).
  await showAlert(
    `Could not open "${label}": the file was not found or could not be read. It has been removed from Open Recent.`
  )
  const recents = removeRecent(appState.get().recents, path)
  appState.set({ recents })
  await persistRecents(JSON.stringify(recents))
}

async function openRecent(path: string, explicit?: OpenDestination): Promise<void> {
  const entry = appState.get().recents.find((r) => r.path === path)
  const preferredName = entry?.name
  const destination = resolveOpenDestination(explicit)
  const outcome =
    destination === 'window'
      ? await openPathInNewWindow(path, preferredName)
      : await openPathInTab(path, preferredName)
  if (outcome.status === 'missing') {
    await handleRecentMissing(path)
    return
  }
  if (outcome.status === 'failed') {
    await showAlert(`Could not open "${preferredName ?? path}": ${outcome.message}`)
    return
  }
  if (outcome.status === 'unsupported') {
    const fallback = await openPathInTab(path, preferredName)
    if (fallback.status === 'missing') {
      await handleRecentMissing(path)
    } else if (fallback.status === 'failed') {
      await showAlert(`Could not open "${preferredName ?? path}": ${fallback.message}`)
    }
  }
}

/** Open a path supplied by the OS (file association / Open with / second launch). */
async function openSystemDocument(path: string, forceTab = false): Promise<void> {
  const destination = forceTab ? 'tab' : resolveOpenDestination()
  const outcome =
    destination === 'window' ? await openPathInNewWindow(path) : await openPathInTab(path)
  const label = basename(path)
  if (outcome.status === 'opened' || outcome.status === 'activated' || outcome.status === 'owner-focused') {
    return
  }
  if (outcome.status === 'missing') {
    await showAlert(`Could not open "${label}": the file was not found or could not be read.`)
    return
  }
  if (outcome.status === 'failed') {
    await showAlert(`Could not open "${label}": ${outcome.message}`)
    return
  }
  if (outcome.status === 'unsupported') {
    const fallback = await openPathInTab(path)
    if (fallback.status === 'missing') {
      await showAlert(`Could not open "${label}": the file was not found or could not be read.`)
    } else if (fallback.status === 'failed') {
      await showAlert(`Could not open "${label}": ${fallback.message}`)
    }
  }
}

// Re-entrancy guard: a second OS request can arrive while a confirm or file
// read is in flight. The paths stay buffered in Rust, so just ask the drain
// loop to run once more.
async function drainPendingOpenPaths(forceTabForInitialPass = false): Promise<void> {
  if (io.takePendingOpenPaths === undefined) return
  if (systemOpenBusy) {
    systemOpenQueued = true
    return
  }
  systemOpenBusy = true
  try {
    let forceTab = forceTabForInitialPass
    do {
      systemOpenQueued = false
      const paths = (await io.takePendingOpenPaths?.()) ?? []
      for (const path of paths) {
        await openSystemDocument(path, forceTab)
      }
      forceTab = false
    } while (systemOpenQueued)
  } catch (err) {
    console.warn('System open failed', err)
  } finally {
    systemOpenBusy = false
  }
}

/**
 * Consume OS file-open requests. The listener is registered BEFORE the initial
 * drain: Rust buffers first and emits only a wake-up, so an early request is
 * never lost. Both paths call takePendingOpenPaths, which drains atomically —
 * no duplicate opens. Startup paths always open as tabs so an OS launch never
 * spawns an extra blank window; later requests honor the open-destination pref.
 */
function wireSystemOpenFiles(): void {
  if (io.takePendingOpenPaths === undefined) return
  const subscribe = io.onOpenFileRequested?.bind(io)
  if (subscribe === undefined) return
  void subscribe(() => {
    void drainPendingOpenPaths(false)
  }).catch((err) => console.warn('System open listener failed', err))
  void drainPendingOpenPaths(true)
}

async function clearRecents(): Promise<void> {
  appState.set({ recents: [] })
  await persistRecents('[]')
}

/**
 * Approximate pre-flight gate for the round-6 A4 unsaved-export guard: collect
 * image src candidates from the three markdown syntaxes. False positives just
 * warn+abort on an unsaved doc (safe), which is acceptable.
 */
function collectUnsavedImageSrcs(markdown: string): string[] {
  const srcs: string[] = []
  const inlineRe = /!\[[^\]]*\]\(\s*([^\s"'\)]+)/g
  let m: RegExpExecArray | null
  while ((m = inlineRe.exec(markdown)) !== null) {
    srcs.push(m[1])
  }
  const imgRe = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi
  while ((m = imgRe.exec(markdown)) !== null) {
    srcs.push(m[1] ?? m[2] ?? m[3])
  }
  const refDefRe = /^[ ]{0,3}\[[^\]]+\]:\s*(\S+)/gm
  while ((m = refDefRe.exec(markdown)) !== null) {
    srcs.push(m[1])
  }
  return srcs
}

// Export the current doc as a standalone, styled HTML file (PLAN §14 / §19).
// K3 — local images next to the doc (e.g. `pic.png`, `pic.svg`) are inlined
// as `data:` URLs via `exposeImage` so the exported HTML is self-contained
// and works offline; SVGs are DOMPurify-sanitized before embedding (safe:
// scripts never execute inside `<img>`-loaded SVG).
//
// Round-9 unified export: the image-inlining + unsaved-doc guard + skip-report
// logic below backs the html path via the buildInlinedStandaloneHtml helper
// (the PDF path generates bytes directly — see writePdfExport).
async function writeHtmlExport(doc: WorkspaceDoc): Promise<void> {
  if (doc.path === null && unsavedDocHasLocalImages(doc.content)) {
    await showAlert(
      'HTML export does not support images in unsaved documents: local images cannot be resolved without a saved file location, so they will appear broken. Save the document first, then export again to embed them.'
    )
    return
  }
  const { html, inlined, skipped } = await buildInlinedStandaloneHtml(doc)
  const htmlName = exportBaseName(doc.name) + '.html'
  try {
    const saved = await io.saveFile(null, html, htmlName, { exportKind: 'html' })
    if (saved === null) return // user cancelled the save dialog
    await reportSkippedImages(inlined, skipped)
  } catch (err) {
    await showAlert(`Export failed: ${errMessage(err)}`)
  }
}

// Direct PDF export: generate PDF bytes via markdownToPdfBytesWithImages and
// write them with saveBytes (exportKind 'pdf'). The OS print dialog is no
// longer involved, and there is no popup-blocker timing constraint.
async function writePdfExport(doc: WorkspaceDoc): Promise<void> {
  if (doc.path === null && unsavedDocHasLocalImages(doc.content)) {
    await showAlert(
      'PDF export does not support images in unsaved documents: local images cannot be resolved without a saved file location, so they will appear broken. Save the document first, then export again to embed them.'
    )
    return
  }
  try {
    const result = await markdownToPdfBytesWithImages(doc.content, doc.path, (abs) => io.exposeImage(abs))
    const pdfName = exportBaseName(doc.name) + '.pdf'
    const saved = await io.saveBytes(result.bytes, pdfName, { exportKind: 'pdf' })
    if (saved === null) return // user cancelled the save dialog
    await reportSkippedImages(result.inlined.length, result.skipped)
  } catch (err) {
    await showAlert(`Export failed: ${errMessage(err)}`)
  }
}

// Round-9 unified export: single entry point behind the File → Export… menu
// item (hotkey Mod+Shift+E). The export dialog (chooseExportFormat) shows
// per-format loss warnings itself, so NO second confirm is needed here.
// The active document is captured up-front so switching/closing tabs while the
// dialog or save picker is open still exports the originally chosen content.
async function exportDoc(): Promise<void> {
  const doc = workspace?.active() ?? null
  if (doc === null) return
  let fmt: ExportFormat | null
  try {
    fmt = await chooseExportFormat('html')
  } catch (err) {
    await showAlert(`Export failed: ${errMessage(err)}`)
    return
  }
  if (fmt === null) return // user cancelled the export dialog
  const base = exportBaseName(doc.name)
  try {
    switch (fmt) {
      case 'txt':
        // Verbatim markdown source, saved as .txt.
        await io.saveFile(null, doc.content, `${base}.txt`, { exportKind: 'txt' })
        break
      case 'html':
        await writeHtmlExport(doc)
        break
      case 'pdf':
        await writePdfExport(doc)
        break
      case 'rtf':
        await io.saveFile(null, markdownToRtf(doc.content), `${base}.rtf`, { exportKind: 'rtf' })
        break
      case 'docx':
        await io.saveBytes(markdownToDocxBytes(doc.content), `${base}.docx`, { exportKind: 'docx' })
        break
    }
  } catch (err) {
    await showAlert(`Export failed: ${errMessage(err)}`)
  }
}

/** Round-9 unified export: doc.name minus its extension (fallback for odd names). */
function exportBaseName(name: string): string {
  const stripped = name.replace(/\.[^./\\]+$/, '')
  return stripped === '' ? 'untitled' : stripped
}

/**
 * Round-9 unified export: true when an unsaved doc references local images
 * that would need a saved file location to resolve. False positives just
 * warn+abort (safe), matching the round-6 A4 pre-flight gate this reuses.
 */
function unsavedDocHasLocalImages(markdown: string): boolean {
  return collectUnsavedImageSrcs(markdown).some((s) => classifyImageSrc(s).action === 'inline')
}

/**
 * Round-9 unified export: build the images-inlined standalone HTML shared by
 * the html and pdf paths (previously duplicated inline in each per-format
 * path — both now share this helper, including the fall back to the plain
 * render when inlining fails unexpectedly).
 */
async function buildInlinedStandaloneHtml(doc: WorkspaceDoc): Promise<{
  html: string
  inlined: number
  skipped: { src: string; reason: string }[]
}> {
  const opts = {
    title: doc.name,
    theme: resolveTheme(appState.get().settings.theme),
  } as const
  try {
    const detailed = await inlineMarkdownImagesDetailed(doc.content, doc.path, (abs) => io.exposeImage(abs))
    return {
      html: renderStandaloneHtml(detailed.markdown, opts),
      inlined: detailed.inlined.length,
      skipped: detailed.skipped,
    }
  } catch {
    // Inline path failed for an unexpected reason (e.g. exposeImage transport
    // error) — fall back to the plain render so export still succeeds; svg
    // and per-image failures are already handled inside inlineMarkdownImages.
    return { html: renderStandaloneHtml(doc.content, opts), inlined: 0, skipped: [] }
  }
}

/**
 * Round-9 unified export: report genuinely-at-risk image skips after an html
 * export (previously inline in the old per-format html path). `data:` URLs are already self-contained
 * and `blob:`/`asset:`/fragments are intentional, so reporting them as
 * "skipped" would be noise (round-6 A4 follow-up).
 */
async function reportSkippedImages(
  inlined: number,
  skipped: { src: string; reason: string }[],
): Promise<void> {
  const reportable = skipped.filter(
    (s) => s.reason === 'remote' || s.reason === 'absolute' || s.reason === 'expose-failed',
  )
  if (reportable.length > 0) {
    const reasons = reportable
      .slice(0, 5)
      .map((s) => `"${s.src}" (${s.reason})`)
      .join(', ')
    const more = reportable.length > 5 ? ` and ${reportable.length - 5} more` : ''
    await showAlert(
      `Exported with ${inlined} image${inlined === 1 ? '' : 's'} embedded, ${reportable.length} skipped: ${reasons}${more}. Skipped images (remote links, absolute paths, or unreadable files) are left as-is and may appear broken offline.`
    )
  }
}

// Phase 3 — import a foreign file (md/txt/html/pdf/docx/rtf) as markdown.
// Flow: pick → pre-conversion loss dialog → convert → add as a new dirty
// (unsaved) tab. Never overwrites or discards the current document.
async function importDoc(): Promise<void> {
  let picked: { content: Uint8Array | string; name: string; ext: string } | null = null
  try {
    picked = await io.importFile()
  } catch (err) {
    await showAlert(`Import failed: ${errMessage(err)}`)
    return
  }
  if (picked === null) return // user cancelled the picker
  const format = detectFormat(picked.name)
  const preLosses = lossSummaryFor(format)
  if (preLosses.length > 0) {
    let confirmed: boolean
    try {
      confirmed = await confirmImportLosses(picked.name, format, preLosses)
    } catch (err) {
      await showAlert(`Import failed: ${errMessage(err)}`)
      return
    }
    if (!confirmed) return
  }
  let markdown: string
  let losses: string[]
  try {
    const converted = await convertToMarkdown(picked.content, format)
    markdown = converted.markdown
    losses = converted.losses
  } catch (err) {
    await showAlert(`Import failed: ${errMessage(err)}`)
    return
  }
  const extra = losses.filter((l) => !preLosses.includes(l))
  if (extra.length > 0) {
    await showAlert(`Imported with additional notes:\n- ${extra.slice(0, 8).join('\n- ')}`)
  }
  const base = picked.name.includes('.') ? picked.name.replace(/\.[^./\\]+$/, '') : picked.name
  const name = `${base || 'imported'}.md`
  const id = newDocId()
  try {
    await clearWorkspaceDocDraft(io, id)
  } catch (err) {
    console.warn('Draft clear failed', err)
  }
  const ws = workspace
  if (ws === null) return
  let added: { doc: WorkspaceDoc; existing: boolean }
  try {
    added = ws.addDocument({
      id,
      path: null,
      name,
      content: markdown,
      savedContent: markdown,
      dirty: true,
      mode: currentDefaultMode(),
    })
  } catch (err) {
    await showAlert(`Import failed: ${errMessage(err)}`)
    return
  }
  if (added.doc.dirty) flushDraftNow(added.doc)
  // The caret may have been left anywhere by the picker/dialog — focus the
  // editor so the imported document is immediately editable.
  editor?.focus()
}

export function setContent(content: string): void {
  const ws = workspace
  if (ws === null) {
    const doc = appState.get().doc
    appState.set({ doc: { ...doc, content, dirty: content !== doc.savedContent } })
    return
  }
  const active = ws.active()
  if (active === null) {
    const doc = appState.get().doc
    appState.set({ doc: { ...doc, content, dirty: content !== doc.savedContent } })
    return
  }
  // dirty derives from the savedContent baseline in the workspace, so undoing
  // back to the last saved state clears the dirty dot (and its draft).
  ws.updateContent(active.id, content)
  const ed = editor
  if (
    ed !== null &&
    activeEditorDocId === active.id &&
    !suppressEditorContentSync &&
    !switchingEditor &&
    ed.getContent() !== content
  ) {
    suppressEditorContentSync = true
    try {
      if (ed.setContent(content)) ed.resetHistory()
    } finally {
      suppressEditorContentSync = false
    }
  }
  publishActiveMirror()
}

export function updateSettings(patch: Partial<Settings>): void {
  const previous = appState.get().settings
  const settings = { ...previous, ...patch }
  appState.set({ settings })
  syncTabBarVisibility()
  applyTheme(settings.theme)
  // Changing the default editing mode updates the active document too, as
  // before; other parked tabs keep their own mode in their snapshots/workspace
  // entries until restored.
  if (settings.defaultMode !== previous.defaultMode) {
    setMode(settings.defaultMode === 'source' ? 'source' : 'live')
  }
  applyEditorSettings(settings)
  io.writeSettings(JSON.stringify(settings)).catch((err) => {
    console.warn('Settings save failed', err)
  })
  if (!settings.autosaveDrafts) {
    for (const id of Array.from(draftTimers.keys())) cancelDraftTimer(id)
  } else {
    syncDraftSchedulingForActive(workspace?.active() ?? null)
  }
  // Opting in to automatic update checks runs one immediately (the 24h throttle
  // only governs the silent startup check). lastUpdateCheckAt writes leave the
  // flag unchanged, so they never trigger a check.
  if (!previous.autoCheckForUpdates && settings.autoCheckForUpdates) {
    void checkForUpdates({ force: true })
  }
}

function applyEditorSettings(s: Settings): void {
  if (editor === null) return
  editor.setWrapping(s.lineWrapping)
  editor.setFontSize(s.fontSize)
  editor.setLineHeight(s.lineHeight)
  // Other #6: spell check toggle. `?? true` guards a persisted value missing the
  // key (mergeSettings fills defaults, but the guard is free).
  editor.setSpellCheck(s.spellCheck ?? true)
  // Per-document mode lives in the workspace: apply the active document's mode,
  // never the global default (explicit toggles/settings changes go via setMode).
  const active = workspace?.active() ?? null
  const mode: DocMode =
    active !== null ? active.mode : appState.get().mode === 'source' ? 'source' : 'live'
  editor.setMode(mode)
}

export function setMode(mode: 'live' | 'source'): void {
  const normalized: DocMode = mode === 'source' ? 'source' : 'live'
  lastKnownMode = normalized
  const ws = workspace
  const active = ws?.active() ?? null
  if (ws !== null && active !== null) {
    if (active.mode !== normalized) ws.setMode(active.id, normalized)
    editor?.setMode(normalized)
    publishActiveMirror()
    return
  }
  appState.set({ mode: normalized })
  editor?.setMode(normalized)
}

// ---------------------------------------------------------------------------
// Recents UI (with cleanup-aware context menu)
// ---------------------------------------------------------------------------

function closeRecentsContextMenu(): void {
  if (recentsMenuCleanup !== null) {
    recentsMenuCleanup()
    recentsMenuCleanup = null
  }
}

function openRecentsContextMenu(rec: { path: string; name: string }, x: number, y: number): void {
  closeRecentsContextMenu()
  const menu = document.createElement('div')
  menu.className = 'recent-context-menu'
  menu.setAttribute('role', 'menu')
  menu.style.position = 'fixed'
  menu.style.zIndex = '1000'
  menu.style.left = `${x}px`
  menu.style.top = `${y}px`
  menu.style.minWidth = '180px'
  menu.style.padding = '4px'
  menu.style.background = 'var(--surface, #252526)'
  menu.style.color = 'var(--text, #e6e6e6)'
  menu.style.border = '1px solid var(--border, #3c3c3c)'
  menu.style.borderRadius = '6px'
  menu.style.boxShadow = '0 6px 24px rgba(0, 0, 0, 0.35)'

  const addItem = (label: string, action: string, run: () => void): void => {
    const item = document.createElement('button')
    item.type = 'button'
    item.className = 'menu-item recent-context-item'
    item.setAttribute('role', 'menuitem')
    item.dataset.action = action
    item.textContent = label
    item.style.width = '100%'
    item.style.justifyContent = 'flex-start'
    item.addEventListener('click', () => {
      closeRecentsContextMenu()
      run()
    })
    menu.appendChild(item)
  }
  addItem('Open in New Tab', 'open-recent-new-tab', () => {
    void openRecent(rec.path, 'tab')
  })
  if (isMultiWindow()) {
    addItem('Open in New Window', 'open-recent-new-window', () => {
      void openRecent(rec.path, 'window')
    })
  }

  document.body.appendChild(menu)
  const rect = menu.getBoundingClientRect()
  const viewportW = window.innerWidth || document.documentElement.clientWidth || 0
  const viewportH = window.innerHeight || document.documentElement.clientHeight || 0
  if (viewportW > 0 && x + rect.width > viewportW) {
    menu.style.left = `${Math.max(4, viewportW - rect.width - 4)}px`
  }
  if (viewportH > 0 && y + rect.height > viewportH) {
    menu.style.top = `${Math.max(4, viewportH - rect.height - 4)}px`
  }

  const onDocPointerDown = (ev: Event): void => {
    const target = ev.target
    if (target instanceof Node && menu.contains(target)) return
    closeRecentsContextMenu()
  }
  const onDocKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape') {
      ev.preventDefault()
      closeRecentsContextMenu()
    }
  }
  const onWindowBlur = (): void => closeRecentsContextMenu()
  const onWindowResize = (): void => closeRecentsContextMenu()

  document.addEventListener('pointerdown', onDocPointerDown, true)
  document.addEventListener('mousedown', onDocPointerDown, true)
  document.addEventListener('keydown', onDocKeyDown, true)
  window.addEventListener('blur', onWindowBlur)
  window.addEventListener('resize', onWindowResize)
  recentsMenuCleanup = () => {
    document.removeEventListener('pointerdown', onDocPointerDown, true)
    document.removeEventListener('mousedown', onDocPointerDown, true)
    document.removeEventListener('keydown', onDocKeyDown, true)
    window.removeEventListener('blur', onWindowBlur)
    window.removeEventListener('resize', onWindowResize)
    menu.remove()
  }
}

function renderRecents(): void {
  // Tear down any open context menu and its global listeners before rebuilding.
  closeRecentsContextMenu()
  const container = document.getElementById('recent-list')
  if (container === null) return
  container.textContent = ''
  const recents = appState.get().recents
  if (recents.length === 0) {
    const empty = document.createElement('button')
    empty.type = 'button'
    empty.className = 'menu-item'
    empty.disabled = true
    empty.textContent = 'No recent files'
    container.appendChild(empty)
    return
  }
  for (const rec of recents) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'menu-item'
    btn.dataset.path = rec.path
    btn.title = rec.path
    btn.style.flexDirection = 'column'
    btn.style.alignItems = 'flex-start'
    btn.style.gap = '1px'
    const label = document.createElement('span')
    label.className = 'menu-label'
    label.textContent = rec.name
    const pathEl = document.createElement('span')
    pathEl.className = 'recent-path'
    pathEl.textContent = rec.path
    pathEl.style.color = 'var(--muted)'
    pathEl.style.fontSize = '11px'
    pathEl.style.maxWidth = '100%'
    pathEl.style.overflow = 'hidden'
    pathEl.style.textOverflow = 'ellipsis'
    pathEl.style.whiteSpace = 'nowrap'
    btn.append(label, pathEl)
    btn.addEventListener('click', () => {
      void openRecent(rec.path)
    })
    btn.addEventListener('contextmenu', (ev) => {
      ev.preventDefault()
      ev.stopPropagation()
      openRecentsContextMenu(rec, ev.clientX, ev.clientY)
    })
    container.appendChild(btn)
    // Async existence probe: mark the entry as missing when the file can no
    // longer be read. The entry stays CLICKABLE (a disabled button can't be
    // clicked, so the stale entry could never be removed — user-results D3/C9);
    // clicking routes to openRecent, which alerts and removes the entry.
    // Guard btn.isConnected because renderRecents can re-run mid-probe (the
    // button may have been replaced before the promise settles).
    io.readFile(rec.path)
      .then(() => {
        if (btn.isConnected) btn.classList.remove('missing')
      })
      .catch(() => {
        if (btn.isConnected) {
          btn.classList.add('missing')
          btn.title = 'File missing — click to remove it from recents'
        }
      })
  }
}

// Every data-action id that maps 1:1 to a FORMATTING_COMMANDS command.
const FORMATTING_ACTION_IDS = [
  'bold',
  'italic',
  'underline',
  'strikethrough',
  'header-cycle',
  'header-0',
  'header-1',
  'header-2',
  'header-3',
  'header-4',
  'header-5',
  'header-6',
  'list',
  'list-unordered',
  'list-ordered',
  'list-ordered-alpha',
  'list-ordered-roman',
  'list-task',
  'blockquote',
  'inline-code',
  'code-block',
  'link',
  'image',
  'hr',
  'footnote',
  'task-list',
  'heading-id',
  'def-list',
  'sub',
  'sup',
  'highlight',
  'spoiler',
  'dropdown',
  'pie-graph',
  'bar-graph',
  'line-graph',
]

/**
 * Open a modal dialog, restoring the editor caret + focus when it closes
 * (round-6 D2). The modal's own focus handling only returns focus to the
 * opener element — without the cursor restore, typing would resume wherever
 * the caret happened to be left.
 */
function openModalWithCaretRestore(open: (opts: { onClose: () => void }) => void): void {
  const cursor = editor?.getCursor() ?? null
  open({
    onClose: () => {
      if (cursor !== null) editor?.setCursor(cursor.line, cursor.col)
      editor?.focus()
    },
  })
}

function runFormatting(id: string): void {
  const factory = FORMATTING_COMMANDS[id]
  const ed = getEditor()
  if (factory !== undefined && ed !== null) {
    ed.runFormatting(factory)
    // E13: after a toolbar/menu formatting action (table/hr/footnote/…), move
    // the caret back into the editor so the inserted template is immediately
    // editable without an extra click.
    ed.focus()
  }
}

/**
 * Apply a table-builder result to the editor: a line-range result replaces
 * those lines (single undo step, caret at end), otherwise the text is
 * inserted at the caret. Cancel (null) restores focus with no change.
 */
function applyTableBuilderResult(result: TableBuilderResult | null): void {
  const ed = getEditor()
  if (ed === null) return
  if (result === null) {
    ed.focus()
    return
  }
  if (result.startLine !== null && result.endLine !== null) {
    const startLine = result.startLine
    const endLine = result.endLine
    const text = result.text
    ed.runFormatting((state) => {
      const from = state.doc.line(startLine).from
      const to = state.doc.line(endLine).to
      return { changes: { from, to, insert: text }, selection: { anchor: from + text.length } }
    })
  } else {
    ed.replaceSelection(result.text)
  }
  ed.focus()
}

/**
 * Open the table builder for the current doc and apply its result.
 * Nested flow first: when a live-preview HTML table cell is selected, the
 * builder opens FRESH (a brand-new nested table) and its result lands in
 * that cell like any text — following `path` down through nested levels.
 * Otherwise the normal flow runs unchanged: the builder receives the full
 * doc text + caret line so it can detect and edit the table under the caret.
 */

/**
 * Walk a parsed outer model down `path` (one {row,col} per nesting level,
 * outermost first) and apply `leaf` to the target cell source. Intermediate
 * levels descend through the FIRST balanced table span of each host cell
 * (the generator invariant: one table per cell); the leaf receives the raw
 * target cell source and returns its replacement (null = failure).
 * Re-serializes bottom-up. The model is mutated in place. False when the
 * path is out of bounds or a level fails to parse.
 */
function updateCellAtPath(
  model: TableModel,
  path: HtmlCellStep[],
  leaf: (cellSrc: string) => string | null,
): boolean {
  if (path.length === 0) return false
  const step = path[0]
  if (step.row < 0 || step.col < 0 || step.row >= model.rows.length) return false
  const targetRow = model.rows[step.row]
  while (targetRow.length <= step.col) targetRow.push('')
  if (path.length === 1) {
    const next = leaf(targetRow[step.col])
    if (next === null) return false
    targetRow[step.col] = next
    return true
  }
  const cell = targetRow[step.col]
  const spans = findBalancedTableSpans(cell)
  if (spans.length === 0) return false
  const span = spans[0]
  const inner = parseHtmlTable(cell.slice(span.start, span.end))
  if (inner === null) return false
  if (!updateCellAtPath(inner, path.slice(1), leaf)) return false
  targetRow[step.col] = cell.slice(0, span.start) + serializeHtmlTable(inner) + cell.slice(span.end)
  return true
}

/** Replace the table span in a cell source at the tableIndex-th balanced span. */
function replaceTableSpanAt(cellSrc: string, tableIndex: number, replacement: string): string | null {
  const spans = findBalancedTableSpans(cellSrc)
  if (tableIndex < 0 || tableIndex >= spans.length) return null
  const span = spans[tableIndex]
  return cellSrc.slice(0, span.start) + replacement + cellSrc.slice(span.end)
}

/** Single-undo-step replace of a doc-offset table range with new HTML. */
function replaceOuterTableRange(from: number, to: number, html: string): void {
  const ed = getEditor()
  if (ed === null) return
  const docText = ed.getContent()
  const startLine = docText.slice(0, from).split('\n').length
  const endLine = docText.slice(0, to).split('\n').length
  ed.runFormatting((state) => {
    const rFrom = state.doc.line(startLine).from
    const rTo = state.doc.line(endLine).to
    return { changes: { from: rFrom, to: rTo, insert: html }, selection: { anchor: rFrom + html.length } }
  })
  ed.focus()
}

/** Read-only check that `path` resolves through parsed nested levels. */
function cellPathResolves(model: TableModel, path: HtmlCellStep[]): boolean {
  let cur: TableModel | null = model
  for (let i = 0; i < path.length; i++) {
    if (cur === null) return false
    const step = path[i]
    if (step.row < 0 || step.col < 0 || step.row >= cur.rows.length) return false
    if (i === path.length - 1) return true
    const cell = cur.rows[step.row][step.col] ?? ''
    const spans = findBalancedTableSpans(cell)
    if (spans.length === 0) return false
    cur = parseHtmlTable(cell.slice(spans[0].start, spans[0].end))
  }
  return false
}

async function openTableBuilderAndApply(): Promise<void> {
  const ed = getEditor()
  if (ed === null) return
  const sel = peekSelectedHtmlTableCell()
  if (sel !== null) {
    const docText = ed.getContent()
    const ranges = findHtmlTableRangesInText(docText)
    const hit = ranges.find((r) => sel.tableFrom >= r.from && sel.tableFrom < r.to)
    const model = hit === undefined ? null : parseHtmlTable(docText.slice(hit.from, hit.to))
    if (hit === undefined || model === null || !cellPathResolves(model, sel.path)) {
      clearSelectedHtmlTableCell()
    } else {
      const nested = await openTableBuilder()
      if (nested === null) {
        ed.focus()
        return
      }
      const nestedText = nested.text.replace(/\r?\n/g, '')
      const ok = updateCellAtPath(model, sel.path, (cell) =>
        cell === '' ? nestedText : cell + ' ' + nestedText,
      )
      if (!ok) {
        clearSelectedHtmlTableCell()
      } else {
        replaceOuterTableRange(hit.from, hit.to, serializeHtmlTable(model))
        clearSelectedHtmlTableCell()
        return
      }
    }
    // Stale selection was cleared above — fall through to the normal flow.
  }
  const result = await openTableBuilder({ docText: ed.getContent(), caretLine: ed.getCursor().line })
  applyTableBuilderResult(result)
}

// Single window listener for the HTML-table widget Edit button
// ('notedown:edit-html-table', dispatched from livePreview.ts with
// detail {from,to}). Computes the caret line from detail.from via content
// slicing (offset→line), opens the table builder for that line (the dialog
// detects the HTML block there), and applies the result with the SAME
// line-range replace logic as openTableBuilderAndApply (single undo step via
// runFormatting, caret at end, focus restore). Registered once; the existing
// 'table' menu action / openTableBuilderAndApply pipe-table behavior is
// untouched.
let htmlTableEditWired = false

async function handleHtmlTableEdit(
  ev: CustomEvent<{ from: number; to: number; path?: HtmlCellStep[]; tableIndex?: number }>,
): Promise<void> {
  const ed = getEditor()
  if (ed === null) return
  const from = typeof ev.detail?.from === 'number' ? ev.detail.from : 0
  const docText = ed.getContent()
  const path = ev.detail?.path
  const tableIndex = ev.detail?.tableIndex
  // Inner-table edit: resolve the nested model along the cell path and edit
  // it directly (model preload); the result is spliced back along the path.
  // Any resolution failure falls through to the outer-table flow below.
  if (path !== undefined && path.length > 0 && typeof tableIndex === 'number') {
    const ranges = findHtmlTableRangesInText(docText)
    const hit =
      ranges.find((r) => r.from === from) ?? ranges.find((r) => from >= r.from && from < r.to)
    const outer = hit === undefined ? null : parseHtmlTable(docText.slice(hit.from, hit.to))
    if (hit !== undefined && outer !== null) {
      // Walk to the host cell source (first spans at intermediate levels —
      // the same walk updateCellAtPath uses, so the splice below agrees).
      let cur: TableModel | null = outer
      let hostCell: string | null = null
      for (let i = 0; i < path.length && cur !== null; i++) {
        const step = path[i]
        if (step.row < 0 || step.col < 0 || step.row >= cur.rows.length) {
          cur = null
          break
        }
        const cell: string = cur.rows[step.row]?.[step.col] ?? ''
        if (i === path.length - 1) {
          hostCell = cell
        } else {
          const spans = findBalancedTableSpans(cell)
          cur = spans.length === 0 ? null : parseHtmlTable(cell.slice(spans[0].start, spans[0].end))
        }
      }
      const innerSrc =
        hostCell === null || tableIndex < 0 ? null : (findBalancedTableSpans(hostCell)[tableIndex] ?? null)
      if (hostCell !== null && innerSrc !== null) {
        const innerModel = parseHtmlTable(hostCell.slice(innerSrc.start, innerSrc.end))
        if (innerModel !== null) {
          const result = await openTableBuilder({ model: innerModel })
          if (result === null) {
            ed.focus()
            return
          }
          const newInner = result.text.replace(/\r?\n/g, '')
          const ok = updateCellAtPath(outer, path, (cell) => replaceTableSpanAt(cell, tableIndex, newInner))
          if (ok) {
            replaceOuterTableRange(hit.from, hit.to, serializeHtmlTable(outer))
            clearSelectedHtmlTableCell()
            return
          }
        }
      }
    }
    // Resolution failed — fall through to the outer-table flow.
  }
  const clamped = Math.max(0, Math.min(from, docText.length))
  const caretLine = docText.slice(0, clamped).split('\n').length
  const result = await openTableBuilder({ docText, caretLine })
  if (result === null) {
    ed.focus()
    return
  }
  if (result.startLine !== null && result.endLine !== null) {
    const startLine = result.startLine
    const endLine = result.endLine
    const text = result.text
    ed.runFormatting((state) => {
      const rFrom = state.doc.line(startLine).from
      const rTo = state.doc.line(endLine).to
      return { changes: { from: rFrom, to: rTo, insert: text }, selection: { anchor: rFrom + text.length } }
    })
  } else {
    ed.replaceSelection(result.text)
  }
  ed.focus()
}

function wireHtmlTableEditListener(): void {
  if (htmlTableEditWired) return
  htmlTableEditWired = true
  window.addEventListener('notedown:edit-html-table', (e) => {
    void handleHtmlTableEdit(
      e as CustomEvent<{ from: number; to: number; path?: HtmlCellStep[]; tableIndex?: number }>,
    )
  })
  // Table hotkey pressed while focus is inside an HTML-table widget cell
  // (dispatched from livePreview.ts — CM6 ignores widget events so the
  // tableHotkeyMap binding can't fire there). The widget commits any
  // in-progress cell edit before dispatching, and the cell click recorded
  // the selection, so this runs the same nested-insert flow as the Table
  // toolbar button. Registered once under the same guard.
  window.addEventListener('notedown:insert-nested-table', () => {
    void openTableBuilderAndApply()
  })
}

function wireMenu(): void {
  wireHtmlTableEditListener()
  const actions: Record<string, (ev: MouseEvent) => void> = {
    new: () => {
      newTab()
    },
    'new-window': () => {
      void newWindow()
    },
    open: () => {
      void openDoc()
    },
    'open-new-tab': () => {
      void openDoc('tab')
    },
    'open-new-window': () => {
      void openDoc('window')
    },
    save: () => {
      void saveDoc()
    },
    'save-as': () => {
      void saveAsDoc()
    },
    'export': () => {
      void exportDoc()
    },
    import: () => {
      void importDoc()
    },
    help: () => openModalWithCaretRestore((opts) => openHelpModal(opts)),
    about: () => openModalWithCaretRestore((opts) => openAboutModal(opts)),
    'check-updates': () =>
      openModalWithCaretRestore((opts) => openUpdatesModal({ ...opts, checkForUpdates: true })),
    settings: () => openModalWithCaretRestore((opts) => openSettingsModal(opts)),
    'clear-recents': () => {
      void clearRecents()
    },
    navigator: () => {
      navigator?.toggle()
    },
    undo: () => {
      editor?.undo()
    },
    redo: () => {
      editor?.redo()
    },
    copy: () => {
      const ed = getEditor()
      if (ed !== null) void copySelection(ed)
    },
    cut: () => {
      const ed = getEditor()
      if (ed !== null) void cutSelection(ed)
    },
    paste: () => {
      const ed = getEditor()
      if (ed !== null) void pasteText(ed)
    },
    emoji: (ev) => {
      // Anchor the picker to the clicked button, falling back to the clicked
      // element itself, then to document.body.
      const target = ev.target
      let anchor: HTMLElement = document.body
      if (target instanceof HTMLElement) {
        const btn = target.closest('button')
        anchor = btn instanceof HTMLElement ? btn : target
      }
      openEmojiPicker(anchor, (emoji) => {
        const ed = getEditor()
        if (ed !== null) ed.replaceSelection(emoji)
      })
    },
    graph: () => {
      // The Graph parent row (and the pinned-Extra Graph button) open the
      // graph builder modal instead of dispatching text; the picked chart tag
      // is inserted at the caret. Submenu children (pie/bar/line-graph) keep
      // flowing through runFormatting untouched.
      void (async () => {
        const tag = await openGraphBuilder()
        if (tag !== null) {
          const ed = getEditor()
          if (ed !== null) {
            ed.replaceSelection(tag)
            ed.focus()
          }
        }
      })()
    },
  }
  for (const id of FORMATTING_ACTION_IDS) {
    actions[id] = () => runFormatting(id)
  }
  // The Table menu/toolbar entry opens the table builder modal instead of the
  // FORMATTING_COMMANDS['table'] template. Defined AFTER the loop so it always
  // wins even if 'table' is ever re-added to FORMATTING_ACTION_IDS.
  actions['table'] = () => {
    void openTableBuilderAndApply()
  }
  document.querySelectorAll<HTMLElement>('[data-action]').forEach((el) => {
    const action = el.dataset.action
    if (action !== undefined && Object.prototype.hasOwnProperty.call(actions, action)) {
      el.addEventListener('click', actions[action])
    }
  })
}

// App-level chords handled at the window level (menu/file/mode/settings/toggle).
// Formatting chords (bold, italic, headers, lists, …) live in the editor's CM6
// keymap via extraKeymaps, and undo/redo/copy/cut/paste are CM6 defaults — none
// of those belong in the window set (they would double-fire when the editor is
// focused).
const APP_HOTKEY_IDS = [
  'new',
  'new-window',
  'open',
  'open-recent',
  'close-tab',
  'next-tab',
  'prev-tab',
  'save',
  'save-as',
  'export',
  'settings',
  'toggle-mode',
  'toggle-navigator',
]

function wireHotkeys(): void {
  const handlers: Record<string, () => void> = {
    new: () => {
      newTab()
    },
    'new-window': () => {
      void newWindow()
    },
    open: () => {
      void openDoc()
    },
    'open-recent': () => {
      // The File menu renders first, so it is the FIRST `.dropdown` in the
      // document. Toggle it; when opening, also open the recents submenu so
      // its panel shows without hover. (CSS: `.dropdown.open > .dropdown-panel`
      // and `.submenu-toggle.open > .dropdown-panel`.)
      const fileDropdown = document.querySelector<HTMLElement>('.dropdown')
      if (fileDropdown === null) return
      const trigger = fileDropdown.querySelector<HTMLElement>('.dropdown-trigger')
      if (fileDropdown.classList.contains('open')) {
        fileDropdown.classList.remove('open')
        trigger?.setAttribute('aria-expanded', 'false')
        return
      }
      fileDropdown.classList.add('open')
      trigger?.setAttribute('aria-expanded', 'true')
      const submenu = document.querySelector<HTMLElement>('.submenu-toggle[data-action="open-recent"]')
      if (submenu !== null) {
        submenu.classList.add('open')
        submenu.setAttribute('aria-expanded', 'true')
      }
    },
    'close-tab': () => {
      const id = workspace?.getState().activeId ?? ''
      if (id !== '') void closeTab(id)
    },
    'next-tab': () => cycleTab(1),
    'prev-tab': () => cycleTab(-1),
    save: () => {
      void saveDoc()
    },
    'save-as': () => {
      void saveAsDoc()
    },
    'export': () => {
      void exportDoc()
    },
    settings: () => openModalWithCaretRestore((opts) => openSettingsModal(opts)),
    'toggle-mode': () => setMode(appState.get().mode === 'live' ? 'source' : 'live'),
    'toggle-navigator': () => {
      navigator?.toggle()
    },
  }

  window.addEventListener('keydown', (e) => {
    if (e.repeat) return
    // Bail only on real form inputs (input/textarea). CM6's `.cm-content` is
    // contenteditable=true and must NOT bail — while the editor is focused is
    // exactly when Mod-S / Mod-N / Mod-O / Mod-, are most likely to be pressed.
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
      return
    }
    const platform = getPlatform()
    for (const id of APP_HOTKEY_IDS) {
      if (matches(id, e, platform)) {
        e.preventDefault()
        handlers[id]()
        return
      }
    }
  })
}

function wireCloseGuard(): void {
  // Use isTauri() at call-time — the cached `runtime` const in detect.ts may be
  // stale ("browser") if evaluated before Tauri internals were injected, which
  // caused this guard to never register (C8) and window-title updates to be
  // skipped (A3). Call-time check is safe because wireCloseGuard runs from
  // initApp() after Tauri is ready.
  if (isTauri()) {
    // Tauri v2: onCloseRequested receives a CloseRequestedEvent with
    // preventDefault() to veto the close. The event's async nature means
    // we must call preventDefault() synchronously before awaiting the
    // confirm dialog, then explicitly destroy() if the user confirms.
    // destroy() bypasses close-requested so there is no re-entrancy.
    // Every dirty document in the workspace is confirmed in turn; cancelling
    // any one aborts the whole window close.
    //
    // C8 NOTE: root cause was likely twofold: (1) `runtime` const cached at
    // module load before Tauri ready → `runtime === 'tauri'` was false so this
    // handler never registered; fixed by switching to isTauri() at call-time.
    // (2) missing window capabilities (setTitle/close/destroy/onCloseRequested)
    // in desktop.json caused invoke rejections that were swallowed. Capability
    // fix in desktop.json should allow this to work. However full close-guard
    // behavior (X/Alt+F4, preventDefault+async confirm+destroy vs close,
    // re-entrancy, race with Rust auto-prevent) is subtle and needs manual QA
    // on Windows/macOS. If QA still fails (e.g. destroy silently blocked or
    // event never fires), defer to a Tauri window-lifecycle specialist — do not
    // claim C8 fully fixed without QA. See A3/C8 investigation notes.
    getCurrentWindow()
      .onCloseRequested(async (event) => {
        event.preventDefault()
        if (windowDestroying) return
        if (closeGuardBusy) return
        closeGuardBusy = true
        try {
          const ok = await confirmDiscardAllDocs()
          if (!ok) return
          await prepareForWindowClose()
          await destroyCurrentWindow('close-guard')
        } finally {
          closeGuardBusy = false
        }
      })
      .catch((err) => console.warn('[close-guard] onCloseRequested registration failed — check desktop.json window permissions', err))
  }
  // Browser dev mode: beforeunload keeps the tab from closing silently.
  window.addEventListener('beforeunload', (e) => {
    if (hasDirtyDocs()) {
      e.preventDefault()
      e.returnValue = ''
    }
  })
}

function wireStatusMode(): void {
  const modeEl = document.getElementById('status-mode')
  modeEl?.addEventListener('click', () => setMode(appState.get().mode === 'live' ? 'source' : 'live'))
}

/**
 * Reflect a finished update check in the status-bar pill: visible only when a
 * newer release is available, clicking it opens the Check for updates dialog
 * with the cached result (no forced network request). Guard a missing element
 * so the module works before/stale of the host HTML.
 */
function syncUpdateBadge(state: UpdateState): void {
  const badge = document.getElementById('status-update')
  if (badge === null) return
  if (state.phase === 'done' && state.result !== null && state.result.status === 'available') {
    badge.textContent = `Update ${state.result.latestVersion} available`
    badge.title = `Notedown ${state.result.latestVersion} is available — click for details`
    badge.hidden = false
  } else {
    badge.hidden = true
  }
}

let updateChecksWired = false

/**
 * Update-check wiring: the status-bar pill opens the Check for updates dialog
 * with the cached result, successful checks persist lastUpdateCheckAt (the 24h
 * auto-check throttle), and an opted-in startup check runs non-forced/silently
 * at the end. Called from initApp() after the editor/menubar are up.
 */
function wireUpdateChecks(): void {
  if (updateChecksWired) return
  updateChecksWired = true
  document.getElementById('status-update')?.addEventListener('click', () => {
    openModalWithCaretRestore((opts) => openUpdatesModal(opts))
  })
  subscribeUpdateState((state) => {
    if (
      state.phase === 'done' &&
      state.lastCheckedAt !== null &&
      state.result !== null &&
      state.result.status !== 'error'
    ) {
      // Persist the throttle timestamp only when it actually changed — this
      // write also flows through updateSettings, so it must never trigger a check.
      if (state.lastCheckedAt !== appState.get().settings.lastUpdateCheckAt) {
        updateSettings({ lastUpdateCheckAt: state.lastCheckedAt })
      }
    }
    syncUpdateBadge(state)
  })
  const settings = appState.get().settings
  if (settings.autoCheckForUpdates === true && shouldAutoCheck(settings.lastUpdateCheckAt)) {
    void checkForUpdates()
  }
}

/**
 * Refocus the editor when the window regains focus — but never while the
 * settings modal is open (settingsUI toggles the hidden attribute on
 * #settings-modal-root) and only once the editor exists.
 */
function wireWindowFocus(): void {
  window.addEventListener('focus', () => {
    if (editor === null) return
    // Never steal focus while any modal dialog is open (settings/help/about/check-for-updates/import/export/graph/table builder).
    if (isSettingsOpen() || isHelpOpen() || isAboutOpen() || isUpdatesOpen() || isImportDialogOpen() || isExportDialogOpen() || isGraphBuilderOpen() || isTableBuilderOpen()) return
    const modalRoot = document.getElementById('settings-modal-root')
    if (modalRoot !== null && !modalRoot.hidden) return
    editor.focus()
  })
}

/**
 * Emoji-picker hotkey layer (user-results E21): a single CM6 keybinding built
 * from the 'emoji' shortcut's chord looked up at RUNTIME from the shortcuts
 * map (never hardcoded), so a future chord change needs no code change here.
 * Opens the picker anchored to the editor and inserts the picked emoji into
 * the document.
 */
function emojiHotkeyMap(): KeyBinding[] {
  const chord = SHORTCUTS.find((s) => s.id === 'emoji')?.keys[0]
  if (chord === undefined) return []
  return [
    {
      key: chord,
      run: (view) => {
        openEmojiPicker(view.dom, (emoji) => {
          view.dispatch(view.state.replaceSelection(emoji))
          view.focus()
        })
        return true
      },
    },
  ]
}

/**
 * Graph-builder hotkey layer: mirrors emojiHotkeyMap — a single CM6 keybinding
 * built from the 'graph' shortcut's chord looked up at RUNTIME from the
 * shortcuts map (never hardcoded). Opens the graph builder modal instead of
 * dispatching text; the picked chart tag is inserted at the caret.
 */
function graphHotkeyMap(): KeyBinding[] {
  const chord = SHORTCUTS.find((s) => s.id === 'graph')?.keys[0]
  if (chord === undefined) return []
  return [
    {
      key: chord,
      run: () => {
        void (async () => {
          const tag = await openGraphBuilder()
          if (tag !== null) {
            const ed = getEditor()
            if (ed !== null) {
              ed.replaceSelection(tag)
              ed.focus()
            }
          }
        })()
        return true
      },
    },
  ]
}

/**
 * Table-builder hotkey layer: mirrors graphHotkeyMap — a single CM6 keybinding
 * built from the 'table' shortcut's chord looked up at RUNTIME from the
 * shortcuts map (never hardcoded). Opens the table builder modal with the
 * current doc + caret line; applies the result via openTableBuilderAndApply
 * (line-range replace when the builder detected a table, caret insert
 * otherwise).
 */
function tableHotkeyMap(): KeyBinding[] {
  const chord = SHORTCUTS.find((s) => s.id === 'table')?.keys[0]
  if (chord === undefined) return []
  return [
    {
      key: chord,
      run: () => {
        void openTableBuilderAndApply()
        return true
      },
    },
  ]
}

// ---------------------------------------------------------------------------
// Tab transfers between windows / incoming offers
// ---------------------------------------------------------------------------

async function removeTabAfterTransfer(id: string): Promise<void> {
  const ws = workspace
  if (ws === null) return
  const doc = ws.getDoc(id)
  if (doc === undefined) return
  const wasActive = ws.getState().activeId === id
  const pathToRelease = doc.path
  editorSnapshots.delete(id)
  cancelDraftTimer(id)
  // Leave a dirty document's draft in place for the target window (the shared
  // id/draft namespace is now owned by the target; clearing here could race the
  // target's own draft write). Clean documents have no draft to preserve.
  if (doc.dirty) dirtyDraftIds.delete(id)
  else clearDraftNow(id)
  // Releasing is safe because Rust only drops the claim when this window still
  // owns it (after a move or new-window creation the claim already belongs to
  // the target window).
  if (pathToRelease !== null && shell !== null) {
    try {
      void Promise.resolve(shell.releaseFile(pathToRelease)).catch((err) => {
        console.warn('releaseFile failed', err)
      })
    } catch (err) {
      console.warn('releaseFile failed', err)
    }
  }
  const result = ws.close(id)
  if (result === null) return
  if (wasActive && result.activeId !== '') editor?.focus()
  if (ws.getState().docs.length === 0) {
    if (isMultiWindow() && isTauri()) {
      await persistLayoutNow()
      await destroyCurrentWindow('last-tab-transferred')
    } else {
      ws.createUntitled(undefined, currentDefaultMode())
      editor?.focus()
    }
  }
}

async function moveTabToWindow(id: string, targetLabel: string): Promise<void> {
  const sh = shell
  if (sh === null || !sh.multiWindow) return
  const ws = workspace
  if (ws === null) return
  const doc = ws.getDoc(id)
  if (doc === undefined || targetLabel === '') return
  tabs?.setBusyTab(id)
  try {
    let accepted = false
    try {
      accepted = await sh.moveToWindow(toWindowDocument(doc), targetLabel)
    } catch (err) {
      await showAlert(`Could not move tab: ${errMessage(err)}`)
      return
    }
    if (accepted) {
      await removeTabAfterTransfer(id)
    } else {
      await showAlert('The other window could not accept this tab.')
    }
  } finally {
    tabs?.setBusyTab(null)
  }
}

async function moveTabToNewWindow(id: string): Promise<void> {
  const sh = shell
  if (sh === null || !sh.multiWindow) {
    await showAlert('Opening documents in new windows is only available in the Notedown desktop app.')
    return
  }
  const ws = workspace
  if (ws === null) return
  const doc = ws.getDoc(id)
  if (doc === undefined) return
  tabs?.setBusyTab(id)
  try {
    try {
      await sh.openInNewWindow(toWindowDocument(doc))
    } catch (err) {
      await showAlert(`Could not move tab to a new window: ${errMessage(err)}`)
      return
    }
    await removeTabAfterTransfer(id)
  } finally {
    tabs?.setBusyTab(null)
  }
}

async function detachTab(id: string, release: TabDragRelease): Promise<void> {
  const sh = shell
  if (sh === null || !sh.multiWindow) return
  const ws = workspace
  if (ws === null) return
  const doc = ws.getDoc(id)
  if (doc === undefined) return
  tabs?.setBusyTab(id)
  try {
    let result: TabDropResult = { kind: 'none' }
    try {
      result = await sh.dropTab(toWindowDocument(doc), {
        screenX: release.screenX,
        screenY: release.screenY,
        windowX: window.screenX,
        windowY: window.screenY,
        windowWidth: window.outerWidth,
        windowHeight: window.outerHeight,
      })
    } catch (err) {
      await showAlert(`Could not move tab: ${errMessage(err)}`)
      return
    }
    if (result.kind === 'none') return
    if (result.kind === 'new-window') {
      // The shell already created a new window for the dropped tab.
      await removeTabAfterTransfer(id)
      return
    }
    if (result.kind === 'moved') {
      if (result.accepted) {
        await removeTabAfterTransfer(id)
      } else {
        await showAlert('The other window could not accept this tab.')
      }
    }
  } finally {
    tabs?.setBusyTab(null)
  }
}

async function wireDocumentOffers(): Promise<void> {
  const sh = shell
  if (sh === null) return
  try {
    await sh.onDocumentOffered(async (doc) => {
      const ws = workspace
      if (ws === null) return false
      if (ws.getDoc(doc.id) !== undefined) return false
      if (doc.path !== null && ws.findByPath(doc.path) !== undefined) return false
      let added: { doc: WorkspaceDoc; existing: boolean }
      try {
        added = ws.addDocument(documentSeedFromWindowDocument(doc))
      } catch (err) {
        console.warn('Incoming document add failed', err)
        return false
      }
      if (added.existing) return false
      if (added.doc.dirty) {
        dirtyDraftIds.add(added.doc.id)
        void writeWorkspaceDocDraft(io, added.doc).catch((err) => {
          console.warn('Draft save failed', err)
        })
      }
      editor?.focus()
      return true
    })
  } catch (err) {
    console.warn('Document offer listener failed', err)
  }
}

async function wireShellSync(): Promise<void> {
  const sh = shell
  if (sh === null) return
  try {
    await sh.onSettingsChanged((json) => {
      let parsed: unknown = null
      try {
        parsed = JSON.parse(json)
      } catch {
        return
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
      const merged = mergeSettings(parsed as Partial<Settings>)
      const previous = appState.get().settings
      if (JSON.stringify(merged) === JSON.stringify(previous)) return
      appState.set({ settings: merged })
      syncTabBarVisibility()
      applyTheme(merged.theme)
      // Remote settings apply live without writing them back (no event loop).
      applyEditorSettings(merged)
      if (!merged.autosaveDrafts) {
        for (const id of Array.from(draftTimers.keys())) cancelDraftTimer(id)
      } else {
        syncDraftSchedulingForActive(workspace?.active() ?? null)
      }
    })
  } catch (err) {
    console.warn('Settings sync listener failed', err)
  }
  try {
    await sh.onRecentsChanged((json) => {
      const recents = parseRecents(json)
      if (JSON.stringify(recents) === JSON.stringify(appState.get().recents)) return
      appState.set({ recents })
    })
  } catch (err) {
    console.warn('Recents sync listener failed', err)
  }
}

function syncTabBarVisibility(): void {
  const tabBar = document.getElementById('tab-bar')
  if (tabBar === null) return
  const docs = workspace?.getState().docs ?? []
  const show = appState.get().settings.showTabBarOnSingleTab !== false || docs.length > 1
  tabBar.hidden = !show
}

function initTabs(): void {
  const ws = workspace
  if (ws === null) return
  const tabBar = document.getElementById('tab-bar')
  if (tabBar === null) {
    console.warn('Missing #tab-bar; tab strip disabled')
    return
  }
  tabs = createTabs({
    mount: tabBar,
    getState: () => workspace?.getState() ?? { docs: [], activeId: '' },
    subscribe: (fn) => workspace?.subscribe(fn) ?? (() => {}),
    onActivate: (id) => {
      activateWorkspaceDoc(id)
      editor?.focus()
    },
    onClose: (id) => {
      void closeTab(id)
    },
    onNew: () => {
      newTab()
    },
    onReorder: (id, toIndex) => {
      workspace?.move(id, toIndex)
    },
    onDetach: (id, release) => {
      void detachTab(id, release)
    },
    onMoveToNewWindow: (id) => {
      void moveTabToNewWindow(id)
    },
    onMoveToWindow: (id, label) => {
      void moveTabToWindow(id, label)
    },
    listWindows: async () => {
      const sh = shell
      if (sh === null) return []
      try {
        const wins = await sh.listWindows()
        const label = currentWindowLabel()
        return label === null ? wins : wins.filter((win) => win.label !== label)
      } catch (err) {
        console.warn('listWindows failed', err)
        return []
      }
    },
    canMoveBetweenWindows: () => isMultiWindow(),
  })
  syncTabBarVisibility()
}

export async function initApp(): Promise<void> {
  // The editor module pulls in the ~518 KB cm-editor chunk (CM6 +
  // codemirror-live-markdown + its inlined hljs languages); kicking off the
  // import immediately lets the chunk fetch in parallel with settings/workspace
  // bootstrap, while the app shell (menubar/status bar) stays independent.
  const editorModule = import('../editor/editor')
  io = getFileIO()
  const platformShell = getPlatformShell()
  shell = platformShell

  const settings = await loadSettings(io)
  let loadedRecentsJson: string | null = null
  try {
    loadedRecentsJson = await io.readRecents()
  } catch (err) {
    console.warn('Recents load failed', err)
  }
  const initialRecents = parseRecents(loadedRecentsJson)
  // Defensive mode normalization: settings.defaultMode is 'live' | 'source'
  // (a possibly-stored 'preview' from an older build is coerced by
  // settings.mergeSettings), but treat anything else as 'live' regardless.
  const initialDefaultMode: DocMode = settings.defaultMode === 'source' ? 'source' : 'live'
  lastKnownMode = initialDefaultMode
  appState.set({ settings, mode: initialDefaultMode, recents: initialRecents })
  applyTheme(settings.theme)

  const windowLabel = currentWindowLabel()
  const isMainWindow = !isTauri() || windowLabel === null || windowLabel === 'main'
  // Main/web persist to the base layout key; secondary desktop windows use a
  // per-window key so they can never clobber the main window's restored layout.
  layoutStorageKey = isMainWindow ? WORKSPACE_LAYOUT_KEY : `${WORKSPACE_LAYOUT_KEY}:${windowLabel}`

  let bootstrap: WindowDocument | null = null
  try {
    bootstrap = await platformShell.takeBootstrap()
  } catch (err) {
    console.warn('Window bootstrap read failed', err)
    bootstrap = null
  }

  const initialWorkspace = await initializeWorkspace(bootstrap, isMainWindow)
  workspace = initialWorkspace
  const initialActive = initialWorkspace.active()
  if (initialActive !== null) lastKnownMode = initialActive.mode
  publishActiveMirror(initialActive)

  const { createEditor } = await editorModule
  const editorInitialContent = initialActive?.content ?? ''
  const editorInitialMode: DocMode = initialActive?.mode ?? initialDefaultMode
  const createdEditor = createEditor(byId('editor'), {
    content: editorInitialContent,
    mode: editorInitialMode,
    wrap: settings.lineWrapping,
    fontSize: settings.fontSize,
    lineHeight: settings.lineHeight,
    extraKeymaps: [formattingHotkeyMap(), markdownListKeymap(), emojiHotkeyMap(), graphHotkeyMap(), tableHotkeyMap()],
    onPasteImage: (event) => {
      const ed = editor
      const doc = appState.get().doc
      if (ed !== null) void pasteImage(ed, io, { name: doc.name, path: doc.path }, event)
    },
    onLinkClick: (url) => io.openExternal(url),
    // Live-preview images: remote/data/blob srcs are already renderable, so
    // return them directly (also works for unsaved docs and the web target).
    // Relative local srcs are resolved against the doc's directory into a URL
    // the webview can render (data: URL via exposeImage); unsaved docs and
    // absolute/asset/fragment srcs stay unresolved. Results are cached per
    // doc-path + absolute path.
    imageResolver: async (src: string) => {
      if (/^(https?:|data:image\/|blob:)/i.test(src)) return src
      const doc = appState.get().doc
      if (doc.path === null) return null
      if (/^(asset:|\/|#)/i.test(src)) return null
      const abs = resolveAgainstDocDir(doc.path, src)
      const key = `${doc.path}::${abs}`
      const hit = imageCache.get(key)
      if (hit !== undefined) return hit
      try {
        const url = await io.exposeImage(abs)
        imageCache.set(key, url)
        return url
      } catch {
        return null
      }
    },
  })
  editor = createdEditor
  activeEditorDocId = initialActive !== null ? initialActive.id : null
  createdEditor.onChange((content) => {
    if (suppressEditorContentSync || switchingEditor) return
    const ws = workspace
    if (ws === null) return
    const id = activeEditorDocId
    if (id === null) return
    if (ws.getDoc(id) === undefined) return
    ws.updateContent(id, content)
  })
  createdEditor.onCursorChange((cursor) => {
    if (switchingEditor || suppressEditorContentSync) return
    const ws = workspace
    if (ws === null || activeEditorDocId === null) return
    ws.setCursor(activeEditorDocId, { line: cursor.line, col: cursor.col })
  })
  if (initialActive !== null) {
    if (createdEditor.getContent() !== initialActive.content) {
      suppressEditorContentSync = true
      try {
        if (createdEditor.setContent(initialActive.content)) createdEditor.resetHistory()
      } finally {
        suppressEditorContentSync = false
      }
    }
    createdEditor.setCursor(initialActive.cursor.line, initialActive.cursor.col)
  }
  applyEditorSettings(settings)
  const createdNavigator = createNavigator({
    mount: byId('navigator-panel'),
    getEditor: () => editor,
    onPreferenceChange: (enabled) => updateSettings({ navigatorVisible: enabled }),
  })
  navigator = createdNavigator
  wireSettingsModal({
    getSettings: () => appState.get().settings,
    onApply: (patch) => updateSettings(patch),
    supportsWindows: () => shell?.multiWindow === true,
  })
  wireImportDialog()
  wireExportDialog()
  wireHelpModal()
  wireAboutModal()
  wireUpdatesModal({ getSettings: () => appState.get().settings, onApply: (patch) => updateSettings(patch) })

  // Render the menubar once before wiring; recents + data-action clicks live inside it.
  const menubarRoot = byId('menubar-root')
  renderMenubar(menubarRoot, { extraPinned: settings.extraMenuAlwaysVisible })
  lastExtraPinned = settings.extraMenuAlwaysVisible
  createdNavigator.setEnabled(settings.navigatorVisible)
  createdNavigator.update(appState.get().doc.content, currentMirrorDocId ?? 'untitled')

  // Subscribe early so doc mirror changes (tab switches/edits/opens) flow into
  // the navigator/recents/menubar and, only for non-switch document replacement,
  // into the editor. Tab switching drives the editor directly via snapshots and
  // suppresses this content sync so snapshot restores are never clobbered.
  appState.subscribe((s) => {
    navigator?.update(s.doc.content, currentMirrorDocId ?? 'untitled')
    if (s.settings.extraMenuAlwaysVisible !== lastExtraPinned) {
      lastExtraPinned = s.settings.extraMenuAlwaysVisible
      renderMenubar(byId('menubar-root'), { extraPinned: s.settings.extraMenuAlwaysVisible })
      // Rebuilding the menubar replaces its data-action buttons and the
      // #recent-list placeholder, so re-attach listeners and repopulate recents.
      wireMenu()
      renderRecents()
      lastRecentsJson = JSON.stringify(s.recents)
    }
    // Run after any menubar rebuild so a freshly rendered toolbar button gets
    // its aria-pressed/active state back.
    navigator?.setEnabled(s.settings.navigatorVisible)
    const recentsJson = JSON.stringify(s.recents)
    if (recentsJson !== lastRecentsJson) {
      lastRecentsJson = recentsJson
      renderRecents()
    }
    // C1 fallback: full-document replacement not going through tab switching
    // (e.g. external setContent) resets undo history; suppressed during switch
    // so each tab keeps its own snapshot/undo stack.
    const ed = editor
    if (
      ed !== null &&
      !suppressEditorContentSync &&
      !switchingEditor &&
      ed.getContent() !== s.doc.content
    ) {
      suppressEditorContentSync = true
      try {
        if (ed.setContent(s.doc.content)) {
          ed.resetHistory()
        }
      } finally {
        suppressEditorContentSync = false
      }
    }
  })

  initialWorkspace.subscribe(onWorkspaceState)

  initTabs()
  wireStatusMode()
  wireMenu()
  wireHotkeys()
  wireWindowFocus()
  wireCloseGuard()
  renderRecents()
  lastRecentsJson = JSON.stringify(appState.get().recents)
  scheduleLayoutPersist()
  await wireDocumentOffers()
  await wireShellSync()
  wireSystemOpenFiles()
  wireUpdateChecks()
}
