/** Main returns native credits only after Electron releases all imported references. */
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { WebFrameMain } from 'electron'
import type { FrameForwardingEvent, FrameForwardingDeliveryId, FrameForwardingAdapterId } from '../index.js'
const state = vi.hoisted(() => ({
  import: vi.fn<(options: Electron.ImportSharedTextureOptions) => Electron.SharedTextureImported>(),
  send: vi.fn(async () => {}),
}))
vi.mock('electron', () => ({ sharedTexture: { importSharedTexture: state.import, sendSharedTexture: state.send } }))
import { sendFrameForwardingFrame } from '../electron/transfer.ts'
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
beforeEach(() => { state.import.mockReset(); state.send.mockReset() })
afterEach(() => { Object.defineProperty(process, 'platform', platform) })
const frame = {} as WebFrameMain
const event: Extract<FrameForwardingEvent, { type: 'frame' }> = {
  type: 'frame', frameId: 1, deliveryId: 1 as FrameForwardingDeliveryId, width: 2, height: 2, stride: 8,
  metadata: '{}', adapterId: '0:1234' as FrameForwardingAdapterId, transport: 'shared-texture', handle: Buffer.alloc(8),
  sourceKeyedMutex: true, presentationAdapterId: '0:1234' as FrameForwardingAdapterId,
}

test.each(['darwin', 'win32'])('forwards %s textures and metadata while retaining credit past submission', async (platform) => {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  const release = vi.fn(), imported = { release: vi.fn() } as Partial<Electron.SharedTextureImported>
  state.import.mockReturnValue(imported as Electron.SharedTextureImported)
  const metadata = { viewId: 'view', sourceKeyedMutex: true }
  await sendFrameForwardingFrame(frame, event, metadata, release, vi.fn())
  expect(state.import.mock.calls[0]![0].textureInfo).toEqual({
    handle: platform === 'darwin' ? { ioSurface: event.handle } : { ntHandle: event.handle }, pixelFormat: 'bgra',
    codedSize: { width: 2, height: 2 }, colorSpace: { primaries: 'bt709', transfer: 'srgb', matrix: 'rgb', range: 'full' },
  })
  expect(state.send).toHaveBeenCalledWith({ frame, importedSharedTexture: imported }, metadata)
  expect(imported.release).toHaveBeenCalledOnce(); expect(release).not.toHaveBeenCalled()
  state.import.mock.calls[0]![0].allReferencesReleased!()
  expect(release).toHaveBeenCalledOnce()
})

test('failed import returns the credit without dispatching a texture', async () => {
  const release = vi.fn()
  state.import.mockImplementation(() => { throw new Error('import failed') })
  await expect(sendFrameForwardingFrame(frame, event, {}, release, vi.fn())).rejects.toThrow('import failed')
  expect(release).toHaveBeenCalledOnce(); expect(state.send).not.toHaveBeenCalled()
})

test('failed transfer releases the Main reference while GPU references retain their credit', async () => {
  const release = vi.fn(), imported = { release: vi.fn() } as Partial<Electron.SharedTextureImported>
  state.import.mockReturnValue(imported as Electron.SharedTextureImported)
  state.send.mockRejectedValue(new Error('transfer failed'))
  await expect(sendFrameForwardingFrame(frame, event, {}, release, vi.fn())).rejects.toThrow('transfer failed')
  expect(imported.release).toHaveBeenCalledOnce(); expect(release).not.toHaveBeenCalled()
  state.import.mock.calls[0]![0].allReferencesReleased!()
  expect(release).toHaveBeenCalledOnce()
})

// A timeout may leave no renderer reference, so dropping Main's reference can immediately recycle the surface.
test.each(['import', 'send'] as const)('reports %s failure before returning a reusable texture credit', async phase => {
  const order: string[] = []
  const failure = new Error('transport failed')
  if (phase === 'import') state.import.mockImplementation(() => { throw failure })
  else {
    state.import.mockImplementation(options => ({ release: () => { options.allReferencesReleased!() } }) as Electron.SharedTextureImported)
    state.send.mockRejectedValue(failure)
  }
  const operation = sendFrameForwardingFrame(frame, event, {}, () => { order.push('released') }, error => {
    expect(error).toBe(failure)
    order.push('stopped')
  })
  if (phase === 'import') expect(order).toEqual(['stopped', 'released'])
  await expect(operation).rejects.toThrow(failure)
  expect(order).toEqual(['stopped', 'released'])
})
