/** Adapter identity valid for the current OS GPU devices. */
export type NativeAdapterId = string & { readonly __nativeAdapterId: unique symbol };
/** Receiver-owned delivery identity; independent of reusable producer frame IDs. */
export type NativeDeliveryId = number & { readonly __nativeDeliveryId: unique symbol };
/** Messages delivered by an authenticated producer on the JavaScript thread. */
export type NativeRenderEvent =
  | { type: 'connected'; pid: number }
  | { type: 'frame'; frameId: number; deliveryId: NativeDeliveryId; width: number; height: number; stride: number; metadata: string; adapterId: NativeAdapterId;
      transport: 'shared-texture'; handle: Buffer;
      /** Actual source descriptor declares key-0 synchronization; false for legacy producers and macOS. */
      sourceKeyedMutex: boolean;
      /** Windows adapter owning the output texture; null for macOS IOSurface. */
      presentationAdapterId: NativeAdapterId | null }
  | ({ type: 'presented' } & NativePresentedFrame)
  | { type: 'message' | 'error'; text: string }
  | { type: 'disconnected' };
/** Image most recently accepted by the native window's swapchain; physical scanout is measured separately. */
export interface NativePresentedFrame {
  frameId: number; width: number; height: number; metadata: string;
  adapterId: NativeAdapterId; presentationAdapterId: NativeAdapterId;
}
/** Complete viewport and visible intersection, in parent HWND client-area physical pixels. */
export interface NativeWindowGeometry {
  x: number; y: number; width: number; height: number;
  clip: { x: number; y: number; width: number; height: number };
  visible: boolean;
}
/** Private receiver whose frame resources remain retained until explicit release. GC and Worker termination request asynchronous native cleanup. */
export interface NativeRenderReceiver {
  /** Private endpoint credential: pass only to the authorized producer. */
  readonly endpoint: string;
  /** Bind once to the process started by the owning plugin, before accepting frames. */
  bindProducer(pid: number): void;
  /** Send application JSON; throws if disconnected or larger than 16383 UTF-8 bytes. */
  send(json: string): void;
  /** Release after Electron allReferencesReleased; duplicate releases return false. */
  release(deliveryId: NativeDeliveryId): boolean;
  /** Position and clip a native-window viewport on the owning UI thread; never waits for GPU work. */
  setGeometry(geometry: NativeWindowGeometry): void;
  /** Encode a retained presented image on the native worker; one capture at a time. Waits for an in-flight replacement within readbackTimeoutMs; rejects without an image or on timeout. */
  capture(): Promise<NativePresentedFrame & { image: Buffer }>;
  /**
   * Stop delivery and asynchronously await GPU completion or confirmed device removal and worker exit.
   * Outstanding delivered frames remain owned until release(). Unfinished copies retain their resource and budget reservations.
   * A stalled driver can leave this promise and Worker termination pending; operation deadlines do not establish GPU completion.
   */
  close(): Promise<void>;
}
/** Opaque shared allocation budget, including producer idle surface pools. */
export interface NativeRenderBudget { readonly __nativeRenderBudget: unique symbol }
/** Create one budget per window and share it among that window's receivers. */
export function createBudget(maxBytes: number): NativeRenderBudget;
/** Create a receiver whose producer allocations reserve bytes from the shared budget. */
export function createReceiver(options: {
  maxFrames: number; maxBytes: number; budget: NativeRenderBudget;
  /** Electron's actual adapter for shared-texture on Windows; null on macOS or for native-window. */
  displayAdapter: NativeAdapterId | null;
  /** Windows opaque viewports may use a child HWND on the monitor's GPU. Default shared-texture preserves HTML overlays. */
  presentation?: 'shared-texture' | 'native-window';
  /** BrowserWindow.getNativeWindowHandle(); required for native-window, owned by the creating UI thread. Never sent to producers. */
  parentWindow?: Buffer;
  /** Total queued GPU readback/upload deadline. Expiry stops delivery; safe resource retirement may take longer. */
  readbackTimeoutMs: number;
  /** Shared-texture defaults to ordered request/reply delivery. Native-window requires latest and selects it when omitted. */
  framePolicy?: 'ordered' | 'latest';
}, onEvent: (event: NativeRenderEvent) => void): NativeRenderReceiver;
/** Identify the GPU owning a borrowed native texture handle; null means unavailable. */
export function getAdapter(handle: Buffer): NativeAdapterId | null;

