// @vitest-environment jsdom
// Linux WebKitGTK can settle wheel scrolls on half-pixel offsets, blurring
// text. These tests cover UA detection and the settle-after-scroll nudge that
// forces scrolled elements back onto whole CSS pixels.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SCROLL_SETTLE_MS, installScrollSnapping, isWebKitGtk } from '../src/editor/scrollSnap'

interface HarnessOptions {
  scrollTop?: number
  scrollLeft?: number
  scrollHeight?: number
  clientHeight?: number
  scrollWidth?: number
  clientWidth?: number
}

interface ScrollHarness {
  root: HTMLDivElement
  el: HTMLDivElement
  topWrites: number[]
  leftWrites: number[]
  setRawTop(value: number): void
  setRawLeft(value: number): void
  getRawTop(): number
  getRawLeft(): number
  scrollEvent(): void
}

/**
 * Mirrors the observed WebKitGTK scroll semantics: the getter returns the
 * rounded offset, and the setter is a no-op when assigning that rounded value
 * back (because WebKitGTK still holds the x.5 internal offset).
 */
function createHarness(options: HarnessOptions = {}): ScrollHarness {
  let rawTop = options.scrollTop ?? 0
  let rawLeft = options.scrollLeft ?? 0
  const topWrites: number[] = []
  const leftWrites: number[] = []

  const root = document.createElement('div')
  const el = document.createElement('div')
  root.appendChild(el)
  document.body.appendChild(root)

  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => Math.round(rawTop),
    set: (value: number) => {
      topWrites.push(value)
      if (value !== Math.round(rawTop)) rawTop = value
    },
  })
  Object.defineProperty(el, 'scrollLeft', {
    configurable: true,
    get: () => Math.round(rawLeft),
    set: (value: number) => {
      leftWrites.push(value)
      if (value !== Math.round(rawLeft)) rawLeft = value
    },
  })
  Object.defineProperty(el, 'scrollHeight', {
    configurable: true,
    value: options.scrollHeight ?? 1000,
  })
  Object.defineProperty(el, 'clientHeight', {
    configurable: true,
    value: options.clientHeight ?? 200,
  })
  Object.defineProperty(el, 'scrollWidth', {
    configurable: true,
    value: options.scrollWidth ?? 200,
  })
  Object.defineProperty(el, 'clientWidth', {
    configurable: true,
    value: options.clientWidth ?? 200,
  })

  return {
    root,
    el,
    topWrites,
    leftWrites,
    setRawTop: (value: number) => {
      rawTop = value
    },
    setRawLeft: (value: number) => {
      rawLeft = value
    },
    getRawTop: () => rawTop,
    getRawLeft: () => rawLeft,
    // Scroll events do not bubble; dispatch on the child so the capture-phase
    // listener on the root observes it.
    scrollEvent: () => {
      el.dispatchEvent(new Event('scroll'))
    },
  }
}

const disposers: Array<() => void> = []

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.textContent = ''
  vi.useRealTimers()
})

describe('isWebKitGtk', () => {
  const cases: Array<{ label: string; ua: string; expected: boolean }> = [
    {
      label: 'real Notedown Tauri WebKitGTK UA',
      ua: 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/60.5 Safari/605.1.15',
      expected: true,
    },
    {
      label: 'jsdom UA',
      ua: 'Mozilla/5.0 (linux) AppleWebKit/537.36 (KHTML, like Gecko) jsdom/30.0.1',
      expected: false,
    },
    {
      label: 'Chrome on Linux',
      ua: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      expected: false,
    },
    {
      label: 'Firefox on Linux',
      ua: 'Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0',
      expected: false,
    },
    {
      label: 'Safari on macOS',
      ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
      expected: false,
    },
    {
      label: 'Chrome on Android',
      ua: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
      expected: false,
    },
  ]

  it.each(cases)('$label is $expected', ({ ua, expected }) => {
    expect(isWebKitGtk(ua)).toBe(expected)
  })

  it('defaults to navigator.userAgent', () => {
    expect(isWebKitGtk()).toBe(false)
  })
})

