/**
 * In-window tab strip for the multi-tab workspace.
 *
 * Plain DOM (createElement + textContent only), driven by a subscribe callback
 * from the workspace store. The tab strip is rebuilt only when the tab-visible
 * state changes (document ids/names/dirty flags/order or active id); cursor and
 * content edits update the store frequently and must not churn the DOM.
 *
 * Cross-window moves are delegated to the app shell: dragging a tab outside the
 * strip calls `onDetach`, and the tab context menu lists other windows through
 * `listWindows`.
 */

import type { WorkspaceState } from './workspace'
import type { WindowInfo } from '../platform/shell'

export interface TabDragRelease {
  screenX: number
  screenY: number
  clientX: number
  clientY: number
  outsideStrip: boolean
}

export interface TabsDeps {
  /** The #tab-bar mount element. */
  mount: HTMLElement
  getState: () => WorkspaceState
  subscribe: (fn: (state: WorkspaceState) => void) => () => void
  onActivate: (id: string) => void
  onClose: (id: string) => void
  onNew: () => void
  onReorder: (id: string, toIndex: number) => void
  onDetach: (id: string, release: TabDragRelease) => void
  onMoveToWindow: (id: string, targetLabel: string) => void
  listWindows: () => Promise<WindowInfo[]>
  canMoveBetweenWindows: () => boolean
  /**
   * Direct "Move to New Window" action from the context menu. When omitted the
   * controller falls back to `onDetach(id, { ...outsideStrip: true })`.
   */
  onMoveToNewWindow?: (id: string) => void
}

export interface TabsController {
  destroy(): void
  /**
   * Marks a tab with `aria-busy="true"` / `.tab-transferring` while a
   * cross-window transfer is pending; pass null to clear.
   */
  setBusyTab(id: string | null): void
  /** Moves focus to the currently active tab (scrolling it into view). */
  focusActive(): void
}

const DRAG_THRESHOLD_PX = 5
const DETACH_MARGIN_PX = 6
const MENU_VIEWPORT_MARGIN_PX = 4

interface PointerSession {
  id: string
  tabEl: HTMLElement
  pointerId: number | null
  startX: number
  startY: number
  active: boolean
}

interface ContextMenuState {
  tabId: string
  menu: HTMLElement
  anchorX: number
  anchorY: number
  previousFocus: HTMLElement | null
  windowsGroup: HTMLElement | null
}

