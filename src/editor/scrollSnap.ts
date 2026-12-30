/**
 * Scroll settling for Linux WebKitGTK (Tauri) webviews.
 *
 * WebKitGTK's wheel-scroll step is `pow(webViewHeight, 2/3)` truncated to an
 * integer, multiplied by the Wayland wheel-tick fraction (1.5). At a maximized
 * window (inner height 988px) that is `99 * 1.5 = 148.5` CSS px. Alternating
 * wheel steps therefore land on .5 CSS-pixel scroll offsets, and WebKitGTK
 * rasterises text off the pixel grid when the offset is fractional — text
 * looks blurry.
 *
 * Smooth-scroll animation contributes to the problem too, but even with native
 * animation disabled the half-pixel settle remains. Native scrolling is left
 * untouched: once scrolling settles (no scroll events for SCROLL_SETTLE_MS),
 * each scrolled element is forced back to a whole CSS-pixel offset.
 *
 * Why the 1px nudge-back is required: WebKitGTK's scroll getter rounds x.5 to
 * an integer, and assigning that rounded value back is a no-op because it
 * matches the getter, leaving the internal offset at x.5. Writing `target + 1`
 * first (or `target - 1` at the clamped maximum) forces WebKitGTK to move off
 * the fractional offset, and writing the integer `target` afterwards leaves it
 * on the pixel grid.
 */

/** Quiet period after the last scroll event before snapping to whole pixels. */
export const SCROLL_SETTLE_MS = 80

/**
 * True for WebKitGTK/WPE-style Linux WebKit user agents (the Notedown Tauri
 * Linux webview). Chrome/Chromium/Edge/Opera and Android WebViews are excluded,
 * as are Linux Firefox and macOS Safari. jsdom omits the `Safari/` token, so it
 * is excluded as well.
 */
export function isWebKitGtk(userAgent?: string): boolean {
  const ua = userAgent ?? (typeof navigator === 'undefined' ? '' : navigator.userAgent)
  if (!/\blinux\b/i.test(ua)) return false
  if (!ua.includes('AppleWebKit/')) return false
  if (!ua.includes('Safari/')) return false
  if (/Chrome\/|Chromium\/|Edg\/|OPR\/|Android/.test(ua)) return false
  return true
}

interface ScrollSnapState {
  timer: ReturnType<typeof setTimeout> | null
  snappedTop: number | null
  snappedLeft: number | null
}

/**
 * Force one scroll axis back onto whole CSS pixels using the WebKitGTK
 * nudge-back trick. Skips axes with no overflow and transient rubber-band
 * overscroll (negative or past the clamped end).
 */
function snapAxis(el: HTMLElement, axis: 'top' | 'left'): void {
  const overflows =
    axis === 'top' ? el.scrollHeight > el.clientHeight : el.scrollWidth > el.clientWidth
  if (!overflows) return

  const max =
    axis === 'top' ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth
  const position = axis === 'top' ? el.scrollTop : el.scrollLeft
  // Rubber-band overscroll is transient and settles on its own; never fight it.
  if (position < 0 || position > max) return

  const target = Math.round(position)
  // At the clamped maximum, target + 1 would simply be clamped away; nudge
  // backwards instead so the first write actually differs from the current
  // (possibly fractional) internal offset.
  const nudge = target < max ? target + 1 : target - 1
  if (axis === 'top') {
    el.scrollTop = nudge
    el.scrollTop = target
  } else {
    el.scrollLeft = nudge
    el.scrollLeft = target
  }
}

/**
 * Install settle-on-whole-pixel scroll snapping beneath `root`.
 *
 * `root` may be a `Document` (the app shell) or an `HTMLElement` (an embed
 * root). Scroll events do not bubble, so the listener runs in the capture
 * phase to observe descendants' scroll targets. Callers gate installation with
 * {@link isWebKitGtk}; this helper deliberately performs no platform checks
 * itself. Returns an idempotent disposer.
 */
export function installScrollSnapping(root: Document | HTMLElement): () => void {
  const states = new WeakMap<HTMLElement, ScrollSnapState>()
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>()
  let disposed = false

  const getState = (el: HTMLElement): ScrollSnapState => {
    let state = states.get(el)
    if (state === undefined) {
      state = { timer: null, snappedTop: null, snappedLeft: null }
      states.set(el, state)
    }
    return state
  }

  const snap = (el: HTMLElement, state: ScrollSnapState): void => {
    if (disposed) return
    snapAxis(el, 'top')
    snapAxis(el, 'left')
    // Record the post-snap integer getter values even when an axis was skipped
    // so the scroll notifications WebKitGTK emits for our own writes are
    // recognised and ignored instead of re-arming the timer.
    state.snappedTop = Math.round(el.scrollTop)
    state.snappedLeft = Math.round(el.scrollLeft)
  }

  const onScroll = (event: Event): void => {
    if (disposed) return
    const target = event.target
    if (!(target instanceof HTMLElement)) return
    const state = getState(target)

    // WebKitGTK may fire one or more scroll events for our nudge writes. While
    // the element still sits at the post-snap position, those are our own
    // notifications — ignore them without rescheduling so we cannot loop.
    if (
      state.snappedTop !== null &&
      target.scrollTop === state.snappedTop &&
      target.scrollLeft === state.snappedLeft
    ) {
      return
    }

    // Any other scroll event is real native scrolling: drop the loop-guard
    // markers and restart the settle debounce for this element.
    state.snappedTop = null
    state.snappedLeft = null
    if (state.timer !== null) {
      clearTimeout(state.timer)
      pendingTimers.delete(state.timer)
      state.timer = null
    }
    const timer = setTimeout(() => {
      pendingTimers.delete(timer)
      state.timer = null
      if (disposed) return
      snap(target, state)
    }, SCROLL_SETTLE_MS)
    state.timer = timer
    pendingTimers.add(timer)
  }

  root.addEventListener('scroll', onScroll, true)

  return () => {
    if (disposed) return
    disposed = true
    root.removeEventListener('scroll', onScroll, true)
    for (const timer of pendingTimers) {
      clearTimeout(timer)
    }
    pendingTimers.clear()
  }
}
