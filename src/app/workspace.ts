import { detectLineEnding, stripBom } from './text'

export type DocMode = 'live' | 'source'

export interface CursorPos {
  line: number
  col: number
}

export interface WorkspaceDoc {
  id: string
  path: string | null
  name: string
  content: string
  savedContent: string
  dirty: boolean
  lineEnding: 'LF' | 'CRLF'
  encoding: string
  mode: DocMode
  cursor: CursorPos
}

export interface WorkspaceState {
  docs: WorkspaceDoc[]
  activeId: string
}

export interface DocumentSeed {
  id?: string
  path?: string | null
  name: string
  content: string
  savedContent?: string
  dirty?: boolean
  lineEnding?: 'LF' | 'CRLF'
  encoding?: string
  mode?: DocMode
  cursor?: CursorPos
}

export interface WorkspaceStore {
  getState(): WorkspaceState
  subscribe(fn: (state: WorkspaceState) => void): () => void
  active(): WorkspaceDoc | null
  getDoc(id: string): WorkspaceDoc | undefined
  findByPath(path: string): WorkspaceDoc | undefined
  createUntitled(name?: string, mode?: DocMode): WorkspaceDoc
  addDocument(seed: DocumentSeed): { doc: WorkspaceDoc; existing: boolean }
  updateContent(id: string, content: string): void
  setMode(id: string, mode: DocMode): void
  setCursor(id: string, cursor: CursorPos): void
  markSaved(id: string, saved: { content: string; path?: string | null; name?: string }): void
  setActive(id: string): boolean
  close(id: string): { closed: WorkspaceDoc; activeId: string } | null
  move(id: string, toIndex: number): boolean
  replaceAll(docs: WorkspaceDoc[], activeId?: string): void
  rename(id: string, name: string): void
}

let idCounter = 0

function fallbackDocId(): string {
  idCounter += 1
  const ts = Date.now().toString(36)
  const seq = idCounter.toString(36)
  const rand = Math.random().toString(36).slice(2, 10)
  return `doc-${ts}-${seq}-${rand}`
}

/** Stable per-document ID with a `doc-` prefix. Uses crypto.randomUUID when available, otherwise timestamp + counter + random so IDs stay unique within the same millisecond. */
export function newDocId(): string {
  try {
    const c = globalThis.crypto
    if (c !== undefined && typeof c.randomUUID === 'function') {
      const uuid = c.randomUUID()
      if (typeof uuid === 'string' && uuid.length > 0) return 'doc-' + uuid
    }
  } catch {
    // Fall through to the timestamp/random fallback.
  }
  return fallbackDocId()
}

function allocateId(used: Set<string>): string {
  for (let i = 0; i < 8; i++) {
    const id = newDocId()
    if (!used.has(id)) return id
  }
  let id = fallbackDocId()
  while (used.has(id)) id = fallbackDocId()
  return id
}

function normalizeCursor(cursor?: CursorPos): CursorPos {
  const c = cursor as CursorPos | undefined | null
  const line =
    c !== undefined && c !== null && typeof c.line === 'number' && Number.isFinite(c.line)
      ? Math.max(1, Math.floor(c.line))
      : 1
  const col =
    c !== undefined && c !== null && typeof c.col === 'number' && Number.isFinite(c.col)
      ? Math.max(1, Math.floor(c.col))
      : 1
  return { line, col }
}

function normalizeMode(mode?: DocMode): DocMode {
  return mode === 'source' ? 'source' : 'live'
}

function buildDoc(seed: DocumentSeed, id: string): { doc: WorkspaceDoc; baselineDirty: boolean } {
  const contentStripped = stripBom(seed.content)
  const savedStripped =
    seed.savedContent !== undefined ? stripBom(seed.savedContent) : { text: contentStripped.text, hadBom: false }
  const hadBom = contentStripped.hadBom || savedStripped.hadBom
  const baselineDirty = seed.dirty === true
  const dirty = seed.dirty !== undefined ? seed.dirty : contentStripped.text !== savedStripped.text
  const lineEnding =
    seed.lineEnding === 'CRLF' || seed.lineEnding === 'LF' ? seed.lineEnding : detectLineEnding(contentStripped.text)
  const encoding = seed.encoding !== undefined ? seed.encoding : hadBom ? 'utf-8-bom' : 'utf-8'
  const doc: WorkspaceDoc = {
    id,
    path: seed.path ?? null,
    name: seed.name,
    content: contentStripped.text,
    savedContent: savedStripped.text,
    dirty,
    lineEnding,
    encoding,
    mode: normalizeMode(seed.mode),
    cursor: normalizeCursor(seed.cursor),
  }
  return { doc, baselineDirty }
}

