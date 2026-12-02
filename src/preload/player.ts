// Preload of the live player's windows. It runs in every frame (Google's player and the video frames in it), and
// starts the tracker there in the page's own world before the page's scripts run. The top frame also gets
// window.__ppHost, the tracker's line to the app.
import { contextBridge, ipcRenderer } from 'electron';
import { tracker } from './tracker';

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('__ppHost', {
    post: (message: string) => {
      // Audio comes many times a second: it goes as samples, not text. {"audio":"<rate>:<base64>"}
      if (message.startsWith('{"audio":"')) {
        const colon = message.indexOf(':', 10);
        const rate = Number(message.slice(10, colon));
        if (!(rate > 0)) return;
        const bytes = Uint8Array.from(atob(message.slice(colon + 1, -2)), (c) => c.charCodeAt(0));
        ipcRenderer.send('pp:audio', rate, new Float32Array(bytes.buffer));
        return;
      }
      ipcRenderer.send('pp:player', message);
    },
  });
}

contextBridge.executeInMainWorld({ func: tracker });
