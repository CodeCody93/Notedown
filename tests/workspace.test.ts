import { describe, expect, it, vi } from 'vitest'
import { createWorkspace, newDocId } from '../src/app/workspace'
import type { DocumentSeed, WorkspaceDoc, WorkspaceState } from '../src/app/workspace'

function seed(overrides: Partial<DocumentSeed> = {}): DocumentSeed {
  return { name: 'a.md', content: 'hello', ...overrides }
}

function fullDoc(overrides: Partial<WorkspaceDoc> & { id: string }): WorkspaceDoc {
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

describe('newDocId', () => {
  it('prefixes doc- and returns unique ids', () => {
    const ids = new Set(Array.from({ length: 200 }, () => newDocId()))
    expect(ids.size).toBe(200)
    for (const id of ids) expect(id.startsWith('doc-')).toBe(true)
  })

  it('falls back to timestamp+counter+random and stays unique within one millisecond', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
    vi.stubGlobal('crypto', {})
    try {
      const ids = new Set(Array.from({ length: 50 }, () => newDocId()))
      expect(ids.size).toBe(50)
      for (const id of ids) expect(id.startsWith('doc-')).toBe(true)
    } finally {
      vi.unstubAllGlobals()
      now.mockRestore()
    }
  })
})

describe('createWorkspace', () => {
  it('starts empty when no initial seeds are given', () => {
    const ws = createWorkspace()
    const state = ws.getState()
    expect(state).toEqual({ docs: [], activeId: '' })
    expect(ws.getState()).toBe(state)
    expect(ws.active()).toBeNull()
    expect(ws.getDoc('missing')).toBeUndefined()
    expect(ws.findByPath('/missing.md')).toBeUndefined()
  })

  it('builds initial docs in order and skips duplicate paths', () => {
    const ws = createWorkspace([
      seed({ id: 'a', path: '/a.md', name: 'a.md', content: 'A', dirty: true }),
      seed({ id: 'b', name: 'b.md', content: 'B' }),
      seed({ id: 'dup', path: '/a.md', name: 'dup.md', content: 'DUP' }),
    ])
    const state = ws.getState()
    expect(state.docs.map((d) => d.id)).toEqual(['a', 'b'])
    expect(state.docs.map((d) => d.content)).toEqual(['A', 'B'])
    expect(state.activeId).toBe('a')
    expect(ws.active()?.id).toBe('a')
    // initial dirty seed keeps its baseline until markSaved
    ws.updateContent('a', 'changed')
    ws.updateContent('a', 'A')
    expect(ws.getDoc('a')?.dirty).toBe(true)
  })

  it('getState snapshots are immutable across updates', () => {
    const ws = createWorkspace()
    const doc = ws.addDocument(seed({ name: 'a.md', content: 'old' })).doc
    const stateBefore = ws.getState()
    const docBefore = stateBefore.docs[0]
    ws.updateContent(doc.id, 'new')
    expect(docBefore.content).toBe('old')
    expect(stateBefore.docs[0].content).toBe('old')
    expect(ws.getState()).not.toBe(stateBefore)
    expect(ws.getDoc(doc.id)).not.toBe(docBefore)
    expect(ws.getDoc(doc.id)?.content).toBe('new')
  })
})

describe('createUntitled', () => {
  it('creates a pristine active untitled doc', () => {
    const ws = createWorkspace()
    const doc = ws.createUntitled()
    expect(doc.id.startsWith('doc-')).toBe(true)
    expect(doc).toMatchObject({
      path: null,
      name: 'untitled.md',
      content: '',
      savedContent: '',
      dirty: false,
      lineEnding: 'LF',
      encoding: 'utf-8',
      mode: 'live',
      cursor: { line: 1, col: 1 },
    })
    expect(ws.getState().activeId).toBe(doc.id)
    expect(ws.active()).toBe(doc)
  })

  it('numbers untitled tabs, skips names already present, and honours explicit name/mode', () => {
    const ws = createWorkspace([
      seed({ name: 'untitled.md', content: 'a' }),
      seed({ name: 'untitled-2.md', content: 'b' }),
      seed({ name: 'untitled-4.md', content: 'c' }),
    ])
    const next = ws.createUntitled()
    expect(next.name).toBe('untitled-3.md')
    const custom = ws.createUntitled('custom.md', 'source')
    expect(custom.name).toBe('custom.md')
    expect(custom.mode).toBe('source')
    expect(ws.getState().activeId).toBe(custom.id)
    const another = ws.createUntitled()
    expect(another.name).toBe('untitled-5.md')
  })

  it('notifies subscribers once per creation and stops after unsubscribe', () => {
    const ws = createWorkspace()
    const seen: WorkspaceState[] = []
    const unsubscribe = ws.subscribe((state) => seen.push(state))
    ws.createUntitled()
    expect(seen).toHaveLength(1)
    expect(seen[0]).toBe(ws.getState())
    unsubscribe()
    ws.createUntitled()
    expect(seen).toHaveLength(1)
  })
})

