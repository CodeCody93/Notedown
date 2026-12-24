import { describe, expect, it } from 'vitest'
import type { FileIO } from '../src/platform/types'
import type { WorkspaceDoc, WorkspaceState } from '../src/app/workspace'
import { draftKey } from '../src/app/draft'
import {
  WORKSPACE_LAYOUT_KEY,
  clearWorkspaceDocDraft,
  parseWorkspaceLayout,
  readWorkspaceDocDraft,
  readWorkspaceLayout,
  serializeWorkspaceLayout,
  workspaceDraftKey,
  writeWorkspaceDocDraft,
  writeWorkspaceLayout,
} from '../src/app/workspacePersistence'
import type { PersistedTab, PersistedWorkspace } from '../src/app/workspacePersistence'

function doc(overrides: Partial<WorkspaceDoc> & { id: string }): WorkspaceDoc {
  return {
    id: overrides.id,
    path: null,
    name: overrides.id + '.md',
    content: '',
    savedContent: '',
    dirty: false,
    lineEnding: 'LF',
    encoding: 'utf-8',
    mode: 'live',
    cursor: { line: 1, col: 1 },
    ...overrides,
  }
}

function makeIO(initial?: Record<string, string>) {
  const drafts = new Map<string, string>(Object.entries(initial ?? {}))
  const io = {
    async readDraft(key: string): Promise<string | null> {
      return drafts.get(key) ?? null
    },
    async writeDraft(key: string, content: string): Promise<void> {
      drafts.set(key, content)
    },
    async clearDraft(key: string): Promise<void> {
      drafts.delete(key)
    },
  } as unknown as FileIO
  return { io, drafts }
}

function rawTab(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    path: null,
    name: id + '.md',
    dirty: false,
    mode: 'live',
    cursor: { line: 1, col: 1 },
    ...overrides,
  }
}

function rawLayout(tabs: unknown[], activeId?: unknown): string {
  return JSON.stringify({ version: 1, tabs, activeId })
}

describe('WORKSPACE_LAYOUT_KEY', () => {
  it('is the dedicated layout storage key', () => {
    expect(WORKSPACE_LAYOUT_KEY).toBe('__workspace_layout_v1__')
    expect(workspaceDraftKey('doc-1')).not.toBe(WORKSPACE_LAYOUT_KEY)
  })
})

describe('serializeWorkspaceLayout', () => {
  it('stores only tab metadata/order/activeId and never document content', () => {
    const state: WorkspaceState = {
      docs: [
        doc({
          id: 'doc-1',
          path: '/notes/a.md',
          name: 'a.md',
          content: 'TOP SECRET CONTENT',
          savedContent: 'OLD SECRET',
          dirty: true,
          lineEnding: 'CRLF',
          encoding: 'utf-8-bom',
          mode: 'source',
          cursor: { line: 4, col: 9 },
        }),
        doc({ id: 'doc-2', name: 'b.md', content: 'ANOTHER SECRET' }),
      ],
      activeId: 'doc-2',
    }
    const json = serializeWorkspaceLayout(state)
    expect(json).not.toContain('TOP SECRET CONTENT')
    expect(json).not.toContain('OLD SECRET')
    expect(json).not.toContain('ANOTHER SECRET')
    expect(json).not.toContain('content')
    expect(json).not.toContain('savedContent')
    const parsed = JSON.parse(json) as PersistedWorkspace
    expect(parsed).toEqual({
      version: 1,
      tabs: [
        {
          id: 'doc-1',
          path: '/notes/a.md',
          name: 'a.md',
          dirty: true,
          mode: 'source',
          cursor: { line: 4, col: 9 },
        },
        {
          id: 'doc-2',
          path: null,
          name: 'b.md',
          dirty: false,
          mode: 'live',
          cursor: { line: 1, col: 1 },
        },
      ],
      activeId: 'doc-2',
    })
  })

  it('falls back to the first tab when activeId is not present, and handles empty docs', () => {
    const state: WorkspaceState = {
      docs: [doc({ id: 'a' }), doc({ id: 'b' })],
      activeId: 'missing',
    }
    expect(JSON.parse(serializeWorkspaceLayout(state)).activeId).toBe('a')
    expect(JSON.parse(serializeWorkspaceLayout({ docs: [], activeId: 'whatever' }))).toEqual({
      version: 1,
      tabs: [],
      activeId: '',
    })
  })
})

