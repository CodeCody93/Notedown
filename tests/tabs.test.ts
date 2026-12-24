// @vitest-environment jsdom
// Tab strip controller: rendering, activation/close/new, keyboard roving
// tabindex, middle-click close, pointer drag reorder/detach, tab context menu
// with cross-window listing, busy state and destroy cleanup.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTabs, type TabsDeps } from '../src/app/tabs'

type WorkspaceState = ReturnType<TabsDeps['getState']>
type WorkspaceDoc = WorkspaceState['docs'][number]
type WindowInfoItem = Awaited<ReturnType<TabsDeps['listWindows']>>[number]

interface SetupOptions extends Partial<Omit<TabsDeps, 'mount'>> {
  docs?: WorkspaceDoc[]
  activeId?: string
  deps?: Partial<TabsDeps>
}

interface SetupResult {
  mount: HTMLElement
  deps: TabsDeps
  controller: ReturnType<typeof createTabs>
  getState: () => WorkspaceState
  setState: (next: WorkspaceState) => void
  listeners: Set<(state: WorkspaceState) => void>
}

const live: Array<{ controller: ReturnType<typeof createTabs>; mount: HTMLElement }> = []

afterEach(() => {
  for (const item of live.splice(0)) item.controller.destroy()
  document.body.textContent = ''
})

function makeDoc(id: string, name: string, overrides: Partial<WorkspaceDoc> = {}): WorkspaceDoc {
  return {
    id,
    path: null,
    name,
    content: '',
    savedContent: '',
    dirty: false,
    lineEnding: 'LF',
    encoding: 'UTF-8',
    mode: 'live',
    cursor: { line: 1, col: 1 },
    ...overrides,
  }
}

function defaultDocs(): WorkspaceDoc[] {
  return [makeDoc('a', 'a.md'), makeDoc('b', 'b.md')]
}

function setup(options: SetupOptions = {}): SetupResult {
  const { docs: docsOption, activeId: activeIdOption, deps: depsOverride, ...overrideDeps } =
    options
  const mount = document.createElement('div')
  mount.id = 'tab-bar'
  mount.className = 'tab-bar'
  document.body.appendChild(mount)

  const docs = docsOption ?? defaultDocs()
  let state: WorkspaceState = {
    docs,
    activeId: activeIdOption ?? (docs.length > 0 ? docs[0].id : ''),
  }
  const listeners = new Set<(s: WorkspaceState) => void>()
  const notify = (): void => {
    for (const fn of Array.from(listeners)) fn(state)
  }
  const setState = (next: WorkspaceState): void => {
    state = next
    notify()
  }

  const baseDeps: TabsDeps = {
    mount,
    getState: () => state,
    subscribe: (fn) => {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    onActivate: vi.fn((id: string) => {
      state = { ...state, activeId: id }
      notify()
    }),
    onClose: vi.fn(),
    onNew: vi.fn(),
    onReorder: vi.fn(),
    onDetach: vi.fn(),
    onMoveToWindow: vi.fn(),
    listWindows: vi.fn(async () => [] as WindowInfoItem[]),
    canMoveBetweenWindows: vi.fn(() => true),
    ...overrideDeps,
    ...depsOverride,
  }

  const controller = createTabs(baseDeps)
  live.push({ controller, mount })

  return {
    mount,
    deps: baseDeps,
    controller,
    getState: () => state,
    setState,
    listeners,
  }
}

function findTab(mount: HTMLElement, id: string): HTMLElement {
  const tab = mount.querySelector<HTMLElement>(`[role="tab"][data-tab-id="${id}"]`)
  if (tab === null) throw new Error(`Missing tab ${id}`)
  return tab
}

function getActiveTab(mount: HTMLElement): HTMLElement {
  const tab = mount.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
  if (tab === null) throw new Error('Missing active tab')
  return tab
}

function setRect(el: Element, left: number, top: number, width: number, height: number): void {
  const rect = {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  }
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => rect,
  })
}

/** Mount 0..500 x 0..34, tabs 100 wide with 5px gaps at x=0, 105, 210. */
function mockStripGeometry(mount: HTMLElement): void {
  setRect(mount, 0, 0, 500, 34)
  const strip = mount.querySelector<HTMLElement>('.tab-strip')
  if (strip !== null) setRect(strip, 0, 0, 500, 34)
  const tabs = Array.from(mount.querySelectorAll<HTMLElement>('[role="tab"]'))
  tabs.forEach((tab, index) => setRect(tab, index * 105, 0, 100, 34))
}

