/** Renderer leases survive registration changes and release both acquired references on failure. */
import { afterEach, expect, test, vi } from 'vitest'
import type { FrameForwardingFrameLease, FrameForwardingFrameMetadata } from '../browser/types.ts'
const state = vi.hoisted(() => ({ receive: undefined as undefined | ((texture: {
  importedSharedTexture: { getVideoFrame(): VideoFrame; release(): void }
}, metadata: FrameForwardingFrameMetadata) => Promise<void>) }))
vi.mock('electron', () => ({ sharedTexture: {
  setSharedTextureReceiver: (receive: typeof state.receive) => { state.receive = receive },
} }))
import { createFrameForwardingTextureReceiver } from '../electron/preload.ts'
afterEach(() => vi.restoreAllMocks())
const metadata: FrameForwardingFrameMetadata = { viewId: 'view', requestId: 'tile', frameId: 1,
  generation: 0, revision: 0, width: 2, height: 2 }

test('revocation and repeated unsubscribe preserve an active lease and a replacement registration', async () => {
  const receiver = createFrameForwardingTextureReceiver()
  const received = Promise.withResolvers<FrameForwardingFrameLease>()
  const stop = receiver.onFrame('view', received.resolve)
  expect(() => receiver.onFrame('view', vi.fn())).toThrow('already has a frame consumer')
  const close = vi.fn(), release = vi.fn()
  const operation = state.receive!({ importedSharedTexture: { getVideoFrame: () => ({ close }) as VideoFrame, release } }, metadata)
  const lease = await received.promise
  try {
    stop(); receiver.revoke('view')
    const next = vi.fn((lease: FrameForwardingFrameLease) => lease.release())
    receiver.onFrame('view', next)
    stop()
    await state.receive!({ importedSharedTexture: { getVideoFrame: () => ({ close: vi.fn() }) as VideoFrame, release: vi.fn() } }, metadata)
    expect(next).toHaveBeenCalledOnce()
    expect(close).not.toHaveBeenCalled(); expect(release).not.toHaveBeenCalled()
  } finally { lease.release(); lease.release(); await operation }
  expect(close).toHaveBeenCalledOnce(); expect(release).toHaveBeenCalledOnce()
})

test('an unobserved incoming texture releases its import without creating a VideoFrame', async () => {
  createFrameForwardingTextureReceiver()
  const imported = { getVideoFrame: vi.fn<() => VideoFrame>(), release: vi.fn() }
  await state.receive!({ importedSharedTexture: imported }, metadata)
  expect(imported.getVideoFrame).not.toHaveBeenCalled()
  expect(imported.release).toHaveBeenCalledOnce()
})

test('a throwing frame listener still closes both acquired references', async () => {
  const receiver = createFrameForwardingTextureReceiver()
  receiver.onFrame('view', () => { throw new Error('consumer failed') })
  const close = vi.fn(), release = vi.fn()
  await expect(state.receive!({ importedSharedTexture: { getVideoFrame: () => ({ close }) as VideoFrame, release } }, metadata))
    .rejects.toThrow('consumer failed')
  expect(close).toHaveBeenCalledOnce(); expect(release).toHaveBeenCalledOnce()
})

test('VideoFrame acquisition failure releases the imported texture', async () => {
  createFrameForwardingTextureReceiver().onFrame('view', vi.fn())
  const release = vi.fn()
  await expect(state.receive!({ importedSharedTexture: { getVideoFrame: () => { throw new Error('frame unavailable') }, release } }, metadata))
    .rejects.toThrow('frame unavailable')
  expect(release).toHaveBeenCalledOnce()
})
