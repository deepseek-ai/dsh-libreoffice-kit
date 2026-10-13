/** Offscreen adapter discovery releases exported textures and its private window on every outcome. */
import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import type { FrameForwardingAdapterId } from '../index.js'
const f = vi.hoisted(() => ({
  gpuInfo: vi.fn<() => Promise<unknown>>(() => Promise.resolve({ auxAttributes: { displayType: 'ANGLE_D3D11' } })),
  compositing: 'enabled', windowCreated: undefined as (() => void) | undefined, hardwareAcceleration: true, failure: undefined as 'construction' | 'navigation' | undefined, windows: [] as Array<{ webContents: EventEmitter; destroy: () => void }> }))
vi.mock('electron', () => ({
  app: { getGPUInfo: f.gpuInfo, isHardwareAccelerationEnabled: () => f.hardwareAcceleration, getGPUFeatureStatus: () => ({ gpu_compositing: f.compositing }) },
  BrowserWindow: class extends EventEmitter {
    closed = false
    webContents = Object.assign(new EventEmitter(), { loadURL: vi.fn(async () => {}) })
    constructor() { super(); if (f.failure === 'construction') throw new Error('no window'); f.windows.push(this); f.windowCreated?.() }
    isDestroyed() { return this.closed }
    destroy = vi.fn(() => { this.closed = true; this.emit('closed') })
    loadURL = vi.fn(async () => { if (f.failure === 'navigation') throw new Error('load failed') })
  },
}))
import { detectFrameForwardingAdapter } from '../electron/adapter.ts'
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
afterEach(() => {
  for (const window of f.windows) window.destroy()
  f.windows.length = 0
  f.failure = undefined
  f.hardwareAcceleration = true
  f.compositing = 'enabled'
  f.windowCreated = undefined
  f.gpuInfo.mockReset().mockResolvedValue({ auxAttributes: { displayType: 'ANGLE_D3D11' } })
  vi.restoreAllMocks()
  Object.defineProperty(process, 'platform', platform)
  vi.useRealTimers()
})
function begin() {
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  const controller = new AbortController()
  const getAdapter = vi.fn<() => FrameForwardingAdapterId | null>(() => '0:123' as FrameForwardingAdapterId)
  const result = detectFrameForwardingAdapter(getAdapter, 100, controller.signal)
  return { controller, getAdapter, result }
}
async function start() {
  const created = new Promise<void>(resolve => { f.windowCreated = resolve })
  const probe = begin()
  await created
  f.windowCreated = undefined
  return { ...probe, window: f.windows[0]! }
}
it('uses the exported texture identity and releases it before resolving', async () => {
  const f = await start(), release = vi.fn(), handle = Buffer.alloc(8)
  f.window.webContents.emit('paint', { texture: { textureInfo: { handle: { ntHandle: handle } }, release } })
  expect(await f.result).toBe('0:123')
  expect(f.getAdapter).toHaveBeenCalledWith(handle)
  expect(release).toHaveBeenCalledOnce()
  expect(f.window.destroy).toHaveBeenCalledOnce()
})
it('retries an unknown handle once with a fresh window', async () => {
  const f = await start(), firstRelease = vi.fn(), secondRelease = vi.fn()
  f.getAdapter.mockReturnValueOnce(null)
  f.window.webContents.emit('paint', { texture: { textureInfo: { handle: { ntHandle: Buffer.alloc(8) } }, release: firstRelease } })
  await Promise.resolve()
  const retry = windows()[1]!
  expect(retry).not.toBe(f.window)
  expect(firstRelease).toHaveBeenCalledOnce()
  expect(f.window.destroy).toHaveBeenCalledOnce()
  retry.webContents.emit('paint', { texture: { textureInfo: { handle: { ntHandle: Buffer.alloc(8) } }, release: secondRelease } })
  expect(await f.result).toBe('0:123')
  expect(secondRelease).toHaveBeenCalledOnce()
  expect(retry.destroy).toHaveBeenCalledOnce()
})

