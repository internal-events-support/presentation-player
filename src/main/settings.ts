// The settings, in settings.json in the app's folder (%APPDATA%\PresentationPlayer on Windows, ~/.config/PresentationPlayer
// on Linux). The file keeps the names version 2 gave it (LastUrl, NotesFontSize, …), so settings, recent decks and
// master decks carry over from it.
import fs from 'node:fs';
import path from 'node:path';
import type { MasterDeck, RecentPresentation } from './model';

export interface WindowPlacement { x: number; y: number; width: number; height: number; maximized: boolean }

/** Where an output is shown on this computer, besides NDI: "off", "window" or "display". */
export interface OutputPlacement { mode: string; display: string; displayName: string; window: WindowPlacement | null }

export const DEFAULT_DEVICE = 'default';
export const NO_DEVICE = 'none';

export interface Settings {
  lastUrl: string;
  notesFontSize: number;
  autoFitNotes: boolean;
  apiPort: number;
  slidesNdiName: string;
  notesNdiName: string;
  /** NDI discovery server(s), comma separated. Empty: automatic discovery. */
  ndiDiscoveryServer: string;
  width: number;
  height: number;
  frameRate: number;
  /** Where slide audio plays: "default", "none", or a device. */
  audioOutputDevice: string;
  audioOutputVolume: number;
  /** A second device for monitoring, such as headphones. */
  audioMonitorDevice: string;
  audioMonitorVolume: number;
  audioAsioChannel: number;
  audioAsioBufferMs: number;
  /** The API and web remote can be reached from other devices (otherwise only this computer). */
  remoteAccess: boolean;
  /** Width of the next slide in the presenter view: "full" or "half". */
  nextPreview: string;
  /** The Google account last signed in, to notice when Google has signed it out. */
  googleEmail: string;
  slidesOutput: OutputPlacement;
  notesOutput: OutputPlacement;
  autoUpdate: boolean;
  recent: RecentPresentation[];
  masterDecks: MasterDeck[];
  window: WindowPlacement | null;
}

const placement = (): OutputPlacement => ({ mode: 'off', display: '', displayName: '', window: null });

export function defaults(): Settings {
  return {
    lastUrl: '', notesFontSize: 48, autoFitNotes: false, apiPort: 8080,
    slidesNdiName: 'Presentation Slides', notesNdiName: 'Presentation Notes', ndiDiscoveryServer: '',
    width: 1920, height: 1080, frameRate: 30,
    audioOutputDevice: DEFAULT_DEVICE, audioOutputVolume: 100, audioMonitorDevice: NO_DEVICE, audioMonitorVolume: 100,
    audioAsioChannel: 0, audioAsioBufferMs: 60,
    remoteAccess: true, nextPreview: 'full', googleEmail: '',
    slidesOutput: placement(), notesOutput: placement(), autoUpdate: true,
    recent: [], masterDecks: [], window: null,
  };
}

// The file's names start with a capital (LastUrl); the app's with a small letter (lastUrl).
const recase = (v: unknown, f: (k: string) => string): unknown =>
  Array.isArray(v) ? v.map((x) => recase(x, f))
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [f(k), recase(x, f)]))
      : v;
const lower = (k: string) => k[0].toLowerCase() + k.slice(1);
const upper = (k: string) => k[0].toUpperCase() + k.slice(1);

export class SettingsFile {
  constructor(readonly file: string) {}

  load(): Settings {
    const s = defaults();
    try {
      const read = recase(JSON.parse(fs.readFileSync(this.file, 'utf8')), lower) as Partial<Settings>;
      for (const k of Object.keys(s) as (keyof Settings)[]) {
        const v = read[k];
        if (v === undefined || v === null && k !== 'window') continue;
        if (typeof s[k] === 'object' && s[k] !== null && !Array.isArray(s[k]) && typeof v === 'object') Object.assign(s[k] as object, v);
        else (s as unknown as Record<string, unknown>)[k] = v;
      }
      // Recent decks' times were .NET dates; any date the app can read will do.
      for (const r of s.recent) r.lastOpened = String(r.lastOpened ?? '');
      for (const m of s.masterDecks) m.parts ??= [];
    } catch { /* none yet, or unreadable: the defaults */ }
    return s;
  }

  save(s: Settings): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const plain = { ...s, masterDecks: s.masterDecks.map(({ url: _url, ...m }) => m) };
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(recase(plain, upper), null, 2));
      fs.renameSync(tmp, this.file);
    } catch { /* not fatal */ }
  }
}
