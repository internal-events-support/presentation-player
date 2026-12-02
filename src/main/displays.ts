// Shows the slides and the presenter view on this computer's displays, in windows or full screen, besides NDI.
import { BrowserWindow, ipcMain, powerSaveBlocker, screen, type Display } from 'electron';
import path from 'node:path';
import type { Frame } from './frames';
import type { DisplayInfo, OutputKind, OutputStatus } from './model';
import type { OutputPlacement, Settings } from './settings';

export interface DisplayHooks {
  settings: () => Settings;
  save: () => void;
  changed: () => void;
  /** The latest frame of an output. */
  frame: (kind: OutputKind) => Frame | null;
  /** A key pressed in an output window: the app's keys work there too, for clickers. */
  key: (key: string, shift: boolean) => void;
  appWindow: () => BrowserWindow | null;
  icon: string;
}

interface Open { win: BrowserWindow; display: DisplayInfo | null; sentVersion: number }

export class DisplayOutputs {
  private open = new Map<OutputKind, Open>();
  private started = false;
  private blocker: number | null = null;
  private recheck: NodeJS.Timeout | null = null;

  constructor(private staticDir: string, private preload: string, private h: DisplayHooks) {
    // Plugging a display in or out sends several of these while the system rearranges things.
    const later = () => {
      if (this.recheck) clearTimeout(this.recheck);
      this.recheck = setTimeout(() => this.apply(), 400);
    };
    screen.on('display-added', later);
    screen.on('display-removed', later);
    screen.on('display-metrics-changed', later);
    ipcMain.on('pp:output-key', (e, key: string, shift: boolean) => {
      if ([...this.open.values()].some((o) => o.win.webContents === e.sender)) this.h.key(key, shift);
    });
    ipcMain.on('pp:output-leave', (e) => {
      for (const o of this.open.values()) if (o.win.webContents === e.sender && o.display) o.win.close();
    });
  }

  /** Opens what was open last time. */
  start(): void {
    this.started = true;
    this.apply();
  }

