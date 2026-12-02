// Preload of the slide drawer's window (static/draw.html).
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('ppDraw', {
  ready: () => ipcRenderer.send('pp:draw-ready'),
  onDraw: (f: (job: { id: number; svg: string; width: number }) => void) => ipcRenderer.on('pp:draw', (_e, job) => f(job)),
  drawn: (id: number, jpeg: string | null) => ipcRenderer.send('pp:drawn', id, jpeg),
});
