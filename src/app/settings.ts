import type { FileIO } from '../platform/types'

export type ThemeSetting = 'dark' | 'light' | 'system'

export interface Settings {
  theme: ThemeSetting
  fontSize: number
  lineHeight: number
  lineWrapping: boolean
  autosaveDrafts: boolean
  extraMenuAlwaysVisible: boolean
  spellCheck: boolean
  defaultMode: 'live' | 'source'
  navigatorVisible: boolean
  /** Keep the tab strip visible even when only one tab is open (default true). */
  showTabBarOnSingleTab: boolean
  /** Where ordinary file opens go: a new tab (default) or a new window (desktop only). */
  openDestination: 'tab' | 'window'
  autoCheckForUpdates: boolean
  lastUpdateCheckAt: number | null
}

export const DEFAULT_SETTINGS: Settings = {
  theme: 'system',
  fontSize: 15,
  lineHeight: 1.6,
  lineWrapping: true,
  autosaveDrafts: true,
  extraMenuAlwaysVisible: false,
  spellCheck: true,
  defaultMode: 'live',
  navigatorVisible: true,
  showTabBarOnSingleTab: true,
  openDestination: 'tab',
  // Opt-in: no network call happens unless the user turns this on (or asks for
  // an update check manually).
  autoCheckForUpdates: false,
  // Epoch millis of the last successful check; drives the 24h auto-check throttle.
  lastUpdateCheckAt: null,
}

// Merge persisted settings onto defaults, keeping only known settings keys.
export function mergeSettings(stored: Partial<Settings> | null | undefined): Settings {
  const merged: Settings = { ...DEFAULT_SETTINGS }
  if (stored === null || stored === undefined) return merged
  for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[]) {
    const value = stored[key]
    if (value !== undefined) {
      const target = merged as unknown as Record<string, unknown>
      if (key === 'autoCheckForUpdates') {
        // Strict boolean opt-in: anything but true (missing/corrupt JSON) stays off.
        target[key] = value === true
      } else if (key === 'showTabBarOnSingleTab') {
        // Only a strict stored false hides the single-tab tab strip; anything
        // missing/corrupt stays on the default true.
        target[key] = value === false ? false : true
      } else if (key === 'lastUpdateCheckAt') {
        target[key] = typeof value === 'number' && Number.isFinite(value) ? value : null
      } else if (key === 'openDestination') {
        // Only 'window' opts into separate windows; anything invalid falls back
        // to the default 'tab' (including legacy/corrupt stored values).
        target[key] = value === 'window' ? 'window' : 'tab'
      } else {
        // 'preview' mode was removed — a stored value from an older build must not
        // resurrect it, so coerce anything outside the narrowed union to 'live'.
        target[key] = key === 'defaultMode' && value !== 'live' && value !== 'source' ? 'live' : value
      }
    }
  }
  return merged
}

// Load persisted settings through FileIO, falling back to defaults for missing or corrupt data.
export async function loadSettings(io: FileIO): Promise<Settings> {
  let raw: string | null = null
  try {
    raw = await io.readSettings()
  } catch {
    return mergeSettings(null)
  }
  if (raw === null) return mergeSettings(null)
  try {
    return mergeSettings(JSON.parse(raw) as Partial<Settings>)
  } catch {
    return mergeSettings(null)
  }
}

export async function saveSettings(io: FileIO, s: Settings): Promise<void> {
  await io.writeSettings(JSON.stringify(s))
}

// Resolve the effective theme, mapping 'system' to the OS preference.
export function resolveTheme(theme: ThemeSetting): 'dark' | 'light' {
  if (theme !== 'system') return theme
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

// Single module-level listener so repeated applyTheme calls never stack handlers.
let systemThemeListener: ((event: MediaQueryListEvent) => void) | null = null

export function applyTheme(theme: ThemeSetting): void {
  document.documentElement.dataset.theme = resolveTheme(theme)

  if (systemThemeListener !== null) {
    window.matchMedia('(prefers-color-scheme: dark)').removeEventListener('change', systemThemeListener)
    systemThemeListener = null
  }
  if (theme === 'system') {
    systemThemeListener = () => {
      document.documentElement.dataset.theme = resolveTheme('system')
    }
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', systemThemeListener)
  }
}
