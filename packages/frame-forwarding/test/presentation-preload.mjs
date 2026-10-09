/** Test IPC exposes only frame leases and fixture observations to the isolated page. */
import { contextBridge, ipcRenderer } from 'electron';
import { createFrameForwardingTextureReceiver } from '@deepseek-ai/libreoffice-kit/frame-forwarding/electron/preload';
const receiver = createFrameForwardingTextureReceiver();
contextBridge.exposeInMainWorld('fixture', {
  onFrame: listener => receiver.onFrame('view', listener),
  revoke: () => receiver.revoke('view'),
  report: observation => ipcRenderer.send('presentation-observed', observation),
});