/** Opaque engine descriptor exported by a Node addon with dsh_render_export_engine(). */
export interface NativeRenderEngine { readonly __nativeRenderEngine: unique symbol }
/** Native worker notifications delivered serially on the creating JavaScript thread. */
export type NativeProducerEvent = { type: 'message' | 'error'; text: string } | { type: 'closed' };
/** An acquired surface remains owned until submit, discard, or producer close; GC never releases it. */
export interface NativeProducerSurface {
  readonly width: number;
  readonly height: number;
  /**
   * Upload premultiplied BGRA8 pixels on the native worker. Concurrent surface operations reject.
   * @param pixels Non-shared Buffer retained until settlement; do not modify, detach, or transfer its backing store meanwhile.
   * @param stride Bytes between rows, at least width * 4; the buffer must cover the last complete row.
   * @returns Resolves when input bytes are copied and may be reused; Windows GPU completion is asynchronous. Failure may close the producer.
   */
  writeBgra(pixels: Buffer, stride: number): Promise<void>;
  /**
   * Invoke the configured native engine on this acquired texture, without the streaming prepare callback.
   * @returns Resolves after Windows commands are queued and keyed access released, or macOS GPU writes complete. A missing engine rejects without consuming the surface.
   */
  render(): Promise<void>;
  /**
   * Transfer the frame to the receiver; a successful call consumes this lease.
   * @param frameId Positive safe integer, unique among outstanding frames.
   * @param metadata Application JSON, at most 16383 UTF-8 bytes with no NUL.
   * @returns Resolves on native submission, not display or receiver release.
   */
  submit(frameId: number, metadata: string): Promise<void>;
  /** @returns Resolves after returning an unsubmitted, idle surface to the pool; busy or consumed leases reject. */
  discard(): Promise<void>;
  /** @returns The same explicit release as discard(); busy or consumed leases reject. */
  close(): Promise<void>;
}
/** Options for a bounded producer worker. Application configuration supplies every limit. */
export interface NativeProducerOptions {
  /** Private receiver endpoint, never a renderer-facing value or log field. */
  endpoint: string;
  /** Maximum ordinary operations awaiting completion, including acquisitions; 1–65536. Discard has one reserved slot per owned lease. */
  maxPendingOperations: number;
  /** Positive connection, queue/acquisition, and GPU-wait deadline in milliseconds. */
  operationTimeoutMs: number;
  /** Retained through native teardown; callbacks share one native worker and must honor cancellation. */
  engine?: NativeRenderEngine;
}
/** Native continuous rendering avoids per-frame JavaScript work and obeys receiver credits. */
export interface NativeProducerStreamOptions {
  width: number;
  height: number;
  /** Viewport generation written into each frame's metadata. */
  generation: number;
  /** Target frame interval in milliseconds, at least 1; fractions such as 1000 / 60 are accepted. Rendering time is included, and elapsed deadlines are skipped without catch-up bursts. */
  frameIntervalMs: number;
}
/** Producer backed by the C SDK, with explicit asynchronous teardown. */
export interface NativeRenderProducer {
  /** Resolves after engine creation and authenticated connection; queued operations may precede it. */
  readonly ready: Promise<void>;
  /** Resolves after worker exit, C client close, engine destruction, and pending operation settlement. */
  readonly closed: Promise<void>;
  /**
   * Wait for native allocation credit without blocking the worker. Discard remains admissible at queue capacity.
   * @param width Positive pixel width, at most 16384.
   * @param height Positive pixel height, at most 16384.
   * @returns An owned surface; acquisition timeout rejects this request and leaves the producer usable.
   */
  acquire(width: number, height: number): Promise<NativeProducerSurface>;
  /**
   * Queue application control independently of pending acquisitions.
   * @param json Message of at most 16383 UTF-8 bytes with no NUL.
   * @returns Resolves after the native send.
   */
  send(json: string): Promise<void>;
  /**
   * Start or resize native rendering and force its first frame; no acquired manual surface or pending acquisition may remain. ABI v2 engines skip unchanged frames before acquisition.
   * @param options Dimensions, viewport generation, and explicit pacing.
   * @returns Resolves when the worker applies the stream settings, before the first frame displays.
   */
  start(options: NativeProducerStreamOptions): Promise<void>;
  /**
   * Apply a batch of engine state before subsequent frames on the same native worker and make the next change check immediately eligible.
   * @param json Engine-specific JSON of at most 16383 UTF-8 bytes with no NUL.
   * @param inputSequence Nondecreasing safe integer echoed in subsequent frame metadata.
   * @returns Resolves after the engine applies the update.
   */
  update(json: string, inputSequence: number): Promise<void>;
  /** @returns Resolves once streaming stops; receiver-owned frames retain their credits until released. */
  stop(): Promise<void>;
  /** @returns Idempotent closed promise after interrupting connect/poll and cancellable engine waits. */
  close(): Promise<void>;
}
/**
 * Create a C-SDK producer worker without blocking the JavaScript event loop.
 * @param options Endpoint, explicit limits, and optional native engine descriptor.
 * @param onEvent Message/error/closed listener; listener exceptions are contained so teardown can complete.
 * @returns A producer requiring explicit close; its native worker keeps the process alive.
 */
export function createProducer(options: NativeProducerOptions, onEvent: (event: NativeProducerEvent) => void): NativeRenderProducer;
