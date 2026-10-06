/** Browser presentation types; view identities are supplied by the application. */
/** Physical pixels relative to the BrowserWindow client area. */
export interface NativeWindowRect { x: number; y: number; width: number; height: number }
/** Child-window bounds and rectangular clipping, independent of producer viewport generations. */
export interface NativeWindowGeometry extends NativeWindowRect {
  clip: NativeWindowRect
  visible: boolean
}
/** Pixel size and CSS-to-device scaling for a view generation. */
export interface NativeViewport {
  version: number
  width: number
  height: number
  deviceScaleFactor: number
  visible: boolean
}
/** Identity accompanying a shared image; generation matches the viewport version. */
export interface NativeFrameMetadata<Id extends string = string> {
  viewId: Id
  requestId: string
  frameId: number
  generation: number
  revision: number
  width: number
  height: number
  tileKey?: string
  /** Receiver-verified Windows source mutex; queued VideoFrame draws may release without CPU readback when true. */
  sourceKeyedMutex?: boolean
  /** Highest canonical input sequence applied before this image; absent means the producer does not report it. */
  inputSequence?: number
}
/** Borrowed shared VideoFrame; release after all consumer GPU reads finish. */
export interface NativeFrameLease<Id extends string = string> {
  transport: 'shared-texture'
  frame: VideoFrame
  metadata: NativeFrameMetadata<Id>
  /** Release once all consumer submissions referencing the frame have finished. */
  release(): void
}
/** Captured pixels and the exact displayed image/viewport identities. */
export interface NativeCapture<Id extends string = string> {
  image: Blob
  /** All contributing tile identities for a composite capture; metadata identifies the newest tile. */
  contributingFrames?: readonly NativeFrameMetadata<Id>[]
  metadata: NativeFrameMetadata<Id>
  viewport: NativeViewport
}
/** Explicit backend selection supports reproducible comparative measurements. */
export type NativeDisplayBackend = 'auto' | 'canvas2d' | 'webgpu' | 'webgl2'
/** Rendering operation owns no frame; its caller releases after completion. */
export interface NativeFramePainter {
  readonly backend: Exclude<NativeDisplayBackend, 'auto'>
  readonly canvas: HTMLCanvasElement
  /** Submit the image and resolve after the backend finishes reading it. */
  paint(frame: VideoFrame): Promise<void>
  /** Release graphics resources; no further painting is permitted. */
  dispose(): void
}
/** Operations required to place and capture a receiver-owned child window. The caller owns authorization. */
export interface NativeWindowBridge<Id extends string = string> {
  /** Apply physical bounds and visibility independently of the producer viewport. */
  setGeometry(viewId: Id, geometry: NativeWindowGeometry): Promise<void>
  /** Capture the receiver's retained image. */
  captureWindow(viewId: Id): Promise<NativeCapture<Id>>
  /** Observe terminal receiver failure; the disposer removes this observer. */
  onError(viewId: Id, listener: (message: string) => void): () => void
}
