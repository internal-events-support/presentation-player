// Plays the slides' sound on the chosen devices: an output, normally the interface feeding the mixer, and an optional
// monitor such as headphones, each with its own volume. The live player captures the sound (see tracker.js) and it's
// played in a hidden window (static/audio.html) that can open any of the system's sound devices.
import { BrowserWindow, ipcMain } from 'electron';
import path from 'node:path';
import { DEFAULT_DEVICE, NO_DEVICE, type Settings } from './settings';

export interface AudioDevice { id: string; name: string; isDefault: boolean }

export class AudioRouter {
  private win: BrowserWindow | null = null;
  private ready: Promise<void>;
  private devices: AudioDevice[] = [];
  private levels: [number, number] = [0, 0];
  private levelsAt = 0;
  error: string | null = null;

  /** Its window needs the media permission, for device names and choosing a device (see main.ts). */
  constructor(staticDir: string, preload: string) {
    this.win = new BrowserWindow({
      show: false, width: 200, height: 100,
      webPreferences: { preload, contextIsolation: true, sandbox: true, backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required' },
    });
    const wc = this.win.webContents;
    ipcMain.on('pp:audio-devices', (e, list: AudioDevice[]) => { if (e.sender === wc) this.devices = list; });
    ipcMain.on('pp:audio-error', (e, error: string | null) => { if (e.sender === wc) this.error = error; });
    this.ready = this.win.loadFile(path.join(staticDir, 'audio.html')).catch(() => undefined);
  }

  /** The system's sound devices. */
  list(): AudioDevice[] {
    return [{ id: DEFAULT_DEVICE, name: 'System default', isDefault: true }, ...this.devices.filter((d) => d.id !== 'default')];
  }

  configure(s: Settings): void {
    const config = {
      output: { device: s.audioOutputDevice || DEFAULT_DEVICE, volume: Math.min(100, Math.max(0, s.audioOutputVolume)) / 100 },
      monitor: { device: s.audioMonitorDevice || NO_DEVICE, volume: Math.min(100, Math.max(0, s.audioMonitorVolume)) / 100 },
    };
    void this.ready.then(() => this.win?.webContents.send('pp:audio-config', config));
  }

  /** Sound from the live player: interleaved stereo at `rate`. */
  feed(samples: Float32Array, rate: number): void {
    let l = 0, r = 0;
    for (let i = 0; i + 1 < samples.length; i += 2) {
      l = Math.max(l, Math.abs(samples[i]));
      r = Math.max(r, Math.abs(samples[i + 1]));
    }
    const now = Date.now();
    // The meter holds the loudest of the last moment, and falls away after.
    if (now - this.levelsAt > 60) this.levels = [l, r];
    else this.levels = [Math.max(this.levels[0], l), Math.max(this.levels[1], r)];
    this.levelsAt = now;
    this.win?.webContents.send('pp:audio-samples', rate, samples);
  }

  /** The level (linear peak) of each channel just now. */
  getLevels(): [number, number] {
    return Date.now() - this.levelsAt > 150 ? [0, 0] : this.levels;
  }

  dispose(): void {
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
  }
}