describe('installScrollSnapping', () => {
  it('snaps a fractional vertical offset to an integer after the settle delay', () => {
    const h = createHarness({ scrollTop: 100.5 })
    const dispose = installScrollSnapping(h.root)
    disposers.push(dispose)

    h.scrollEvent()
    vi.advanceTimersByTime(SCROLL_SETTLE_MS - 1)
    expect(h.topWrites).toEqual([])

    vi.advanceTimersByTime(1)
    // Rounded target is 101; the nudge writes 102 first so WebKitGTK leaves
    // the x.5 internal offset, then settles back on 101.
    expect(h.topWrites).toEqual([102, 101])
    expect(h.getRawTop()).toBe(101)
    expect(h.leftWrites).toEqual([])
  })

  it('resets the debounce on each new scroll event', () => {
    const h = createHarness({ scrollTop: 100.5 })
    const dispose = installScrollSnapping(h.root)
    disposers.push(dispose)

    h.scrollEvent()
    vi.advanceTimersByTime(SCROLL_SETTLE_MS - 20)
    h.setRawTop(120.5)
    h.scrollEvent()
    vi.advanceTimersByTime(SCROLL_SETTLE_MS - 1)
    expect(h.topWrites).toEqual([])

    vi.advanceTimersByTime(1)
    expect(h.topWrites).toEqual([122, 121])
    expect(h.getRawTop()).toBe(121)
  })

  it('ignores self-generated scroll notifications at the snapped position', () => {
    const h = createHarness({ scrollTop: 100.5 })
    const dispose = installScrollSnapping(h.root)
    disposers.push(dispose)

    h.scrollEvent()
    vi.advanceTimersByTime(SCROLL_SETTLE_MS)
    expect(h.topWrites).toEqual([102, 101])

    // Our own writes make WebKitGTK emit scroll notifications while the
    // element sits at the snapped position; ignore them without rescheduling.
    h.scrollEvent()
    h.scrollEvent()
    vi.advanceTimersByTime(SCROLL_SETTLE_MS * 5)
    expect(h.topWrites).toEqual([102, 101])
  })

  it('snaps again after a subsequent real scroll', () => {
    const h = createHarness({ scrollTop: 100.5 })
    const dispose = installScrollSnapping(h.root)
    disposers.push(dispose)

    h.scrollEvent()
    vi.advanceTimersByTime(SCROLL_SETTLE_MS)
    expect(h.topWrites).toEqual([102, 101])

    h.topWrites.length = 0
    h.setRawTop(200.5)
    h.scrollEvent()
    vi.advanceTimersByTime(SCROLL_SETTLE_MS)
    expect(h.topWrites).toEqual([202, 201])
    expect(h.getRawTop()).toBe(201)
  })

  it('snaps the horizontal axis too', () => {
    const h = createHarness({
      scrollTop: 0,
      scrollLeft: 50.5,
      scrollHeight: 200,
      clientHeight: 200,
      scrollWidth: 1000,
      clientWidth: 200,
    })
    const dispose = installScrollSnapping(h.root)
    disposers.push(dispose)

    h.scrollEvent()
    vi.advanceTimersByTime(SCROLL_SETTLE_MS)
    expect(h.leftWrites).toEqual([52, 51])
    expect(h.getRawLeft()).toBe(51)
    expect(h.topWrites).toEqual([])
  })

  it('does not write when there is no overflow', () => {
    const h = createHarness({
      scrollTop: 50.5,
      scrollLeft: 10.5,
      scrollHeight: 200,
      clientHeight: 200,
      scrollWidth: 200,
      clientWidth: 200,
    })
    const dispose = installScrollSnapping(h.root)
    disposers.push(dispose)

    h.scrollEvent()
    vi.advanceTimersByTime(SCROLL_SETTLE_MS)
    expect(h.topWrites).toEqual([])
    expect(h.leftWrites).toEqual([])
    expect(h.getRawTop()).toBe(50.5)
    expect(h.getRawLeft()).toBe(10.5)
  })

  it('uses [max - 1, max] when the target is the clamped bottom edge', () => {
    // scrollHeight 700 - clientHeight 200 = max 500.
    const h = createHarness({ scrollTop: 500, scrollHeight: 700, clientHeight: 200 })
    const dispose = installScrollSnapping(h.root)
    disposers.push(dispose)

    h.scrollEvent()
    vi.advanceTimersByTime(SCROLL_SETTLE_MS)
    expect(h.topWrites).toEqual([499, 500])
    expect(h.getRawTop()).toBe(500)
  })

  it('skips negative rubber-band overscroll', () => {
    const h = createHarness({ scrollTop: -10 })
    const dispose = installScrollSnapping(h.root)
    disposers.push(dispose)

    h.scrollEvent()
    vi.advanceTimersByTime(SCROLL_SETTLE_MS)
    expect(h.topWrites).toEqual([])
    expect(h.getRawTop()).toBe(-10)
  })

  it('skips overscroll beyond the clamped end', () => {
    const h = createHarness({ scrollTop: 900, scrollHeight: 1000, clientHeight: 200 })
    const dispose = installScrollSnapping(h.root)
    disposers.push(dispose)

    h.scrollEvent()
    vi.advanceTimersByTime(SCROLL_SETTLE_MS)
    expect(h.topWrites).toEqual([])
    expect(h.getRawTop()).toBe(900)
  })

  it('clears pending timers and ignores later events after dispose', () => {
    const h = createHarness({ scrollTop: 100.5 })
    const dispose = installScrollSnapping(h.root)
    disposers.push(dispose)

    h.scrollEvent()
    vi.advanceTimersByTime(SCROLL_SETTLE_MS - 10)
    dispose()
    vi.advanceTimersByTime(SCROLL_SETTLE_MS * 3)
    expect(h.topWrites).toEqual([])

    h.scrollEvent()
    vi.advanceTimersByTime(SCROLL_SETTLE_MS * 3)
    expect(h.topWrites).toEqual([])
    expect(h.getRawTop()).toBe(100.5)
  })

  it('allows dispose to be called more than once', () => {
    const h = createHarness({ scrollTop: 100.5 })
    const dispose = installScrollSnapping(h.root)
    disposers.push(dispose)

    h.scrollEvent()
    vi.advanceTimersByTime(SCROLL_SETTLE_MS - 10)
    expect(() => {
      dispose()
      dispose()
    }).not.toThrow()
    vi.advanceTimersByTime(SCROLL_SETTLE_MS * 2)
    expect(h.topWrites).toEqual([])
  })
})
