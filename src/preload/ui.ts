// Preload of the app's window. The interface (static/ui/app.js) talks to its window through window.ppHost: the
// window buttons, files dropped on it, and messages back.
import { contextBridge, ipcRenderer, webUtils } from 'electron';

const listeners: ((e: { data: string }) => void)[] = [];
ipcRenderer.on('pp:window', (_e, data: string) => { for (const f of listeners) f({ data }); });

contextBridge.exposeInMainWorld('ppHost', {
  postMessage: (message: string) => ipcRenderer.send('pp:ui', String(message)),
  /** Files dropped on the window: the app is told where they are. */
  postMessageWithAdditionalObjects: (message: string, files: FileList | File[]) => {
    if (message !== 'drop') return;
    ipcRenderer.send('pp:ui-drop', Array.from(files).map((f) => webUtils.getPathForFile(f)).filter(Boolean));
  },
  addEventListener: (type: string, f: (e: { data: string }) => void) => { if (type === 'message') listeners.push(f); },
});
