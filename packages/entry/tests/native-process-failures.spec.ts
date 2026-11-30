import { EventEmitter } from 'node:events'
import { Writable } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { spawnNative } from '../src/native-process.ts'

// Exercise the Win32 ABI's failure contracts on every CI platform. Real helper
// processes, arguments, throughput and cancellation remain in native-process.spec.ts.
const system = vi.hoisted(() => ({
  createPipe: vi.fn(), closeHandle: vi.fn(), peek: vi.fn(), lastError: vi.fn(),
  convertSecurityDescriptor: vi.fn(), localFree: vi.fn(), struct: vi.fn(),
  openFd: vi.fn(), closeFd: vi.fn(), read: vi.fn(), writeStream: vi.fn(), spawn: vi.fn(),
}))
vi.mock('node:module', () => ({ createRequire: () => () => ({ struct: system.struct, pointer: (type: object | string) => type, out: (type: object | string) => type, load: () => ({ func: (signature: string, name?: string) => {
  if (name === 'CreatePipe') return system.createPipe
  if (signature.includes('CreatePipe')) return system.createPipe
  if (signature.includes('CloseHandle')) return system.closeHandle
  if (signature.includes('LocalFree')) return system.localFree
  if (signature.includes('PeekNamedPipe')) return system.peek
  if (signature.includes('GetLastError')) return system.lastError
  if (signature.includes('ConvertStringSecurityDescriptorToSecurityDescriptorW')) return system.convertSecurityDescriptor
  if (signature.includes('uv_open_osfhandle')) return system.openFd
  throw new Error(`Unexpected ABI: ${signature}`)
} }) }) }))
vi.mock('node:fs', () => ({ closeSync: system.closeFd, readSync: system.read, createWriteStream: system.writeStream }))
vi.mock('node:child_process', () => ({ spawn: system.spawn }))

let handles: Set<number>
let processChild: EventEmitter & { pid: number | undefined; exitCode: number | null; signalCode: NodeJS.Signals | null; kill: ReturnType<typeof vi.fn> }
let input: Writable
beforeEach(() => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
  handles = new Set()
  let nextHandle = 1
  system.createPipe.mockImplementation((read, write) => {
    read[0] = nextHandle++; write[0] = nextHandle++
    handles.add(read[0]); handles.add(write[0])
    return 1
  })
  system.openFd.mockImplementation(handle => handle)
  system.struct.mockReturnValue({ size: 24 })
  system.convertSecurityDescriptor.mockImplementation((_sddl, _revision, descriptor) => { descriptor[0] = 99; return 1 })
  system.localFree.mockReturnValue(null)
  system.closeHandle.mockImplementation(handle => { expect(handles.delete(handle)).toBe(true); return 1 })
  system.closeFd.mockImplementation(handle => { expect(handles.delete(handle)).toBe(true) })
  system.lastError.mockReturnValue(109)
  system.peek.mockReturnValue(0)
  input = new Writable({ write(_chunk, _encoding, callback) { callback() },
    destroy(error, callback) { system.closeFd(2); callback(error) } })
  system.writeStream.mockReturnValue(input)
  processChild = Object.assign(new EventEmitter(), { pid: 4321 as number | undefined, exitCode: null, signalCode: null, kill: vi.fn(() => true) })
  system.spawn.mockReturnValue(processChild)
})
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks() })

function observe() {
  const child = spawnNative('verified-helper', ['literal argument'], { TEST: 'value' })
  const failures: Error[] = []
  child.on('error', error => failures.push(error))
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  return { child, failures, closed }
}

it.each([1, 2, 3])('releases owned descriptors when pipe %i cannot be created', async pipe => {
  const create = system.createPipe.getMockImplementation()!
  system.createPipe.mockImplementation((...args) => system.createPipe.mock.calls.length === pipe ? 0 : create(...args))
  expect(() => spawnNative('helper', [], {})).toThrow('CreatePipe failed: 109')
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(handles.size).toBe(0)
  expect(system.spawn).not.toHaveBeenCalled()
  expect(system.localFree).toHaveBeenCalledTimes(pipe)
})