describe('parseWorkspaceLayout', () => {
  it('returns null for null, invalid JSON, non-object roots, bad versions, bad tabs, and empty valid tabs', () => {
    expect(parseWorkspaceLayout(null)).toBeNull()
    expect(parseWorkspaceLayout('')).toBeNull()
    expect(parseWorkspaceLayout('{ not json')).toBeNull()
    expect(parseWorkspaceLayout('null')).toBeNull()
    expect(parseWorkspaceLayout('[]')).toBeNull()
    expect(parseWorkspaceLayout(JSON.stringify({ version: 2, tabs: [rawTab('a')], activeId: 'a' }))).toBeNull()
    expect(parseWorkspaceLayout(JSON.stringify({ version: '1', tabs: [rawTab('a')], activeId: 'a' }))).toBeNull()
    expect(parseWorkspaceLayout(JSON.stringify({ tabs: [rawTab('a')], activeId: 'a' }))).toBeNull()
    expect(parseWorkspaceLayout(JSON.stringify({ version: 1, tabs: {}, activeId: 'a' }))).toBeNull()
    expect(parseWorkspaceLayout(JSON.stringify({ version: 1, tabs: [] }))).toBeNull()
    expect(parseWorkspaceLayout(rawLayout([null, 'nope', 42, []]))).toBeNull()
  })

  it('parses valid tabs, preserving order and fields, and drops unknown fields', () => {
    const parsed = parseWorkspaceLayout(
      rawLayout(
        [
          rawTab('a', {
            path: '/x.md',
            name: 'x.md',
            dirty: true,
            mode: 'source',
            cursor: { line: 3, col: 7 },
            content: 'ignored',
            savedContent: 'ignored',
          }),
          rawTab('b', { path: '/y.md', name: 'y.md' }),
        ],
        'b',
      ),
    )
    expect(parsed).toEqual({
      version: 1,
      tabs: [
        {
          id: 'a',
          path: '/x.md',
          name: 'x.md',
          dirty: true,
          mode: 'source',
          cursor: { line: 3, col: 7 },
        },
        {
          id: 'b',
          path: '/y.md',
          name: 'y.md',
          dirty: false,
          mode: 'live',
          cursor: { line: 1, col: 1 },
        },
      ],
      activeId: 'b',
    })
  })

  it('ignores malformed tab entries while keeping valid ones', () => {
    const parsed = parseWorkspaceLayout(
      rawLayout(
        [
          null,
          rawTab('ok', { dirty: true }),
          'nope',
          rawTab('', {}),
          rawTab('bad-name', { name: 5 }),
          rawTab('empty-name', { name: '' }),
          rawTab('bad-path', { path: 42 }),
          rawTab('missing-path', { path: undefined }),
          rawTab('bad-dirty', { dirty: 'yes' }),
          rawTab('bad-mode', { mode: 'preview' }),
          rawTab('bad-cursor', { cursor: { line: '1', col: 1 } }),
          rawTab('null-cursor', { cursor: null }),
          rawTab('missing-cursor', { cursor: undefined }),
          rawTab('ok2', { name: 'ok2.md', mode: 'source' }),
        ],
        'ok2',
      ),
    )
    expect(parsed?.tabs.map((t) => t.id)).toEqual(['ok', 'ok2'])
    expect(parsed?.tabs[0]).toMatchObject({ id: 'ok', dirty: true, mode: 'live' })
    expect(parsed?.tabs[1]).toMatchObject({ id: 'ok2', name: 'ok2.md', mode: 'source' })
    expect(parsed?.activeId).toBe('ok2')
  })

  it('dedupes tab IDs keeping the first occurrence', () => {
    const parsed = parseWorkspaceLayout(
      rawLayout(
        [
          rawTab('dup', { name: 'first.md', dirty: true }),
          rawTab('other'),
          rawTab('dup', { name: 'second.md', mode: 'source' }),
        ],
        'dup',
      ),
    )
    expect(parsed?.tabs.map((t) => t.id)).toEqual(['dup', 'other'])
    expect(parsed?.tabs[0].name).toBe('first.md')
    expect(parsed?.tabs[0].dirty).toBe(true)
    expect(parsed?.activeId).toBe('dup')
  })

  it('falls back activeId to the first surviving tab when missing or unknown', () => {
    expect(parseWorkspaceLayout(rawLayout([rawTab('a'), rawTab('b')]))?.activeId).toBe('a')
    expect(parseWorkspaceLayout(rawLayout([rawTab('a'), rawTab('b')], 'missing'))?.activeId).toBe('a')
    expect(parseWorkspaceLayout(rawLayout([rawTab('a'), rawTab('b')], 42))?.activeId).toBe('a')
    expect(parseWorkspaceLayout(rawLayout([rawTab('a'), rawTab('b')], null))?.activeId).toBe('a')
    expect(parseWorkspaceLayout(rawLayout([rawTab('a'), rawTab('b')], 'b'))?.activeId).toBe('b')
    // activeId pointing at a dropped/duplicate id resolves to the surviving first tab
    expect(parseWorkspaceLayout(rawLayout([rawTab('a'), rawTab('a')], 'a'))?.tabs).toHaveLength(1)
  })

  it('normalizes structurally valid cursor numbers to at least 1', () => {
    const parsed = parseWorkspaceLayout(rawLayout([rawTab('a', { cursor: { line: 0, col: -3 } })]))
    expect(parsed?.tabs[0].cursor).toEqual({ line: 1, col: 1 })
  })
})

