/** Owns one isolated native process and settles every request on cancellation, timeout, or exit. */
import { EditorFrameReader, encodeEditorRequest, type EditorFrame } from './editor-protocol.ts'
import type { EditorEvent } from './editor-types.ts'
import { spawnNative, type NativeChild } from './native-process.ts'

interface Pending { resolve: (frame: EditorFrame) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }

/** Process-private request multiplexer; the public editor serializes operations before submitting. */
export class EditorTransport {
  private readonly child: NativeChild
  private readonly pending = new Map<number, Pending>()
  private readonly ready = Promise.withResolvers<EditorFrame>()
  private readonly exited = Promise.withResolvers<void>()
  private readonly listeners = new Set<(event: EditorEvent) => void>()
  private failure: Error | undefined
  private sequence = 0
  private stderr = ''
  private closing = false
  private initialized = false
  private readonly abort: () => void
  private readonly startupTimer: ReturnType<typeof setTimeout>

  constructor(executable: string, args: string[], env: Record<string, string>,
    private readonly timeoutMs: number, maxPixelBytes: number, private readonly signal: AbortSignal, maxControlBytes = 1024 * 1024, source?: Uint8Array,
    private readonly onProgress?: (stage: 'document') => void) {
    signal.throwIfAborted()
    this.child = spawnNative(executable, args, env)
    const reader = new EditorFrameReader(maxPixelBytes, frame => this.receive(frame), maxControlBytes)
    this.child.stdout.on('data', (chunk: Buffer) => {
      try { reader.push(chunk) } catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))) }
    })
    this.child.stderr.setEncoding('utf8')
    let diagnosticPending = ''
    this.child.stderr.on('data', (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-65536)
      if (env.OFFICE_GRAPHITE_DIAGNOSTICS !== '1' && env.OFFICE_LOAD_DIAGNOSTICS !== '1') return
      const lines = (diagnosticPending + chunk).split('\n')
      diagnosticPending = lines.pop()!.slice(-65536)
      for (const raw of lines) {
        const line = raw.replace(/\r$/, '')
        const graphite = env.OFFICE_GRAPHITE_DIAGNOSTICS === '1' && (line.startsWith('officeGraphiteFrame {') || /^office(?:Graphite|Ganesh) (?:[A-Za-z]+=\d+ ?)+$/.test(line))
        const loading = env.OFFICE_LOAD_DIAGNOSTICS === '1' && line.startsWith('officeLoad ')
        if (line.length <= 65536 && (graphite || loading))
          process.stderr.write(`${line}\n`)
      }
    })
    this.child.stdin.on('error', error => this.fail(error))
    this.child.on('error', error => this.fail(error))
    this.child.once('close', code => {
      try { reader.finish() } catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))) }
      if (!this.closing || this.pending.size > 0 || code !== 0) this.fail(new Error(`Native editor exited (${code}). ${this.stderr}`))
      clearTimeout(this.startupTimer)
      this.signal.removeEventListener('abort', this.abort)
      this.exited.resolve()
    })
    this.abort = () => this.fail(signal.reason instanceof Error ? signal.reason : new Error('Editor cancelled.'))
    signal.addEventListener('abort', this.abort, { once: true })
    this.startupTimer = setTimeout(() => this.fail(new Error('Native editor initialization timed out.')), timeoutMs)
    if (source) this.child.stdin.write(source, error => { if (error) this.fail(error) })
  }

  private fail(error: Error): void {
    if (this.failure) return
    this.failure = error
    clearTimeout(this.startupTimer)
    this.ready.reject(error)
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error) }
    this.pending.clear()
    this.child.kill('SIGKILL')
    this.emit({ kind: 'failure', error })
  }

  private emit(event: EditorEvent): void {
    for (const listener of this.listeners) {
      try { listener(event) } catch (error) {
        // A consumer observer cannot stop process IO or strand an export waiter.
        process.emitWarning(error instanceof Error ? error : String(error))
      }
    }
  }

  private receive(frame: EditorFrame): void {
    const c = frame.control
    if (c.kind === 'loading') {
      if (c.stage !== 'document' || frame.pixels.length !== 0 || this.initialized) throw new Error('Invalid native loading stage.')
      try { this.onProgress?.(c.stage) } catch (error) { process.emitWarning(error instanceof Error ? error : String(error)) }
      return
    }
    if (c.kind === 'event' && Number.isSafeInteger(c.type) && typeof c.payload === 'string' && frame.pixels.length === 0) {
      this.emit({ kind: 'callback', type: c.type as number, payload: c.payload }); return
    }
    if (c.kind === 'revision' && Number.isSafeInteger(c.revision) && (c.revision as number) >= 0 && frame.pixels.length === 0) {
      this.emit({ kind: 'revision', revision: c.revision as number }); return
    }
    if (c.kind === 'presentation' && Number.isSafeInteger(c.part) && (c.part as number) >= 0 && typeof c.ended === 'boolean' && frame.pixels.length === 0) {
      this.emit({ kind: 'presentation', part: c.part as number, ended: c.ended }); return
    }
    if (c.kind === 'ready') {
      if (c.protocol !== 4 || c.frameForwardingProtocol !== 2 || frame.pixels.length !== 0)
        throw new Error('Native editor requires editor protocol 4 and frame-forwarding protocol 1.')
      // Protocol 1 engines built before transferable channels authorize producers by PID, which receivers refuse.
      if (c.frameForwardingTransferable !== true)
        throw new Error('Native editor predates transferable frame-forwarding channels; install the matching engine.')
      this.initialized = true; clearTimeout(this.startupTimer); this.ready.resolve(frame); return
    }
    if (c.kind !== 'reply' || typeof c.id !== 'number' || typeof c.ok !== 'boolean') throw new Error('Invalid native editor reply.')
    const pending = this.pending.get(c.id)
    if (!pending) throw new Error('Native editor replied to an unknown request.')
    this.pending.delete(c.id); clearTimeout(pending.timer)
    if (c.ok) pending.resolve(frame)
    else pending.reject(new Error(typeof c.error === 'string' ? c.error : 'Native editor operation failed.'))
  }

  /** Actual owned native process; never supplied by a renderer. */
  get processId(): number {
    if (this.child.pid === undefined) throw new Error('Native editor process has not started.')
    return this.child.pid
  }

  /** Wait for document initialization; failure still requires close() to join cleanup. */
  opened(): Promise<EditorFrame> { return this.ready.promise }

  /** Subscribe until disposed; observers must not throw. */
  onEvent(listener: (event: EditorEvent) => void): () => void {
    this.listeners.add(listener); return () => this.listeners.delete(listener)
  }

  /** Submit a bounded operation; a timeout terminates the session because edit completion is then uncertain. */
  request(control: object): Promise<EditorFrame> {
    if (this.failure) return Promise.reject(this.failure)
    if (this.closing) return Promise.reject(new Error('Editor is closing.'))
    const id = ++this.sequence
    const bytes = encodeEditorRequest({ ...control, id })
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new Error('Native editor operation timed out.')), this.timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.child.stdin.write(bytes, error => { if (error) this.fail(error) })
    })
  }

  /** Graceful EOF or forced termination; resolves only after the OS closes the process streams. */
  async close(): Promise<void> {
    this.closing = true
    this.child.stdin.end()
    const timer = setTimeout(() => this.child.kill('SIGKILL'), this.timeoutMs)
    try { await this.exited.promise } finally { clearTimeout(timer); this.listeners.clear() }
  }
}
