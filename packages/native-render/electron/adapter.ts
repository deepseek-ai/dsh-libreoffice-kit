/** Identify Chromium's Windows compositor adapter from an actual exported texture. */
import { app, BrowserWindow } from 'electron'
import type { NativeAdapterId } from '@deepseek-ai/libreoffice-kit/native-render'

/**
 * Identify the adapter with at most two private offscreen windows within one deadline.
 * @param getAdapter - Native DXGI handle inspection.
 * @param timeoutMs - Total detection deadline; each attempt receives half.
 * @param signal - Cancels detection when the owning Host or window closes.
 * @returns Chromium's adapter, or null when shared texture compatibility cannot be established.
 */
export async function detectNativeRenderAdapter(
  getAdapter: (handle: Buffer) => NativeAdapterId | null,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<NativeAdapterId | null> {
  if (process.platform !== 'win32' || !app.isHardwareAccelerationEnabled()) return null
  for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
    const adapter = await probeNativeRenderAdapter(getAdapter, timeoutMs / 2, signal)
    if (adapter !== null) return adapter
  }
  return null
}

function probeNativeRenderAdapter(
  getAdapter: (handle: Buffer) => NativeAdapterId | null,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<NativeAdapterId | null> {
  return new Promise((resolve) => {
    let window: BrowserWindow | undefined
    let settled = false
    const finish = (adapter: NativeAdapterId | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      if (window !== undefined && !window.isDestroyed()) window.destroy()
      resolve(adapter)
    }
    const timer = setTimeout(() => { finish(null) }, timeoutMs)
    const abort = (): void => { finish(null) }
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) { finish(null); return }
    try {
      window = new BrowserWindow({ show: false, width: 16, height: 16, webPreferences: {
        sandbox: true, contextIsolation: true, nodeIntegration: false, offscreen: { useSharedTexture: true },
      } })
      window.on('closed', () => { finish(null) })
      window.webContents.on('render-process-gone', () => { finish(null) })
      window.webContents.on('paint', (event) => {
        const texture = event.texture
        if (texture === undefined) return
        let adapter: NativeAdapterId | null = null
        try {
          const handle = texture.textureInfo.handle.ntHandle
          if (handle !== undefined) adapter = getAdapter(handle)
        } catch (_error) {
          // Device reset or unsupported exported handles leave the adapter unknown.
        } finally { texture.release() }
        finish(adapter)
      })
      void window.loadURL('data:text/html,<html><head><meta http-equiv="Content-Security-Policy" content="default-src %27none%27"></head><body>x</body></html>')
        .catch(() => { finish(null) })
    } catch (_error) {
      // Hardware acceleration can be unavailable before a probe window exists.
      finish(null)
    }
  })
}