describe('readWorkspaceLayout / writeWorkspaceLayout', () => {
  it('round-trips through the FileIO draft store under the layout key', async () => {
    const { io, drafts } = makeIO()
    const state: WorkspaceState = {
      docs: [doc({ id: 'doc-1', path: '/a.md', name: 'a.md', dirty: true, mode: 'source' })],
      activeId: 'doc-1',
    }
    await writeWorkspaceLayout(io, state)
    expect(drafts.has(WORKSPACE_LAYOUT_KEY)).toBe(true)
    const stored = JSON.parse(drafts.get(WORKSPACE_LAYOUT_KEY) ?? '') as PersistedWorkspace
    expect(stored.version).toBe(1)
    expect(stored.tabs).toHaveLength(1)

    const read = await readWorkspaceLayout(io)
    expect(read).toEqual({
      version: 1,
      tabs: [
        {
          id: 'doc-1',
          path: '/a.md',
          name: 'a.md',
          dirty: true,
          mode: 'source',
          cursor: { line: 1, col: 1 },
        },
      ],
      activeId: 'doc-1',
    })
  })

  it('returns null when missing, corrupt, or when reading throws', async () => {
    const { io, drafts } = makeIO()
    expect(await readWorkspaceLayout(io)).toBeNull()
    drafts.set(WORKSPACE_LAYOUT_KEY, '{ corrupt')
    expect(await readWorkspaceLayout(io)).toBeNull()
    drafts.set(WORKSPACE_LAYOUT_KEY, JSON.stringify({ version: 2, tabs: [rawTab('a')] }))
    expect(await readWorkspaceLayout(io)).toBeNull()

    const failing = {
      async readDraft(): Promise<string | null> {
        throw new Error('storage unavailable')
      },
    } as unknown as FileIO
    expect(await readWorkspaceLayout(failing)).toBeNull()
  })
})