function pointerEvent(
  type: string,
  opts: {
    x?: number
    y?: number
    screenX?: number
    screenY?: number
    button?: number
    pointerId?: number
  } = {},
): MouseEvent {
  const ev = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: opts.button ?? 0,
    clientX: opts.x ?? 0,
    clientY: opts.y ?? 0,
    screenX: opts.screenX ?? opts.x ?? 0,
    screenY: opts.screenY ?? opts.y ?? 0,
  })
  Object.defineProperty(ev, 'pointerId', { value: opts.pointerId ?? 1 })
  return ev
}

function pressKey(el: EventTarget, key: string): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
  el.dispatchEvent(ev)
  return ev
}

function contextMenuEvent(
  clientX: number,
  clientY: number,
  screenX = clientX,
  screenY = clientY,
): MouseEvent {
  return new MouseEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    clientX,
    clientY,
    screenX,
    screenY,
  })
}

function openContextMenuOn(
  mount: HTMLElement,
  id: string,
  clientX = 40,
  clientY = 15,
): MouseEvent {
  const ev = contextMenuEvent(clientX, clientY)
  findTab(mount, id).dispatchEvent(ev)
  return ev
}

function menuAction(mount: HTMLElement, action: string): HTMLButtonElement {
  const btn = mount.querySelector<HTMLButtonElement>(
    `.tab-context-menu [data-action="${action}"]`,
  )
  if (btn === null) throw new Error(`Missing menu action ${action}`)
  return btn
}

function mockCalls(fn: unknown): unknown[][] {
  return (fn as { mock: { calls: unknown[][] } }).mock.calls
}