it('grants only anonymous pipe read/write access for restricted Windows tokens', async () => {
  const { child, closed } = observe()
  expect(system.convertSecurityDescriptor).toHaveBeenCalledWith(Buffer.from('D:(A;;GRGW;;;WD)\0', 'utf16le'), 1, expect.any(Array), null)
  for (const [, , attributes] of system.createPipe.mock.calls) {
    expect(attributes).toEqual({ nLength: 24, lpSecurityDescriptor: 99, bInheritHandle: 0 })
  }
  expect(system.localFree).toHaveBeenCalledTimes(3)
  processChild.emit('close', 0, null)
  child.stdout.resume(); child.stderr.resume()
  await closed
})

it('refuses a pipe when its security descriptor cannot be constructed', () => {
  system.convertSecurityDescriptor.mockReturnValue(0)
  expect(() => spawnNative('helper', [], {})).toThrow('Pipe security descriptor failed: 109')
  expect(system.createPipe).not.toHaveBeenCalled()
  expect(system.localFree).not.toHaveBeenCalled()
})

it.each([1, 2])('closes both handles when descriptor conversion %i fails', async descriptor => {
  system.openFd.mockImplementation(handle => system.openFd.mock.calls.length === descriptor ? -1 : handle)
  expect(() => spawnNative('helper', [], {})).toThrow(/Cannot open anonymous (input|output) descriptor/)
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(handles.size).toBe(0)
})

it('releases every pipe when spawning throws synchronously', async () => {
  system.spawn.mockImplementation(() => { throw new Error('spawn denied') })
  expect(() => spawnNative('helper', [], {})).toThrow('spawn denied')
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(handles.size).toBe(0)
})

it('inherits descriptors and reports process state only after EOF drains', async () => {
  const { child, failures, closed } = observe()
  expect(system.spawn).toHaveBeenCalledWith('verified-helper', ['literal argument'],
    { stdio: [1, 4, 6], windowsHide: true, env: { TEST: 'value' } })
  expect(child.exitCode).toBeNull(); expect(child.signalCode).toBeNull()
  expect(child.pid).toBe(processChild.pid)
  processChild.pid = undefined
  expect(child.pid).toBeUndefined()
  expect(child.kill('SIGTERM')).toBe(true)
  expect(processChild.kill).toHaveBeenCalledWith('SIGTERM')
  processChild.exitCode = 7; processChild.signalCode = 'SIGTERM'
  processChild.emit('close', 7, 'SIGTERM')
  child.stdout.resume(); child.stderr.resume()
  await closed
  expect(child.exitCode).toBe(7); expect(child.signalCode).toBe('SIGTERM')
  expect(failures).toEqual([])
  expect(handles.size).toBe(0)
})

it.each(['peek', 'read', 'stdin', 'close'])('kills the helper and preserves a %s failure through cleanup', async failure => {
  const { child, failures, closed } = observe()
  if (failure === 'peek') system.lastError.mockReturnValue(5)
  if (failure === 'read') {
    system.peek.mockImplementation((_handle, _buffer, _size, _read, available) => { available[0] = 4; return 1 })
    system.read.mockImplementation(() => { throw new Error('read failed') })
  }
  if (failure === 'stdin') input.destroy(new Error('stdin failed'))
  if (failure === 'close') {
    const close = system.closeFd.getMockImplementation()!
    system.closeFd.mockImplementation(handle => { close(handle); if (handle === 3) throw new Error('close failed') })
  }
  child.stdout.resume(); child.stderr.resume()
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(processChild.kill).toHaveBeenCalledWith('SIGKILL')
  processChild.emit('close', null, 'SIGKILL')
  await closed
  expect(failures).toHaveLength(1)
  expect(failures[0]!.message).toMatch(/PeekNamedPipe failed: 5|read failed|stdin failed|close failed/)
  expect(handles.size).toBe(0)
})

it('keeps the original I/O error if descriptor cleanup also fails', async () => {
  const { child, failures, closed } = observe()
  system.lastError.mockReturnValue(5)
  const close = system.closeFd.getMockImplementation()!
  system.closeFd.mockImplementation(handle => { close(handle); if (handle === 3) throw new Error('cleanup failed') })
  child.stdout.resume(); child.stderr.resume()
  await new Promise<void>(resolve => setImmediate(resolve))
  processChild.emit('error', new Error('later process error'))
  processChild.emit('close', null, 'SIGKILL')
  await closed
  expect(failures.map(error => error.message)).toEqual(['PeekNamedPipe failed: 5'])
  expect(handles.size).toBe(0)
})

