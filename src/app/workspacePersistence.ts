import type { FileIO } from '../platform/types'
import type { WorkspaceState, WorkspaceDoc, DocMode, CursorPos } from './workspace'

export const WORKSPACE_LAYOUT_KEY = '__workspace_layout_v1__'

export interface PersistedTab {
  id: string
  path: string | null
  name: string
  dirty: boolean
  mode: DocMode
  cursor: CursorPos
}

export interface PersistedWorkspace {
  version: 1
  tabs: PersistedTab[]
  activeId: string
}

/**
 * Serialize only tab metadata, order, and active selection — never document
 * content (drafts are stored separately, keyed by stable document id).
 */
export function serializeWorkspaceLayout(state: WorkspaceState): string {
  const tabs: PersistedTab[] = state.docs.map((doc) => ({
    id: doc.id,
    path: doc.path,
    name: doc.name,
    dirty: doc.dirty,
    mode: doc.mode,
    cursor: { line: doc.cursor.line, col: doc.cursor.col },
  }))
  let activeId = state.activeId
  if (!state.docs.some((doc) => doc.id === activeId)) {
    activeId = state.docs.length > 0 ? state.docs[0].id : ''
  }
  const layout: PersistedWorkspace = { version: 1, tabs, activeId }
  return JSON.stringify(layout)
}

function parseCursor(raw: unknown): CursorPos | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (typeof rec.line !== 'number' || !Number.isFinite(rec.line)) return null
  if (typeof rec.col !== 'number' || !Number.isFinite(rec.col)) return null
  return { line: Math.max(1, Math.floor(rec.line)), col: Math.max(1, Math.floor(rec.col)) }
}

function parseTab(raw: unknown): PersistedTab | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const id = rec.id
  const name = rec.name
  const path = rec.path
  const dirty = rec.dirty
  const mode = rec.mode
  if (typeof id !== 'string' || id.trim() === '') return null
  if (typeof name !== 'string' || name.trim() === '') return null
  if (!(path === null || typeof path === 'string')) return null
  if (typeof dirty !== 'boolean') return null
  if (mode !== 'live' && mode !== 'source') return null
  const cursor = parseCursor(rec.cursor)
  if (cursor === null) return null
  return { id, path, name, dirty, mode, cursor }
}

/**
 * Validate and normalize a persisted layout. Malformed tabs are dropped,
 * duplicate IDs keep their first occurrence, and activeId falls back to the
 * first surviving tab. Returns null for invalid JSON / versions / no valid tabs.
 */
export function parseWorkspaceLayout(json: string | null): PersistedWorkspace | null {
  if (json === null) return null
  let data: unknown
  try {
    data = JSON.parse(json)
  } catch {
    return null
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return null
  const rec = data as Record<string, unknown>
  if (rec.version !== 1) return null
  if (!Array.isArray(rec.tabs)) return null
  const tabs: PersistedTab[] = []
  const seen = new Set<string>()
  for (const rawTab of rec.tabs) {
    const tab = parseTab(rawTab)
    if (tab === null) continue
    if (seen.has(tab.id)) continue
    seen.add(tab.id)
    tabs.push(tab)
  }
  if (tabs.length === 0) return null
  let activeId = typeof rec.activeId === 'string' ? rec.activeId : ''
  if (!seen.has(activeId)) activeId = tabs[0].id
  return { version: 1, tabs, activeId }
}

export async function readWorkspaceLayout(io: FileIO): Promise<PersistedWorkspace | null> {
  try {
    const json = await io.readDraft(WORKSPACE_LAYOUT_KEY)
    return parseWorkspaceLayout(json)
  } catch {
    return null
  }
}

export async function writeWorkspaceLayout(io: FileIO, state: WorkspaceState): Promise<void> {
  await io.writeDraft(WORKSPACE_LAYOUT_KEY, serializeWorkspaceLayout(state))
}

function encodeKeyId(id: string): string {
  let out = ''
  for (let i = 0; i < id.length; i++) {
    const code = id.charCodeAt(i)
    const ch = id.charAt(i)
    const safe =
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      code === 0x2e ||
      code === 0x2d
    if (safe) {
      out += ch
    } else {
      out += '_' + code.toString(16).padStart(4, '0')
    }
  }
  return out
}

/**
 * Draft storage key for a tab's content. Keyed by stable document id (not
 * path) so untitled/renamed/saved tabs keep their draft identity, and only
 * filename-safe characters are emitted (collision-free escaping for unsupported
 * code units). Path drafts use `d:<sanitized path>` and never contain `d:doc:`.
 */
export function workspaceDraftKey(id: string): string {
  return 'd:doc:' + encodeKeyId(id)
}

export async function writeWorkspaceDocDraft(io: FileIO, doc: WorkspaceDoc): Promise<void> {
  await io.writeDraft(workspaceDraftKey(doc.id), doc.content)
}

export async function readWorkspaceDocDraft(io: FileIO, id: string): Promise<string | null> {
  try {
    return await io.readDraft(workspaceDraftKey(id))
  } catch {
    return null
  }
}

export async function clearWorkspaceDocDraft(io: FileIO, id: string): Promise<void> {
  await io.clearDraft(workspaceDraftKey(id))
}
