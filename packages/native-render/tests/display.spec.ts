// @vitest-environment jsdom
/** Ordered graphics completion, stale images, and displayed-frame capture. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NativeFrameDisplay } from '../browser/display.ts'
import { createNativeFramePainter } from '../browser/painters.ts'
import { createNativeWindowPainter } from '../browser/window-painter.ts'
import type { NativeFrameLease, NativeFramePainter, NativeWindowBridge } from '../browser/types.ts'
vi.mock('../browser/painters.ts', () => ({ createNativeFramePainter: vi.fn() }))
vi.mock('../browser/window-painter.ts', () => ({ createNativeWindowPainter: vi.fn() }))
const viewId = 'view'
function painter(backend: NativeFramePainter['backend']) {
  return { backend, canvas: { toBlob: (callback: BlobCallback) =>{  callback(new Blob(['pixels'], { type: 'image/png' })) } } as HTMLCanvasElement, paint: vi.fn(async () => {}), dispose: vi.fn() }
}
function lease(revision = 1, generation = 1) {
  return {
    transport: 'shared-texture',
    metadata: {
      viewId, requestId: String(revision), frameId: revision, generation, revision, inputSequence: revision, width: 2, height: 2,
    },
    frame: {} as VideoFrame, release: vi.fn(),
  } satisfies NativeFrameLease
}
beforeEach(() => {
  vi.mocked(createNativeFramePainter).mockReset()
  vi.mocked(createNativeWindowPainter).mockReset()
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('native frame display', () => {
  it('mounts a native placeholder and rejects JavaScript frame leases and closed captures', async () => {
    const bridge = {
      setGeometry: vi.fn<NativeWindowBridge['setGeometry']>(),
      captureWindow: vi.fn<NativeWindowBridge['captureWindow']>(),
      onPresented: vi.fn(),
      onError: vi.fn<NativeWindowBridge['onError']>(),
      setViewport: vi.fn(),
      input: vi.fn(),
      cancelInput: vi.fn(),
      close: vi.fn(),
      onFrame: vi.fn(),
      onCaptureRequest: vi.fn(),
    }
    const backend = { backend: 'native-window' as const, canvas: document.createElement('canvas'), setVisible: vi.fn(), capture: bridge.captureWindow.bind(null, viewId), dispose: vi.fn(async () => {}) }
    vi.mocked(createNativeWindowPainter).mockImplementation((_id, _bridge, canvas) => ({ ...backend, canvas }))
    const mount = vi.fn()
    const display = await NativeFrameDisplay.createWindow(viewId, bridge, mount)
    try {
      expect(mount.mock.calls[0]![0]).toBeInstanceOf(HTMLCanvasElement)
      expect(createNativeWindowPainter).toHaveBeenCalledWith(viewId, bridge, mount.mock.calls[0]![0])
      display.setGeneration(1)
      display.setWindowVisible(false)
      expect(backend.setVisible).toHaveBeenCalledWith(false)
      const frame = lease()
      await expect(display.present(frame)).rejects.toThrow('Native windows present in the receiver')
      expect(frame.release).toHaveBeenCalledOnce()
    } finally { await display.dispose() }
    expect(backend.dispose).toHaveBeenCalledOnce()
    await expect(display.capture({ version: 1, width: 2, height: 2, deviceScaleFactor: 1, visible: true })).rejects.toThrow('No native frame')
    expect(bridge.captureWindow).not.toHaveBeenCalled()
  })
  it('holds frame ownership until graphics completion', async () => {
    const backend = painter('webgpu'); let complete: () => void = () => {}
    vi.mocked(backend.paint).mockImplementation(() => new Promise<void>((resolve) => { complete = resolve }))
    vi.mocked(createNativeFramePainter).mockResolvedValue(backend)
    const display = await NativeFrameDisplay.create('webgpu', vi.fn()); display.setGeneration(1)
    expect(() => { display.setWindowVisible(false) }).toThrow('The native display has no child window')
    const frame = lease(); const paint = display.present(frame)
    await Promise.resolve(); expect(frame.release).not.toHaveBeenCalled()
    complete(); expect(await paint).toBe(true); expect(frame.release).toHaveBeenCalledOnce()
    await display.dispose(); expect(backend.dispose).toHaveBeenCalledOnce()
  })
  it('releases late generations and older revisions without drawing', async () => {
    const backend = painter('canvas2d'); vi.mocked(createNativeFramePainter).mockResolvedValue(backend)
    const display = await NativeFrameDisplay.create('canvas2d', vi.fn()); display.setGeneration(1)
    await display.present(lease(3)); const older = lease(2); const stale = lease(4, 0)
    expect(await display.present(older)).toBe(false); expect(await display.present(stale)).toBe(false)
    expect(backend.paint).toHaveBeenCalledOnce(); expect(older.release).toHaveBeenCalledOnce(); expect(stale.release).toHaveBeenCalledOnce()
    await display.dispose()
  })
  it('keeps explicit benchmark failures visible instead of silently falling back', async () => {
    const gpu = painter('webgpu'); vi.mocked(gpu.paint).mockRejectedValue(new Error('lost'))
    vi.mocked(createNativeFramePainter).mockResolvedValue(gpu)
    const display = await NativeFrameDisplay.create('webgpu', vi.fn()); display.setGeneration(1)
    const frame = lease(); await expect(display.present(frame)).rejects.toThrow('lost')
    expect(frame.release).toHaveBeenCalledOnce(); expect(createNativeFramePainter).toHaveBeenCalledOnce()
    await display.dispose()
  })
  it('captures matching displayed frame and viewport after pending paint', async () => {
    const backend = painter('canvas2d'); vi.mocked(createNativeFramePainter).mockResolvedValue(backend)
    const display = await NativeFrameDisplay.create('canvas2d', vi.fn()); display.setGeneration(1)
    const viewport = { version: 1, width: 2, height: 2, deviceScaleFactor: 1, visible: true }
    await expect(display.capture(viewport)).rejects.toThrow('No native frame')
    const frame = lease(); const present = display.present(frame); const capture = display.capture(viewport)
    await present; expect((await capture).metadata).toEqual(frame.metadata)
    display.setGeneration(2); await expect(display.capture(viewport)).rejects.toThrow('No native frame')
    await display.dispose()
  })
  it('releases the painter when the canvas cannot be mounted', async () => {
    const backend = painter('canvas2d'); vi.mocked(createNativeFramePainter).mockResolvedValue(backend)
    const mount = vi.fn(() => { throw new Error('mount failed') })
    await expect(NativeFrameDisplay.create('canvas2d', mount)).rejects.toThrow('mount failed')
    expect(backend.dispose).toHaveBeenCalledOnce()
  })
  it('keeps generation monotonic and discards an image invalidated during painting', async () => {
    const backend = painter('canvas2d'); const painting = Promise.withResolvers<undefined>()
    vi.mocked(backend.paint).mockReturnValue(painting.promise)
    vi.mocked(createNativeFramePainter).mockImplementation(async (_backend, makeCanvas) => {
      if (makeCanvas === undefined) throw new Error('missing canvas allocator')
      return { ...backend, canvas: makeCanvas() }
    })
    const display = await NativeFrameDisplay.create('canvas2d', vi.fn())
    display.setGeneration(1); display.setGeneration(1)
    expect(() => { display.setGeneration(0) }).toThrow('cannot decrease')
    const frame = lease(); const pending = display.present(frame)
    await Promise.resolve()
    display.setGeneration(2)
    painting.resolve(undefined)
    expect(await pending).toBe(false)
    expect(frame.release).toHaveBeenCalledOnce()
    await display.dispose()
    const afterClose = lease(2, 2)
    expect(await display.present(afterClose)).toBe(false)
    expect(afterClose.release).toHaveBeenCalledOnce()
    await display.dispose()
  })
  it('reports a failed PNG export after displaying a matching frame', async () => {
    const backend = painter('canvas2d')
    backend.canvas.toBlob = (callback) => { callback(null) }
    vi.mocked(createNativeFramePainter).mockResolvedValue(backend)
    const display = await NativeFrameDisplay.create('canvas2d', vi.fn()); display.setGeneration(1)
    await display.present(lease())
    await expect(display.capture({ version: 1, width: 2, height: 2, deviceScaleFactor: 1, visible: true })).rejects.toThrow('capture failed')
    await display.dispose()
  })
})
