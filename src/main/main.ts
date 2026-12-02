// Starts the app: its settings, the Google profile, NDI, the outputs, the web server the interface comes from, the
// window, and the live player. On Windows and Linux alike.
import { appIcon, chromeUserAgent, localDataDir, ownTitleBar, setAppId, useBundledNdi } from '@neriftafu/app-core/main/platform';
import { mayStart, releasesPage, Updater } from '@neriftafu/app-core/main/updater';
import { app, BrowserWindow, dialog, ipcMain, Menu, screen, session, shell } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ApiServer } from './api';
import { AudioRouter } from './audio';
import { PresentationController } from './controller';
import { DisplayOutputs } from './displays';
import { SlideDrawer } from './drawer';
import { GoogleAccount } from './google';
import { LivePresenter } from './live';
import { PresentationLoader } from './loader';
import { FILE_FILTERS, LocalDecks } from './local';
import type { OutputKind } from './model';
import { startNdi } from './ndi';
import { PictureStore } from './pictures';
import { SettingsFile, type Settings } from './settings';

const ROOT = path.join(__dirname, '..', '..');
const STATIC = path.join(ROOT, 'static');
const PRELOAD = (name: string) => path.join(__dirname, '..', 'preload', `${name}.js`);
const ICON = appIcon(STATIC);
const NAME = 'PresentationPlayer';

// --settings <file> runs with a settings file of its own, e.g. a second copy with its own NDI names, port and Google
// sign-in. It keeps its browser data apart too, so the two can run side by side.
const settingsArg = (() => {
  const i = process.argv.findIndex((a) => a.toLowerCase() === '--settings');
  return i >= 0 && process.argv[i + 1] ? path.resolve(process.argv[i + 1]) : null;
})();
const home = path.join(app.getPath('appData'), NAME);
const defaultSettings = path.join(home, 'settings.json');
const settingsPath = settingsArg ?? defaultSettings;
app.setPath('userData', settingsArg ? path.join(home, 'instances', crypto.createHash('sha256').update(settingsArg.toLowerCase()).digest('hex').slice(0, 12)) : home);
const DATA = localDataDir(NAME);

setAppId('com.neriftafu.presentation-player', 'presentation-player');
app.userAgentFallback = chromeUserAgent();
// Google's player has to play videos and animations without anyone clicking, and keep running unseen.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
// Linux packages carry the NDI library: the app loads it from there.
useBundledNdi(process.resourcesPath);

if (!mayStart()) app.exit(0);
else if (!app.requestSingleInstanceLock()) app.quit();
else start();