it('delivers spawn errors after closing the input and both output streams', async () => {
  const { child, failures, closed } = observe()
  processChild.emit('error', new Error('spawn failed'))
  processChild.emit('close', -1, null)
  child.stdout.resume(); child.stderr.resume()
  await closed
  expect(failures.map(error => error.message)).toEqual(['spawn failed'])
  expect(handles.size).toBe(0)
})

it('waits for pipe data, honors backpressure and drains a large output before close', async () => {
  const { child, failures, closed } = observe()
  let remaining = 131_075, waiting = true
  system.peek.mockImplementation((handle, _buffer, _size, _read, available) => {
    if (handle !== 3 || remaining === 0) return 0
    available[0] = waiting ? 0 : remaining
    waiting = false
    return 1
  })
  system.read.mockImplementation((_fd, buffer, _offset, length) => {
    buffer.fill(65); remaining -= length; return length
  })
  // Start polling without consuming: output must stop at the stream's high-water mark.
  expect(child.stdout.read(0)).toBeNull()
  await new Promise<void>(resolve => child.stdout.once('readable', resolve))
  expect(remaining).toBe(65_539)
  let count = 0
  child.stdout.on('data', buffer => { count += buffer.length; expect(buffer.every((byte: number) => byte === 65)).toBe(true) })
  child.stderr.resume()
  processChild.emit('close', 0, null)
  await closed
  expect(count).toBe(131_075)
  expect(failures).toEqual([])
  expect(handles.size).toBe(0)
})

it('drains incremental output without starting duplicate polling loops', async () => {
  const { child, failures, closed } = observe()
  let remaining = 3, output = ''
  system.peek.mockImplementation((handle, _buffer, _size, _read, available) => {
    if (handle !== 3 || remaining === 0) return 0
    available[0] = 1
    return 1
  })
  system.read.mockImplementation((_fd, buffer) => { remaining--; buffer[0] = 65; return 1 })
  child.stdout.on('data', buffer => { output += buffer.toString() })
  child.stderr.resume()
  processChild.emit('close', 0, null)
  await closed
  expect(output).toBe('AAA')
  expect(system.peek).toHaveBeenCalledTimes(5)
  expect(failures).toEqual([])
  expect(handles.size).toBe(0)
})

it('uses the normal process transport on POSIX', () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  expect(spawnNative('helper', ['arg'], { TEST: 'value' })).toBe(processChild)
  expect(system.spawn).toHaveBeenCalledWith('helper', ['arg'], { stdio: 'pipe', windowsHide: true, env: { TEST: 'value' } })
  expect(system.createPipe).not.toHaveBeenCalled()
})

it('drains paused protocol streams after process exit and releases every descriptor', async () => {
  const { child, failures, closed } = observe()
  child.stdout.pause(); child.stderr.pause()
  processChild.emit('close', null, 'SIGKILL')
  try {
    await Promise.race([closed, new Promise<void>((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Paused pipes did not close')), 1000)
      void closed.then(() => clearTimeout(timer))
    })])
    expect(failures).toEqual([])
    expect(handles.size).toBe(0)
    expect(child.stdout.destroyed).toBe(true)
    expect(child.stderr.destroyed).toBe(true)
  } finally {
    child.stdout.resume(); child.stderr.resume()
    await closed
  }
})

it('ends a protocol reader that pauses after the helper exit already resumed stdout', async () => {
  const { child, failures, closed } = observe()
  let response: Buffer | undefined = Buffer.from('{"ok":false}\n')
  system.peek.mockImplementation((handle, _buffer, _size, _read, available) => {
    if (handle !== 3 || response === undefined) return 0
    available[0] = response.length
    return 1
  })
  system.read.mockImplementation((_fd, buffer: Buffer) => { const count = response!.copy(buffer); response = undefined; return count })
  child.stderr.resume()
  // The reader rejects its response and stops (as readline.close() pauses) after process exit, before pipe EOF.
  child.stdout.once('data', () => child.stdout.pause())
  processChild.emit('close', 1, null)
  try {
    await Promise.race([closed, new Promise<void>((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Pipe EOF after a late pause did not close the helper')), 1000)
      void closed.then(() => clearTimeout(timer))
    })])
    expect(child.stdout.readableFlowing).toBe(false)
    expect(child.stdout.destroyed).toBe(true)
    expect(failures).toEqual([])
    expect(handles.size).toBe(0)
  } finally {
    child.stdout.resume()
    await closed
  }
})
