// @vitest-environment jsdom
/** Child-window placement and capture never acquire a JavaScript image lease. */
import { afterEach, expect, test, vi } from 'vitest'
import { NativeFrameDisplay } from '../browser/display.ts'
import { createNativeWindowPainter } from '../browser/window-painter.ts'
import type { NativeWindowBridge } from '../browser/types.ts'

const viewId = 'window-view'
const displays = new Set<NativeFrameDisplay>()
afterEach(async () => {
  try { await Promise.all([...displays].map(display => display.dispose())) }
  finally { displays.clear(); document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals() }
})

async function fixture() {
  const rect = new DOMRect(10, 20, 100, 50)
  const canvas = document.createElement('canvas')
  const parent = document.createElement('div')
  parent.style.overflowX = 'hidden'
  document.body.append(parent)
  vi.spyOn(canvas, 'getBoundingClientRect').mockImplementation(() => rect)
  vi.spyOn(parent, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 80, 100))
  vi.spyOn(parent, 'clientWidth', 'get').mockReturnValue(80)
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(2)
  const context = vi.spyOn(canvas, 'getContext')
  const raf = vi.spyOn(window, 'requestAnimationFrame')
  let intersect: (empty?: boolean) => void = () => {}
  const disconnected = vi.fn()
  class Intersection implements IntersectionObserver {
    readonly root = null
    readonly rootMargin = '0px'
    readonly scrollMargin = '0px'
    readonly thresholds = [0]
    constructor(callback: IntersectionObserverCallback) {
      intersect = (empty = false) => { callback(empty ? [] : [{ target: canvas, boundingClientRect: rect, rootBounds: rect,
        intersectionRect: rect, isIntersecting: true, intersectionRatio: 1, time: 0 }], this) }
    }
    observe() {}
    unobserve() {}
    disconnect() { disconnected('intersection') }
    takeRecords() { return [] }
  }
  class Resize implements ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() { disconnected('resize') }
  }
  vi.stubGlobal('IntersectionObserver', Intersection)
  vi.stubGlobal('ResizeObserver', Resize)
  const resolutions: EventTarget[] = []
  vi.stubGlobal('matchMedia', () => { const media = new EventTarget(); resolutions.push(media); return media })
  const bridge = {
    setGeometry: vi.fn<NativeWindowBridge['setGeometry']>(async () => {}),
    captureWindow: vi.fn<NativeWindowBridge['captureWindow']>(),
    onPresented: vi.fn(() => vi.fn()),
    onError: vi.fn<NativeWindowBridge['onError']>(() => vi.fn()),
    setViewport: vi.fn(),
    input: vi.fn(),
    cancelInput: vi.fn(),
    close: vi.fn(),
    onFrame: vi.fn(),
    onCaptureRequest: vi.fn(),
  }
  const display = await NativeFrameDisplay.createWindow(viewId, bridge, (element) => { parent.append(element) }, () => canvas)
  displays.add(display)
  intersect()
  await vi.waitFor(() => { expect(bridge.setGeometry.mock.calls.at(-1)?.[1].visible).toBe(true) })
  return { display, bridge, rect, canvas, parent, context, raf, disconnected, resolutions, intersect }
}

test('tracks physical bounds and rectangular clipping without rasterization or frame pacing', async () => {
  const f = await fixture()
  expect(f.display.backend).toBe('native-window')
  expect(f.bridge.setGeometry).toHaveBeenLastCalledWith(viewId, {
    x: 20, y: 40, width: 200, height: 100,
    clip: { x: 20, y: 40, width: 140, height: 100 }, visible: true,
  })
  f.rect.y = 30
  window.dispatchEvent(new Event('scroll'))
  await vi.waitFor(() => { expect(f.bridge.setGeometry.mock.calls.at(-1)?.[1].y).toBe(60) })
  expect(f.bridge.setViewport).not.toHaveBeenCalled()
  expect(f.bridge.onFrame).not.toHaveBeenCalled()
  expect(f.context).not.toHaveBeenCalled()
  expect(f.raf).not.toHaveBeenCalled()
})

