/** Native, one-process-per-document editing. Batch conversion and Web WASM APIs are independent. */
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import type { ConverterOptions } from './index.ts'
import { resolveOptions } from './options.ts'
import { platformTarget, resolveEngine } from './engine.ts'
import { FontSnapshotState } from './font-snapshot-state.ts'
import { inspectDocument } from './document.ts'
import { createFontLoader, preloadFonts } from './font-loader.ts'
import { nativeEnvironment, prepareNativeEngine, prepareNativeFontProfile } from './native.ts'
import { EditorTransport } from './editor-transport.ts'
import { editorInteger as number, decodeEditorPixels as pixels, type EditorFrame } from './editor-protocol.ts'
import type { EditorArguments, EditorCommand, EditorEvent, EditorInfo, EditorInput, EditorPixels, EditorRectangle, EditorPaintRectangle, EditorViewport, OfficeFormat, PresentationControl } from './editor-types.ts'
export type { EditorArguments, EditorCommand, EditorEvent, EditorInfo, EditorInput, EditorPixels, EditorRectangle, EditorPaintRectangle, EditorViewport, OfficeFormat, PresentationControl } from './editor-types.ts'

/** Native loading phases before the document becomes available for rendering. */
export type EditorLoadingStage = 'fonts' | 'engine' | 'document'

/** Caller-owned bytes are copied before opening; native export never overwrites the caller's source. */
export interface OpenDocumentOptions {
  readonly bytes: Uint8Array
  readonly format: OfficeFormat
  /**
   * Select before native document initialization. `auto` prefers LibreOffice's Skia Ganesh GPU
   * backend (Vulkan on Windows, Metal on macOS) and keeps rendering on the CPU when the driver is
   * denylisted or the GPU context is unavailable; `ganesh` requires that backend, `graphite`
   * selects the experimental Dawn recorder, and `raster` forces CPU drawing for diagnostics.
   */
  readonly renderBackend?: 'auto' | 'ganesh' | 'graphite' | 'raster'
  /** Combined Graphite context/recorder cache budget; excludes live GPU resources and display textures. Default 128 MiB. */
  readonly graphiteCacheBytes?: number
  /** Only literal true permits input, content commands, and snapshots. Default is read-only. */
  readonly writable?: boolean
  /** Cancels the whole document lifetime; call close() to await filesystem cleanup. */
  readonly signal?: AbortSignal
  /** Reports actual loading phases; observer failures are warnings and do not abort loading. */
  readonly onProgress?: (stage: EditorLoadingStage) => void
  /** The converter's font/size settings and per-operation timeout also govern editing. */
  readonly options?: ConverterOptions
}

/** A snapshot identifies exactly the serialized document revision; later input remains unsaved. */
export interface EditorSnapshot { readonly bytes: Uint8Array; readonly format: OfficeFormat; readonly revision: number }

/** Correlation fields for a shared image delivered through the DSH native SDK. */
export interface EditorSurfaceRequest {
  readonly requestId: string
  readonly generation: number
  readonly tileKey?: string
}
/** Shared rendering reply contains no pixel bytes; the SDK delivers the matching image. */
export interface EditorSurfaceResult {
  readonly shared: true
  readonly requestId: string
  readonly width: number
  readonly height: number
  readonly revision: number
  readonly part?: number
  readonly ended?: boolean
}

/** Deadline for connecting a document to a frame-forwarding channel. */
export interface EditorSurfaceTransportOptions {
  /** Positive milliseconds, shorter than the document's operation timeout. */
  readonly timeoutMs: number
}

