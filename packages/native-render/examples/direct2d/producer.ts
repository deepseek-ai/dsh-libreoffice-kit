/** Direct2D adapter for Desktop's viewport and ordered-input messages. */
import { createRequire } from 'node:module'
import { createProducer } from '../../index.js'
import type { NativeRenderEngine } from '../../index.js'

/** Explicit limits and the locally built engine selected by a Node plugin. */
export interface Direct2DProducerOptions {
  endpoint: string
  addonPath: string
  adapter: string
  scene?: 'vectors' | 'cube'
  frameIntervalMs: number
  maxPendingOperations: number
  operationTimeoutMs: number
}
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid Direct2D control message')
  return value as Record<string, unknown>
}
function integer(value: unknown, minimum: number, maximum: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error('Invalid Direct2D control number')
  return value
}
/** Connect from a profile-mounted Node plugin; bind process.pid through ctx.nativeRender.
 * @param options - Private endpoint, engine location, GPU choice and resource limits.
 * @param onFailure - Receives terminal control or native errors; must not throw.
 * @returns Producer with serialized Desktop commands and quiescent close.
 */
export function createDirect2DProducer(options: Direct2DProducerOptions, onFailure: (error: Error) => void): ReturnType<typeof createProducer> {
  const addon: { createEngine(preference: string, scene: 'vectors' | 'cube'): NativeRenderEngine } = createRequire(import.meta.url)(options.addonPath)
  let commands = Promise.resolve(), closing = false, pending = 0
  const fail = (value: unknown) => {
    if (closing) return
    closing = true
    void producer.close()
    try { onFailure(value instanceof Error ? value : new Error(String(value))) }
    catch (error) { console.error('Direct2D failure listener failed', error) }
  }
  const producer = createProducer({ endpoint: options.endpoint, engine: addon.createEngine(options.adapter, options.scene ?? 'vectors'), maxPendingOperations: options.maxPendingOperations, operationTimeoutMs: options.operationTimeoutMs }, event => {
    if (event.type === 'error') { fail(new Error(event.text)); return }
    if (event.type !== 'message' || closing) return
    if (pending >= options.maxPendingOperations) { fail(new Error('Direct2D control queue capacity exceeded')); return }
    pending++
    commands = commands.then(async () => {
      if (closing) return
      const message = object(JSON.parse(event.text))
      if (message.type === 'viewport') {
        const viewport = object(message.viewport)
        if (typeof message.requestId !== 'string') throw new Error('Missing viewport request identity')
        if (typeof viewport.visible !== 'boolean') throw new Error('Invalid viewport visibility')
        const stream = { width: integer(viewport.width, 1, 16384), height: integer(viewport.height, 1, 16384), generation: integer(viewport.version, 0, 2 ** 32 - 1), frameIntervalMs: options.frameIntervalMs }
        if (viewport.visible) await producer.start(stream)
        else await producer.stop()
        await producer.send(JSON.stringify({ type: 'viewport-applied', requestId: message.requestId }))
      } else if (message.type === 'input' || message.type === 'cancel-input') {
        const sequence = integer(message.sequence, 0, Number.MAX_SAFE_INTEGER)
        await producer.update('{"speed":1}', sequence)
        await producer.send(JSON.stringify({ type: 'input-applied', sequence }))
      } else throw new Error('Unsupported Direct2D control command')
    }).catch(fail).finally(() => { pending-- })
  })
  return Object.freeze({ ...producer, async close() { closing = true; await producer.close(); await commands } })
}