describe('addDocument', () => {
  it('strips a leading BOM, detects CRLF, and marks BOM encoding', () => {
    const ws = createWorkspace()
    const result = ws.addDocument({ path: '/a.md', name: 'a.md', content: '\uFEFFline1\r\nline2' })
    expect(result.existing).toBe(false)
    const doc = result.doc
    expect(doc.content).toBe('line1\r\nline2')
    expect(doc.savedContent).toBe('line1\r\nline2')
    expect(doc.lineEnding).toBe('CRLF')
    expect(doc.encoding).toBe('utf-8-bom')
    expect(doc.dirty).toBe(false)
    expect(doc.cursor).toEqual({ line: 1, col: 1 })
    expect(ws.active()).toBe(doc)
  })

  it('detects LF/utf-8 and honours explicit lineEnding/encoding/cursor/id', () => {
    const ws = createWorkspace()
    const { doc } = ws.addDocument({
      id: 'seeded',
      path: '/b.md',
      name: 'b.md',
      content: 'one\ntwo',
      lineEnding: 'CRLF',
      encoding: 'latin1',
      cursor: { line: 0, col: -4 },
    })
    expect(doc.id).toBe('seeded')
    expect(doc.lineEnding).toBe('CRLF')
    expect(doc.encoding).toBe('latin1')
    expect(doc.cursor).toEqual({ line: 1, col: 1 })
  })

  it('normalizes cursor positions to at least line/col 1', () => {
    const ws = createWorkspace()
    const { doc } = ws.addDocument(seed({ cursor: { line: 5, col: 7 } }))
    expect(doc.cursor).toEqual({ line: 5, col: 7 })
    const { doc: floored } = ws.addDocument(seed({ name: 'b.md', cursor: { line: 2.9, col: 0 } }))
    expect(floored.cursor).toEqual({ line: 2, col: 1 })
  })

  it('returns and activates an already-open path without replacing its content', () => {
    const ws = createWorkspace()
    const first = ws.addDocument({ path: '/a.md', name: 'a.md', content: 'original' }).doc
    ws.updateContent(first.id, 'edited')
    ws.createUntitled()
    let notifications = 0
    ws.subscribe(() => {
      notifications += 1
    })

    const again = ws.addDocument({ path: '/a.md', name: 'other.md', content: 'replacement', dirty: true })
    expect(again.existing).toBe(true)
    expect(again.doc.id).toBe(first.id)
    expect(again.doc.content).toBe('edited')
    expect(again.doc.name).toBe('a.md')
    expect(ws.active()?.id).toBe(first.id)
    expect(ws.getState().docs).toHaveLength(2)
    expect(notifications).toBe(1)

    // Already active: no further notification.
    ws.addDocument({ path: '/a.md', name: 'other.md', content: 'replacement' })
    expect(notifications).toBe(1)
  })

  it('keeps a dirty seed dirty until markSaved, even if content returns to its saved value', () => {
    const ws = createWorkspace()
    const { doc } = ws.addDocument({ name: 'imported.md', content: 'imported', dirty: true })
    expect(doc.dirty).toBe(true)

    ws.updateContent(doc.id, 'changed')
    expect(ws.getDoc(doc.id)?.dirty).toBe(true)
    ws.updateContent(doc.id, 'imported')
    expect(ws.getDoc(doc.id)?.dirty).toBe(true)

    ws.markSaved(doc.id, { content: 'imported' })
    expect(ws.getDoc(doc.id)?.dirty).toBe(false)

    ws.updateContent(doc.id, 'changed')
    expect(ws.getDoc(doc.id)?.dirty).toBe(true)
    ws.updateContent(doc.id, 'imported')
    expect(ws.getDoc(doc.id)?.dirty).toBe(false)
  })

  it('derives dirty from savedContent when seed.dirty is omitted', () => {
    const ws = createWorkspace()
    const { doc } = ws.addDocument({ name: 'recovered.md', content: 'draft', savedContent: 'disk' })
    expect(doc.savedContent).toBe('disk')
    expect(doc.dirty).toBe(true)
  })
})

