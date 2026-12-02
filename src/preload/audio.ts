// Preload of the audio window (static/audio.html).
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('ppAudio', {
  devices: (list: unknown) => ipcRenderer.send('pp:audio-devices', list),
  error: (error: string | null) => ipcRenderer.send('pp:audio-error', error),
  onConfig: (f: (c: unknown) => void) => ipcRenderer.on('pp:audio-config', (_e, c) => f(c)),
  onSamples: (f: (rate: number, samples: Float32Array) => void) => ipcRenderer.on('pp:audio-samples', (_e, rate: number, s: Float32Array) => f(rate, s)),
});
