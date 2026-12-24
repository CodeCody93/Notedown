import { invoke } from '@tauri-apps/api/core'
import { getCurrentWindow } from '@tauri-apps/api/window'
import type {
  PlatformShell,
  TabDropPoint,
  TabDropResult,
  WindowDocument,
  WindowInfo,
} from './shell'

// Event names — keep in sync with src-tauri/src/workspace.rs and io.rs.
const DOCUMENT_OFFER_EVENT = 'notedown:document-offer'
const TRANSFER_RESULT_EVENT = 'notedown:transfer-result'
const SETTINGS_CHANGED_EVENT = 'notedown:settings-changed'
const RECENTS_CHANGED_EVENT = 'notedown:recents-changed'

// How long the source window waits for the target to accept/reject a document
// transfer before treating it as rejected (keeps a dropped tab from hanging).
const TRANSFER_RESULT_TIMEOUT_MS = 10_000

interface DocumentOfferPayload {
  id?: unknown
}

interface TransferResultPayload {
  id?: unknown
  accepted?: unknown
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args)
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error))
  }
}

// --- Offered documents (target side) ---------------------------------------

type DocumentOfferHandler = (doc: WindowDocument) => boolean | Promise<boolean>

const offerHandlers = new Set<DocumentOfferHandler>()
let offerListenerPromise: Promise<void> | null = null

async function handleDocumentOffer(id: string): Promise<void> {
  let doc: WindowDocument | null = null
  try {
    doc = await call<WindowDocument>('accept_document_transfer', { id })
  } catch (error) {
    console.warn('[shell] could not accept document transfer', error)
  }

  let accepted = false
  if (doc !== null) {
    for (const handler of Array.from(offerHandlers)) {
      try {
        const result = await handler(doc)
        if (result === true) {
          accepted = true
          break
        }
      } catch (error) {
        console.warn('[shell] document offer handler failed', error)
      }
    }
  }

  try {
    await call<void>('finish_document_transfer', { id, accepted })
  } catch (error) {
    console.warn('[shell] could not finish document transfer', error)
  }
}

function ensureOfferListener(): Promise<void> {
  if (offerListenerPromise === null) {
    offerListenerPromise = getCurrentWindow()
      .listen<DocumentOfferPayload>(DOCUMENT_OFFER_EVENT, (event) => {
        const id = event.payload?.id
        if (typeof id !== 'string' || id === '') return
        void handleDocumentOffer(id)
      })
      .then(() => {})
      .catch((error: unknown) => {
        offerListenerPromise = null
        throw error
      })
  }
  return offerListenerPromise
}

// --- Transfer results (source side) ----------------------------------------

const pendingTransferResults = new Map<string, (accepted: boolean) => void>()
const earlyTransferResults = new Map<string, boolean>()
let transferListenerPromise: Promise<void> | null = null

function ensureTransferResultListener(): Promise<void> {
  if (transferListenerPromise === null) {
    transferListenerPromise = getCurrentWindow()
      .listen<TransferResultPayload>(TRANSFER_RESULT_EVENT, (event) => {
        const id = event.payload?.id
        if (typeof id !== 'string') return
        const accepted = event.payload?.accepted === true
        const resolve = pendingTransferResults.get(id)
        if (resolve !== undefined) {
          pendingTransferResults.delete(id)
          resolve(accepted)
          return
        }
        // The offer response may not have reached the source yet; buffer the
        // result briefly so an IPC ordering race cannot lose it.
        earlyTransferResults.set(id, accepted)
        setTimeout(() => {
          earlyTransferResults.delete(id)
        }, TRANSFER_RESULT_TIMEOUT_MS)
      })
      .then(() => {})
      .catch((error: unknown) => {
        transferListenerPromise = null
        throw error
      })
  }
  return transferListenerPromise
}

async function moveToWindow(doc: WindowDocument, targetLabel: string): Promise<boolean> {
  await ensureTransferResultListener()
  const id = await call<string>('offer_document_transfer', { target: targetLabel, doc })
  return new Promise<boolean>((resolve) => {
    const early = earlyTransferResults.get(id)
    if (early !== undefined) {
      earlyTransferResults.delete(id)
      resolve(early)
      return
    }
    const timer = setTimeout(() => {
      if (pendingTransferResults.delete(id)) resolve(false)
    }, TRANSFER_RESULT_TIMEOUT_MS)
    pendingTransferResults.set(id, (accepted) => {
      clearTimeout(timer)
      resolve(accepted)
    })
  })
}

// --- Window operations ------------------------------------------------------