describe('updateContent', () => {
  it('recomputes dirty from savedContent and notifies only on content changes', () => {
    const ws = createWorkspace()
    const { doc } = ws.addDocument({ name: 'a.md', content: 'initial' })
    let notifications = 0
    ws.subscribe(() => {
      notifications += 1
    })

    ws.updateContent(doc.id, 'initial')
    expect(notifications).toBe(0)

    ws.updateContent(doc.id, 'changed')
    expect(notifications).toBe(1)
    expect(ws.getDoc(doc.id)?.content).toBe('changed')
    expect(ws.getDoc(doc.id)?.dirty).toBe(true)

    ws.updateContent(doc.id, 'initial')
    expect(notifications).toBe(2)
    expect(ws.getDoc(doc.id)?.dirty).toBe(false)

    ws.updateContent('unknown', 'x')
    expect(notifications).toBe(2)
  })
})

describe('setMode / setCursor', () => {
  it('sets mode, normalizes cursor, and notifies only on real changes', () => {
    const ws = createWorkspace()
    const { doc } = ws.addDocument(seed())
    let notifications = 0
    ws.subscribe(() => {
      notifications += 1
    })

    ws.setMode(doc.id, 'source')
    expect(ws.getDoc(doc.id)?.mode).toBe('source')
    expect(notifications).toBe(1)
    ws.setMode(doc.id, 'source')
    expect(notifications).toBe(1)
    ws.setMode('missing', 'live')
    expect(notifications).toBe(1)

    ws.setCursor(doc.id, { line: 3, col: 0 })
    expect(ws.getDoc(doc.id)?.cursor).toEqual({ line: 3, col: 1 })
    expect(notifications).toBe(2)
    ws.setCursor(doc.id, { line: -2, col: -5 })
    expect(ws.getDoc(doc.id)?.cursor).toEqual({ line: 1, col: 1 })
    expect(notifications).toBe(3)
    ws.setCursor(doc.id, { line: 1, col: 0 })
    expect(notifications).toBe(3)
    ws.setCursor('missing', { line: 2, col: 2 })
    expect(notifications).toBe(3)
  })
})

describe('markSaved', () => {
  it('saves content, clears dirty/baseline, optionally changes path/name, and keeps formatting metadata', () => {
    const ws = createWorkspace()
    const { doc } = ws.addDocument({
      path: '/a.md',
      name: 'a.md',
      content: 'saved',
      lineEnding: 'CRLF',
      encoding: 'utf-8-bom',
      mode: 'source',
    })
    ws.updateContent(doc.id, 'edited')
    let notifications = 0
    ws.subscribe(() => {
      notifications += 1
    })

    ws.markSaved(doc.id, { content: 'edited', path: null, name: 'renamed.md' })
    const saved = ws.getDoc(doc.id)
    expect(saved).toMatchObject({
      content: 'edited',
      savedContent: 'edited',
      dirty: false,
      path: null,
      name: 'renamed.md',
      lineEnding: 'CRLF',
      encoding: 'utf-8-bom',
      mode: 'source',
    })
    expect(notifications).toBe(1)

    ws.updateContent(doc.id, 'edited2')
    ws.markSaved(doc.id, { content: 'edited2' })
    expect(ws.getDoc(doc.id)?.path).toBeNull()
    expect(ws.getDoc(doc.id)?.name).toBe('renamed.md')
    expect(notifications).toBe(3)

    // No-op calls do not notify.
    ws.markSaved(doc.id, { content: 'edited2' })
    expect(notifications).toBe(3)
    ws.markSaved('missing', { content: 'x' })
    expect(notifications).toBe(3)
  })
})

