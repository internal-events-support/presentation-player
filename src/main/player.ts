// One deck in Google's player (or the app's own, for files), in a window that's never shown, so animations, builds and
// videos play exactly as they do when presenting. The window renders offscreen, and each frame it paints is the
// slides output. The tracker (preload/tracker.js) reports where the player is and drives it.
import { BrowserWindow, ipcMain, type NativeImage, type Session, type WebContents } from 'electron';
import type { LocalDecks } from './local';
import type { VideoCommand, VideoInfo } from './model';

// The player reserves a navbar strip at the bottom; the viewport is taller and it's cropped off.
const NAVBAR = 36;
// And it leaves this much around the slide, which would be a dark line at the edge of the output.
const MARGIN = 1;

/** A frame from the player: the whole viewport, and how much of it is the slide. */
export interface LiveFrame { image: NativeImage; contentHeight: number; viewportWidth: number; viewportHeight: number; margin: number }

const players = new Map<number, DeckPlayer>(); // by webContents id
let hooked: Session | null = null;

/** Player windows' requests: Google media gets the profile's cookies, and the pages' CSP doesn't stop the tracker. */
function hook(session: Session): void {
  if (hooked === session) return;
  hooked = session;
  /**
   * Slide audio comes from another Google domain, and the tracker can only capture it if it loads with CORS. Google
   * answers CORS with "Access-Control-Allow-Origin: *", which the browser only accepts without cookies, and without
   * cookies a Drive file shared only with the signed-in account goes to the sign-in page. So the tracker asks for it
   * without cookies, and they're added here, to cross-origin media requests from a player to a Google domain only.
   */
  session.webRequest.onBeforeSendHeaders({ urls: ['https://*.google.com/*', 'https://google.com/*'] }, (d, done) => {
    const headers = d.requestHeaders;
    const origin = headers.Origin ?? headers.origin;
    const has = Object.keys(headers).some((k) => k.toLowerCase() === 'cookie');
    if (d.resourceType !== 'media' || !origin || has || d.webContentsId === undefined || !players.has(d.webContentsId)
      || !(origin === 'null' || /^https:\/\/([^/]+\.)?google\.com(\/|$)/.test(origin))) {
      done({ requestHeaders: headers });
      return;
    }
    session.cookies.get({ url: d.url }).then((cookies) => {
      if (cookies.length) headers.Cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      done({ requestHeaders: headers });
    }, () => done({ requestHeaders: headers }));
  });
  // The audio capture loads an AudioWorklet in the YouTube player frames, whose CSP blocks it.
  session.webRequest.onHeadersReceived((d, done) => {
    if (d.webContentsId === undefined || !players.has(d.webContentsId) || !d.responseHeaders) {
      done({});
      return;
    }
    const headers = Object.fromEntries(Object.entries(d.responseHeaders).filter(([k]) => !/^content-security-policy/i.test(k)));
    done({ responseHeaders: headers });
  });
}

ipcMain.on('pp:player', (e, message: string) => players.get(e.sender.id)?.message(message));
ipcMain.on('pp:audio', (e, rate: number, samples: Float32Array) => players.get(e.sender.id)?.audio(samples, rate));

export interface PlayerEvents {
  slideChanged?: (slide: number, count: number, param: string | null) => void;
  frame?: (f: LiveFrame) => void;
  video?: (v: VideoInfo | null) => void;
  audio?: (samples: Float32Array, rate: number) => void;
  /** Next (+1) or Previous (-1) went past the end of the range. */
  edge?: (direction: number) => void;
}

export class DeckPlayer {
  private win: BrowserWindow;
  private contentHeight: number;
  private deckId: string | null = null;
  private mediaJson = '{}';
  private rangeJson = 'null';
  private disposed = false;
  /** The slide on show has been reported since the last load. */
  ready = false;
  /** Google's id of the slide on show. */
  pageId: string | null = null;
  lastFrame: LiveFrame | null = null;
  lastVideo: VideoInfo | null = null;
  readonly on: PlayerEvents = {};

  private get viewportWidth() { return this.width + 2 * MARGIN; }
  private get viewportHeight() { return this.height + 2 * MARGIN + NAVBAR; }

  constructor(private width: number, private height: number, fps: number, session: Session, preload: string, private local: LocalDecks) {
    hook(session);
    this.contentHeight = height + 2 * MARGIN;
    this.win = new BrowserWindow({
      show: false, width: this.viewportWidth, height: this.viewportHeight, useContentSize: true, frame: false, paintWhenInitiallyHidden: true,
      backgroundColor: '#000000',
      webPreferences: {
        session, preload, offscreen: { deviceScaleFactor: 1 },
        contextIsolation: true, sandbox: true, nodeIntegrationInSubFrames: true, backgroundThrottling: false, spellcheck: false,
      },
    });
    const wc = this.win.webContents;
    players.set(wc.id, this);
    wc.setFrameRate(fps);
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('paint', (_e, _dirty, image) => this.painted(image));
    wc.on('did-finish-load', () => {
      wc.invalidate();
      void wc.executeJavaScript(`window.__gs && (__gs.setMedia(${this.mediaJson}), __gs.setRange(${this.rangeJson}))`).catch(() => undefined);
    });
    wc.on('render-process-gone', () => { if (this.deckId && !this.disposed) this.load(this.deckId, null); });
  }