export function createTabs(deps: TabsDeps): TabsController {
  const { mount } = deps

  let destroyed = false
  let busyTabId: string | null = null
  let lastFingerprint = ''
  let renderPending = false
  let lastRenderedActiveId: string | null = null
  let pointerSession: PointerSession | null = null
  let suppressClick = false
  let suppressClickTimer: ReturnType<typeof setTimeout> | null = null
  let contextMenu: ContextMenuState | null = null
  let contextGeneration = 0

  const tabDomIds = new Map<string, string>()
  const usedTabDomIds = new Set<string>()

  // --- shell DOM (built once) ---

  mount.textContent = ''

  const strip = document.createElement('div')
  strip.className = 'tab-strip'

  const tablist = document.createElement('div')
  tablist.className = 'tab-list'
  tablist.setAttribute('role', 'tablist')
  tablist.setAttribute('aria-label', 'Open documents')

  const newButton = document.createElement('button')
  newButton.type = 'button'
  newButton.className = 'tab-new'
  newButton.setAttribute('aria-label', 'New tab')
  newButton.title = 'New tab'
  newButton.textContent = '+'

  const dropIndicator = document.createElement('div')
  dropIndicator.className = 'tab-drop-indicator'
  dropIndicator.setAttribute('aria-hidden', 'true')
  dropIndicator.hidden = true

  strip.append(tablist, newButton, dropIndicator)
  mount.appendChild(strip)

  // --- helpers ---

  function domIdFor(docId: string): string {
    const existing = tabDomIds.get(docId)
    if (existing !== undefined) return existing
    const safe = docId.replace(/[^A-Za-z0-9_-]/g, '_') || 'doc'
    let candidate = `tab-${safe}`
    let n = 2
    while (usedTabDomIds.has(candidate)) {
      candidate = `tab-${safe}-${n}`
      n += 1
    }
    tabDomIds.set(docId, candidate)
    usedTabDomIds.add(candidate)
    return candidate
  }

  function getTabElements(): HTMLElement[] {
    return Array.from(tablist.querySelectorAll<HTMLElement>('[role="tab"]'))
  }

  function findTabEl(id: string): HTMLElement | null {
    for (const el of getTabElements()) {
      if (el.dataset.tabId === id) return el
    }
    return null
  }

  function tabFromEvent(ev: Event): HTMLElement | null {
    const target = ev.target
    if (!(target instanceof Element)) return null
    const tab = target.closest('.tab')
    return tab instanceof HTMLElement ? tab : null
  }

  function isCloseButtonTarget(ev: Event): boolean {
    const target = ev.target
    if (!(target instanceof Element)) return false
    return target.closest('.tab-close') !== null
  }

  function focusElement(el: HTMLElement): void {
    try {
      el.focus({ preventScroll: true })
    } catch {
      el.focus()
    }
  }

  function scrollIntoViewNearest(el: HTMLElement): void {
    if (typeof el.scrollIntoView !== 'function') return
    try {
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    } catch {
      el.scrollIntoView()
    }
  }

  function fingerprint(state: WorkspaceState): string {
    return JSON.stringify([
      state.activeId,
      state.docs.map((doc) => [doc.id, doc.name, doc.dirty]),
    ])
  }

  function applyBusyState(): void {
    for (const tab of getTabElements()) {
      const isBusy = busyTabId !== null && tab.dataset.tabId === busyTabId
      tab.classList.toggle('tab-transferring', isBusy)
      if (isBusy) tab.setAttribute('aria-busy', 'true')
      else tab.removeAttribute('aria-busy')
      const close = tab.querySelector<HTMLButtonElement>('.tab-close')
      if (close !== null) close.disabled = isBusy
    }
  }

  function buildTab(doc: WorkspaceState['docs'][number], isActive: boolean): HTMLElement {
    const tab = document.createElement('div')
    tab.className = 'tab'
    if (isActive) tab.classList.add('tab-active')
    tab.id = domIdFor(doc.id)
    tab.dataset.tabId = doc.id
    tab.setAttribute('role', 'tab')
    tab.setAttribute('aria-selected', String(isActive))
    tab.setAttribute('aria-controls', 'editor')
    tab.tabIndex = isActive ? 0 : -1

    const name = doc.name !== '' ? doc.name : 'Untitled'
    tab.title = name

    const title = document.createElement('span')
    title.className = 'tab-title'
    title.textContent = name

    const dirty = document.createElement('span')
    dirty.className = 'tab-dirty'
    dirty.title = 'Unsaved changes'
    dirty.setAttribute('role', 'img')
    dirty.setAttribute('aria-label', 'Unsaved changes')
    dirty.textContent = '\u25cf'
    dirty.hidden = !doc.dirty

    const close = document.createElement('button')
    close.type = 'button'
    close.className = 'tab-close'
    close.setAttribute('aria-label', `Close ${name}`)
    close.title = 'Close'
    close.textContent = '\u00d7'

    tab.append(title, dirty, close)
    return tab
  }

  // --- rendering ---

  function renderFromStore(): void {
    if (destroyed) return
    // Never wipe the tab DOM while a drag or context menu is in progress:
    // both hold references to live tab elements. Defer until they finish.
    if (pointerSession !== null || contextMenu !== null) {
      renderPending = true
      return
    }
    renderPending = false

    const state = deps.getState()
    const fp = fingerprint(state)
    if (fp === lastFingerprint) return

    const activeEl = document.activeElement
    const focusWasInTablist = activeEl instanceof HTMLElement && tablist.contains(activeEl)
    const previousActiveId = lastRenderedActiveId

    lastFingerprint = fp
    tablist.textContent = ''
    dropIndicator.hidden = true

    for (const doc of state.docs) {
      tablist.appendChild(buildTab(doc, doc.id === state.activeId))
    }
    applyBusyState()
    lastRenderedActiveId = state.activeId

    const activeTab = findTabEl(state.activeId)
    if (focusWasInTablist && activeTab !== null) focusElement(activeTab)
    if (activeTab !== null && state.activeId !== previousActiveId) {
      scrollIntoViewNearest(activeTab)
    }
  }

  function flushDeferredRender(): void {
    if (destroyed) return
    if (renderPending) renderFromStore()
  }

  // --- activation / keyboard ---

  function activateAndFocus(id: string, fallbackEl: HTMLElement): void {
    deps.onActivate(id)
    if (destroyed) return
    const next = findTabEl(id) ?? fallbackEl
    if (next.isConnected) {
      focusElement(next)
      scrollIntoViewNearest(next)
    }
  }

  function onTabListClick(ev: MouseEvent): void {
    if (destroyed) return
    if (suppressClick) {
      suppressClick = false
      if (suppressClickTimer !== null) {
        clearTimeout(suppressClickTimer)
        suppressClickTimer = null
      }
      ev.preventDefault()
      ev.stopPropagation()
      return
    }
    const tab = tabFromEvent(ev)
    if (tab === null) return
    const id = tab.dataset.tabId
    if (id === undefined) return
    if (isCloseButtonTarget(ev)) {
      if (busyTabId === id) return
      deps.onClose(id)
      return
    }
    deps.onActivate(id)
  }

  function onTabListAuxClick(ev: MouseEvent): void {
    if (destroyed || ev.button !== 1) return
    const tab = tabFromEvent(ev)
    if (tab === null) return
    const id = tab.dataset.tabId
    if (id === undefined) return
    ev.preventDefault()
    if (busyTabId === id) return
    deps.onClose(id)
  }

  function onTabListMouseDown(ev: MouseEvent): void {
    // Prevent middle-click autoscroll from swallowing the auxclick close.
    if (ev.button === 1 && tabFromEvent(ev) !== null) ev.preventDefault()
  }

  function onTabListKeyDown(ev: KeyboardEvent): void {
    if (destroyed) return
    if (ev.altKey || ev.ctrlKey || ev.metaKey) return
    const tab = tabFromEvent(ev)
    if (tab === null) return
    const id = tab.dataset.tabId
    if (id === undefined) return
    const tabs = getTabElements()
    const index = tabs.indexOf(tab)
    if (index === -1) return
    const onCloseButton = isCloseButtonTarget(ev)

    switch (ev.key) {
      case 'Enter':
      case ' ':
        if (onCloseButton) return
        ev.preventDefault()
        deps.onActivate(id)
        // If an environment synthesizes a click after keyboard activation,
        // swallow that click so onActivate is not fired twice.
        armClickSuppressionReset()
        return
      case 'Delete':
      case 'Backspace':
        ev.preventDefault()
        if (busyTabId === id) return
        deps.onClose(id)
        return
      case 'ArrowLeft':
      case 'ArrowRight': {
        ev.preventDefault()
        if (tabs.length === 0) return
        const delta = ev.key === 'ArrowRight' ? 1 : -1
        const nextIndex = (index + delta + tabs.length) % tabs.length
        const nextTab = tabs[nextIndex]
        const nextId = nextTab.dataset.tabId
        if (nextId === undefined) return
        activateAndFocus(nextId, nextTab)
        return
      }
      case 'Home':
      case 'End': {
        ev.preventDefault()
        const targetTab: HTMLElement | undefined =
          ev.key === 'Home' ? tabs[0] : tabs[tabs.length - 1]
        if (targetTab === undefined) return
        const targetId = targetTab.dataset.tabId
        if (targetId === undefined) return
        activateAndFocus(targetId, targetTab)
        return
      }
      default:
        return
    }
  }

  function onNewClick(): void {
    if (destroyed) return
    deps.onNew()
  }

  // --- pointer drag (reorder / detach) ---

  function armClickSuppressionReset(): void {
    suppressClick = true
    if (suppressClickTimer !== null) clearTimeout(suppressClickTimer)
    suppressClickTimer = setTimeout(() => {
      suppressClickTimer = null
      suppressClick = false
    }, 0)
  }

  function computeDrop(draggedId: string, clientX: number): { index: number; x: number | null } {
    const others = getTabElements().filter((el) => el.dataset.tabId !== draggedId)
    if (others.length === 0) return { index: 0, x: null }
    const rects = others.map((el) => el.getBoundingClientRect())
    let index = 0
    for (const rect of rects) {
      const mid = (rect.left + rect.right) / 2
      if (clientX > mid) index += 1
    }
    let x: number
    if (index === 0) {
      x = rects[0].left
    } else if (index === rects.length) {
      x = rects[rects.length - 1].right
    } else {
      x = (rects[index - 1].right + rects[index].left) / 2
    }
    return { index, x }
  }

  function updateDragIndicator(session: PointerSession, clientX: number): void {
    const { x } = computeDrop(session.id, clientX)
    if (x === null) {
      dropIndicator.hidden = true
      return
    }
    const stripRect = strip.getBoundingClientRect()
    dropIndicator.style.left = `${Math.round(x - stripRect.left)}px`
    dropIndicator.hidden = false
  }

  function isOutsideStrip(clientX: number, clientY: number): boolean {
    const rect = mount.getBoundingClientRect()
    return (
      clientX < rect.left - DETACH_MARGIN_PX ||
      clientX > rect.right + DETACH_MARGIN_PX ||
      clientY < rect.top - DETACH_MARGIN_PX ||
      clientY > rect.bottom + DETACH_MARGIN_PX
    )
  }

  function buildRelease(ev: PointerEvent, outsideStrip: boolean): TabDragRelease {
    return {
      screenX: Number.isFinite(ev.screenX) ? ev.screenX : ev.clientX,
      screenY: Number.isFinite(ev.screenY) ? ev.screenY : ev.clientY,
      clientX: ev.clientX,
      clientY: ev.clientY,
      outsideStrip,
    }
  }

  function cleanupPointerSession(session: PointerSession): void {
    session.tabEl.classList.remove('tab-dragging')
    strip.classList.remove('tab-strip-dragging')
    dropIndicator.hidden = true
    if (session.pointerId !== null && typeof session.tabEl.releasePointerCapture === 'function') {
      try {
        if (
          typeof session.tabEl.hasPointerCapture !== 'function' ||
          session.tabEl.hasPointerCapture(session.pointerId)
        ) {
          session.tabEl.releasePointerCapture(session.pointerId)
        }
      } catch {
        // Pointer capture may already be gone (element/pointer cancelled).
      }
    }
    document.removeEventListener('pointermove', onDocumentPointerMove)
    document.removeEventListener('pointerup', onDocumentPointerUp)
    document.removeEventListener('pointercancel', onDocumentPointerCancel)
    if (pointerSession === session) pointerSession = null
  }

  function onTabListPointerDown(ev: PointerEvent): void {
    if (destroyed || pointerSession !== null) return
    if (ev.button !== 0) return
    const tab = tabFromEvent(ev)
    if (tab === null) return
    const id = tab.dataset.tabId
    if (id === undefined) return
    if (busyTabId === id) return
    if (isCloseButtonTarget(ev)) return

    suppressClick = false
    if (suppressClickTimer !== null) {
      clearTimeout(suppressClickTimer)
      suppressClickTimer = null
    }

    const pointerId = typeof ev.pointerId === 'number' ? ev.pointerId : null
    pointerSession = {
      id,
      tabEl: tab,
      pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      active: false,
    }

    if (pointerId !== null && typeof tab.setPointerCapture === 'function') {
      try {
        tab.setPointerCapture(pointerId)
      } catch {
        // Synthetic / already-released pointers cannot be captured.
      }
    }
    document.addEventListener('pointermove', onDocumentPointerMove)
    document.addEventListener('pointerup', onDocumentPointerUp)
    document.addEventListener('pointercancel', onDocumentPointerCancel)
  }

  function onDocumentPointerMove(ev: PointerEvent): void {
    const session = pointerSession
    if (destroyed || session === null) return
    if (
      session.pointerId !== null &&
      typeof ev.pointerId === 'number' &&
      ev.pointerId !== session.pointerId
    ) {
      return
    }
    if (!session.active) {
      const dx = ev.clientX - session.startX
      const dy = ev.clientY - session.startY
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return
      session.active = true
      suppressClick = true
      session.tabEl.classList.add('tab-dragging')
      strip.classList.add('tab-strip-dragging')
    }
    updateDragIndicator(session, ev.clientX)
  }

  function onDocumentPointerUp(ev: PointerEvent): void {
    const session = pointerSession
    if (destroyed || session === null) return
    if (
      session.pointerId !== null &&
      typeof ev.pointerId === 'number' &&
      ev.pointerId !== session.pointerId
    ) {
      return
    }
    if (!session.active) {
      // Never passed the drag threshold: the browser's native click handles
      // activation, so do not double-fire onActivate here.
      cleanupPointerSession(session)
      flushDeferredRender()
      return
    }

    const outside = isOutsideStrip(ev.clientX, ev.clientY)
    const targetIndex = computeDrop(session.id, ev.clientX).index
    const release = buildRelease(ev, outside)
    try {
      if (outside) {
        if (deps.canMoveBetweenWindows()) deps.onDetach(session.id, release)
      } else {
        deps.onReorder(session.id, targetIndex)
      }
    } finally {
      cleanupPointerSession(session)
      if (!destroyed) armClickSuppressionReset()
      flushDeferredRender()
    }
  }

  function onDocumentPointerCancel(ev: PointerEvent): void {
    const session = pointerSession
    if (destroyed || session === null) return
    if (
      session.pointerId !== null &&
      typeof ev.pointerId === 'number' &&
      ev.pointerId !== session.pointerId
    ) {
      return
    }
    if (session.active) {
      suppressClick = false
      if (suppressClickTimer !== null) {
        clearTimeout(suppressClickTimer)
        suppressClickTimer = null
      }
    }
    cleanupPointerSession(session)
    flushDeferredRender()
  }

  // --- tab context menu ---

  function makeContextItem(
    label: string,
    action: string,
    onClick: () => void,
    opts: { disabled?: boolean; className?: string; title?: string } = {},
  ): HTMLButtonElement {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = opts.className !== undefined ? `tab-context-item ${opts.className}` : 'tab-context-item'
    btn.setAttribute('role', 'menuitem')
    btn.dataset.action = action
    btn.textContent = label
    if (opts.title !== undefined) btn.title = opts.title
    if (opts.disabled === true) btn.disabled = true
    btn.addEventListener('click', () => {
      if (btn.disabled) return
      onClick()
    })
    return btn
  }

  function positionContextMenu(menuState: ContextMenuState): void {
    if (contextMenu !== menuState) return
    const { menu, anchorX, anchorY } = menuState
    const viewportW = window.innerWidth || document.documentElement.clientWidth || 0
    const viewportH = window.innerHeight || document.documentElement.clientHeight || 0
    const rect = menu.getBoundingClientRect()
    let left = anchorX
    let top = anchorY
    if (viewportW > 0) left = Math.min(left, viewportW - rect.width - MENU_VIEWPORT_MARGIN_PX)
    if (viewportH > 0) top = Math.min(top, viewportH - rect.height - MENU_VIEWPORT_MARGIN_PX)
    left = Math.max(MENU_VIEWPORT_MARGIN_PX, left)
    top = Math.max(MENU_VIEWPORT_MARGIN_PX, top)
    menu.style.left = `${Math.round(left)}px`
    menu.style.top = `${Math.round(top)}px`
  }

  function renderWindowItems(menuState: ContextMenuState, windows: WindowInfo[]): void {
    const group = menuState.windowsGroup
    if (group === null || contextMenu !== menuState) return
    const hadFocusInGroup = group.contains(document.activeElement)
    group.removeAttribute('aria-busy')
    group.textContent = ''

    if (windows.length === 0) {
      group.appendChild(
        makeContextItem('No other windows', 'no-other-windows', () => {}, {
          disabled: true,
          className: 'tab-context-empty',
        }),
      )
      positionContextMenu(menuState)
      return
    }

    for (const win of windows) {
      const title = win.title.trim()
      const label = win.label.trim()
      const text = title !== '' ? title : label !== '' ? label : 'Window'
      group.appendChild(
        makeContextItem(
          text,
          'move-to-window',
          () => {
            closeContextMenu()
            deps.onMoveToWindow(menuState.tabId, win.label)
          },
          { title: label !== '' ? label : text },
        ),
      )
    }
    positionContextMenu(menuState)
    if (hadFocusInGroup) {
      const first = group.querySelector<HTMLButtonElement>('.tab-context-item:not(:disabled)')
      if (first !== null) focusElement(first)
    }
  }

  function onContextPointerDown(ev: Event): void {
    const current = contextMenu
    if (current === null) return
    const target = ev.target
    if (target instanceof Node && current.menu.contains(target)) return
    closeContextMenu()
  }

  function onContextClickOutside(ev: MouseEvent): void {
    const current = contextMenu
    if (current === null) return
    const target = ev.target
    if (target instanceof Node && current.menu.contains(target)) return
    closeContextMenu()
  }

  function onContextKeyDown(ev: KeyboardEvent): void {
    const current = contextMenu
    if (current === null) return
    if (ev.key === 'Escape') {
      ev.preventDefault()
      ev.stopPropagation()
      closeContextMenu(true)
      return
    }
    if (ev.key === 'Tab') {
      closeContextMenu(true)
      return
    }
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp' || ev.key === 'Home' || ev.key === 'End') {
      const items = Array.from(
        current.menu.querySelectorAll<HTMLButtonElement>('.tab-context-item:not(:disabled)'),
      )
      if (items.length === 0) return
      ev.preventDefault()
      const active = document.activeElement
      const currentIndex = items.indexOf(active as HTMLButtonElement)
      let nextIndex = 0
      if (ev.key === 'Home') nextIndex = 0
      else if (ev.key === 'End') nextIndex = items.length - 1
      else if (ev.key === 'ArrowDown') {
        nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length
      } else {
        nextIndex = currentIndex < 0 ? items.length - 1 : (currentIndex - 1 + items.length) % items.length
      }
      focusElement(items[nextIndex])
    }
  }

  function onWindowBlur(): void {
    closeContextMenu()
  }

  function onWindowResize(): void {
    closeContextMenu()
  }

  function onAnyScroll(ev: Event): void {
    const current = contextMenu
    if (current === null) return
    const target = ev.target
    if (target instanceof Node && current.menu.contains(target)) return
    closeContextMenu()
  }

  function attachContextGlobalListeners(): void {
    document.addEventListener('pointerdown', onContextPointerDown, true)
    document.addEventListener('mousedown', onContextPointerDown, true)
    document.addEventListener('click', onContextClickOutside, true)
    document.addEventListener('keydown', onContextKeyDown, true)
    window.addEventListener('blur', onWindowBlur)
    window.addEventListener('resize', onWindowResize)
    window.addEventListener('scroll', onAnyScroll, true)
  }

  function detachContextGlobalListeners(): void {
    document.removeEventListener('pointerdown', onContextPointerDown, true)
    document.removeEventListener('mousedown', onContextPointerDown, true)
    document.removeEventListener('click', onContextClickOutside, true)
    document.removeEventListener('keydown', onContextKeyDown, true)
    window.removeEventListener('blur', onWindowBlur)
    window.removeEventListener('resize', onWindowResize)
    window.removeEventListener('scroll', onAnyScroll, true)
  }

  function closeContextMenu(restoreFocus = false): void {
    const current = contextMenu
    if (current === null) return
    contextMenu = null
    contextGeneration += 1
    detachContextGlobalListeners()
    current.menu.remove()

    if (renderPending) renderFromStore()

    if (restoreFocus && !destroyed) {
      if (current.previousFocus !== null && current.previousFocus.isConnected) {
        focusElement(current.previousFocus)
      } else {
        const tab = findTabEl(current.tabId)
        if (tab !== null) focusElement(tab)
      }
    }
  }

  function openContextMenu(tabId: string, ev: MouseEvent, tabEl: HTMLElement): void {
    closeContextMenu()
    const generation = ++contextGeneration

    let anchorX = ev.clientX
    let anchorY = ev.clientY
    if (anchorX === 0 && anchorY === 0) {
      const rect = tabEl.getBoundingClientRect()
      anchorX = rect.left + 12
      anchorY = rect.bottom
    }
    const screenX = Number.isFinite(ev.screenX) ? ev.screenX : anchorX
    const screenY = Number.isFinite(ev.screenY) ? ev.screenY : anchorY
    const canMove = deps.canMoveBetweenWindows()
    const isBusy = busyTabId === tabId
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null

    const menu = document.createElement('div')
    menu.className = 'tab-context-menu'
    menu.setAttribute('role', 'menu')
    menu.setAttribute('aria-label', 'Tab actions')

    const menuState: ContextMenuState = {
      tabId,
      menu,
      anchorX,
      anchorY,
      previousFocus,
      windowsGroup: null,
    }

    menu.appendChild(
      makeContextItem('New tab', 'new-tab', () => {
        closeContextMenu()
        deps.onNew()
      }),
    )
    menu.appendChild(
      makeContextItem(
        'Close tab',
        'close-tab',
        () => {
          closeContextMenu()
          deps.onClose(tabId)
        },
        { disabled: isBusy },
      ),
    )

    const separator = document.createElement('div')
    separator.className = 'tab-context-separator'
    separator.setAttribute('role', 'separator')
    menu.appendChild(separator)

    menu.appendChild(
      makeContextItem(
        'Move to New Window',
        'move-new-window',
        () => {
          closeContextMenu()
          if (deps.onMoveToNewWindow !== undefined) {
            deps.onMoveToNewWindow(tabId)
          } else {
            deps.onDetach(tabId, {
              screenX,
              screenY,
              clientX: anchorX,
              clientY: anchorY,
              outsideStrip: true,
            })
          }
        },
        { disabled: !canMove || isBusy },
      ),
    )

    if (canMove) {
      const label = document.createElement('div')
      label.className = 'tab-context-label'
      label.id = `tab-context-windows-label-${generation}`
      label.textContent = 'Move to Window'

      const group = document.createElement('div')
      group.className = 'tab-context-windows'
      group.setAttribute('role', 'group')
      group.setAttribute('aria-labelledby', label.id)

      if (isBusy) {
        group.appendChild(
          makeContextItem('Unavailable while transferring', 'move-unavailable', () => {}, {
            disabled: true,
            className: 'tab-context-empty',
          }),
        )
      } else {
        group.setAttribute('aria-busy', 'true')
        group.appendChild(
          makeContextItem('Loading windows\u2026', 'move-loading', () => {}, {
            disabled: true,
            className: 'tab-context-empty',
          }),
        )
      }
      menu.append(label, group)
      menuState.windowsGroup = group
    }

    contextMenu = menuState
    mount.appendChild(menu)
    attachContextGlobalListeners()
    positionContextMenu(menuState)

    const firstItem = menu.querySelector<HTMLButtonElement>('.tab-context-item:not(:disabled)')
    if (firstItem !== null) focusElement(firstItem)

    if (canMove && !isBusy) {
      let request: Promise<WindowInfo[]>
      try {
        request = Promise.resolve(deps.listWindows())
      } catch {
        request = Promise.reject(new Error('listWindows failed'))
      }
      request.then(
        (wins) => {
          if (destroyed || contextMenu !== menuState || generation !== contextGeneration) return
          renderWindowItems(menuState, Array.isArray(wins) ? wins : [])
        },
        () => {
          if (destroyed || contextMenu !== menuState || generation !== contextGeneration) return
          renderWindowItems(menuState, [])
        },
      )
    }
  }

  function onTabListContextMenu(ev: MouseEvent): void {
    if (destroyed) return
    const tab = tabFromEvent(ev)
    if (tab === null) return
    const id = tab.dataset.tabId
    if (id === undefined) return
    ev.preventDefault()
    openContextMenu(id, ev, tab)
  }

  // --- listeners + initial render ---

  tablist.addEventListener('click', onTabListClick)
  tablist.addEventListener('auxclick', onTabListAuxClick)
  tablist.addEventListener('mousedown', onTabListMouseDown)
  tablist.addEventListener('keydown', onTabListKeyDown)
  tablist.addEventListener('pointerdown', onTabListPointerDown)
  tablist.addEventListener('contextmenu', onTabListContextMenu)
  newButton.addEventListener('click', onNewClick)

  renderFromStore()
  const unsubscribe = deps.subscribe(() => {
    if (destroyed) return
    renderFromStore()
  })

  // --- public API ---

  function destroy(): void {
    if (destroyed) return
    destroyed = true

    unsubscribe()

    if (suppressClickTimer !== null) {
      clearTimeout(suppressClickTimer)
      suppressClickTimer = null
    }
    suppressClick = false

    const session = pointerSession
    if (session !== null) cleanupPointerSession(session)

    closeContextMenu()

    tablist.removeEventListener('click', onTabListClick)
    tablist.removeEventListener('auxclick', onTabListAuxClick)
    tablist.removeEventListener('mousedown', onTabListMouseDown)
    tablist.removeEventListener('keydown', onTabListKeyDown)
    tablist.removeEventListener('pointerdown', onTabListPointerDown)
    tablist.removeEventListener('contextmenu', onTabListContextMenu)
    newButton.removeEventListener('click', onNewClick)

    renderPending = false
    pointerSession = null
    mount.textContent = ''
  }

  function setBusyTab(id: string | null): void {
    if (destroyed) return
    busyTabId = id
    applyBusyState()
  }

  function focusActive(): void {
    if (destroyed) return
    const state = deps.getState()
    const tabs = getTabElements()
    const el = findTabEl(state.activeId) ?? (tabs.length > 0 ? tabs[0] : null)
    if (el !== null) {
      focusElement(el)
      scrollIntoViewNearest(el)
    }
  }

  return { destroy, setBusyTab, focusActive }
}