/** One in-memory document with ordered operations and explicit process ownership. Native views hide comments while original-format snapshots retain their data. */
export interface EditorDocument {
  /** Owned native PID for process supervision; frame-forwarding channels do not authorize by process. */
  readonly processId: number
  readonly initialInfo: EditorInfo
  readonly missingFonts: readonly string[]
  readonly writable: boolean
  /** Current observed content revision, monotonically increasing within this document. */
  readonly revision: number
  /** Subscribe to transient engine callbacks and process failure; returns an unsubscribe function. */
  onEvent(listener: (event: EditorEvent) => void): () => void
  /**
   * Connect shared rendering and input to a frame-forwarding channel with its TX credential. While another producer of
   * the channel is connected the attach rejects with a message starting "channel-busy"; after that producer
   * disconnects, it waits until the receiver released the previous connection's frames. The wait is bounded by
   * `timeoutMs`, which must be shorter than the document's operation timeout because an operation timeout ends the
   * session.
   * @param tx - TX credential issued by the channel's receiver.
   * @param options - Connection deadline in milliseconds.
   */
  attachSurfaceTransport(tx: string, options: EditorSurfaceTransportOptions): Promise<void>
  /** Close this document's producer connection; the channel and its TX credential stay valid for a successor. The editable document is retained. */
  detachSurfaceTransport(): Promise<void>
  /** Wait for the canonical direct-input sequence before the next business operation. */
  waitForInput(sequence: number): Promise<void>
  /** Render a document tile into a shared BGRA surface; no pixel bytes cross stdout. */
  renderSurface(rectangle: EditorPaintRectangle, pixelWidth: number, pixelHeight: number, surface: EditorSurfaceRequest): Promise<EditorSurfaceResult>
  /** Submit one animated presentation image through the shared SDK transport. */
  presentationSurface(surface: EditorSurfaceRequest): Promise<EditorSurfaceResult>
  /** Read current dimensions, parts, and page rectangles after queued operations. */
  getInfo(): Promise<EditorInfo>
  /** Dispatch a whitelisted command, waiting for layout and command completion. */
  dispatch(command: EditorCommand, arguments_?: EditorArguments): Promise<void>
  /** Deliver one ordered input event, including native composition updates or committed paste. */
  input(event: EditorInput): Promise<void>
  /** Set client scale and the visible document rectangle without changing page layout. */
  setViewport(viewport: EditorViewport): Promise<void>
  /** Change the current sheet or slide and return its dimensions. */
  setPart(part: number): Promise<EditorInfo>
  /** Render one document rectangle at the requested physical pixel dimensions. */
  render(rectangle: EditorPaintRectangle, pixelWidth: number, pixelHeight: number): Promise<EditorPixels>
  /** Read the native selection as text or HTML without changing the document. */
  getSelection(mime: 'text/plain;charset=utf-8' | 'text/html'): Promise<string>
  /** Query Calc geometry or font names; the returned JSON follows LibreOfficeKit's documented command. */
  getValues(command: 'SheetGeometryData' | 'CharFontName'): Promise<string>
  /** Query Calc row/column boundaries for a required document area in twips; sizes in the returned JSON are pixels. */
  getValues(command: 'ViewRowColumnHeaders', area: EditorRectangle): Promise<string>
  /** Control native Impress playback; stop it before sending content input. */
  presentation(control: PresentationControl): Promise<void>
  /** Advance playback to the native clock and return the current complete frame. */
  presentationFrame(): Promise<EditorPixels>
  /** Export and validate a fresh original-format snapshot after all previously accepted edits. */
  exportSnapshot(): Promise<EditorSnapshot>
  /** Stop accepting requests, join queued work/process exit, then remove the private directory. Idempotent. */
  close(): Promise<void>
}

function info({ control: c }: EditorFrame): EditorInfo {
  const type = c.documentType
  if (type !== 0 && type !== 1 && type !== 2) throw new Error('Unsupported native editor document type.')
  if (c.renderBackend !== 'ganesh' && c.renderBackend !== 'graphite' && c.renderBackend !== 'raster')
    throw new Error('Invalid native editor rendering backend.')
  if (typeof c.rectangles !== 'string' || !Array.isArray(c.parts) || c.parts.length < 1 || c.parts.length > 10000)
    throw new Error('Invalid native editor document geometry.')
  const parts = c.parts.map((part: unknown) => {
    if (typeof part !== 'object' || part === null || !('index' in part) || !('name' in part)
      || typeof part.index !== 'number' || !Number.isSafeInteger(part.index) || part.index < 0 || typeof part.name !== 'string')
      throw new Error('Invalid native editor part.')
    return { index: part.index, name: part.name }
  })
  return { documentType: type === 0 ? 'text' : type === 1 ? 'spreadsheet' : 'presentation', width: number(c, 'width', 1),
    height: number(c, 'height', 1), part: number(c, 'part'), rectangles: c.rectangles, parts,
    renderBackend: c.renderBackend }
}

function surfaceResult(frame: EditorFrame): EditorSurfaceResult {
  const c = frame.control
  if (frame.pixels.byteLength !== 0 || c.shared !== true || typeof c.requestId !== 'string') throw new Error('Invalid native shared surface reply.')
  return { shared: true, requestId: c.requestId, width: number(c, 'width', 1), height: number(c, 'height', 1), revision: number(c, 'revision'),
    ...(c.part === undefined ? {} : { part: number(c, 'part') }), ...(c.ended === undefined ? {} : { ended: c.ended === true }) }
}

const snapshots = new FontSnapshotState()
const readCommands = new Set<EditorCommand>(['SelectAll', 'GoToStartOfDoc', 'GoToEndOfDoc', 'GoToCell', 'Copy'])

