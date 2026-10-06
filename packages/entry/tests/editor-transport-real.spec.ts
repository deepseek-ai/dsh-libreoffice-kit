/** Exercise framing through OS pipes, including the Windows anonymous-pipe adapter. */
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { EditorTransport } from '../src/editor-transport.ts'
import type { EditorEvent } from '../src/editor-types.ts'

it('preserves large binary frames, interleaved messages, the native PID and final output on EOF', async () => {
  const controller = new AbortController()
  const transport = new EditorTransport(process.execPath,
    [fileURLToPath(new URL('./editor-transport-child.mjs', import.meta.url))], {}, 5_000, 200_000, controller.signal)
  const events: EditorEvent[] = []
  transport.onEvent(event => events.push(event))
  try {
    const ready = await transport.opened()
    expect(transport.processId).toBe(ready.control.pid)
    expect(transport.processId).not.toBe(process.pid)
    expect(transport.processId).toBeGreaterThan(0)

    const text = '文档\u0000\n\r\u001aÿ'.repeat(12_000)
    const [paint, info] = await Promise.all([
      transport.request({ op: 'paint', text }), transport.request({ op: 'info' }),
    ])
    const pixels = Buffer.from(Array.from({ length: 163_855 }, (_, index) => [0x00, 0x0a, 0x0d, 0x1a, 0xff][index % 5]!))
    expect(paint.control.text).toBe(text)
    expect(paint.pixels).toEqual(pixels)
    expect(info.control.pid).toBe(transport.processId)

    const final = transport.request({ op: 'final' })
    const [last] = await Promise.all([final, transport.close()])
    expect(last.control.eof).toBe(true)
    expect(last.pixels).toEqual(pixels)
    expect(events).toEqual([
      { kind: 'callback', type: 1, payload: 'before-info' },
      { kind: 'revision', revision: 2 },
      { kind: 'callback', type: 2, payload: 'after-paint' },
      { kind: 'callback', type: 3, payload: 'stdin-eof' },
      { kind: 'revision', revision: 3 },
    ])
  } finally { await transport.close() }
})