function cloneDoc(doc: WorkspaceDoc): WorkspaceDoc {
  return {
    id: doc.id,
    path: doc.path,
    name: doc.name,
    content: doc.content,
    savedContent: doc.savedContent,
    dirty: doc.dirty,
    lineEnding: doc.lineEnding === 'CRLF' ? 'CRLF' : 'LF',
    encoding: doc.encoding,
    mode: normalizeMode(doc.mode),
    cursor: normalizeCursor(doc.cursor),
  }
}

function replaceAt(docs: WorkspaceDoc[], index: number, doc: WorkspaceDoc): WorkspaceDoc[] {
  const next = docs.slice()
  next[index] = doc
  return next
}

function nextUntitledName(docs: WorkspaceDoc[]): string {
  const taken = new Set(docs.map((d) => d.name))
  if (!taken.has('untitled.md')) return 'untitled.md'
  let n = 2
  while (taken.has(`untitled-${n}.md`)) n += 1
  return `untitled-${n}.md`
}

export function createWorkspace(initial?: DocumentSeed[]): WorkspaceStore {
  const subscribers = new Set<(state: WorkspaceState) => void>()
  const baselineDirtyIds = new Set<string>()
  let state: WorkspaceState = { docs: [], activeId: '' }

  const notify = (): void => {
    for (const fn of subscribers) fn(state)
  }

  if (initial !== undefined) {
    const docs: WorkspaceDoc[] = []
    for (const seed of initial) {
      if (seed.path !== undefined && seed.path !== null && docs.some((d) => d.path === seed.path)) continue
      const used = new Set(docs.map((d) => d.id))
      const id = seed.id !== undefined && seed.id !== '' && !used.has(seed.id) ? seed.id : allocateId(used)
      const { doc, baselineDirty } = buildDoc(seed, id)
      docs.push(doc)
      if (baselineDirty) baselineDirtyIds.add(doc.id)
    }
    state = { docs, activeId: docs.length > 0 ? docs[0].id : '' }
  }

  return {
    getState() {
      return state
    },

    subscribe(fn) {
      subscribers.add(fn)
      return () => {
        subscribers.delete(fn)
      }
    },

    active() {
      if (state.activeId === '') return null
      return state.docs.find((d) => d.id === state.activeId) ?? null
    },

    getDoc(id) {
      return state.docs.find((d) => d.id === id)
    },

    findByPath(path) {
      return state.docs.find((d) => d.path !== null && d.path === path)
    },

    createUntitled(name?: string, mode?: DocMode) {
      const used = new Set(state.docs.map((d) => d.id))
      const id = allocateId(used)
      const doc: WorkspaceDoc = {
        id,
        path: null,
        name: name !== undefined && name.trim() !== '' ? name : nextUntitledName(state.docs),
        content: '',
        savedContent: '',
        dirty: false,
        lineEnding: 'LF',
        encoding: 'utf-8',
        mode: normalizeMode(mode),
        cursor: { line: 1, col: 1 },
      }
      state = { docs: [...state.docs, doc], activeId: doc.id }
      notify()
      return doc
    },

    addDocument(seed) {
      if (seed.path !== undefined && seed.path !== null) {
        const existing = state.docs.find((d) => d.path === seed.path)
        if (existing !== undefined) {
          if (state.activeId !== existing.id) {
            state = { docs: state.docs, activeId: existing.id }
            notify()
          }
          return { doc: existing, existing: true }
        }
      }
      const used = new Set(state.docs.map((d) => d.id))
      const id = seed.id !== undefined && seed.id !== '' && !used.has(seed.id) ? seed.id : allocateId(used)
      const { doc, baselineDirty } = buildDoc(seed, id)
      if (baselineDirty) baselineDirtyIds.add(doc.id)
      state = { docs: [...state.docs, doc], activeId: doc.id }
      notify()
      return { doc, existing: false }
    },

    updateContent(id, content) {
      const index = state.docs.findIndex((d) => d.id === id)
      if (index === -1) return
      const doc = state.docs[index]
      if (doc.content === content) return
      const dirty = baselineDirtyIds.has(id) || content !== doc.savedContent
      const next: WorkspaceDoc = { ...doc, content, dirty }
      state = { docs: replaceAt(state.docs, index, next), activeId: state.activeId }
      notify()
    },

    setMode(id, mode) {
      if (mode !== 'live' && mode !== 'source') return
      const index = state.docs.findIndex((d) => d.id === id)
      if (index === -1) return
      const doc = state.docs[index]
      if (doc.mode === mode) return
      const next: WorkspaceDoc = { ...doc, mode }
      state = { docs: replaceAt(state.docs, index, next), activeId: state.activeId }
      notify()
    },

    setCursor(id, cursor) {
      const index = state.docs.findIndex((d) => d.id === id)
      if (index === -1) return
      const doc = state.docs[index]
      const normalized = normalizeCursor(cursor)
      if (doc.cursor.line === normalized.line && doc.cursor.col === normalized.col) return
      const next: WorkspaceDoc = { ...doc, cursor: normalized }
      state = { docs: replaceAt(state.docs, index, next), activeId: state.activeId }
      notify()
    },

    markSaved(id, saved) {
      const index = state.docs.findIndex((d) => d.id === id)
      if (index === -1) return
      const doc = state.docs[index]
      const next: WorkspaceDoc = { ...doc, savedContent: saved.content, dirty: false }
      if ('path' in saved && saved.path !== undefined) next.path = saved.path
      if ('name' in saved && typeof saved.name === 'string' && saved.name.trim() !== '') next.name = saved.name
      const hadBaseline = baselineDirtyIds.delete(id)
      const changed =
        hadBaseline || doc.savedContent !== next.savedContent || doc.dirty !== next.dirty || doc.path !== next.path || doc.name !== next.name
      if (!changed) return
      state = { docs: replaceAt(state.docs, index, next), activeId: state.activeId }
      notify()
    },

    setActive(id) {
      if (!state.docs.some((d) => d.id === id)) return false
      if (state.activeId === id) return true
      state = { docs: state.docs, activeId: id }
      notify()
      return true
    },

    close(id) {
      const index = state.docs.findIndex((d) => d.id === id)
      if (index === -1) return null
      const closed = state.docs[index]
      const remaining = state.docs.slice()
      remaining.splice(index, 1)
      let activeId = state.activeId
      if (state.activeId === id) {
        if (index < remaining.length) activeId = remaining[index].id
        else if (index > 0) activeId = remaining[index - 1].id
        else activeId = ''
      }
      baselineDirtyIds.delete(id)
      state = { docs: remaining, activeId }
      notify()
      return { closed, activeId }
    },

    move(id, toIndex) {
      const from = state.docs.findIndex((d) => d.id === id)
      if (from === -1) return false
      if (!Number.isFinite(toIndex)) return false
      const to = Math.min(state.docs.length - 1, Math.max(0, Math.trunc(toIndex)))
      if (to === from) return false
      const docs = state.docs.slice()
      const [moved] = docs.splice(from, 1)
      docs.splice(to, 0, moved)
      state = { docs, activeId: state.activeId }
      notify()
      return true
    },

    replaceAll(docs, activeId) {
      const cloned = docs.map(cloneDoc)
      baselineDirtyIds.clear()
      for (const doc of cloned) {
        if (doc.dirty && doc.content === doc.savedContent) baselineDirtyIds.add(doc.id)
      }
      let nextActive = ''
      if (activeId !== undefined && cloned.some((d) => d.id === activeId)) {
        nextActive = activeId
      } else if (cloned.length > 0) {
        nextActive = cloned[0].id
      }
      state = { docs: cloned, activeId: nextActive }
      notify()
    },

    rename(id, name) {
      const index = state.docs.findIndex((d) => d.id === id)
      if (index === -1) return
      if (typeof name !== 'string' || name.trim() === '') return
      const doc = state.docs[index]
      if (doc.name === name) return
      const next: WorkspaceDoc = { ...doc, name }
      state = { docs: replaceAt(state.docs, index, next), activeId: state.activeId }
      notify()
    },
  }
}