function start(): void {
  let win: BrowserWindow | null = null;
  let quitting = false;
  let restart = false;
  let installUpdate = false;

  const file = new SettingsFile(settingsPath);
  const s: Settings = file.load();
  let saveTimer: NodeJS.Timeout | null = null;
  const save = () => {
    if (saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null; file.save(s); }, 300);
  };
  const saveNow = () => { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; } file.save(s); };

  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

  void app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    // The interface may read the clipboard (for a Slides link to offer), and the audio window list sound devices.
    for (const ses of [session.defaultSession]) {
      ses.setPermissionRequestHandler((_wc, perm, cb) => cb(['media', 'speaker-selection', 'clipboard-read', 'clipboard-sanitized-write'].includes(perm)));
      ses.setPermissionCheckHandler((_wc, perm) => ['media', 'speaker-selection', 'clipboard-read', 'clipboard-sanitized-write'].includes(perm));
    }

    const pictures = new PictureStore(path.join(DATA, 'Pictures'));
    const local = new LocalDecks(DATA);
    const google = new GoogleAccount(settingsPath, defaultSettings, chromeUserAgent(), {
      email: () => s.googleEmail, setEmail: (e) => { s.googleEmail = e; save(); }, clearPictures: () => pictures.clear(), icon: ICON, parent: () => win,
    });
    google.session.setPermissionRequestHandler((_wc, perm, cb) => cb(['media', 'speaker-selection'].includes(perm)));
    const drawer = new SlideDrawer(() => google.session, STATIC, PRELOAD('draw'));
    const loader = new PresentationLoader(google, local, pictures, drawer);
    const ndi = startNdi(ROOT, path.join(DATA, 'ndi'), {
      slidesName: s.slidesNdiName, notesName: s.notesNdiName, discovery: s.ndiDiscoveryServer, width: s.width, height: s.height, fps: s.frameRate,
    });

    let displays: DisplayOutputs | null = null;
    const controller = new PresentationController({
      settings: s, save, loader, local, ndi, googleExpired: () => google.expired,
      displays: () => ({ list: displays?.list() ?? [], slides: displays?.status('slides') ?? null, notes: displays?.status('notes') ?? null }),
      frameChanged: (kind: OutputKind) => displays?.frameChanged(kind),
    });
    google.onChanged(() => controller.notifyChanged());
    displays = new DisplayOutputs(STATIC, PRELOAD('output'), {
      settings: () => s, save, changed: () => controller.notifyChanged(), frame: (k) => controller.frame(k),
      key: (key, shift) => outputKey(controller, key, shift), appWindow: () => win, icon: ICON,
    });
    const audio = new AudioRouter(STATIC, PRELOAD('audio'));
    audio.configure(s);

    const updater = new Updater({
      automatic: () => s.autoUpdate,
      busy: () => !!controller.getState().presentationId, // not while a presentation is open
      changed: () => undefined,
      log: () => undefined,
    }, { testFeedEnv: 'PRESENTATIONPLAYER_UPDATES' });
    const RELEASES = releasesPage('presentation-player');

    const api = new ApiServer({
      controller, settings: s, save, audio, google, displays, loader, local, staticDir: STATIC, settingsFile: settingsPath, version: app.getVersion(),
      browse: async (many) => {
        const r = await dialog.showOpenDialog(win!, { title: many ? 'Add presentations' : 'Open presentation', filters: FILE_FILTERS, properties: many ? ['openFile', 'multiSelections'] : ['openFile'] });
        return r.canceled ? [] : r.filePaths;
      },
      restart: () => { restart = true; setTimeout(() => win?.close(), 50); },
      update: {
        status: () => {
          const u = updater.state();
          return {
            supported: u.installed, automatic: s.autoUpdate, version: u.version, activity: u.activity, percent: u.percent,
            ready: u.ready || null, lastChecked: u.checked ? new Date(u.checked).toISOString() : null, lastError: u.error || null, releasesUrl: RELEASES,
          };
        },
        setAutomatic: (on) => { s.autoUpdate = on; save(); },
        check: () => void updater.check(),
        cantInstall: () => (!updater.state().ready ? 'There is no update ready to install.' : null),
        install: () => { installUpdate = true; setTimeout(() => win?.close(), 50); },
      },
    });
    try {
      await api.start();
    } catch (e) {
      dialog.showErrorBox('Presentation Player', `The app couldn't start its control server.\n\n${(e as Error).message}`);
      app.exit(1);
      return;
    }

    win = openWindow(api, s);
    win.on('close', () => {
      const b = win!.getNormalBounds();
      s.window = { x: b.x, y: b.y, width: b.width, height: b.height, maximized: win!.isMaximized() };
    });
    win.on('closed', () => {
      win = null;
      if (quitting) return;
      quitting = true;
      saveNow();
      displays?.dispose();
      controller.dispose();
      audio.dispose();
      drawer.dispose();
      void api.close().finally(() => {
        const closedByUser = !restart && !installUpdate;
        if (installUpdate || closedByUser) updater.quit(installUpdate);
        if (restart) app.relaunch();
        app.quit();
      });
    });
    displays.start();
    updater.start();

    await google.initialize().catch(() => undefined);
    try {
      const live = new LivePresenter(s.width, s.height, s.frameRate, google.session, PRELOAD('player'), local);
      live.on.audio = (samples, rate) => audio.feed(samples, rate);
      controller.attachLive(live);
      app.on('will-quit', () => live.dispose());
    } catch (e) {
      controller.setLiveError(`The live player couldn't start (${(e as Error).message}), so slides are still pictures.`);
    }
    if (s.lastUrl.trim()) controller.load(s.lastUrl).catch(() => undefined); // the state says why
  });

  app.on('window-all-closed', () => { /* the main window closing quits */ });
}