  get contents(): WebContents { return this.win.webContents; }

  set muted(v: boolean) { if (!this.disposed) this.win.webContents.setAudioMuted(v); }

  load(presentationId: string, slideParam: string | null): void {
    if (this.disposed) return;
    this.deckId = presentationId;
    this.ready = false;
    this.pageId = null;
    this.lastFrame = null;
    this.lastVideo = null;
    let url = this.local.isLocal(presentationId)
      ? this.local.playerUrl(presentationId)
      : `https://docs.google.com/presentation/d/${encodeURIComponent(presentationId)}/embed?start=false&loop=false&delayms=60000`;
    if (slideParam) url += '&slide=' + encodeURIComponent(slideParam);
    void this.win.loadURL(url).catch(() => undefined);
  }

  /** Stops the player (used when the presentation is closed). */
  unload(): void {
    if (this.disposed) return;
    this.deckId = null;
    void this.win.loadURL('about:blank').catch(() => undefined);
  }

  /** Advances like a clicker: the next animation build, then the next slide. */
  next(): void { this.run('window.__gs && __gs.step(1)'); }
  previous(): void { this.run('window.__gs && __gs.step(-1)'); }
  goTo(slide: number): void { this.run(`window.__gs && __gs.goto(${Math.trunc(slide)})`); }

  /** Limits Next and Previous to part of the deck, or null for all of it. Going past it raises edge instead. */
  setRange(json: string | null): void {
    this.rangeJson = json ?? 'null';
    this.run(`window.__gs && __gs.setRange(${this.rangeJson})`);
  }

  /** Which audio and video each slide has, so Play/Pause/Rewind can find the current slide's. */
  setMedia(json: string): void {
    this.mediaJson = json;
    this.run(`window.__gs && __gs.setMedia(${this.mediaJson})`);
  }

  video(command: VideoCommand): void { this.run(`window.__gs && __gs.video(${JSON.stringify(command)})`); }

  /** Asks for a fresh frame of everything. */
  repaint(): void { if (!this.disposed) this.win.webContents.invalidate(); }

  private run(script: string): void {
    if (this.disposed) return;
    void this.win.webContents.executeJavaScript(script).catch(() => undefined);
  }

  private painted(image: NativeImage): void {
    if (this.disposed || image.isEmpty()) return;
    this.lastFrame = { image, contentHeight: this.contentHeight, viewportWidth: this.viewportWidth, viewportHeight: this.viewportHeight, margin: MARGIN };
    this.on.frame?.(this.lastFrame);
  }

  audio(samples: Float32Array, rate: number): void { this.on.audio?.(samples, rate); }

  message(message: string): void {
    try {
      const m = JSON.parse(message) as Record<string, unknown>;
      if ('diag' in m) {
        // Audio capture diagnostics, written only when GSNDI_AUDIO_LOG says where.
        if (process.env.GSNDI_AUDIO_LOG) require('node:fs').appendFileSync(process.env.GSNDI_AUDIO_LOG, `${new Date().toISOString()} ${String(m.diag)}\n`);
        return;
      }
      if ('video' in m) {
        const v = m.video as Record<string, unknown> | null;
        const text = (k: string) => (typeof v?.[k] === 'string' ? (v[k] as string) : '');
        const n = (k: string) => (typeof v?.[k] === 'number' ? Math.trunc(v[k] as number) : 0);
        this.lastVideo = v && typeof v === 'object'
          ? { state: text('state') || 'unknown', quality: text('quality'), best: text('best'), resolution: text('resolution'), available: text('available'),
            playerSize: text('size'), kind: text('kind') || 'video', position: n('position'), duration: n('duration') }
          : null;
        this.on.video?.(this.lastVideo);
        return;
      }
      if ('edge' in m) {
        this.on.edge?.(Number(m.edge));
        return;
      }
      const slide = Number(m.slide), count = Number(m.count), contentH = Number(m.contentH);
      const param = typeof m.slideParam === 'string' ? m.slideParam : '';
      this.contentHeight = Math.min(Math.max(contentH, 1 + 2 * MARGIN), this.viewportHeight);
      // The page being left can still report, and decks share slide ids (the first is often just "p").
      if (m.deck !== this.deckId) return;
      this.ready = true;
      this.pageId = param.startsWith('id.') ? param.slice(3) : null;
      this.on.slideChanged?.(slide, count, param || null);
    } catch { /* not one of ours */ }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    players.delete(this.win.webContents.id);
    if (!this.win.isDestroyed()) this.win.destroy();
  }
}