describe('workspaceDraftKey', () => {
  it('keeps simple ids readable and avoids path-draft collisions', () => {
    expect(workspaceDraftKey('doc-123')).toBe('d:doc:doc-123')
    expect(workspaceDraftKey('doc-123')).not.toBe(draftKey('/dir/doc-123.md'))
    expect(workspaceDraftKey('foo')).not.toBe(draftKey('doc:foo'))
    expect(workspaceDraftKey('doc-1')).not.toBe(workspaceDraftKey('doc-2'))
  })

  it('emits filename-safe keys and stays unique across ids with special characters', () => {
    const ids = ['doc-1', 'doc-2', 'a/b', 'a\\b', 'a:b', 'a b', 'a_b', 'a_2fb', '../escape', '中文', 'doc\t1']
    const keys = ids.map(workspaceDraftKey)
    for (const key of keys) {
      expect(key).toMatch(/^d:doc:[A-Za-z0-9._-]*$/)
      expect(key).not.toContain('/')
      expect(key).not.toContain('\\')
      expect(key).not.toContain(' ')
    }
    expect(new Set(keys).size).toBe(ids.length)
    // unsafe ids must not collide with path-style draft keys
    for (const key of keys) expect(key.startsWith('d:doc:')).toBe(true)
  })
})

describe('workspace doc drafts', () => {
  it('writes raw content keyed per doc id, reads it back, and does not auto-clear', async () => {
    const { io, drafts } = makeIO()
    const a = doc({ id: 'doc-1', content: '\uFEFFraw\ncontent\r\n' })
    const b = doc({ id: 'doc-2', content: 'second' })

    await writeWorkspaceDocDraft(io, a)
    await writeWorkspaceDocDraft(io, b)
    expect(drafts.get(workspaceDraftKey('doc-1'))).toBe(a.content)
    expect(drafts.get(workspaceDraftKey('doc-2'))).toBe(b.content)
    expect(drafts.has(WORKSPACE_LAYOUT_KEY)).toBe(false)

    expect(await readWorkspaceDocDraft(io, 'doc-1')).toBe(a.content)
    expect(await readWorkspaceDocDraft(io, 'doc-2')).toBe('second')
    expect(await readWorkspaceDocDraft(io, 'missing')).toBeNull()

    await writeWorkspaceLayout(
      io,
      { docs: [a], activeId: 'doc-1' },
    )
    expect(await readWorkspaceDocDraft(io, 'doc-1')).toBe(a.content)

    await clearWorkspaceDocDraft(io, 'doc-1')
    expect(await readWorkspaceDocDraft(io, 'doc-1')).toBeNull()
    expect(drafts.has(workspaceDraftKey('doc-1'))).toBe(false)
    // clearing one doc leaves other docs and the layout intact
    expect(await readWorkspaceDocDraft(io, 'doc-2')).toBe('second')
    expect(await readWorkspaceLayout(io)).not.toBeNull()
  })

  it('keeps layout and doc draft namespaces separate for path-like ids', async () => {
    const { io, drafts } = makeIO()
    const key = workspaceDraftKey('notes/a.md')
    expect(drafts.has(key)).toBe(false)
    await writeWorkspaceDocDraft(io, doc({ id: 'notes/a.md', content: 'draft' }))
    await writeWorkspaceLayout(io, { docs: [], activeId: '' })
    expect(await readWorkspaceDocDraft(io, 'notes/a.md')).toBe('draft')
    const layout = await readWorkspaceLayout(io)
    expect(layout).toBeNull() // zero tabs serialize as an empty layout -> null on parse
  })

  it('returns null when reading a draft throws', async () => {
    const failing = {
      async readDraft(): Promise<string | null> {
        throw new Error('boom')
      },
    } as unknown as FileIO
    expect(await readWorkspaceDocDraft(failing, 'doc-1')).toBeNull()
  })
})

// Keep the imported persisted types referenced for TS-aware editors.
export type _PersistedTypes = { tab: PersistedTab; workspace: PersistedWorkspace }
