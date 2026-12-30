import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, mergeSettings } from '../src/app/settings'

describe('DEFAULT_SETTINGS', () => {
  it('matches the §12 defaults', () => {
    expect(DEFAULT_SETTINGS).toEqual({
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
      autoCheckForUpdates: false,
      lastUpdateCheckAt: null,
    })
  })
})

describe('mergeSettings', () => {
  it('null → defaults', () => {
    expect(mergeSettings(null)).toEqual(DEFAULT_SETTINGS)
  })

  it('undefined → defaults', () => {
    expect(mergeSettings(undefined)).toEqual(DEFAULT_SETTINGS)
  })

  it('empty object → defaults', () => {
    expect(mergeSettings({})).toEqual(DEFAULT_SETTINGS)
  })

  it('partial merge keeps defaults except the overridden key', () => {
    const merged = mergeSettings({ theme: 'dark' })
    expect(merged.theme).toBe('dark')
    expect(merged.fontSize).toBe(DEFAULT_SETTINGS.fontSize)
    expect(merged.lineHeight).toBe(DEFAULT_SETTINGS.lineHeight)
    expect(merged.lineWrapping).toBe(DEFAULT_SETTINGS.lineWrapping)
    expect(merged.autosaveDrafts).toBe(DEFAULT_SETTINGS.autosaveDrafts)
    expect(merged.extraMenuAlwaysVisible).toBe(DEFAULT_SETTINGS.extraMenuAlwaysVisible)
    expect(merged.spellCheck).toBe(DEFAULT_SETTINGS.spellCheck)
    expect(merged.defaultMode).toBe(DEFAULT_SETTINGS.defaultMode)
    expect(merged.navigatorVisible).toBe(DEFAULT_SETTINGS.navigatorVisible)
    expect(merged.showTabBarOnSingleTab).toBe(DEFAULT_SETTINGS.showTabBarOnSingleTab)
    expect(merged.openDestination).toBe(DEFAULT_SETTINGS.openDestination)
  })

  it('openDestination: accepts only tab/window and coerces everything else to tab', () => {
    expect(mergeSettings({ openDestination: 'tab' }).openDestination).toBe('tab')
    expect(mergeSettings({ openDestination: 'window' }).openDestination).toBe('window')
    expect(mergeSettings({}).openDestination).toBe('tab')
    expect(mergeSettings({ openDestination: 'new-window' as unknown as 'tab' }).openDestination).toBe('tab')
    expect(mergeSettings({ openDestination: '' as unknown as 'tab' }).openDestination).toBe('tab')
    expect(mergeSettings({ openDestination: null as unknown as 'tab' }).openDestination).toBe('tab')
    expect(mergeSettings({ openDestination: 1 as unknown as 'tab' }).openDestination).toBe('tab')
  })

  it('navigatorVisible: passes a stored false through and defaults to true when absent', () => {
    expect(mergeSettings({ navigatorVisible: false }).navigatorVisible).toBe(false)
    expect(mergeSettings({}).navigatorVisible).toBe(true)
  })

  it('spellCheck: passes a stored false through and defaults to true when absent', () => {
    expect(mergeSettings({ spellCheck: false }).spellCheck).toBe(false)
    expect(mergeSettings({}).spellCheck).toBe(true)
  })

  it('showTabBarOnSingleTab: only a strict false disables; defaults to true', () => {
    expect(mergeSettings({ showTabBarOnSingleTab: false }).showTabBarOnSingleTab).toBe(false)
    expect(mergeSettings({ showTabBarOnSingleTab: true }).showTabBarOnSingleTab).toBe(true)
    expect(mergeSettings({}).showTabBarOnSingleTab).toBe(true)
    expect(mergeSettings({ showTabBarOnSingleTab: 'no' as unknown as boolean }).showTabBarOnSingleTab).toBe(true)
    expect(mergeSettings({ showTabBarOnSingleTab: 0 as unknown as boolean }).showTabBarOnSingleTab).toBe(true)
    expect(mergeSettings({ showTabBarOnSingleTab: null as unknown as boolean }).showTabBarOnSingleTab).toBe(true)
  })

  it('autoCheckForUpdates: only a strict true opts in; anything else is false', () => {
    expect(mergeSettings({ autoCheckForUpdates: true }).autoCheckForUpdates).toBe(true)
    expect(mergeSettings({ autoCheckForUpdates: false }).autoCheckForUpdates).toBe(false)
    expect(mergeSettings({}).autoCheckForUpdates).toBe(false)
    expect(mergeSettings({ autoCheckForUpdates: 'yes' as unknown as boolean }).autoCheckForUpdates).toBe(false)
    expect(mergeSettings({ autoCheckForUpdates: 1 as unknown as boolean }).autoCheckForUpdates).toBe(false)
  })

  it('lastUpdateCheckAt: keeps finite numbers and nulls anything else', () => {
    expect(mergeSettings({ lastUpdateCheckAt: 1_700_000_000_000 }).lastUpdateCheckAt).toBe(1_700_000_000_000)
    expect(mergeSettings({ lastUpdateCheckAt: 0 }).lastUpdateCheckAt).toBe(0)
    expect(mergeSettings({ lastUpdateCheckAt: null }).lastUpdateCheckAt).toBeNull()
    expect(mergeSettings({}).lastUpdateCheckAt).toBeNull()
    expect(mergeSettings({ lastUpdateCheckAt: Number.POSITIVE_INFINITY }).lastUpdateCheckAt).toBeNull()
    expect(mergeSettings({ lastUpdateCheckAt: 'yesterday' as unknown as number }).lastUpdateCheckAt).toBeNull()
  })

  it('coerces a stored defaultMode of "preview" (mode removed) back to live', () => {
    const merged = mergeSettings({ defaultMode: 'preview' as unknown as 'live' | 'source' })
    expect(merged.defaultMode).toBe('live')
  })

  it('drops unknown keys and applies known ones', () => {
    const merged = mergeSettings({ bogus: 123, theme: 'light' })
    expect(merged).not.toHaveProperty('bogus')
    expect(merged.theme).toBe('light')
  })
})