test.each(['canvas', 'parent'] as const)('viewport-fixed %s escapes the surrounding sidebar clip', async (target) => {
  const f = await fixture()
  const fixed = f[target]
  fixed.style.position = 'fixed'
  vi.spyOn(fixed, 'offsetParent', 'get').mockReturnValue(null)
  if (target === 'parent') f.parent.style.overflowX = 'visible'
  const sidebar = document.createElement('div')
  sidebar.style.overflowX = 'hidden'
  f.parent.before(sidebar)
  sidebar.append(f.parent)
  vi.spyOn(sidebar, 'getBoundingClientRect').mockReturnValue(new DOMRect(60, 0, 30, 100))
  vi.spyOn(sidebar, 'clientWidth', 'get').mockReturnValue(30)
  window.dispatchEvent(new Event('resize'))
  await vi.waitFor(() => {
    expect(f.bridge.setGeometry.mock.calls.at(-1)?.[1].clip).toEqual({ x: 20, y: 40, width: 200, height: 100 })
  })
})

test('fixed content keeps clipping from its containing block and its own descendants', async () => {
  const f = await fixture()
  const fixed = document.createElement('div')
  fixed.style.position = 'fixed'
  const containing = document.createElement('div')
  containing.style.transform = 'translateX(0)'
  containing.style.overflowX = 'hidden'
  document.body.append(containing)
  containing.append(f.parent)
  f.parent.append(fixed)
  fixed.append(f.canvas)
  vi.spyOn(fixed, 'offsetParent', 'get').mockReturnValue(containing)
  vi.spyOn(containing, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 0, 60, 100))
  vi.spyOn(containing, 'clientWidth', 'get').mockReturnValue(60)
  window.dispatchEvent(new Event('resize'))
  await vi.waitFor(() => {
    expect(f.bridge.setGeometry.mock.calls.at(-1)?.[1].clip).toEqual({ x: 80, y: 40, width: 120, height: 100 })
  })
  fixed.style.overflowX = 'hidden'
  vi.spyOn(fixed, 'getBoundingClientRect').mockReturnValue(new DOMRect(50, 0, 40, 100))
  vi.spyOn(fixed, 'clientWidth', 'get').mockReturnValue(40)
  window.dispatchEvent(new Event('scroll'))
  await vi.waitFor(() => {
    expect(f.bridge.setGeometry.mock.calls.at(-1)?.[1].clip).toEqual({ x: 100, y: 40, width: 80, height: 100 })
  })
})

test('hides for HTML controls and disposal, then detaches every geometry observer', async () => {
  const f = await fixture()
  f.display.setWindowVisible(false)
  await vi.waitFor(() => { expect(f.bridge.setGeometry.mock.calls.at(-1)?.[1].visible).toBe(false) })
  f.display.setWindowVisible(true)
  await vi.waitFor(() => { expect(f.bridge.setGeometry.mock.calls.at(-1)?.[1].visible).toBe(true) })
  await f.display.dispose()
  expect(f.disconnected.mock.calls).toEqual([['resize'], ['intersection']])
  expect(f.bridge.setGeometry.mock.calls.at(-1)?.[1].visible).toBe(false)
  const calls = f.bridge.setGeometry.mock.calls.length
  window.dispatchEvent(new Event('scroll'))
  window.dispatchEvent(new Event('resize'))
  f.resolutions[0]!.dispatchEvent(new Event('change'))
  expect(f.bridge.setGeometry).toHaveBeenCalledTimes(calls)
})

test('coalesces placement behind one IPC and waits for the final hide during disposal', async () => {
  const f = await fixture()
  const pending = Promise.withResolvers<undefined>()
  f.bridge.setGeometry.mockImplementationOnce(() => pending.promise)
  f.rect.y = 31
  window.dispatchEvent(new Event('scroll'))
  f.rect.y = 32
  window.dispatchEvent(new Event('scroll'))
  f.rect.y = 33
  window.dispatchEvent(new Event('scroll'))
  const before = f.bridge.setGeometry.mock.calls.length
  let disposed = false
  const operation = f.display.dispose().then(() => { disposed = true })
  let disposedAgain = false
  const repeated = f.display.dispose().then(() => { disposedAgain = true })
  try {
    await Promise.resolve()
    expect(disposed).toBe(false)
    expect(disposedAgain).toBe(false)
    await Promise.resolve()
    expect(disposedAgain).toBe(false)
  }
  finally { pending.resolve(undefined); await Promise.all([operation, repeated]) }
  expect(f.bridge.setGeometry).toHaveBeenCalledTimes(before + 1)
  expect(f.bridge.setGeometry.mock.calls.at(-1)?.[1]).toMatchObject({ y: 66, visible: false })
})