  list(): DisplayInfo[] {
    const primary = screen.getPrimaryDisplay().id;
    const appWin = this.h.appWindow();
    const app = appWin && !appWin.isDestroyed() ? screen.getDisplayMatching(appWin.getBounds()).id : null;
    const all = screen.getAllDisplays().sort((a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y);
    const named = all.map((d, i) => ({ d, name: d.label?.trim() || `Display ${i + 1}` }));
    // Several of the same model are told apart by number, left to right, like they're arranged.
    return named.map(({ d, name }) => {
      const same = named.filter((n) => n.name === name);
      return {
        id: String(d.id), name: same.length > 1 ? `${name} (${same.findIndex((n) => n.d === d) + 1})` : name,
        x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height, primary: d.id === primary, app: d.id === app,
      };
    });
  }

  private placement(kind: OutputKind): OutputPlacement {
    const s = this.h.settings();
    return kind === 'slides' ? s.slidesOutput : s.notesOutput;
  }

  private find(id: string | null | undefined): DisplayInfo | null { return this.list().find((d) => d.id === id) ?? null; }

  status(kind: OutputKind): OutputStatus {
    const p = this.placement(kind);
    if (p.mode !== 'display') return { mode: p.mode, display: '', displayName: '', connected: true };
    const d = this.find(p.display);
    return { mode: p.mode, display: p.display, displayName: d?.name ?? p.displayName, connected: !!d };
  }

  /** Moves an output. Returns what's wrong with it, if anything. */
  set(kind: OutputKind, mode: string, displayId: string | null): string | null {
    const p = this.placement(kind);
    if (mode === 'off' || mode === 'window') p.mode = mode;
    else if (mode === 'display') {
      const display = this.find(displayId);
      if (!display) return "That display isn't connected.";
      // A display shows one output: if the other one is there, they swap.
      const other = this.placement(kind === 'slides' ? 'notes' : 'slides');
      if (other.mode === 'display' && other.display === display.id && !(p.mode === 'display' && p.display === display.id)) {
        if (p.mode === 'display') { other.display = p.display; other.displayName = p.displayName; } else other.mode = 'off';
      }
      p.mode = 'display';
      p.display = display.id;
      p.displayName = display.name;
    } else return 'An output is off, in a window or on a display.';
    this.h.save();
    this.apply();
    return null;
  }

  /** Makes what's open match the settings and the displays that are there. */
  private apply(): void {
    if (this.started) for (const kind of ['slides', 'notes'] as OutputKind[]) this.applyOne(kind);
    const any = this.open.size > 0;
    // The computer doesn't go to sleep while an output is showing.
    if (any && this.blocker === null) this.blocker = powerSaveBlocker.start('prevent-display-sleep');
    if (!any && this.blocker !== null) { powerSaveBlocker.stop(this.blocker); this.blocker = null; }
    this.h.changed();
  }

  private applyOne(kind: OutputKind): void {
    const p = this.placement(kind);
    const display = p.mode === 'display' ? this.find(p.display) : null;
    const wanted = p.mode === 'window' || !!display;
    const open = this.open.get(kind);
    if (open && wanted && open.display?.id === display?.id) {
      if (display && open.display && JSON.stringify([open.display.x, open.display.y, open.display.width, open.display.height]) !== JSON.stringify([display.x, display.y, display.width, display.height])) {
        open.display = display;
        open.win.setBounds({ x: display.x, y: display.y, width: display.width, height: display.height });
      }
      return;
    }
    if (open) {
      this.open.delete(kind);
      open.win.removeAllListeners('closed');
      open.win.destroy();
    }
    if (!wanted) return;

    const coversApp = !!display && display.app;
    const title = `${kind === 'slides' ? 'Slides' : 'Presenter view'} - Presentation Player`;
    const s = this.h.settings();
    const win = new BrowserWindow({
      title, icon: this.h.icon, backgroundColor: '#000000', show: false,
      ...(display
        ? { x: display.x, y: display.y, width: display.width, height: display.height, frame: false, skipTaskbar: true, alwaysOnTop: true, fullscreenable: true }
        : this.windowBounds(p, s.width, s.height)),
      autoHideMenuBar: true,
      webPreferences: { preload: this.preload, contextIsolation: true, sandbox: true, backgroundThrottling: false },
    });
    win.removeMenu();
    const entry: Open = { win, display, sentVersion: -1 };
    this.open.set(kind, entry);
    win.once('ready-to-show', () => {
      if (display) win.setFullScreen(true);
      if (!display || coversApp) win.show(); else win.showInactive();
      this.sendFrame(kind, true);
    });
    void win.loadFile(path.join(this.staticDir, 'output.html'), { query: { mode: display ? 'display' : 'window', hint: display && coversApp ? '1' : '0' } });
    if (!display) {
      const save = () => {
        if (win.isDestroyed() || win.isMinimized()) return;
        const b = win.getNormalBounds();
        p.window = { x: b.x, y: b.y, width: b.width, height: b.height, maximized: win.isMaximized() };
        this.h.save();
      };
      win.on('moved', save);
      win.on('resized', save);
      win.on('maximize', save);
      win.on('unmaximize', save);
    }
    // Closed by the user, so it stays off.
    win.on('closed', () => {
      if (this.open.get(kind)?.win !== win) return;
      this.open.delete(kind);
      p.mode = 'off';
      this.h.save();
      this.apply();
    });
  }

  private windowBounds(p: OutputPlacement, w: number, h: number) {
    const wp = p.window;
    if (wp && wp.width >= 200 && wp.height >= 150 && screen.getAllDisplays().some((d: Display) => intersects(d.workArea, wp)))
      return { x: wp.x, y: wp.y, width: wp.width, height: wp.height, minWidth: 320, minHeight: 220 };
    const area = screen.getPrimaryDisplay().workArea;
    const width = Math.min(960, Math.floor(area.width / 2));
    const height = Math.round((width * h) / w);
    return { x: area.x + Math.round((area.width - width) / 2), y: area.y + Math.round((area.height - height) / 2), width, height, minWidth: 320, minHeight: 220, useContentSize: true };
  }

  /** A new frame for an output: shown straight away. */
  frameChanged(kind: OutputKind): void { this.sendFrame(kind, false); }

  private sendFrame(kind: OutputKind, force: boolean): void {
    const o = this.open.get(kind);
    if (!o || o.win.isDestroyed()) return;
    const f = this.h.frame(kind);
    if (!f) return;
    if (!force && o.win.webContents.isLoading()) return;
    o.win.webContents.send('pp:frame', { width: f.width, height: f.height, bgra: f.format === 'BGRA', data: f.data });
  }

  /** Remembers where the windows are, before the app closes. */
  dispose(): void {
    for (const o of this.open.values()) {
      o.win.removeAllListeners('closed');
      if (!o.win.isDestroyed()) o.win.destroy();
    }
    this.open.clear();
    if (this.blocker !== null) powerSaveBlocker.stop(this.blocker);
  }
}

const intersects = (a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