describe('setActive / lookups', () => {
  it('activates known docs, rejects unknown ids, and notifies only on change', () => {
    const ws = createWorkspace([
      seed({ id: 'a', path: '/a.md', name: 'a.md', content: 'A' }),
      seed({ id: 'b', name: 'b.md', content: 'B' }),
    ])
    expect(ws.findByPath('/a.md')?.id).toBe('a')
    expect(ws.findByPath('/missing.md')).toBeUndefined()
    let notifications = 0
    ws.subscribe(() => {
      notifications += 1
    })

    expect(ws.setActive('b')).toBe(true)
    expect(ws.active()?.id).toBe('b')
    expect(notifications).toBe(1)
    expect(ws.setActive('b')).toBe(true)
    expect(notifications).toBe(1)
    expect(ws.setActive('missing')).toBe(false)
    expect(notifications).toBe(1)
  })
})

describe('close', () => {
  it('chooses the next tab at the same index when the active tab closes', () => {
    const ws = createWorkspace([
      seed({ id: 'a', name: 'a.md' }),
      seed({ id: 'b', name: 'b.md' }),
      seed({ id: 'c', name: 'c.md' }),
    ])
    ws.setActive('b')
    let notifications = 0
    ws.subscribe(() => {
      notifications += 1
    })
    const result = ws.close('b')
    expect(result?.closed.id).toBe('b')
    expect(result?.activeId).toBe('c')
    expect(ws.getState().activeId).toBe('c')
    expect(ws.getState().docs.map((d) => d.id)).toEqual(['a', 'c'])
    expect(notifications).toBe(1)
  })

  it('chooses the previous tab when closing the last active tab', () => {
    const ws = createWorkspace([
      seed({ id: 'a', name: 'a.md' }),
      seed({ id: 'b', name: 'b.md' }),
      seed({ id: 'c', name: 'c.md' }),
    ])
    ws.setActive('c')
    const result = ws.close('c')
    expect(result?.activeId).toBe('b')
    expect(ws.getState().activeId).toBe('b')
  })

  it('leaves the active tab unchanged when closing an inactive tab', () => {
    const ws = createWorkspace([
      seed({ id: 'a', name: 'a.md' }),
      seed({ id: 'b', name: 'b.md' }),
      seed({ id: 'c', name: 'c.md' }),
    ])
    ws.setActive('a')
    const result = ws.close('c')
    expect(result?.closed.id).toBe('c')
    expect(result?.activeId).toBe('a')
    expect(ws.getState().activeId).toBe('a')
  })

  it('empties the workspace and clears activeId when the only doc closes', () => {
    const ws = createWorkspace()
    const doc = ws.createUntitled()
    const result = ws.close(doc.id)
    expect(result?.closed.id).toBe(doc.id)
    expect(result?.activeId).toBe('')
    expect(ws.getState()).toEqual({ docs: [], activeId: '' })
    expect(ws.active()).toBeNull()
  })

  it('returns null for an unknown id without notifying', () => {
    const ws = createWorkspace([seed({ id: 'a', name: 'a.md' })])
    let notifications = 0
    ws.subscribe(() => {
      notifications += 1
    })
    expect(ws.close('missing')).toBeNull()
    expect(notifications).toBe(0)
  })
})

