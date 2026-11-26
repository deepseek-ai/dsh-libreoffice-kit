/** Editor ordering and ownership with real private files and an isolated process adapter. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EditorEvent } from '../src/editor-types.ts'
import type { EditorFrame } from '../src/editor-protocol.ts'
import { documentFixture } from './document-fixture.ts'

const fixture = vi.hoisted(() => ({
  engine: vi.fn(), target: vi.fn(), opened: vi.fn(), request: vi.fn(), close: vi.fn(),
  acquire: vi.fn(), executable: '', args: [] as string[], signal: undefined as AbortSignal | undefined,
  source: undefined as Uint8Array | undefined,
  progress: undefined as ((stage: 'document') => void) | undefined,
  event: undefined as ((event: EditorEvent) => void) | undefined,
}))
vi.mock('../src/engine.ts', () => ({ resolveEngine: fixture.engine, platformTarget: fixture.target }))
vi.mock('../src/font-snapshot-state.ts', () => ({ FontSnapshotState: class { acquire = fixture.acquire } }))
vi.mock('../src/font-loader.ts', () => ({
  createFontLoader: (_options: unknown, _metadata: unknown, register: (name: string, bytes: Uint8Array) => string) => ({
    files: [register('fixture.ttf', new Uint8Array([1]))], missingFonts: ['Fixture'], substitutions: [],
  }),
  preloadFonts: () => {},
}))
vi.mock('../src/native.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../src/native.ts')>(),
  nativeEnvironment: () => ({}), prepareNativeFontProfile: async () => {},
}))
vi.mock('../src/editor-transport.ts', () => ({ EditorTransport: class {
  processId = 4321
  constructor(executable: string, args: string[], _env: object, _timeout: number, _limit: number, signal: AbortSignal, _control: number, source: Uint8Array, progress?: (stage: 'document') => void) {
    fixture.progress = progress
    fixture.source = source; fixture.executable = executable; fixture.args = args; fixture.signal = signal
  }
  opened = fixture.opened
  request = fixture.request
  close = fixture.close
  onEvent(listener: (event: EditorEvent) => void) { fixture.event = listener }
} }))
import { openDocument, type EditorDocument, type OpenDocumentOptions } from '../src/editor.ts'

const bytes = documentFixture('Disposable editor fixture')
const geometry = { documentType: 0, renderBackend: 'raster', width: 12000, height: 16000, part: 0, rectangles: '0,0,12000,16000', parts: [{ index: 0, name: 'Page' }] }
const frame = (control: Record<string, unknown>, pixels = Buffer.alloc(0)): EditorFrame => ({ control, pixels })
const documents: EditorDocument[] = []
const scratch = () => fixture.args[fixture.args.indexOf('--scratch-directory') + 1]!
async function open(options: Partial<OpenDocumentOptions> = {}): Promise<EditorDocument> {
  const document = await openDocument({ format: 'docx', bytes, options: { fontDirectories: [] }, ...options })
  documents.push(document)
  return document
}
beforeEach(() => {
  vi.resetAllMocks()
  fixture.event = undefined; fixture.args = []; fixture.signal = undefined
  fixture.engine.mockResolvedValue({ backend: 'native', executable: '/fixture/engine', programDirectory: '/fixture/program' })
  fixture.target.mockReturnValue('darwin-arm64')
  fixture.acquire.mockResolvedValue({ faces: [] })
  fixture.opened.mockResolvedValue(frame(geometry))
  fixture.close.mockResolvedValue(undefined)
  fixture.request.mockImplementation(async (control: Record<string, unknown>) => {
    if (control.op === 'save') await writeFile(String(control.path), bytes)
    return frame({ ...geometry, revision: 0, text: 'selection', value: '{}', shared: true, requestId: 'image' })
  })
})
afterEach(async () => {
  await Promise.all(documents.splice(0).map(document => document.close()))
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it.each([undefined, 'auto', 'ganesh', 'graphite', 'raster'] as const)('selects %s rendering before opening the native document', async renderBackend => {
  await open(renderBackend === undefined ? {} : { renderBackend })
  expect(fixture.args[fixture.args.indexOf('--render-backend') + 1]).toBe(renderBackend ?? 'auto')
  expect(fixture.args[fixture.args.indexOf('--graphite-cache-bytes') + 1]).toBe(String(128 * 1024 * 1024))
})

it('rejects an unsupported JavaScript backend before launching', async () => {
  // @ts-expect-error JavaScript callers can supply an unsupported backend.
  await expect(open({ renderBackend: 'metal' })).rejects.toThrow('Unsupported native render backend')
  expect(fixture.args).toEqual([])
})

it('rejects engines without native preview before staging any files', async () => {
  fixture.engine.mockResolvedValueOnce({ backend: 'wasm', root: '/engine', programDirectory: '/program', loader: '/loader', wasm: '/wasm', data: '/data', metadata: '/metadata' })
  await expect(open()).rejects.toThrow('Native editing requires a preview-capable native engine package.')
  fixture.engine.mockResolvedValueOnce({ backend: 'native', executable: '/fixture/engine', programDirectory: '/fixture/program', legacyInputPath: true })
  await expect(open()).rejects.toThrow('Native editing requires a preview-capable native engine package.')
  // Linux engines are qualified for conversion and rendering only.
  for (const target of ['linux-x64-glibc', 'linux-arm64-glibc']) {
    fixture.target.mockReturnValue(target)
    await expect(open()).rejects.toThrow('Native editing is unavailable with Linux engines, which support conversion and rendering only.')
  }
  expect(fixture.args).toEqual([])
})

it('passes an explicit Graphite cache budget separately from display limits', async () => {
  await open({ renderBackend: 'graphite', graphiteCacheBytes: 64 * 1024 * 1024 })
  expect(fixture.args[fixture.args.indexOf('--graphite-cache-bytes') + 1]).toBe(String(64 * 1024 * 1024))
})

it.each([0, 1, 1.5, Number.POSITIVE_INFINITY])('rejects an invalid Graphite cache budget %s before launching', async graphiteCacheBytes => {
  await expect(open({ renderBackend: 'graphite', graphiteCacheBytes })).rejects.toThrow('Graphite cache budget')
  expect(fixture.args).toEqual([])
})

it.each(['ganesh', 'graphite', 'raster'] as const)(
  'reports resolved native backend %s from the opened frame', async renderBackend => {
    fixture.opened.mockResolvedValue(frame({ ...geometry, renderBackend }))
    expect((await open()).initialInfo.renderBackend).toBe(renderBackend)
  })

it('owns input bytes in memory and font files until joined closure', async () => {
  const source = new Uint8Array(bytes)
  const document = await open({ bytes: source, writable: true })
  const directory = scratch()
  source.fill(0)
  expect(fixture.source).toEqual(Buffer.from(bytes))
  expect(fixture.args).not.toContain('--input-path')
  expect(fixture.args[fixture.args.indexOf('--input-bytes') + 1]).toBe(String(bytes.byteLength))
  expect(existsSync(join(directory, 'document.docx'))).toBe(false)
  expect(await readFile(join(directory, 'fonts/fixture.ttf'))).toEqual(Buffer.from([1]))
  expect(document).toMatchObject({ writable: true, processId: 4321, missingFonts: ['Fixture'], revision: 0 })
  const exited = Promise.withResolvers<void>()
  fixture.close.mockReturnValue(exited.promise)
  const closing = document.close()
  expect(document.close()).toBe(closing)
  await expect(document.getInfo()).rejects.toThrow('closing')
  expect(existsSync(directory)).toBe(true)
  exited.resolve(); await closing
  expect(existsSync(directory)).toBe(false)
  expect(fixture.signal?.aborted).toBe(true)
})

it.each([false, true])('keeps long Windows engine paths reachable until exit (startup failure: %s)', async startupFailure => {
  const directory = await mkdtemp(join(tmpdir(), 'editor-engine-'))
  const closing = Promise.withResolvers<void>()
  const exited = Promise.withResolvers<void>()
  try {
    const root = join(directory, 'a'.repeat(100), 'b'.repeat(100), 'c'.repeat(60))
    const programDirectory = join(root, 'program')
    await mkdir(programDirectory, { recursive: true })
    const executable = join(root, 'helper.exe')
    await writeFile(executable, 'helper fixture')
    await writeFile(join(programDirectory, 'resource'), 'engine resource')
    fixture.engine.mockResolvedValue({ backend: 'native', root, executable, programDirectory })
    vi.stubGlobal('process', { ...process, platform: 'win32' })
    fixture.close.mockImplementation(() => { closing.resolve(); return exited.promise })
    if (startupFailure) fixture.opened.mockRejectedValue(new Error('startup failed'))
    const opening = open({ options: { fontDirectories: [], fontMetadataCacheDirectory: false } })
    let finished: Promise<unknown>
    if (startupFailure) finished = opening.catch(error => error)
    else {
      const document = await opening
      expect(fixture.close).not.toHaveBeenCalled()
      finished = document.close()
    }
    await Promise.race([closing.promise, finished])
    const profile = join(scratch(), 'profile')
    expect(fixture.executable).toBe(join(profile, 'dsoffice.exe'))
    expect(fixture.args[fixture.args.indexOf('--program-directory') + 1]).toBe(join(profile, 'engine', 'program'))
    expect(await readFile(fixture.executable, 'utf8')).toBe('helper fixture')
    expect(await readFile(join(profile, 'engine', 'program', 'resource'), 'utf8')).toBe('engine resource')
    exited.resolve()
    const result = await finished
    if (startupFailure) expect(result).toMatchObject({ message: 'startup failed' })
    expect(existsSync(scratch())).toBe(false)
    expect(await readFile(join(programDirectory, 'resource'), 'utf8')).toBe('engine resource')
    expect(fixture.close).toHaveBeenCalledOnce()
  } finally {
    exited.resolve()
    await rm(directory, { recursive: true, force: true })
  }
})

it('serializes accepted input, barriers and export, preserving the saved revision', async () => {
  const document = await open({ writable: true })
  const applied = Promise.withResolvers<EditorFrame>()
  fixture.request.mockReturnValueOnce(applied.promise)
  const input = document.input({ op: 'composition', type: 0, text: 'English 中文 😀' })
  const barrier = document.waitForInput(7)
  const saved = document.exportSnapshot()
  await Promise.resolve()
  expect(fixture.request).toHaveBeenCalledTimes(1)
  applied.resolve(frame({ revision: 2 })); await input; await barrier
  const snapshot = await saved
  expect(snapshot.bytes).toEqual(Buffer.from(bytes))
  expect(fixture.request.mock.calls.map(([control]) => control.op)).toEqual(['composition', 'inputBarrier', 'save'])
  expect(document.revision).toBe(2)
  expect(existsSync(fixture.request.mock.calls[2]![0].path)).toBe(false)
})

it('permits read-only navigation while rejecting mutation and export', async () => {
  const document = await open()
  await document.dispatch('SelectAll')
  await document.input({ op: 'mouse', type: 0, x: 0, y: 0, count: 1, buttons: 0, modifiers: 0 })
  await document.input({ op: 'key', type: 0, character: 0, key: 1024 })
  await expect(document.input({ op: 'key', type: 0, character: 65, key: 1024 })).rejects.toThrow('read-only')
  await expect(document.input({ op: 'key', type: 0, character: 0, key: 65 })).rejects.toThrow('read-only')
  await expect(document.input({ op: 'composition', type: 0, text: 'x' })).rejects.toThrow('read-only')
  await expect(document.dispatch('Bold')).rejects.toThrow('read-only')
  await expect(document.exportSnapshot()).rejects.toThrow('read-only')
})

it('routes viewport, selection, shared images and presentation controls without pixel substitution', async () => {
  const document = await open({ writable: true })
  const rectangle = { x: 0, y: 0, width: 150, height: 150 }
  await document.attachSurfaceTransport('private-test-tx', { timeoutMs: 1000 })
  expect(fixture.request).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'attachSurfaceTransport', tx: 'private-test-tx', timeoutMs: 1000 }))
  await expect(document.attachSurfaceTransport('', { timeoutMs: 1000 })).rejects.toThrow('TX credential is required')
  for (const timeoutMs of [0, 1.5, 120_000])
    await expect(document.attachSurfaceTransport('private-test-tx', { timeoutMs })).rejects.toThrow('below the operation timeout')
  await document.detachSurfaceTransport()
  await document.setViewport({ ...rectangle, pixelSize: 1, twipSize: 15 })
  expect(await document.setPart(0)).toEqual(document.initialInfo)
  expect(await document.getInfo()).toEqual(document.initialInfo)
  expect(await document.getSelection('text/plain;charset=utf-8')).toBe('selection')
  expect(await document.getValues('CharFontName')).toBe('{}')
  expect(await document.getValues('ViewRowColumnHeaders', rectangle)).toBe('{}')
  await document.dispatch('Bold', { Bold: { type: 'boolean', value: true } })
  const request = { requestId: 'image', generation: 1 }
  expect(await document.renderSurface(rectangle, 10, 10, request)).toMatchObject({ shared: true, requestId: 'image', part: 0 })
  await document.renderSurface({ ...rectangle, part: 2 }, 10, 10, request)
  expect(fixture.request).toHaveBeenLastCalledWith({ ...rectangle, part: 2, op: 'paintSurface', pixelWidth: 10, pixelHeight: 10, surface: request })
  expect(await document.presentationSurface(request)).toMatchObject({ shared: true })
  await document.presentation({ action: 'stop' })
  fixture.request.mockResolvedValue(frame({ pixelWidth: 1, pixelHeight: 1, revision: 1, pixelFormat: 'rgba-straight' }, Buffer.alloc(4)))
  expect((await document.render(rectangle, 1, 1)).pixels).toHaveLength(4)
  await document.render({ ...rectangle, part: 1 }, 1, 1)
  expect(fixture.request).toHaveBeenLastCalledWith({ ...rectangle, part: 1, op: 'paint', pixelWidth: 1, pixelHeight: 1 })
  expect((await document.presentationFrame()).pixels).toHaveLength(4)
})

it('contains observer exceptions and ignores repeated or older revisions', async () => {
  const document = await open()
  const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
  const observed = vi.fn()
  document.onEvent(() => { throw new Error('observer') })
  document.onEvent(() => { throw 'observer string' })
  const unsubscribe = document.onEvent(observed)
  fixture.event?.({ kind: 'revision', revision: 2 })
  fixture.event?.({ kind: 'revision', revision: 1 })
  fixture.event?.({ kind: 'revision', revision: 2 })
  fixture.event?.({ kind: 'callback', type: 1, payload: 'invalidate' })
  expect(observed).toHaveBeenCalledTimes(2)
  expect(warning).toHaveBeenCalledTimes(4)
  unsubscribe()
  fixture.event?.({ kind: 'presentation', part: 0, ended: true })
  expect(observed).toHaveBeenCalledTimes(2)
})

it('bounds queued inputs and resumes after rejected operations settle', async () => {
  const document = await open({ writable: true })
  const applied = Promise.withResolvers<EditorFrame>()
  fixture.request.mockReturnValueOnce(applied.promise)
  const text = 'x'.repeat(4 * 1024 * 1024)
  const pending = document.input({ op: 'composition', type: 0, text })
  await expect(document.input({ op: 'composition', type: 0, text })).rejects.toThrow('queue is full')
  applied.reject(new Error('input failed'))
  await expect(pending).rejects.toThrow('input failed')
  await document.getInfo()
})

it.each([
  { documentType: 3 }, { rectangles: false }, { parts: [] }, { parts: new Array(10001) },
  { parts: [null] }, { parts: [{}] }, { parts: [{ index: -1, name: 'invalid' }] },
  { parts: [{ index: 0, name: false }] },
])('rejects invalid native geometry and joins the process', async invalid => {
  fixture.opened.mockResolvedValue(frame({ ...geometry, ...invalid }))
  await expect(open()).rejects.toThrow(/document|geometry|part/)
  expect(fixture.close).toHaveBeenCalledOnce()
  expect(existsSync(scratch())).toBe(false)
})

it.each([1, 2])('maps native document type %i', async documentType => {
  fixture.opened.mockResolvedValue(frame({ ...geometry, documentType }))
  expect((await open()).initialInfo.documentType).toBe(documentType === 1 ? 'spreadsheet' : 'presentation')
})

it.each([undefined, 'auto', 'vulkan'])('rejects invalid resolved rendering backend %s', async renderBackend => {
  fixture.opened.mockResolvedValue(frame({ ...geometry, renderBackend }))
  await expect(open()).rejects.toThrow('rendering backend')
  expect(fixture.close).toHaveBeenCalledOnce()
})

it('rejects invalid selection, command and shared replies', async () => {
  const document = await open()
  fixture.request.mockResolvedValue(frame({ revision: 0 }))
  await expect(document.getSelection('text/html')).rejects.toThrow('selection')
  await expect(document.getValues('CharFontName')).rejects.toThrow('command result')
  const surface = { requestId: 'image', generation: 1 }
  for (const [control, pixels] of [
    [{ revision: 0, shared: true, requestId: 'image' }, Buffer.alloc(4)],
    [{ revision: 0, shared: false, requestId: 'image' }, Buffer.alloc(0)],
    [{ revision: 0, shared: true, requestId: 1 }, Buffer.alloc(0)],
  ] as const) {
    fixture.request.mockResolvedValue(frame(control, pixels))
    await expect(document.presentationSurface(surface)).rejects.toThrow('shared surface')
  }
  fixture.request.mockResolvedValue(frame({ revision: 0, shared: true, requestId: 'image', width: 1, height: 1, ended: true }))
  expect(await document.presentationSurface(surface)).toEqual({ revision: 0, shared: true, requestId: 'image', width: 1, height: 1, ended: true })
})

it('rejects invalid and oversized snapshots while removing temporary exports', async () => {
  const document = await open({ writable: true, options: { maxOutputBytes: 10, fontDirectories: [] } })
  await expect(document.exportSnapshot()).rejects.toThrow('maxOutputBytes')
  fixture.request.mockImplementation(async (control: Record<string, unknown>) => {
    await writeFile(String(control.path), 'bad'); return frame({ revision: 0 })
  })
  await expect(document.exportSnapshot()).rejects.toThrow()
  for (const [control] of fixture.request.mock.calls) expect(existsSync(control.path)).toBe(false)
})

it('rejects unsupported inputs, cancellation and unavailable engines before native startup', async () => {
  await expect(open({ format: 'pdf' as 'docx' })).rejects.toThrow('DOCX')
  await expect(open({ bytes: new Uint8Array() })).rejects.toThrow('empty')
  await expect(open({ options: { maxInputBytes: 1 } })).rejects.toThrow('maxInputBytes')
  await expect(open({ signal: AbortSignal.abort(new Error('cancelled')) })).rejects.toThrow('cancelled')
  fixture.engine.mockResolvedValue({ backend: 'wasm' })
  await expect(open()).rejects.toThrow('native engine')
  expect(fixture.opened).not.toHaveBeenCalled()
})

it('removes private files when document inspection or font preparation fails', async () => {
  await expect(open({ bytes: new Uint8Array([1]) })).rejects.toThrow()
  fixture.acquire.mockRejectedValue(new Error('font snapshot failed'))
  await expect(open()).rejects.toThrow('font snapshot failed')
  expect(fixture.opened).not.toHaveBeenCalled()
})


it('reports font preparation, process startup, and native document import in order', async () => {
  const progress = vi.fn()
  fixture.opened.mockImplementation(async () => { fixture.progress?.('document'); return frame(geometry) })
  await open({ onProgress: progress })
  expect(progress.mock.calls.flat()).toEqual(['fonts', 'engine', 'document'])
})

it.each([new Error('observer'), 'observer'])('observer failure does not abort opening (%s)', async failure => {
  const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
  await open({ onProgress: () => { throw failure } })
  expect(warning).toHaveBeenCalledTimes(2)
})