async function takeBootstrap(): Promise<WindowDocument | null> {
  return call<WindowDocument | null>('take_window_bootstrap')
}

async function onDocumentOffered(
  handler: DocumentOfferHandler,
): Promise<() => void> {
  offerHandlers.add(handler)
  try {
    await ensureOfferListener()
  } catch (error) {
    offerHandlers.delete(handler)
    throw error
  }
  return () => {
    offerHandlers.delete(handler)
  }
}

async function openInNewWindow(
  doc: WindowDocument,
  position?: { x: number; y: number },
): Promise<void> {
  const x =
    position !== undefined && Number.isFinite(position.x) ? position.x : null
  const y =
    position !== undefined && Number.isFinite(position.y) ? position.y : null
  await call<string>('create_document_window', { doc, x, y })
}

async function createEmptyWindow(): Promise<void> {
  await call<string>('create_empty_document_window')
}

async function listWindows(): Promise<WindowInfo[]> {
  return call<WindowInfo[]>('list_windows')
}

async function focusWindow(label: string): Promise<void> {
  await call<void>('focus_window', { label })
}

async function claimFile(path: string): Promise<string | null> {
  return call<string | null>('claim_file', { path })
}

async function releaseFile(path: string): Promise<void> {
  await call<void>('release_file', { path })
}

async function dropTab(
  doc: WindowDocument,
  point: TabDropPoint,
): Promise<TabDropResult> {
  const current = getCurrentWindow()
  let scale = 1
  try {
    const value = await current.scaleFactor()
    if (Number.isFinite(value) && value > 0) scale = value
  } catch {
    scale = 1
  }

  // TabDropPoint is in CSS pixels; convert to physical screen pixels for the
  // Rust resolver using this window's device pixel ratio.
  const screenX = point.screenX * scale
  const screenY = point.screenY * scale
  let sourceX: number | null = null
  let sourceY: number | null = null
  let sourceWidth: number | null = null
  let sourceHeight: number | null = null

  // Prefer the OS-provided outer rect (already physical pixels); fall back to
  // the CSS-space source bounds supplied by the caller.
  try {
    const [position, size] = await Promise.all([
      current.outerPosition(),
      current.outerSize(),
    ])
    sourceX = position.x
    sourceY = position.y
    sourceWidth = size.width
    sourceHeight = size.height
  } catch {
    if (
      Number.isFinite(point.windowWidth) &&
      Number.isFinite(point.windowHeight) &&
      point.windowWidth > 0 &&
      point.windowHeight > 0
    ) {
      sourceX = Number.isFinite(point.windowX) ? point.windowX * scale : null
      sourceY = Number.isFinite(point.windowY) ? point.windowY * scale : null
      sourceWidth = point.windowWidth * scale
      sourceHeight = point.windowHeight * scale
    }
  }

  const resolved = await call<TabDropResult>('resolve_tab_drop', {
    screenX,
    screenY,
    sourceX,
    sourceY,
    sourceWidth,
    sourceHeight,
  })

  if (resolved.kind === 'none') return { kind: 'none' }

  if (resolved.kind === 'new-window') {
    const x = Number.isFinite(resolved.x) ? resolved.x : point.screenX
    const y = Number.isFinite(resolved.y) ? resolved.y : point.screenY
    try {
      await openInNewWindow(doc, { x, y })
    } catch (error) {
      console.warn('[shell] could not create a window for the dropped tab', error)
      return { kind: 'none' }
    }
    return { kind: 'new-window', x, y }
  }

  if (resolved.kind === 'moved') {
    const accepted = await moveToWindow(doc, resolved.label).catch((error: unknown) => {
      console.warn('[shell] could not move the tab to another window', error)
      return false
    })
    return { kind: 'moved', label: resolved.label, accepted }
  }

  return { kind: 'none' }
}

async function onSettingsChanged(handler: (json: string) => void): Promise<() => void> {
  return getCurrentWindow().listen<string>(SETTINGS_CHANGED_EVENT, (event) => {
    if (typeof event.payload === 'string') handler(event.payload)
  })
}

async function onRecentsChanged(handler: (json: string) => void): Promise<() => void> {
  return getCurrentWindow().listen<string>(RECENTS_CHANGED_EVENT, (event) => {
    if (typeof event.payload === 'string') handler(event.payload)
  })
}

export const tauriShell: PlatformShell = {
  multiWindow: true,
  takeBootstrap,
  onDocumentOffered,
  openInNewWindow,
  createEmptyWindow,
  moveToWindow,
  dropTab,
  listWindows,
  focusWindow,
  claimFile,
  releaseFile,
  onSettingsChanged,
  onRecentsChanged,
}