test('captures native PNG metadata and rejects an image from another viewport generation', async () => {
  const f = await fixture()
  f.display.setGeneration(1)
  const viewport = { version: 1, width: 200, height: 100, deviceScaleFactor: 2, visible: true }
  const capture = { image: new Blob(['png'], { type: 'image/png' }), viewport,
    metadata: { viewId, requestId: 'stream', frameId: 9, generation: 1, revision: 3, width: 200, height: 100 } }
  f.bridge.captureWindow.mockResolvedValue(capture)
  expect(await f.display.capture(viewport)).toBe(capture)
  f.bridge.captureWindow.mockResolvedValue({ ...capture, metadata: { ...capture.metadata, generation: 0 } })
  await expect(f.display.capture(viewport)).rejects.toThrow('viewport changed')
  expect(f.context).not.toHaveBeenCalled()
})

test('rejects a capture invalidated while its native readback is pending', async () => {
  const f = await fixture()
  const pending = Promise.withResolvers<Awaited<ReturnType<NativeWindowBridge['captureWindow']>>>()
  f.bridge.captureWindow.mockReturnValue(pending.promise)
  const viewport = { version: 0, width: 200, height: 100, deviceScaleFactor: 2, visible: true }
  const capture = f.display.capture(viewport)
  const rejected = expect(capture).rejects.toThrow('viewport changed')
  try {
    await vi.waitFor(() => { expect(f.bridge.captureWindow).toHaveBeenCalledOnce() })
    f.display.setGeneration(1)
  } finally {
    pending.resolve({ image: new Blob(['png']), viewport,
      metadata: { viewId, requestId: 'stream', frameId: 1, generation: 0, revision: 1, width: 200, height: 100 } })
    await rejected
  }
})

test('updates geometry after pixel-ratio and document visibility changes', async () => {
  const f = await fixture()
  vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(1)
  f.resolutions[0]!.dispatchEvent(new Event('change'))
  await vi.waitFor(() => { expect(f.bridge.setGeometry.mock.calls.at(-1)?.[1]).toMatchObject({ x: 10, y: 20, width: 100, height: 50 }) })
  expect(f.resolutions).toHaveLength(2)
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  document.dispatchEvent(new Event('visibilitychange'))
  await vi.waitFor(() => { expect(f.bridge.setGeometry.mock.calls.at(-1)?.[1].visible).toBe(false) })
})

test('clips vertical scrolling and suppresses duplicate observer reports', async () => {
  const f = await fixture()
  f.parent.style.overflowY = 'auto'
  vi.spyOn(f.parent, 'clientHeight', 'get').mockReturnValue(40)
  window.dispatchEvent(new Event('scroll'))
  await vi.waitFor(() => {
    expect(f.bridge.setGeometry.mock.calls.at(-1)?.[1].clip).toEqual({ x: 20, y: 40, width: 140, height: 40 })
  })
  const count = f.bridge.setGeometry.mock.calls.length
  f.intersect(true)
  f.intersect()
  window.dispatchEvent(new Event('scroll'))
  expect(f.bridge.setGeometry).toHaveBeenCalledTimes(count)
})

test.each(['geometry rejection', 'receiver error'] as const)('stops placement after %s and disposes idempotently', async (failure) => {
  const f = await fixture()
  await f.display.dispose()
  const pending = Promise.withResolvers<undefined>()
  f.bridge.setGeometry.mockImplementation(() => pending.promise)
  const painter = createNativeWindowPainter(viewId, f.bridge, f.canvas)
  try {
    f.rect.y = 31
    window.dispatchEvent(new Event('scroll'))
    if (failure === 'receiver error') f.bridge.onError.mock.calls.at(-1)![1]('receiver closed')
    else pending.reject(new Error('receiver closed'))
    const first = painter.dispose()
    const second = painter.dispose()
    pending.resolve(undefined)
    await Promise.all([first, second])
    const count = f.bridge.setGeometry.mock.calls.length
    painter.setVisible(true)
    expect(f.bridge.setGeometry).toHaveBeenCalledTimes(count)
  } finally {
    pending.resolve(undefined)
    await painter.dispose()
  }
})

test('releases an incompatible frame lease without painting it into a native window', async () => {
  const f = await fixture()
  const release = vi.fn()
  await expect(f.display.present({ transport: 'shared-texture', frame: {} as VideoFrame, release,
    metadata: { viewId, requestId: 'wrong-backend', frameId: 1, generation: 0, revision: 1, width: 2, height: 2 } })).rejects.toThrow('present in the receiver')
  expect(release).toHaveBeenCalledOnce()
  expect(f.context).not.toHaveBeenCalled()
})