describe('move', () => {
  it('reorders tabs treating toIndex as the final index and clamps out-of-range values', () => {
    const ws = createWorkspace([
      seed({ id: 'a', name: 'a.md' }),
      seed({ id: 'b', name: 'b.md' }),
      seed({ id: 'c', name: 'c.md' }),
    ])
    let notifications = 0
    ws.subscribe(() => {
      notifications += 1
    })

    expect(ws.move('a', 2)).toBe(true)
    expect(ws.getState().docs.map((d) => d.id)).toEqual(['b', 'c', 'a'])
    expect(ws.getState().activeId).toBe('a')
    expect(notifications).toBe(1)

    expect(ws.move('a', 1)).toBe(true)
    expect(ws.getState().docs.map((d) => d.id)).toEqual(['b', 'a', 'c'])
    expect(notifications).toBe(2)

    expect(ws.move('a', 1)).toBe(false)
    expect(ws.move('missing', 0)).toBe(false)
    expect(ws.move('b', Number.NaN)).toBe(false)
    expect(notifications).toBe(2)

    expect(ws.move('b', 99)).toBe(true)
    expect(ws.getState().docs.map((d) => d.id)).toEqual(['a', 'c', 'b'])
    expect(ws.move('b', -10)).toBe(true)
    expect(ws.getState().docs.map((d) => d.id)).toEqual(['b', 'a', 'c'])
  })
})

describe('replaceAll', () => {
  it('clones input docs and selects activeId or the first doc', () => {
    const ws = createWorkspace()
    let notifications = 0
    ws.subscribe(() => {
      notifications += 1
    })
    const a = fullDoc({
      id: 'a',
      name: 'a.md',
      content: 'A',
      savedContent: 'A',
      cursor: { line: 2, col: 3 },
    })
    const b = fullDoc({
      id: 'b',
      path: '/b.md',
      name: 'b.md',
      content: 'B',
      savedContent: 'B',
      dirty: true,
      lineEnding: 'CRLF',
      encoding: 'utf-8-bom',
      mode: 'source',
      cursor: { line: 1, col: 1 },
    })
    const input = [a, b]
    ws.replaceAll(input, 'b')
    expect(notifications).toBe(1)
    expect(ws.getState().activeId).toBe('b')
    expect(ws.getState().docs.map((d) => d.id)).toEqual(['a', 'b'])
    expect(ws.getDoc('a')).not.toBe(a)
    expect(ws.getDoc('a')?.cursor).not.toBe(a.cursor)

    input[0].content = 'MUTATED'
    input[0].cursor.line = 99
    input[1].name = 'MUTATED.md'
    input.pop()
    expect(ws.getDoc('a')?.content).toBe('A')
    expect(ws.getDoc('a')?.cursor.line).toBe(2)
    expect(ws.getDoc('b')?.name).toBe('b.md')
    expect(ws.getState().docs).toHaveLength(2)

    ws.replaceAll([fullDoc({ id: 'x' }), fullDoc({ id: 'y' })], 'missing')
    expect(ws.getState().activeId).toBe('x')
    ws.replaceAll([fullDoc({ id: 'x' })])
    expect(ws.getState().activeId).toBe('x')
    ws.replaceAll([], 'whatever')
    expect(ws.getState()).toEqual({ docs: [], activeId: '' })
    expect(ws.active()).toBeNull()
  })

  it('preserves baseline-dirty semantics for dirty docs equal to their saved content', () => {
    const ws = createWorkspace()
    ws.replaceAll([
      fullDoc({ id: 'd', name: 'd.md', content: 'same', savedContent: 'same', dirty: true }),
    ])
    ws.updateContent('d', 'changed')
    expect(ws.getDoc('d')?.dirty).toBe(true)
    ws.updateContent('d', 'same')
    expect(ws.getDoc('d')?.dirty).toBe(true)
    ws.markSaved('d', { content: 'same' })
    expect(ws.getDoc('d')?.dirty).toBe(false)
  })
})

describe('rename', () => {
  it('renames docs, ignores empty names, and avoids duplicate notifications', () => {
    const ws = createWorkspace([seed({ id: 'a', name: 'a.md' })])
    let notifications = 0
    ws.subscribe(() => {
      notifications += 1
    })

    ws.rename('a', 'notes')
    expect(ws.getDoc('a')?.name).toBe('notes')
    expect(notifications).toBe(1)

    ws.rename('a', 'notes')
    expect(notifications).toBe(1)
    ws.rename('a', '')
    ws.rename('a', '   ')
    expect(ws.getDoc('a')?.name).toBe('notes')
    expect(notifications).toBe(1)
    ws.rename('missing', 'x.md')
    expect(notifications).toBe(1)
  })
})
