/** Ordered presentation and capture of imported native images. */
import { createNativeFramePainter } from './painters.ts'
import { createNativeWindowPainter, type NativeWindowPainter } from './window-painter.ts'
import type { NativeCapture, NativeDisplayBackend, NativeFrameLease, NativeFrameMetadata, NativeFramePainter, NativeWindowBridge, NativeViewport } from './types.ts'

/** Serialized canvas presenter; accepts ownership of every submitted lease. */
export class NativeFrameDisplay<Id extends string = string> {
  private queue: Promise<void> = Promise.resolve()
  private closed = false
  private displayed: NativeFrameMetadata<Id> | undefined
  private generation = 0
  private revision = -1
  private waiting = new AbortController()
  private disposal: Promise<void> | undefined

  private constructor(private readonly painter: NativeFramePainter | NativeWindowPainter<Id>) {}

  /**
   * Allocate a display canvas using the requested backend.
   * @param backend - Auto uses Canvas2D; explicit GPU backends support comparative measurements.
   * @param replaceCanvas - Mount a newly allocated canvas, replacing any previous one.
   * @param makeCanvas - Canvas allocator; each backend attempt needs a fresh element.
   * @returns Presenter whose dispose method must be called on unmount.
   */
  static async create<Id extends string = string>(backend: NativeDisplayBackend, replaceCanvas: (canvas: HTMLCanvasElement) => void, makeCanvas: () => HTMLCanvasElement = () => document.createElement('canvas')): Promise<NativeFrameDisplay<Id>> {
    const painter = await createNativeFramePainter(backend, makeCanvas)
    try { replaceCanvas(painter.canvas) } catch (error) { painter.dispose(); throw error }
    return new NativeFrameDisplay<Id>(painter)
  }

  /**
   * Mount a geometry-only placeholder for a Windows native-window receiver.
   * @param viewId - View created with native-window presentation.
   * @param bridge - Authorized renderer provider.
   * @param replaceCanvas - Mount the placeholder; its rectangle must have no HTML overlays.
   * @param makeCanvas - Placeholder allocator; no canvas context is created.
   * @returns Presenter whose dispose method removes geometry listeners and hides the child.
   */
  static createWindow<Id extends string = string>(viewId: Id, bridge: NativeWindowBridge<Id>, replaceCanvas: (canvas: HTMLCanvasElement) => void, makeCanvas: () => HTMLCanvasElement = () => document.createElement('canvas')): Promise<NativeFrameDisplay<Id>> {
    return Promise.resolve().then(() => {
      const canvas = makeCanvas()
      replaceCanvas(canvas)
      return new NativeFrameDisplay<Id>(createNativeWindowPainter(viewId, bridge, canvas))
    })
  }

  /** Active display backend. */
  get backend(): NativeFramePainter['backend'] | 'native-window' { return this.painter.backend }

  /**
   * Hide or restore a native child window while HTML controls overlap it.
   * @param visible - Whether the child may appear inside the observed clip rectangle.
   */
  setWindowVisible(visible: boolean): void {
    if (this.painter.backend !== 'native-window') throw new Error('The native display has no child window.')
    this.painter.setVisible(visible)
  }

  /**
   * Reject older viewport images while retaining the visible canvas until a replacement arrives.
   * @param version - Current viewport generation.
   */
  setGeneration(version: number): void {
    if (version < this.generation) throw new Error('Native display generation cannot decrease.')
    if (version === this.generation) return
    this.waiting.abort()
    this.waiting = new AbortController()
    this.generation = version; this.revision = -1
  }

  private waitUntilVisible(signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      const finish = (visible: boolean): void => {
        document.removeEventListener('visibilitychange', changed)
        signal.removeEventListener('abort', aborted)
        resolve(visible)
      }
      const changed = (): void => { if (!document.hidden) finish(true) }
      const aborted = (): void => { finish(false) }
      document.addEventListener('visibilitychange', changed)
      signal.addEventListener('abort', aborted, { once: true })
    })
  }

  /**
   * Paint in submission order and release the lease, including stale and failed images.
   * Hidden documents wait for visibility; the view owner must separately stop production through its viewport.
   * @param lease - Transferred ownership of a single frame.
   * @returns Whether the image became current; viewport changes or disposal cancel visibility waits.
   */
  present(lease: NativeFrameLease<Id>): Promise<boolean> {
    const operation = this.queue.then(async () => {
      try {
        if (this.painter.backend === 'native-window') throw new Error('Native windows present in the receiver.')
        if (this.closed || lease.metadata.generation !== this.generation || lease.metadata.revision < this.revision) return false
        const signal = this.waiting.signal
        if (document.hidden && !await this.waitUntilVisible(signal)) return false
        if (signal.aborted) return false
        await this.painter.paint(lease.frame)

        if (this.closed || lease.metadata.generation !== this.generation) return false
        this.displayed = { ...lease.metadata }
        this.revision = lease.metadata.revision
        return true
      } finally { lease.release() }
    })
    this.queue = operation.then(() => {}, () => {})
    return operation
  }

  /**
   * Capture after earlier submissions, with their exact displayed identity.
   * @param viewport - Viewport associated with the requested observation.
   * @returns PNG pixels, displayed metadata, and viewport; rejects stale/empty views.
   */
  capture(viewport: NativeViewport): Promise<NativeCapture<Id>> {
    const operation = this.queue.then(async () => {
      if (this.painter.backend === 'native-window') {
        if (this.closed || this.generation !== viewport.version) throw new Error('No native frame for the requested viewport.')
        const capture = await this.painter.capture()
        if (this.generation !== viewport.version || capture.viewport.version !== viewport.version
          || capture.metadata.generation !== viewport.version)
          throw new Error('Native capture viewport changed.')
        return capture
      }
      const metadata = this.displayed
      if (this.closed || metadata === undefined || metadata.generation !== viewport.version || this.generation !== viewport.version) throw new Error('No native frame for the requested viewport.')
      const image = await new Promise<Blob>((resolve, reject) => {
        this.painter.canvas.toBlob((blob) => {
          if (blob === null) reject(new Error('Native frame capture failed.')); else resolve(blob)
        }, 'image/png')
      })
      return { image, metadata: { ...metadata }, viewport: { ...viewport } }
    })
    this.queue = operation.then(() => {}, () => {})
    return operation
  }

  /** Release every queued frame and dispose graphics resources.
   * @returns Completion after all owned frames and graphics resources are released.
   */
  async dispose(): Promise<void> {
    if (this.disposal !== undefined) return this.disposal
    this.closed = true
    this.waiting.abort()
    this.disposal = this.queue.then(() => this.painter.dispose())
    return this.disposal
  }
}
