import type { PlatformShell, TabDropResult, WindowDocument, WindowInfo } from './shell'

// Browser storage keys written by browser.ts (not exported there). A storage
// event fires in OTHER open tabs of the same origin, which gives the web app a
// simple cross-window settings/recents broadcast.
const SETTINGS_STORAGE_KEY = 'notedown.settings'
const RECENTS_STORAGE_KEY = 'notedown.recents'

function listenStorageKey(key: string, handler: (json: string) => void): () => void {
  // Never crash in plain browser/jsdom tests where `window` may be partial.
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {}
  }
  const listener = (event: StorageEvent): void => {
    if (event.key !== key) return
    if (typeof event.newValue !== 'string') return
    handler(event.newValue)
  }
  try {
    window.addEventListener('storage', listener)
  } catch {
    return () => {}
  }
  return () => {
    try {
      window.removeEventListener('storage', listener)
    } catch {
      // Ignore teardown failures in restricted environments.
    }
  }
}

/**
 * Browser implementation: multi-window is a desktop-only capability, so every
 * window operation degrades to a clear no-op/unsupported error. Settings and
 * recents broadcasts are wired to cross-tab `storage` events.
 */
export const browserShell: PlatformShell = {
  multiWindow: false,

  async takeBootstrap(): Promise<WindowDocument | null> {
    return null
  },

  async onDocumentOffered(): Promise<() => void> {
    return () => {}
  },

  async openInNewWindow(): Promise<void> {
    throw new Error(
      'Opening documents in a new window is only available in the Notedown desktop app.',
    )
  },

  async createEmptyWindow(): Promise<void> {
    throw new Error('Multiple windows are only available in the Notedown desktop app.')
  },

  async moveToWindow(): Promise<boolean> {
    return false
  },

  async dropTab(): Promise<TabDropResult> {
    return { kind: 'none' }
  },

  async listWindows(): Promise<WindowInfo[]> {
    return []
  },

  async focusWindow(): Promise<void> {
    // Single-window browser mode: nothing to focus.
  },

  async claimFile(): Promise<string | null> {
    return null
  },

  async releaseFile(): Promise<void> {
    // No shared file claims in browser mode.
  },

  async onSettingsChanged(handler: (json: string) => void): Promise<() => void> {
    return listenStorageKey(SETTINGS_STORAGE_KEY, handler)
  },

  async onRecentsChanged(handler: (json: string) => void): Promise<() => void> {
    return listenStorageKey(RECENTS_STORAGE_KEY, handler)
  },
}
