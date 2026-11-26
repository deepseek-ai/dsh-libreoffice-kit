/** Process pipes may close independently; pending requests must never remain unresolved. */
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EditorFrameReader, encodeEditorRequest } from '../src/editor-protocol.ts'

const processFixture = vi.hoisted(() => ({ spawnNative: vi.fn() }))
vi.mock('../src/native-process.ts', () => ({ spawnNative: processFixture.spawnNative }))
import { EditorTransport } from '../src/editor-transport.ts'

function fixture(timeout = 1000, env: Record<string, string> = {}, source?: Uint8Array, progress?: (stage: 'document') => void) {
  const child = Object.assign(new EventEmitter(), { pid: 4321 as number | undefined, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() })
  processFixture.spawnNative.mockReturnValue(child)
  const controller = new AbortController()
  const transport = new EditorTransport('/engine', [], env, timeout, 16, controller.signal, 1024 * 1024, source, progress)
  const send = (record: object) => child.stdout.write(encodeEditorRequest(record))
  return { child, transport, controller, send }
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.clearAllMocks() })

describe('native editor process ownership', () => {
  it('sends binary document bytes before command frames without line or JSON encoding', async () => {
    const source = Buffer.from([0, 10, 13, 255, 80, 75])
    const { child, transport, send } = fixture(1000, {}, source)
    expect(child.stdin.read()).toEqual(source)
    send({ kind: 'ready', protocol: 4, frameForwardingProtocol: 2, frameForwardingTransferable: true }); await transport.opened()
    const reply = transport.request({ op: 'info' })
    expect(child.stdin.read()).toEqual(encodeEditorRequest({ op: 'info', id: 1 }))
    send({ kind: 'reply', id: 1, ok: true }); await reply
    const closed = transport.close(); child.emit('close', 0); await closed
  })

  it('rejects opening when the document prefix cannot be written', async () => {
    vi.spyOn(PassThrough.prototype, 'write').mockImplementationOnce((...args) => {
      const callback = args.find(argument => typeof argument === 'function')
      if (typeof callback === 'function') callback(new Error('document prefix write failed'))
      return false
    })
    const { child, transport } = fixture(1000, {}, Buffer.from('document'))
    await expect(transport.opened()).rejects.toThrow('document prefix write failed')
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    child.emit('close', 1); await transport.close()
  })

  it('delivers callbacks and revisions despite throwing or unsubscribed observers', async () => {
    const { child, transport, send } = fixture()
    send({ kind: 'ready', protocol: 4, frameForwardingProtocol: 2, frameForwardingTransferable: true }); await transport.opened()
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    transport.onEvent(() => { throw new Error('observer') })
    transport.onEvent(() => { throw 'observer string' })
    const events = vi.fn(), unsubscribe = transport.onEvent(events)
    send({ kind: 'event', type: 1, payload: 'invalidate' })
    send({ kind: 'revision', revision: 2 })
    expect(events.mock.calls.map(([event]) => event.kind)).toEqual(['callback', 'revision'])
    expect(warning).toHaveBeenCalledTimes(4)
    unsubscribe(); send({ kind: 'revision', revision: 3 })
    expect(events).toHaveBeenCalledTimes(2)
    const closed = transport.close(); child.emit('close', 0); await closed
    await expect(transport.request({ op: 'info' })).rejects.toThrow('closing')
  })
  it.each([
    { kind: 'event', type: 'invalid', payload: '' }, { kind: 'event', type: 1, payload: false },
    { kind: 'revision', revision: -1 }, { kind: 'revision', revision: 'invalid' },
    { kind: 'reply', id: 99, ok: true }, { kind: 'loading', stage: 'document' },
  ])('fails pending work on malformed or uncorrelated output: %j', async record => {
    const { child, transport, send } = fixture()
    send({ kind: 'ready', protocol: 4, frameForwardingProtocol: 2, frameForwardingTransferable: true }); await transport.opened()
    const pending = expect(transport.request({ op: 'info' })).rejects.toThrow()
    send(record); await pending
    await expect(transport.request({ op: 'info' })).rejects.toThrow()
    child.emit('close', 1); await transport.close()
  })
  it('bounds initialization and forced shutdown independently', async () => {
    vi.useFakeTimers()
    const { child, transport } = fixture(100)
    const opened = expect(transport.opened()).rejects.toThrow('initialization timed out')
    await vi.advanceTimersByTimeAsync(100); await opened
    const closed = transport.close()
    await vi.advanceTimersByTimeAsync(100)
    expect(child.kill).toHaveBeenCalledTimes(2)
    child.emit('close', null); await closed
  })
  it.each(['process', 'stdin', 'write'])('settles pipe and launch failures (%s)', async source => {
    const { child, transport, send } = fixture()
    send({ kind: 'ready', protocol: 4, frameForwardingProtocol: 2, frameForwardingTransferable: true }); await transport.opened()
    if (source === 'write') vi.spyOn(child.stdin, 'write').mockImplementationOnce((...args) => {
      const callback = args.find(argument => typeof argument === 'function')
      if (typeof callback === 'function') callback(new Error('write failed'))
      return false
    })
    const pending = expect(transport.request({ op: 'info' })).rejects.toThrow('failed')
    if (source === 'process') child.emit('error', new Error('spawn failed'))
    if (source === 'stdin') child.stdin.emit('error', new Error('pipe failed'))
    await pending; child.emit('close', 1); await transport.close()
  })
  it('rejects a missing PID and cancellation without an Error reason', async () => {
    const { child, transport, controller } = fixture()
    child.pid = undefined
    expect(() => transport.processId).toThrow('has not started')
    const opened = expect(transport.opened()).rejects.toThrow('cancelled')
    controller.abort('cancelled'); await opened
    child.emit('close', 1); await transport.close()
  })
  it('preserves bounded diagnostics and rejects an unanswered request on graceful EOF', async () => {
    const { child, transport, send } = fixture()
    send({ kind: 'ready', protocol: 4, frameForwardingProtocol: 2, frameForwardingTransferable: true }); await transport.opened()
    child.stderr.write('discarded-prefix' + 'x'.repeat(65536))
    const pending = expect(transport.request({ op: 'info' })).rejects.not.toThrow('discarded-prefix')
    const closed = transport.close(); child.emit('close', 0)
    await pending; await closed
  })
  it.each(['1', '0', undefined])('forwards only complete opt-in GPU diagnostics (%s)', async enabled => {
    const env = enabled === undefined ? {} : { OFFICE_GRAPHITE_DIAGNOSTICS: enabled }
    const { child, transport, send } = fixture(1000, env)
    send({ kind: 'ready', protocol: 4, frameForwardingProtocol: 2, frameForwardingTransferable: true }); await transport.opened()
    const output = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    child.stderr.write('private document path\nofficeGraphiteFrame {"frameId":')
    child.stderr.write('4}\r\nofficeGraphite surfaces=2 readbacks=0\n')
    child.stderr.write('officeGanesh gpuCopies=1 outputReadbacks=0 outputBitmapExtractions=0\n')
    child.stderr.write('officeGanesh private path\n')
    child.stderr.write('officeGraphite private path\n' + 'x'.repeat(65537) + '\n')
    child.stderr.write('officeGraphiteFailure: WebGPU device lost (destroyed)\n')
    child.stderr.write('officeGraphiteFrame {"incomplete":')
    expect(output.mock.calls.map(([line]) => line)).toEqual(enabled === '1'
      ? ['officeGraphiteFrame {"frameId":4}\n', 'officeGraphite surfaces=2 readbacks=0\n', 'officeGanesh gpuCopies=1 outputReadbacks=0 outputBitmapExtractions=0\n'] : [])
    const closed = transport.close(); child.emit('close', 0); await closed
  })
  it.each(['1', '0', undefined])('forwards only opt-in load stages and callbacks (%s)', async enabled => {
    const env = enabled === undefined ? {} : { OFFICE_LOAD_DIAGNOSTICS: enabled }
    const { child, transport, send } = fixture(1000, env)
    send({ kind: 'ready', protocol: 4, frameForwardingProtocol: 2, frameForwardingTransferable: true }); await transport.opened()
    const output = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    child.stderr.write('private path\nofficeLoad editor-initialize-')
    child.stderr.write('begin\r\nofficeLoad {"type":22,"payload":"error"}\n')
    child.stderr.write('officeGraphiteFrame {"frameId":4}\nofficeLoad ' + 'x'.repeat(65537) + '\n')
    child.stderr.write('officeLoad incomplete')
    expect(output.mock.calls.map(([line]) => line)).toEqual(enabled === '1'
      ? ['officeLoad editor-initialize-begin\n', 'officeLoad {"type":22,"payload":"error"}\n'] : [])
    const closed = transport.close(); child.emit('close', 0); await closed
  })
  it('reports a generic operation failure when the native reply has no error text', async () => {
    const { child, transport, send } = fixture()
    send({ kind: 'ready', protocol: 4, frameForwardingProtocol: 2, frameForwardingTransferable: true }); await transport.opened()
    const pending = expect(transport.request({ op: 'info' })).rejects.toThrow('operation failed')
    send({ kind: 'reply', id: 1, ok: false }); await pending
    const closed = transport.close(); child.emit('close', 0); await closed
  })
  it.each(['push', 'finish'] as const)('normalizes parser failures at %s', async method => {
    const { child, transport } = fixture()
    const opened = expect(transport.opened()).rejects.toThrow('parser failed')
    vi.spyOn(EditorFrameReader.prototype, method).mockImplementationOnce(() => { throw 'parser failed' })
    if (method === 'push') child.stdout.write(Buffer.from([1]))
    child.emit('close', 1)
    await opened; await transport.close()
  })
  it.each([undefined, 1, 3])('rejects a missing or incompatible frame-forwarding protocol (%s)', async (frameForwardingProtocol) => {
    const { child, transport, send } = fixture()
    const opened = expect(transport.opened()).rejects.toThrow('editor protocol 4 and frame-forwarding protocol 1')
    send({ kind: 'ready', protocol: 4, frameForwardingProtocol })
    await opened
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    child.emit('close', 1)
    await transport.close()
  })
  it('rejects a protocol 1 engine that predates transferable frame-forwarding channels', async () => {
    const { child, transport, send } = fixture()
    const opened = expect(transport.opened()).rejects.toThrow('predates transferable frame-forwarding channels')
    send({ kind: 'ready', protocol: 4, frameForwardingProtocol: 2 })
    await opened
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    child.emit('close', 1)
    await transport.close()
  })
  it.each([1, 2, 3])('rejects an engine without the current streaming protocol (%i)', async (protocol) => {
    const { child, transport, send } = fixture()
    const opened = expect(transport.opened()).rejects.toThrow()
    send({ kind: 'ready', protocol })
    await opened
    child.emit('close', 1)
    await transport.close()
  })
  it('delivers presentation status without consuming a pending control reply', async () => {
    const { child, transport, send } = fixture()
    send({ kind: 'ready', protocol: 4, frameForwardingProtocol: 2, frameForwardingTransferable: true }); await transport.opened()
    const event = vi.fn()
    transport.onEvent(event)
    const control = transport.request({ op: 'presentation', action: 'stream', enabled: true, requestId: 'stream', generation: 1 })
    send({ kind: 'presentation', part: 2, ended: false })
    expect(event).toHaveBeenCalledWith({ kind: 'presentation', part: 2, ended: false })
    send({ kind: 'reply', id: 1, ok: true }); await control
    const closed = transport.close(); child.emit('close', 0); await closed
  })
  it('rejects malformed asynchronous presentation status', async () => {
    const { child, transport, send } = fixture()
    send({ kind: 'ready', protocol: 4, frameForwardingProtocol: 2, frameForwardingTransferable: true }); await transport.opened()
    const failed = expect(transport.request({ op: 'info' })).rejects.toThrow()
    send({ kind: 'presentation', part: -1, ended: false })
    await failed
    child.emit('close', 1); await transport.close()
  })
  it('settles initialization and every queued request on a crash', async () => {
    const { child, transport } = fixture()
    const opened = expect(transport.opened()).rejects.toThrow(/exited/)
    const requests = [expect(transport.request({ op: 'info' })).rejects.toThrow(/exited/), expect(transport.request({ op: 'paint' })).rejects.toThrow(/exited/)]
    child.emit('close', 1)
    await Promise.all([opened, ...requests]); await transport.close()
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
  })
  it('returns command errors without stranding a subsequent successful request', async () => {
    const { child, transport, send } = fixture()
    send({ kind: 'ready', protocol: 4, frameForwardingProtocol: 2, frameForwardingTransferable: true }); await transport.opened()
    expect(transport.processId).toBe(4321)
    const failed = expect(transport.request({ op: 'command' })).rejects.toThrow('read-only')
    send({ kind: 'reply', id: 1, ok: false, error: 'read-only' }); await failed
    const next = transport.request({ op: 'info' })
    send({ kind: 'reply', id: 2, ok: true, revision: 0 }); expect((await next).control.ok).toBe(true)
    const closed = transport.close(); child.emit('close', 0); await closed
    expect(child.kill).not.toHaveBeenCalled()
  })
  it('kills timed out work and joins process exit separately', async () => {
    vi.useFakeTimers()
    const { child, transport, send } = fixture(100)
    send({ kind: 'ready', protocol: 4, frameForwardingProtocol: 2, frameForwardingTransferable: true }); await transport.opened()
    const failed = expect(transport.request({ op: 'save' })).rejects.toThrow(/timed out/)
    await vi.advanceTimersByTimeAsync(100); await failed
    let joined = false
    const closed = transport.close().then(() => { joined = true })
    await Promise.resolve(); expect(joined).toBe(false)
    child.emit('close', null); await closed
  })
  it('rejects truncated output and cancellation even after startup', async () => {
    for (const stop of ['truncated', 'abort']) {
      const { child, transport, controller, send } = fixture()
      send({ kind: 'ready', protocol: 4, frameForwardingProtocol: 2, frameForwardingTransferable: true }); await transport.opened()
      const failed = expect(transport.request({ op: 'info' })).rejects.toThrow()
      if (stop === 'truncated') child.stdout.write(Buffer.from([0, 0]))
      else controller.abort(new Error('cancelled'))
      child.emit('close', 0); await failed; await transport.close()
    }
  })
})