/** The app's keys in the output windows, for clickers. */
function outputKey(c: PresentationController, key: string, shift: boolean): void {
  switch (key) {
    case 'ArrowRight': case ' ': case 'PageDown': c.next(); break;
    case 'ArrowLeft': case 'PageUp': c.previous(); break;
    case 'Home': c.goTo(1); break;
    case 'End': c.goTo(c.getState().slideCount); break;
    case 'ArrowUp': c.scrollUp(); break;
    case 'ArrowDown': c.scrollDown(); break;
    case 'p': case 'P': c.controlVideo(shift ? 'restart' : 'toggle'); break;
  }
}

/** The app's window: the interface from the app's own web server, with its top bar as the title bar. */
function openWindow(api: ApiServer, s: Settings): BrowserWindow {
  const p = s.window;
  const fits = p && p.width >= 600 && p.height >= 400 && screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return a.x < p.x + p.width && p.x < a.x + a.width && a.y < p.y + p.height && p.y < a.y + a.height;
  });
  const area = screen.getPrimaryDisplay().workArea;
  const size = { width: Math.min(1440, area.width - 80), height: Math.min(900, area.height - 80) };
  const bounds = fits ? { x: p!.x, y: p!.y, width: p!.width, height: p!.height }
    : { x: area.x + Math.round((area.width - size.width) / 2), y: area.y + Math.round((area.height - size.height) / 2), ...size };
  const win = new BrowserWindow({
    ...bounds, minWidth: 940, minHeight: 620, title: 'Presentation Player', icon: ICON, ...ownTitleBar(47), backgroundColor: '#222222', show: false,
    webPreferences: { preload: PRELOAD('ui'), contextIsolation: true, sandbox: true, spellcheck: false },
  });
  if (fits && p!.maximized) win.maximize();
  win.once('ready-to-show', () => win.show());
  const origin = new URL(api.localUrl).origin;
  const wc = win.webContents;
  // No reload, zoom or developer keys in an app.
  wc.on('before-input-event', (e, input) => {
    const k = input.key.toLowerCase();
    if (input.type === 'keyDown' && (k === 'f5' || ((input.control || input.meta) && ['r', 'p', 'f', '+', '-', '=', '0'].includes(k)))) e.preventDefault();
  });
  wc.setVisualZoomLevelLimits(1, 1).catch(() => undefined);
  // Links such as "Edit in Slides" open in the browser.
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => {
    if (url.startsWith(origin)) return;
    e.preventDefault();
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
  });
  // Only text fields get a menu (cut, copy, paste).
  wc.on('context-menu', (_e, params) => {
    if (!params.isEditable) return;
    Menu.buildFromTemplate([{ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { type: 'separator' }, { role: 'selectAll' }]).popup({ window: win });
  });
  const state = () => wc.send('pp:window', win.isMaximized() ? 'window:maximized' : 'window:normal');
  win.on('maximize', state);
  win.on('unmaximize', state);
  ipcMain.on('pp:ui', (e, message: string) => {
    if (e.sender !== wc) return;
    if (message === 'window:minimize') win.minimize();
    else if (message === 'window:maximize') { if (win.isMaximized()) win.unmaximize(); else win.maximize(); }
    else if (message === 'window:close') win.close();
    else if (message === 'window:ready') state();
  });
  // Files dropped on the window: the page is told where they are.
  ipcMain.on('pp:ui-drop', (e, paths: string[]) => {
    if (e.sender === wc) wc.send('pp:window', 'files:' + JSON.stringify(paths.filter((f) => fs.existsSync(f))));
  });
  void wc.loadURL(`${api.localUrl}#token=${api.appToken}`);
  return win;
}