/**
 * Open an isolated native document from an owned, seekable memory stream, preparing its fonts.
 * @param request - Validated-format bytes and explicit editing permission.
 * @returns A live document; the caller must close it even after process failure.
 * @throws If the matching native engine is missing, the input is invalid, or opening times out.
 */
export async function openDocument(request: OpenDocumentOptions): Promise<EditorDocument> {
  if (!['docx', 'xlsx', 'pptx'].includes(request.format)) throw new TypeError('Native editing requires DOCX, XLSX, or PPTX.')
  const progress = (stage: EditorLoadingStage): void => {
    try { request.onProgress?.(stage) } catch (error) { process.emitWarning(error instanceof Error ? error : String(error)) }
  }
  const options = resolveOptions(request.options)
  if (!(request.bytes instanceof Uint8Array) || request.bytes.byteLength < 1 || request.bytes.byteLength > options.maxInputBytes)
    throw new RangeError('Editor input exceeds maxInputBytes or is empty.')
  const renderBackend = request.renderBackend ?? 'auto'
  const graphiteCacheBytes = request.graphiteCacheBytes ?? 128 * 1024 * 1024
  if (!Number.isSafeInteger(graphiteCacheBytes) || graphiteCacheBytes < 2) throw new RangeError('Graphite cache budget must be an integer of at least two bytes.')
  if (renderBackend !== 'auto' && renderBackend !== 'ganesh' && renderBackend !== 'graphite' && renderBackend !== 'raster')
    throw new TypeError('Unsupported native render backend.')
  const source = Buffer.from(request.bytes)
  const writable = request.writable === true
  const lifetime = new AbortController()
  const signal = request.signal ? AbortSignal.any([request.signal, lifetime.signal]) : lifetime.signal
  signal.throwIfAborted()
  const engine = await resolveEngine(request.options?.resolveEnginePackage)
  if (engine.backend !== 'native' || engine.legacyInputPath) throw new Error('Native editing requires a preview-capable native engine package.')
  // Linux engines are qualified for conversion and rendering only, matching discoverRuntime().nativePreview.
  if (platformTarget()?.startsWith('linux-')) throw new Error('Native editing is unavailable with Linux engines, which support conversion and rendering only.')
  const scratch = await mkdtemp(join(tmpdir(), 'libreoffice-editor-'))
  let transport: EditorTransport | undefined
  let prepared: Awaited<ReturnType<typeof prepareNativeEngine>> | undefined
  try {
    progress('fonts')
    const metadata = inspectDocument(source, request.format, options)
    const profile = join(scratch, 'profile'), fontsDirectory = join(scratch, 'fonts')
    await Promise.all([mkdir(profile, { mode: 0o700 }), mkdir(fontsDirectory, { mode: 0o700 })])
    const fontSnapshot = await snapshots.acquire(options, signal)
    const fonts = createFontLoader(options, metadata, (name, bytes) => {
      const path = join(fontsDirectory, name); writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 }); return path
    }, fontSnapshot.faces)
    preloadFonts(fonts, options, metadata, true)
    await prepareNativeFontProfile(profile, fonts.substitutions)
    progress('engine')
    prepared = await prepareNativeEngine(engine, profile)
    const selected = prepared.engine
    transport = new EditorTransport(selected.executable, ['--operation', 'edit', '--program-directory', selected.programDirectory,
      '--render-backend', renderBackend, '--graphite-cache-bytes', String(graphiteCacheBytes), '--input-bytes', String(source.byteLength), '--input-format', request.format, '--scratch-directory', scratch, '--profile-directory', profile, '--writable', String(writable),
      '--max-output-bytes', String(options.maxOutputBytes), '--max-image-resolution', String(options.maxImageResolution),
      ...fonts.files.flatMap(path => ['--font-file', path])], nativeEnvironment(profile, selected.programDirectory), options.timeoutMs,
      Math.min(options.maxOutputBytes, 4096 * 4096 * 4), signal, Math.max(1024 * 1024, options.maxOutputBytes), source, progress)
    const process = transport
    const initialInfo = info(await process.opened())
    let revision = 0, closing = false, disposal: Promise<void> | undefined, queuedBytes = 0
    let tail: Promise<unknown> = Promise.resolve()
    const listeners = new Set<(event: EditorEvent) => void>()
    const emit = (event: EditorEvent): void => {
      for (const listener of listeners) {
        try { listener(event) } catch (error) { globalThis.process.emitWarning(error instanceof Error ? error : String(error)) }
      }
    }
    const observeRevision = (next: number): void => {
      if (next <= revision) return
      revision = next
      emit({ kind: 'revision', revision })
    }
    process.onEvent(event => {
      if (event.kind === 'revision') observeRevision(event.revision)
      else emit(event)
    })
    const call = async (control: object): Promise<EditorFrame> => {
      const frame = await process.request(control)
      observeRevision(number(frame.control, 'revision'))
      return frame
    }
    const enqueue = <T>(size: number, operation: () => Promise<T>): Promise<T> => {
      if (closing) return Promise.reject(new Error('Editor is closing.'))
      if (queuedBytes + size > 8 * 1024 * 1024) return Promise.reject(new Error('Editor input queue is full.'))
      queuedBytes += size
      const result = tail.then(operation).finally(() => { queuedBytes -= size })
      tail = result.catch(() => {})
      return result
    }
    const execute = (control: object): Promise<EditorFrame> => enqueue(Buffer.byteLength(JSON.stringify(control)), () => call(control))
    const requireWritable = (): void => { if (!writable) throw new Error('Document is read-only.') }
    return {
      initialInfo, missingFonts: fonts.missingFonts, writable, processId: process.processId,
      async attachSurfaceTransport(tx, { timeoutMs }) {
        if (typeof tx !== 'string' || tx.length === 0) throw new TypeError('A frame-forwarding TX credential is required.')
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs >= options.timeoutMs)
          throw new RangeError('Surface transport timeoutMs must be a positive integer below the operation timeout.')
        await execute({ op: 'attachSurfaceTransport', tx, timeoutMs })
      },
      async detachSurfaceTransport() { await execute({ op: 'detachSurfaceTransport' }) },
      async waitForInput(sequence) { await execute({ op: 'inputBarrier', sequence }) },
      async renderSurface(rectangle, pixelWidth, pixelHeight, surface) {
        return surfaceResult(await execute({ ...rectangle, op: 'paintSurface', pixelWidth, pixelHeight, surface }))
      },
      async presentationSurface(surface) { return surfaceResult(await execute({ op: 'presentationSurface', surface })) },
      get revision() { return revision },
      onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener) },
      async getInfo() { return info(await execute({ op: 'info' })) },
      async dispatch(command, arguments_ = {}) {
        if (!readCommands.has(command)) requireWritable()
        await execute({ op: 'command', command: `.uno:${command}`, arguments: JSON.stringify(arguments_) })
      },
      async input(event) {
        const navigation = event.op === 'key' && event.character === 0 && [1024, 1025, 1026, 1027, 1028, 1029, 1030, 1031, 1281, 1282].includes(event.key & 4095)
        if (event.op !== 'mouse' && !navigation) requireWritable()
        await execute(event)
      },
      async setViewport(viewport) { await execute({ ...viewport, op: 'viewport' }) },
      async setPart(part) { return info(await execute({ op: 'part', part })) },
      async render(rectangle, pixelWidth, pixelHeight) { return pixels(await execute({ ...rectangle, op: 'paint', pixelWidth, pixelHeight })) },
      async getSelection(mime) {
        const frame = await execute({ op: 'selection', mime })
        if (typeof frame.control.text !== 'string') throw new Error('Invalid native selection result.')
        return frame.control.text
      },
      async getValues(command: 'SheetGeometryData' | 'ViewRowColumnHeaders' | 'CharFontName', area?: EditorRectangle) {
        const frame = await execute({ ...area, op: 'values', command: `.uno:${command}` })
        if (typeof frame.control.value !== 'string') throw new Error('Invalid native command result.')
        return frame.control.value
      },
      async presentation(control) { await execute({ ...control, op: 'presentation' }) },
      async presentationFrame() { return pixels(await execute({ op: 'presentation', action: 'frame' })) },
      async exportSnapshot() {
        requireWritable()
        return enqueue(0, async () => {
          const path = join(scratch, `${randomUUID()}.${request.format}`)
          try {
            const frame = await call({ op: 'save', path, url: pathToFileURL(path).href, format: request.format })
            const bytes = await readFile(path)
            if (bytes.length > options.maxOutputBytes) throw new Error('Editor snapshot exceeds maxOutputBytes.')
            inspectDocument(bytes, request.format, options)
            return { bytes, format: request.format, revision: number(frame.control, 'revision') }
          } finally {
            await rm(path, { force: true })
          }
        })
      },
      close() {
        disposal ??= (async () => {
          closing = true
          await tail
          try { await process.close() } finally {
            lifetime.abort(); listeners.clear()
            try { await prepared?.release() } finally { await rm(scratch, { recursive: true, force: true }) }
          }
        })()
        return disposal
      },
    }
  } catch (error) {
    lifetime.abort(error)
    try { await transport?.close() } finally {
      try { await prepared?.release() } finally { await rm(scratch, { recursive: true, force: true }) }
    }
    throw error
  }
}
