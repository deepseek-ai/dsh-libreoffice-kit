/** Geometry-only painter for a receiver-owned Windows child window. */
import type { NativeCapture, NativeWindowBridge, NativeWindowGeometry, NativeWindowRect } from './types.ts'

/** A DOM placeholder; all pixels and presentation resources stay in the native receiver. */
export interface NativeWindowPainter<Id extends string = string> {
  readonly backend: 'native-window'
  readonly canvas: HTMLCanvasElement
  /** Temporarily hide the child while HTML controls overlap it. */
  setVisible(visible: boolean): void
  /** Read the retained native image on demand. */
  capture(): Promise<NativeCapture<Id>>
  /** Remove geometry observers and await the final hide request. */
  dispose(): Promise<void>
}

function geometry(canvas: HTMLCanvasElement, visible: boolean): NativeWindowGeometry {
  const rect = canvas.getBoundingClientRect()
  let left = Math.max(0, rect.left), top = Math.max(0, rect.top)
  let right = Math.min(window.innerWidth, rect.right), bottom = Math.min(window.innerHeight, rect.bottom)
  let element: Element = canvas
  for (;;) {
    // Chromium resolves fixed containing blocks, including transform, filter and containment.
    const parent: Element | null = element instanceof HTMLElement && getComputedStyle(element).position === 'fixed'
      ? element.offsetParent
      : element.parentElement
    if (parent === null) break
    const style = getComputedStyle(parent)
    const bounds = parent.getBoundingClientRect()
    if (/^(auto|scroll|hidden|clip)$/.test(style.overflowX)) {
      left = Math.max(left, bounds.left + parent.clientLeft)
      right = Math.min(right, bounds.left + parent.clientLeft + parent.clientWidth)
    }
    if (/^(auto|scroll|hidden|clip)$/.test(style.overflowY)) {
      top = Math.max(top, bounds.top + parent.clientTop)
      bottom = Math.min(bottom, bounds.top + parent.clientTop + parent.clientHeight)
    }
    element = parent
  }
  const scale = window.devicePixelRatio
  const physical = (x: number, y: number, width: number, height: number): NativeWindowRect => ({
    x: Math.round(x * scale), y: Math.round(y * scale),
    width: Math.max(0, Math.round((x + width) * scale) - Math.round(x * scale)),
    height: Math.max(0, Math.round((y + height) * scale) - Math.round(y * scale)),
  })
  return {
    ...physical(rect.left, rect.top, rect.width, rect.height),
    clip: physical(left, top, Math.max(0, right - left), Math.max(0, bottom - top)),
    visible: visible && canvas.isConnected && !document.hidden && right > left && bottom > top,
  }
}

/**
 * Observe placement without allocating a canvas context or scheduling animation frames.
 * @param viewId - Receiver-owned native window.
 * @param bridge - Owning renderer's authorized provider.
 * @param canvas - Mounted placeholder whose rectangular visible area belongs to the native window.
 * @returns Observer owner; dispose before removing the placeholder.
 */
export function createNativeWindowPainter<Id extends string = string>(
  viewId: Id, bridge: NativeWindowBridge<Id>, canvas: HTMLCanvasElement,
): NativeWindowPainter<Id> {
  let closed = false, failed = false, visible = true, intersecting = false
  let pending: NativeWindowGeometry | undefined
  let running: Promise<void> | undefined
  let disposal: Promise<void> | undefined
  let previous: string | undefined
  const flush = (): Promise<void> => {
    if (running !== undefined) return running
    running = (async () => {
      while (pending !== undefined) {
        const next = pending
        pending = undefined
        await bridge.setGeometry(viewId, next)
      }
    })().catch((_error: unknown) => {
      // The bridge reports terminal receiver failures through its error subscription.
      failed = true
      pending = undefined
    }).finally(() => {
      running = undefined
      if (pending !== undefined) void flush()
    })
    return running
  }
  const update = (): void => {
    if (closed || failed) return
    const next = geometry(canvas, visible && intersecting)
    const key = JSON.stringify(next)
    if (key === previous) return
    previous = key
    pending = next
    void flush()
  }
  const resize = new ResizeObserver(update)
  for (let element: HTMLElement | null = canvas; element !== null; element = element.parentElement) resize.observe(element)
  const intersection = new IntersectionObserver((entries) => {
    const entry = entries.at(-1)
    if (entry !== undefined) intersecting = entry.isIntersecting
    update()
  })
  intersection.observe(canvas)
  let resolution = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
  const scaleChanged = (): void => {
    resolution.removeEventListener('change', scaleChanged)
    resolution = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
    resolution.addEventListener('change', scaleChanged)
    update()
  }
  resolution.addEventListener('change', scaleChanged)
  window.addEventListener('resize', update)
  window.addEventListener('scroll', update, true)
  document.addEventListener('visibilitychange', update)
  const stopErrors = bridge.onError(viewId, () => { failed = true; pending = undefined })
  update()
  return {
    backend: 'native-window', canvas,
    setVisible(value) { visible = value; update() },
    capture: () => bridge.captureWindow(viewId),
    async dispose() {
      if (disposal !== undefined) return disposal
      closed = true
      resize.disconnect(); intersection.disconnect(); stopErrors()
      resolution.removeEventListener('change', scaleChanged)
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
      document.removeEventListener('visibilitychange', update)
      if (!failed) pending = geometry(canvas, false)
      disposal = (async () => {
        while (running !== undefined || pending !== undefined) await flush()
      })()
      return disposal
    },
  }
}