describe('createTabs', () => {
  it('renders names, dirty indicator, active tab state, and stable ids', () => {
    const s = setup({
      docs: [makeDoc('one', 'notes.md', { dirty: true }), makeDoc('two', 'todo.md')],
      activeId: 'one',
    })

    const tablist = s.mount.querySelector<HTMLElement>('[role="tablist"]')
    expect(tablist).not.toBeNull()
    expect(tablist?.getAttribute('aria-label')).toBe('Open documents')

    const tabs = Array.from(s.mount.querySelectorAll<HTMLElement>('[role="tab"]'))
    expect(tabs).toHaveLength(2)
    expect(tabs.map((tab) => tab.querySelector('.tab-title')?.textContent)).toEqual([
      'notes.md',
      'todo.md',
    ])

    expect(tabs[0].getAttribute('aria-selected')).toBe('true')
    expect(tabs[1].getAttribute('aria-selected')).toBe('false')
    expect(tabs[0].tabIndex).toBe(0)
    expect(tabs[1].tabIndex).toBe(-1)
    expect(tabs[0].getAttribute('aria-controls')).toBe('editor')
    expect(tabs[0].id).not.toBe('')
    expect(tabs[1].id).not.toBe('')
    expect(tabs[0].id).not.toBe(tabs[1].id)

    const dirty0 = tabs[0].querySelector<HTMLElement>('.tab-dirty')
    expect(dirty0?.hidden).toBe(false)
    expect(dirty0?.title).toBe('Unsaved changes')
    expect(dirty0?.getAttribute('aria-label')).toBe('Unsaved changes')
    expect(tabs[1].querySelector<HTMLElement>('.tab-dirty')?.hidden).toBe(true)

    const newButton = s.mount.querySelector<HTMLButtonElement>('.tab-new')
    expect(newButton?.getAttribute('aria-label')).toBe('New tab')
    expect(newButton?.textContent).toBe('+')

    const firstId = tabs[0].id
    s.setState({
      docs: [makeDoc('one', 'notes.md', { dirty: false }), makeDoc('two', 'todo.md')],
      activeId: 'one',
    })
    const after = Array.from(s.mount.querySelectorAll<HTMLElement>('[role="tab"]'))
    expect(after[0].id).toBe(firstId)
    expect(after[0].querySelector<HTMLElement>('.tab-dirty')?.hidden).toBe(true)
  })

  it('activates tabs and handles close button, new tab, and middle click', () => {
    const s = setup()
    const tabs = (): HTMLElement[] =>
      Array.from(s.mount.querySelectorAll<HTMLElement>('[role="tab"]'))

    tabs()[0].click()
    expect(s.deps.onActivate).toHaveBeenCalledWith('a')

    tabs()[1].click()
    expect(s.deps.onActivate).toHaveBeenCalledWith('b')
    expect(s.getState().activeId).toBe('b')
    expect(getActiveTab(s.mount).dataset.tabId).toBe('b')

    const onActivate = s.deps.onActivate as unknown as ReturnType<typeof vi.fn>
    const activateCallsBeforeClose = onActivate.mock.calls.length

    const closeB = findTab(s.mount, 'b').querySelector<HTMLButtonElement>('.tab-close')
    expect(closeB).not.toBeNull()
    expect(closeB?.getAttribute('aria-label')).toBe('Close b.md')
    closeB?.click()
    expect(s.deps.onClose).toHaveBeenCalledWith('b')
    expect(onActivate.mock.calls.length).toBe(activateCallsBeforeClose)

    const newButton = s.mount.querySelector<HTMLButtonElement>('.tab-new')
    newButton?.click()
    expect(s.deps.onNew).toHaveBeenCalledTimes(1)

    const aux = new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 })
    tabs()[0].dispatchEvent(aux)
    expect(s.deps.onClose).toHaveBeenCalledWith('a')
    expect(aux.defaultPrevented).toBe(true)
  })

  it('supports keyboard navigation with roving tabindex, arrows, Home and End', () => {
    const s = setup({
      docs: [makeDoc('a', 'a.md'), makeDoc('b', 'b.md'), makeDoc('c', 'c.md')],
      activeId: 'a',
    })

    const first = findTab(s.mount, 'a')
    first.focus()
    expect(document.activeElement).toBe(first)

    pressKey(first, 'ArrowRight')
    expect(s.deps.onActivate).toHaveBeenCalledWith('b')
    expect(s.getState().activeId).toBe('b')
    let active = getActiveTab(s.mount)
    expect(active.dataset.tabId).toBe('b')
    expect(active.tabIndex).toBe(0)
    expect(findTab(s.mount, 'a').tabIndex).toBe(-1)
    expect(document.activeElement).toBe(active)

    active = getActiveTab(s.mount)
    pressKey(active, 'ArrowRight')
    expect(s.getState().activeId).toBe('c')
    active = getActiveTab(s.mount)
    expect(document.activeElement).toBe(active)

    // Wraps from last to first with ArrowRight, and first to last with ArrowLeft.
    pressKey(active, 'ArrowRight')
    expect(s.getState().activeId).toBe('a')
    active = getActiveTab(s.mount)
    pressKey(active, 'ArrowLeft')
    expect(s.getState().activeId).toBe('c')
    active = getActiveTab(s.mount)

    pressKey(active, 'Home')
    expect(s.getState().activeId).toBe('a')
    active = getActiveTab(s.mount)
    expect(document.activeElement).toBe(active)

    pressKey(active, 'End')
    expect(s.getState().activeId).toBe('c')
    active = getActiveTab(s.mount)
    expect(document.activeElement).toBe(active)
  })

  it('activates with Enter/Space and closes with Delete/Backspace', () => {
    const s = setup()

    const tabB = findTab(s.mount, 'b')
    tabB.focus()
    const enter = pressKey(tabB, 'Enter')
    expect(enter.defaultPrevented).toBe(true)
    expect(s.deps.onActivate).toHaveBeenCalledWith('b')
    expect(s.getState().activeId).toBe('b')

    const activeB = getActiveTab(s.mount)
    pressKey(activeB, ' ')
    expect(mockCalls(s.deps.onActivate)).toHaveLength(2)
    expect(s.deps.onActivate).toHaveBeenLastCalledWith('b')

    const del = pressKey(activeB, 'Delete')
    expect(del.defaultPrevented).toBe(true)
    expect(s.deps.onClose).toHaveBeenCalledWith('b')

    const tabA = findTab(s.mount, 'a')
    pressKey(tabA, 'Backspace')
    expect(s.deps.onClose).toHaveBeenCalledWith('a')
  })

  it('reorders tabs when a pointer drag crosses tab midpoints', () => {
    const s = setup({
      docs: [makeDoc('a', 'a.md'), makeDoc('b', 'b.md'), makeDoc('c', 'c.md')],
      activeId: 'a',
    })
    mockStripGeometry(s.mount)

    const tabA = findTab(s.mount, 'a')
    const indicator = s.mount.querySelector<HTMLElement>('.tab-drop-indicator')
    expect(indicator?.hidden).toBe(true)

    tabA.dispatchEvent(pointerEvent('pointerdown', { x: 20, y: 10 }))
    document.dispatchEvent(pointerEvent('pointermove', { x: 330, y: 12 }))
    expect(tabA.classList.contains('tab-dragging')).toBe(true)
    expect(indicator?.hidden).toBe(false)

    document.dispatchEvent(pointerEvent('pointerup', { x: 330, y: 15 }))
    expect(s.deps.onReorder).toHaveBeenCalledWith('a', 2)
    expect(s.deps.onDetach).not.toHaveBeenCalled()
    expect(tabA.classList.contains('tab-dragging')).toBe(false)
    expect(indicator?.hidden).toBe(true)

    // A browser click synthesized right after the drag must not activate.
    tabA.click()
    expect(s.deps.onActivate).not.toHaveBeenCalled()

    // Drag C between A and B (midpoints 50 and 155): target index 1.
    const tabC = findTab(s.mount, 'c')
    tabC.dispatchEvent(pointerEvent('pointerdown', { x: 260, y: 10 }))
    document.dispatchEvent(pointerEvent('pointermove', { x: 60, y: 12 }))
    document.dispatchEvent(pointerEvent('pointerup', { x: 60, y: 15 }))
    expect(s.deps.onReorder).toHaveBeenLastCalledWith('c', 1)
  })

  it('treats a pointer press below the drag threshold as a normal click', () => {
    const s = setup()
    mockStripGeometry(s.mount)

    const tabB = findTab(s.mount, 'b')
    tabB.dispatchEvent(pointerEvent('pointerdown', { x: 140, y: 10 }))
    document.dispatchEvent(pointerEvent('pointermove', { x: 142, y: 10 }))
    expect(tabB.classList.contains('tab-dragging')).toBe(false)
    document.dispatchEvent(pointerEvent('pointerup', { x: 142, y: 10 }))

    expect(s.deps.onReorder).not.toHaveBeenCalled()
    expect(s.deps.onDetach).not.toHaveBeenCalled()

    tabB.click()
    expect(s.deps.onActivate).toHaveBeenCalledWith('b')
  })

  it('detaches a dragged tab released outside the strip when movable', () => {
    const s = setup({ canMoveBetweenWindows: vi.fn(() => true) })
    mockStripGeometry(s.mount)

    const tabB = findTab(s.mount, 'b')
    tabB.dispatchEvent(pointerEvent('pointerdown', { x: 140, y: 10 }))
    document.dispatchEvent(pointerEvent('pointermove', { x: 140, y: 60 }))
    document.dispatchEvent(
      pointerEvent('pointerup', { x: 140, y: 60, screenX: 160, screenY: 80 }),
    )

    expect(s.deps.onDetach).toHaveBeenCalledWith('b', {
      screenX: 160,
      screenY: 80,
      clientX: 140,
      clientY: 60,
      outsideStrip: true,
    })
    expect(s.deps.onReorder).not.toHaveBeenCalled()
  })

  it('does not detach when cross-window moves are unavailable', () => {
    const canMove = vi.fn(() => false)
    const s = setup({ canMoveBetweenWindows: canMove })
    mockStripGeometry(s.mount)

    const tabB = findTab(s.mount, 'b')
    tabB.dispatchEvent(pointerEvent('pointerdown', { x: 140, y: 10 }))
    document.dispatchEvent(pointerEvent('pointermove', { x: 140, y: 60 }))
    document.dispatchEvent(pointerEvent('pointerup', { x: 140, y: 60 }))

    expect(canMove).toHaveBeenCalled()
    expect(s.deps.onDetach).not.toHaveBeenCalled()
    expect(s.deps.onReorder).not.toHaveBeenCalled()
  })

  it('opens a tab context menu and moves to a listed window', async () => {
    const listWindows = vi.fn(
      async () =>
        [
          { label: 'win-main', title: 'Notes — main' },
          { label: 'win-2', title: '' },
        ] as WindowInfoItem[],
    )
    const s = setup({ listWindows, canMoveBetweenWindows: vi.fn(() => true) })

    const ev = openContextMenuOn(s.mount, 'a', 40, 15)
    expect(ev.defaultPrevented).toBe(true)

    const menu = s.mount.querySelector<HTMLElement>('.tab-context-menu')
    expect(menu).not.toBeNull()
    expect(menu?.getAttribute('role')).toBe('menu')
    expect(menu?.getAttribute('aria-label')).toBe('Tab actions')
    expect(listWindows).toHaveBeenCalledTimes(1)

    expect(menuAction(s.mount, 'new-tab').textContent).toBe('New tab')
    expect(menuAction(s.mount, 'close-tab').textContent).toBe('Close tab')
    expect(menuAction(s.mount, 'move-new-window').textContent).toBe('Move to New Window')
    expect(menuAction(s.mount, 'move-loading').disabled).toBe(true)

    await Promise.resolve()
    await Promise.resolve()

    const windowButtons = Array.from(
      menu!.querySelectorAll<HTMLButtonElement>('[data-action="move-to-window"]'),
    )
    expect(windowButtons.map((btn) => btn.textContent)).toEqual(['Notes — main', 'win-2'])

    windowButtons[0].click()
    expect(s.deps.onMoveToWindow).toHaveBeenCalledWith('a', 'win-main')
    expect(s.mount.querySelector('.tab-context-menu')).toBeNull()
  })

  it('disables window actions without cross-window support and shows empty state', async () => {
    const canMove = vi.fn(() => false)
    const listWindows = vi.fn(async () => [] as WindowInfoItem[])
    const s = setup({ canMoveBetweenWindows: canMove, listWindows })

    openContextMenuOn(s.mount, 'a', 40, 15)
    expect(menuAction(s.mount, 'move-new-window').disabled).toBe(true)
    expect(s.mount.querySelector('.tab-context-windows')).toBeNull()
    expect(listWindows).not.toHaveBeenCalled()

    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(s.mount.querySelector('.tab-context-menu')).toBeNull()

    canMove.mockReturnValue(true)
    openContextMenuOn(s.mount, 'a', 40, 15)
    expect(listWindows).toHaveBeenCalledTimes(1)
    await Promise.resolve()
    await Promise.resolve()

    const empty = menuAction(s.mount, 'no-other-windows')
    expect(empty.disabled).toBe(true)
    expect(empty.textContent).toBe('No other windows')
  })

  it('handles New tab, Close tab, and Move to New Window menu actions', () => {
    const onMoveToNewWindow = vi.fn()
    const s = setup({
      canMoveBetweenWindows: vi.fn(() => true),
      listWindows: vi.fn(async () => [] as WindowInfoItem[]),
      onMoveToNewWindow,
    })

    openContextMenuOn(s.mount, 'a', 40, 15)
    menuAction(s.mount, 'new-tab').click()
    expect(s.deps.onNew).toHaveBeenCalledTimes(1)
    expect(s.mount.querySelector('.tab-context-menu')).toBeNull()

    openContextMenuOn(s.mount, 'b', 40, 15)
    menuAction(s.mount, 'close-tab').click()
    expect(s.deps.onClose).toHaveBeenCalledWith('b')

    openContextMenuOn(s.mount, 'a', 40, 15)
    menuAction(s.mount, 'move-new-window').click()
    expect(onMoveToNewWindow).toHaveBeenCalledWith('a')
    expect(s.deps.onDetach).not.toHaveBeenCalled()

    // Without the direct callback, Move to New Window falls back to onDetach.
    const s2 = setup({
      canMoveBetweenWindows: vi.fn(() => true),
      listWindows: vi.fn(async () => [] as WindowInfoItem[]),
    })
    openContextMenuOn(s2.mount, 'b', 40, 15)
    menuAction(s2.mount, 'move-new-window').click()
    expect(s2.deps.onDetach).toHaveBeenCalledWith('b', {
      screenX: 40,
      screenY: 15,
      clientX: 40,
      clientY: 15,
      outsideStrip: true,
    })
  })

  it('closes the context menu on Escape, outside click, blur, resize and scroll', () => {
    const s = setup({
      canMoveBetweenWindows: vi.fn(() => true),
      listWindows: vi.fn(async () => [] as WindowInfoItem[]),
    })
    const isOpen = (): boolean => s.mount.querySelector('.tab-context-menu') !== null

    openContextMenuOn(s.mount, 'a', 40, 15)
    expect(isOpen()).toBe(true)
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(isOpen()).toBe(false)

    openContextMenuOn(s.mount, 'a', 40, 15)
    expect(isOpen()).toBe(true)
    document.body.click()
    expect(isOpen()).toBe(false)

    openContextMenuOn(s.mount, 'a', 40, 15)
    window.dispatchEvent(new Event('blur'))
    expect(isOpen()).toBe(false)

    openContextMenuOn(s.mount, 'a', 40, 15)
    window.dispatchEvent(new Event('resize'))
    expect(isOpen()).toBe(false)

    openContextMenuOn(s.mount, 'a', 40, 15)
    window.dispatchEvent(new Event('scroll'))
    expect(isOpen()).toBe(false)
  })

  it('marks a busy tab, disables its close/drag, and clears on null', () => {
    const s = setup()
    mockStripGeometry(s.mount)

    s.controller.setBusyTab('a')
    let tabA = findTab(s.mount, 'a')
    expect(tabA.classList.contains('tab-transferring')).toBe(true)
    expect(tabA.getAttribute('aria-busy')).toBe('true')
    expect(tabA.querySelector<HTMLButtonElement>('.tab-close')?.disabled).toBe(true)

    // Busy tab ignores middle click close and drag starts.
    tabA.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 1 }))
    expect(s.deps.onClose).not.toHaveBeenCalled()
    tabA.dispatchEvent(pointerEvent('pointerdown', { x: 20, y: 10 }))
    document.dispatchEvent(pointerEvent('pointermove', { x: 330, y: 12 }))
    document.dispatchEvent(pointerEvent('pointerup', { x: 330, y: 15 }))
    expect(s.deps.onReorder).not.toHaveBeenCalled()

    // A rerender while busy preserves the busy marker on the same document.
    s.setState({ ...s.getState(), activeId: 'b' })
    tabA = findTab(s.mount, 'a')
    expect(tabA.classList.contains('tab-transferring')).toBe(true)
    expect(tabA.getAttribute('aria-busy')).toBe('true')
    const tabB = findTab(s.mount, 'b')
    expect(tabB.classList.contains('tab-transferring')).toBe(false)
    expect(tabB.hasAttribute('aria-busy')).toBe(false)

    s.controller.setBusyTab(null)
    tabA = findTab(s.mount, 'a')
    expect(tabA.classList.contains('tab-transferring')).toBe(false)
    expect(tabA.hasAttribute('aria-busy')).toBe(false)
    expect(tabA.querySelector<HTMLButtonElement>('.tab-close')?.disabled).toBe(false)
  })

  it('preserves tab-strip focus on rerender without stealing editor focus', () => {
    const s = setup({
      docs: [makeDoc('a', 'a.md'), makeDoc('b', 'b.md'), makeDoc('c', 'c.md')],
      activeId: 'a',
    })

    const tabC = findTab(s.mount, 'c')
    tabC.focus()
    expect(document.activeElement).toBe(tabC)

    s.setState({ docs: [makeDoc('a', 'a.md'), makeDoc('b', 'b.md')], activeId: 'a' })
    expect(document.activeElement).toBe(findTab(s.mount, 'a'))

    const editor = document.createElement('div')
    editor.tabIndex = 0
    document.body.appendChild(editor)
    editor.focus()
    expect(document.activeElement).toBe(editor)

    s.setState({
      docs: [makeDoc('a', 'a.md'), makeDoc('b', 'b.md', { dirty: true })],
      activeId: 'b',
    })
    expect(document.activeElement).toBe(editor)
  })

  it('unsubscribes and cleans up drag, context menu and global listeners on destroy', () => {
    const s = setup({
      canMoveBetweenWindows: vi.fn(() => true),
      listWindows: vi.fn(async () => [] as WindowInfoItem[]),
    })
    mockStripGeometry(s.mount)

    const tabA = findTab(s.mount, 'a')
    // Start a pending drag, then open a context menu while it is active.
    tabA.dispatchEvent(pointerEvent('pointerdown', { x: 20, y: 10 }))
    tabA.dispatchEvent(contextMenuEvent(40, 15))
    expect(s.mount.querySelector('.tab-context-menu')).not.toBeNull()
    expect(s.listeners.size).toBe(1)

    s.controller.destroy()
    expect(s.listeners.size).toBe(0)
    expect(s.mount.textContent).toBe('')
    expect(s.mount.querySelector('.tab-context-menu')).toBeNull()

    // Stale document/window events no longer reach callbacks.
    document.dispatchEvent(pointerEvent('pointermove', { x: 330, y: 12 }))
    document.dispatchEvent(pointerEvent('pointerup', { x: 330, y: 15 }))
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    window.dispatchEvent(new Event('resize'))
    window.dispatchEvent(new Event('blur'))
    expect(s.deps.onReorder).not.toHaveBeenCalled()
    expect(s.deps.onDetach).not.toHaveBeenCalled()

    // Store updates after destroy leave the mount untouched.
    s.setState({ docs: [makeDoc('c', 'c.md')], activeId: 'c' })
    expect(s.mount.textContent).toBe('')

    expect(() => {
      s.controller.destroy()
      s.controller.setBusyTab('a')
      s.controller.focusActive()
    }).not.toThrow()
  })
})
