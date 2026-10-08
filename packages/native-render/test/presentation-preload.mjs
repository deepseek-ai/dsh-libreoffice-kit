/** Test IPC exposes only frame leases and fixture observations to the isolated page. */
import { contextBridge, ipcRenderer } from 'electron';
import { createNativeTextureReceiver } from '@deepseek-ai/libreoffice-kit/native-render/electron/preload';
const receiver = createNativeTextureReceiver();
contextBridge.exposeInMainWorld('fixture', {
  onFrame: listener => receiver.onFrame('view', listener),
  revoke: () => receiver.revoke('view'),
  report: observation => ipcRenderer.send('presentation-observed', observation),
});
