// Preload of the output windows (static/output.html).
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('ppOutput', {
  onFrame: (f: (frame: { width: number; height: number; bgra: boolean; data: Uint8Array }) => void) =>
    ipcRenderer.on('pp:frame', (_e, frame) => f(frame)),
  key: (key: string, shift: boolean) => ipcRenderer.send('pp:output-key', key, shift),
  leave: () => ipcRenderer.send('pp:output-leave'),
});