function windows() { return f.windows }

it('reports disabled hardware acceleration without constructing an offscreen window', async () => {
  f.hardwareAcceleration = false
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  const getAdapter = vi.fn()
  expect(await detectFrameForwardingAdapter(getAdapter, 100, new AbortController().signal)).toBeNull()
  expect(windows()).toHaveLength(0)
  expect(getAdapter).not.toHaveBeenCalled()
})

it('waits for complete GPU information before reading the compositor status', async () => {
  let ready!: (value: unknown) => void
  f.gpuInfo.mockImplementation(() => new Promise(resolve => { ready = resolve }))
  f.hardwareAcceleration = false
  f.compositing = 'disabled_software'
  const created = new Promise<void>(resolve => { f.windowCreated = resolve })
  const probe = begin()
  try {
    expect(windows()).toHaveLength(0)
    expect(f.gpuInfo).toHaveBeenCalledWith('complete')
    f.hardwareAcceleration = true
    f.compositing = 'enabled'
    ready({ auxAttributes: { displayType: 'ANGLE_D3D11' } })
    await created
    expect(windows()).toHaveLength(1)
  } finally { probe.controller.abort(); await probe.result }
})

it.each([null, {}, { auxAttributes: null }, { auxAttributes: 1 }, { auxAttributes: {} },
  { auxAttributes: { displayType: 'ANGLE_VULKAN' } }])('rejects GPU information without the Direct3D11 texture backend: %j', async info => {
  f.gpuInfo.mockResolvedValue(info)
  const probe = begin()
  expect(await probe.result).toBeNull()
  expect(windows()).toHaveLength(0)
})

it('rejects software compositing before allocating an offscreen window', async () => {
  f.compositing = 'disabled_software'
  const probe = begin()
  expect(await probe.result).toBeNull()
  expect(windows()).toHaveLength(0)
})

it('returns unavailable when GPU information collection rejects', async () => {
  f.gpuInfo.mockRejectedValue(new Error('GPU process unavailable'))
  const probe = begin()
  expect(await probe.result).toBeNull()
  expect(windows()).toHaveLength(0)
})

it.each(['cancel', 'timeout'] as const)('ignores GPU initialization that finishes after %s', async reason => {
  vi.useFakeTimers()
  let ready!: (value: unknown) => void
  f.gpuInfo.mockImplementation(() => new Promise(resolve => { ready = resolve }))
  const probe = begin()
  if (reason === 'cancel') probe.controller.abort()
  else await vi.advanceTimersByTimeAsync(100)
  expect(await probe.result).toBeNull()
  ready({ auxAttributes: { displayType: 'ANGLE_D3D11' } })
  await Promise.resolve()
  expect(windows()).toHaveLength(0)
  expect(vi.getTimerCount()).toBe(0)
})