it('reports document import before readiness without completing the opening request', async () => {
  const progress = vi.fn()
  const { child, transport, send } = fixture(1000, {}, undefined, progress)
  let ready = false
  const opened = transport.opened().then(() => { ready = true })
  send({ kind: 'loading', stage: 'document' })
  await Promise.resolve()
  expect(progress).toHaveBeenCalledWith('document')
  expect(ready).toBe(false)
  send({ kind: 'ready', protocol: 4, frameForwardingProtocol: 2, frameForwardingTransferable: true }); await opened
  const closed = transport.close(); child.emit('close', 0); await closed
})

it.each([undefined, 'document', 'invalid'])('contains progress observers and rejects invalid startup stages (%s)', async stage => {
  const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
  const { child, transport, send } = fixture(1000, {}, undefined, () => { throw 'observer failed' })
  if (stage === 'document') {
    send({ kind: 'loading', stage })
    expect(warning).toHaveBeenCalledWith('observer failed')
    send({ kind: 'ready', protocol: 4, frameForwardingProtocol: 2, frameForwardingTransferable: true }); await transport.opened()
  } else {
    const opened = expect(transport.opened()).rejects.toThrow('Invalid native loading stage')
    send({ kind: 'loading', stage }); await opened
  }
  const closed = transport.close(); child.emit('close', 0); await closed
})


it('reports an Error from a loading observer as a warning', async () => {
  const failure = new Error('observer')
  const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
  const { child, transport, send } = fixture(1000, {}, undefined, () => { throw failure })
  send({ kind: 'loading', stage: 'document' })
  expect(warning).toHaveBeenCalledWith(failure)
  send({ kind: 'ready', protocol: 4, frameForwardingProtocol: 2, frameForwardingTransferable: true }); await transport.opened()
  const closed = transport.close(); child.emit('close', 0); await closed
})
