// @vitest-environment jsdom
/** Frame ownership during visibility changes and graphics completion. */
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { FrameForwardingFrameDisplay } from '../browser/display.ts'
import { createFrameForwardingFramePainter } from '../browser/painters.ts'
import type { FrameForwardingFrameLease, FrameForwardingFramePainter } from '../browser/types.ts'

vi.mock('../browser/painters.ts', () => ({ createFrameForwardingFramePainter: vi.fn() }))
const viewId = 'visible-view'
const displays = new Set<FrameForwardingFrameDisplay>()
const completions = new Set<() => void>()
const animate = vi.fn<typeof requestAnimationFrame>()
let hidden = false
const flush = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(0) }
beforeEach(() => {
  vi.useFakeTimers()
  hidden = false
  vi.mocked(createFrameForwardingFramePainter).mockReset(); animate.mockClear()
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
  vi.stubGlobal('requestAnimationFrame', animate)

})
afterEach(async () => {
  for (const complete of completions) complete()
  completions.clear()
  await Promise.all([...displays].map(display => display.dispose()))
  displays.clear(); await flush()
  vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers()
})
function deferred() {
  const value = Promise.withResolvers<undefined>()
  completions.add(() => { value.resolve(undefined) })
  return value
}
async function visibility(value: boolean): Promise<void> {
  hidden = value
  document.dispatchEvent(new Event('visibilitychange'))
  await flush()
}
function frame(revision = 1, generation = 1) {
  return {
    transport: 'shared-texture',
    metadata: { viewId, requestId: String(revision), frameId: revision, generation, revision, width: 2, height: 2 },
    frame: {} as VideoFrame, release: vi.fn(),
  } satisfies FrameForwardingFrameLease
}
function makePainter(backend: FrameForwardingFramePainter['backend']) {
  const canvas = document.createElement('canvas')
  vi.spyOn(canvas, 'toBlob').mockImplementation((callback) => { callback(new Blob(['pixels'], { type: 'image/png' })) })
  const painter = { backend, canvas, paint: vi.fn(async () => {}), dispose: vi.fn() } satisfies FrameForwardingFramePainter
  return { painter }
}
async function fixture(backend: FrameForwardingFramePainter['backend'] = 'canvas2d') {
  const { painter } = makePainter(backend)
  vi.mocked(createFrameForwardingFramePainter).mockResolvedValue(painter)
  const display = await FrameForwardingFrameDisplay.create(backend, vi.fn())
  displays.add(display); display.setGeneration(1)
  return { display, painter }
}

test('visible frames retain ownership through painting without waiting for animation', async () => {
  const f = await fixture(), first = frame(), second = frame(2)
  f.painter.paint.mockImplementationOnce(async () => {
    expect(first.release).not.toHaveBeenCalled()
  })
  expect(await f.display.present(first)).toBe(true)
  expect(await f.display.present(second)).toBe(true)
  expect(first.release).toHaveBeenCalledOnce(); expect(second.release).toHaveBeenCalledOnce()
  expect(f.painter.paint.mock.calls).toEqual([[first.frame], [second.frame]])
  expect(animate).not.toHaveBeenCalled()
})

test('a hidden frame retains its lease and paints when the document becomes visible', async () => {
  const f = await fixture(), lease = frame()
  await visibility(true)
  const operation = f.display.present(lease); await flush()
  expect(lease.release).not.toHaveBeenCalled(); expect(f.painter.paint).not.toHaveBeenCalled()
  await visibility(true)
  expect(lease.release).not.toHaveBeenCalled()
  await visibility(false)
  expect(await operation).toBe(true)
  expect(lease.release).toHaveBeenCalledOnce(); expect(animate).not.toHaveBeenCalled()
})

test('dispose cancels hidden waiting and releases every queued frame', async () => {
  const f = await fixture(), first = frame(), second = frame(2)
  await visibility(true)
  const one = f.display.present(first), two = f.display.present(second); await flush()
  await f.display.dispose()
  expect(await one).toBe(false); expect(await two).toBe(false)
  expect(first.release).toHaveBeenCalledOnce(); expect(second.release).toHaveBeenCalledOnce()
  expect(f.painter.dispose).toHaveBeenCalledOnce()
  await visibility(false)
  expect(f.painter.paint).not.toHaveBeenCalled()
  await f.display.dispose(); expect(f.painter.dispose).toHaveBeenCalledOnce()
})

test('a new generation cancels hidden waiting while permitting new frames', async () => {
  const f = await fixture(), stale = frame()
  await visibility(true)
  const old = f.display.present(stale); await flush()
  f.display.setGeneration(2); await flush()
  expect(await old).toBe(false); expect(stale.release).toHaveBeenCalledOnce()
  const fresh = frame(2, 2), next = f.display.present(fresh); await flush()
  await visibility(false)
  expect(await next).toBe(true); expect(f.painter.dispose).not.toHaveBeenCalled()
})

test('GPU drawing waits for visibility and retains its lease until graphics complete', async () => {
  const f = await fixture(), lease = frame(), painting = deferred()
  f.painter.paint.mockReturnValue(painting.promise)
  await visibility(true)
  const operation = f.display.present(lease); await flush()
  expect(f.painter.paint).not.toHaveBeenCalled()
  await visibility(false)
  expect(f.painter.paint).toHaveBeenCalledOnce(); expect(animate).not.toHaveBeenCalled()
  const disposed = f.display.dispose()
  expect(lease.release).not.toHaveBeenCalled()
  painting.resolve(undefined); await disposed
  expect(await operation).toBe(false); expect(lease.release).toHaveBeenCalledOnce()
})

test.each(['dispose', 'generation'] as const)('%s in the visibility event prevents resumed painting', async (action) => {
  const f = await fixture(), lease = frame()
  await visibility(true)
  const operation = f.display.present(lease); await flush()
  hidden = false; document.dispatchEvent(new Event('visibilitychange'))
  const disposed = action === 'dispose' ? f.display.dispose() : undefined
  if (action === 'generation') f.display.setGeneration(2)
  await flush(); await disposed
  expect(await operation).toBe(false)
  expect(lease.release).toHaveBeenCalledOnce(); expect(f.painter.paint).not.toHaveBeenCalled()
})

test('capture waits for a hidden frame and returns its displayed metadata', async () => {
  const f = await fixture(), lease = frame(), captured = vi.fn()
  const viewport = { version: 1, width: 2, height: 2, deviceScaleFactor: 1, visible: true }
  await visibility(true)
  const present = f.display.present(lease), capture = f.display.capture(viewport).then(captured)
  await flush(); expect(captured).not.toHaveBeenCalled()
  await visibility(false); await present; await capture
  expect(captured).toHaveBeenCalledWith(expect.objectContaining({ metadata: lease.metadata, viewport }))
})