it('includes GPU initialization in the detection deadline', async () => {
  vi.useFakeTimers()
  let ready!: (value: unknown) => void
  f.gpuInfo.mockImplementation(() => new Promise(resolve => { ready = resolve }))
  const created = new Promise<void>(resolve => { f.windowCreated = resolve })
  const probe = begin()
  await vi.advanceTimersByTimeAsync(60)
  ready({ auxAttributes: { displayType: 'ANGLE_D3D11' } })
  await created
  await vi.advanceTimersByTimeAsync(40)
  expect(await probe.result).toBeNull()
  expect(windows()).toHaveLength(1)
  expect(windows()[0]!.destroy).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('handles GPU information rejection after cancellation without reviving detection', async () => {
  let reject!: (error: Error) => void
  f.gpuInfo.mockImplementation(() => new Promise((_resolve, fail) => { reject = fail }))
  const probe = begin()
  probe.controller.abort()
  expect(await probe.result).toBeNull()
  reject(new Error('GPU exited after cancellation'))
  await Promise.resolve()
  expect(windows()).toHaveLength(0)
})

it.each([false, true])('releases a window cancelled during construction (already closed: %s)', async alreadyClosed => {
  const probe = begin()
  f.windowCreated = () => {
    if (alreadyClosed) windows()[0]!.destroy()
    probe.controller.abort()
  }
  expect(await probe.result).toBeNull()
  expect(windows()).toHaveLength(1)
  expect(windows()[0]!.destroy).toHaveBeenCalledOnce()
})

it.each(['gpu-exit', 'missing-handle', 'inspection-error'] as const)('returns unavailable after two %s attempts', async (reason) => {
  vi.useFakeTimers()
  const f = await start()
  for (let attempt = 0; attempt < 2; attempt++) {
    const window = windows()[attempt]!, release = vi.fn()
    if (reason === 'gpu-exit') window.webContents.emit('render-process-gone')
    else {
      if (reason === 'inspection-error') f.getAdapter.mockImplementation(() => { throw new Error('GPU unavailable') })
      window.webContents.emit('paint', { texture: { textureInfo: { handle: reason === 'missing-handle' ? {} : { ntHandle: Buffer.alloc(8) } }, release } })
      expect(release).toHaveBeenCalledOnce()
    }
    await Promise.resolve()
    expect(window.destroy).toHaveBeenCalledOnce()
  }
  expect(await f.result).toBeNull()
  expect(windows()).toHaveLength(2)
  expect(vi.getTimerCount()).toBe(0)
})

it('bounds both timed-out attempts by one control deadline', async () => {
  vi.useFakeTimers()
  const f = await start()
  await vi.advanceTimersByTimeAsync(50)
  expect(windows()).toHaveLength(2)
  await vi.advanceTimersByTimeAsync(50)
  expect(await f.result).toBeNull()
  expect(windows().every(window => vi.mocked(window.destroy).mock.calls.length === 1)).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['first', 'retry', 'between'] as const)('cancellation during %s prevents later attempts and releases its window', async (phase) => {
  vi.useFakeTimers()
  const f = await start()
  if (phase === 'retry') await vi.advanceTimersByTimeAsync(50)
  if (phase === 'between') f.window.webContents.emit('render-process-gone')
  f.controller.abort()
  expect(await f.result).toBeNull()
  expect(windows()).toHaveLength(phase === 'retry' ? 2 : 1)
  expect(windows().every(window => vi.mocked(window.destroy).mock.calls.length === 1)).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

it('does not probe macOS or an already-cancelled request', async () => {
  const getAdapter = vi.fn(), controller = new AbortController()
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
  expect(await detectFrameForwardingAdapter(getAdapter, 100, controller.signal)).toBeNull()
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  controller.abort()
  expect(await detectFrameForwardingAdapter(getAdapter, 100, controller.signal)).toBeNull()
  expect(windows()).toHaveLength(0)
  expect(getAdapter).not.toHaveBeenCalled()
})

it.each(['construction', 'navigation'] as const)('returns unavailable and cleans up after %s failure', async (failure) => {
  f.failure = failure
  const probe = begin()
  expect(await probe.result).toBeNull()
  expect(windows().every(window => vi.mocked(window.destroy).mock.calls.length === 1)).toBe(true)
})
it('ignores paint notifications without a shared texture', async () => {
  const probe = await start()
  probe.window.webContents.emit('paint', {})
  expect(probe.getAdapter).not.toHaveBeenCalled()
  probe.controller.abort()
  expect(await probe.result).toBeNull()
})
it('settles cancellation delivered during listener registration without allocating a window', async () => {
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  const controller = new AbortController()
  vi.spyOn(controller.signal, 'addEventListener').mockImplementation(() => { controller.abort() })
  expect(await detectFrameForwardingAdapter(vi.fn(), 100, controller.signal)).toBeNull()
  expect(windows()).toHaveLength(0)
})
