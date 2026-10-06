/** Sandboxed Electron texture receiver; application IPC and view authorization remain outside this module. */
import { sharedTexture } from 'electron'
import type { NativeFrameLease, NativeFrameMetadata } from '../browser/types.ts'

/** Consumer registrations do not own already-delivered leases. */
export interface NativeTextureReceiver<Id extends string = string> {
  /** Register one frame consumer; its returned disposer affects future deliveries only. */
  onFrame(viewId: Id, listener: (lease: NativeFrameLease<Id>) => void): () => void
  /** Stop future delivery after the application revokes or fails a view. */
  revoke(viewId: Id): void
}

/**
 * Install Electron's document-wide receiver before requesting production.
 * @returns Registration owner; each delivered lease independently retains its frame until release.
 */
export function createNativeTextureReceiver<Id extends string = string>(): NativeTextureReceiver<Id> {
  const listeners = new Map<Id, (lease: NativeFrameLease<Id>) => void>()
  sharedTexture.setSharedTextureReceiver(async ({ importedSharedTexture: imported }, metadata: NativeFrameMetadata<Id>) => {
    let frame: VideoFrame | undefined
    let release: (() => void) | undefined
    try {
      const listener = listeners.get(metadata.viewId)
      if (listener === undefined) return
      frame = imported.getVideoFrame()
      const finished = Promise.withResolvers<void>()
      let released = false
      release = () => {
        if (released) return
        released = true
        frame?.close()
        finished.resolve()
      }
      listener({ transport: 'shared-texture', metadata, frame, release })
      // The listener returning does not mean its consumer or GPU has finished reading.
      await finished.promise
    } finally {
      release?.()
      imported.release()
    }
  })
  return {
    onFrame(id, listener) {
      if (listeners.has(id)) throw new Error('Native view already has a frame consumer')
      listeners.set(id, listener)
      return () => {
        if (listeners.get(id) === listener) listeners.delete(id)
      }
    },
    revoke(id) { listeners.delete(id) },
  }
}
