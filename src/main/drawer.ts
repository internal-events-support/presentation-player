// Turns the drawings (SVG) of slides in the player's page into pictures, in a hidden window (static/draw.html). It's in
// the Google profile, at an address of Google's, so it can get the images in them, which the live player has often
// fetched already.
import { BrowserWindow, ipcMain, type Session } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

const PAGE = 'https://docs.google.com/presentation-player/';
const MAX_SVG = 20_000_000; // characters
const TIMEOUT = 30e3;
const IDLE_FOR = 20e3;

export class SlideDrawer {
  private waiting = new Map<number, (jpeg: string | null) => void>();
  private lastId = 0;
  private browser: Promise<BrowserWindow> | null = null;
  private idle: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(private session: () => Session, private staticDir: string, private preload: string) {
    ipcMain.on('pp:drawn', (e, id: number, jpeg: string | null) => {
      if (!this.browser) return;
      void this.browser.then((w) => {
        if (e.sender !== w.webContents) return;
        this.waiting.get(id)?.(jpeg);
      });
    });
  }

  /** The picture (JPEG), or null if it couldn't be drawn. */
  async draw(svg: string, width: number, signal?: AbortSignal): Promise<Buffer | null> {
    if (svg.length > MAX_SVG || this.disposed) return null;
    const id = ++this.lastId;
    try {
      const jpeg = await new Promise<string | null>((resolve) => {
        const timer = setTimeout(() => resolve(null), TIMEOUT);
        const done = (v: string | null) => { clearTimeout(timer); resolve(v); };
        this.waiting.set(id, done);
        signal?.addEventListener('abort', () => done(null), { once: true });
        this.open().then((w) => w.webContents.send('pp:draw', { id, svg, width }), () => done(null));
      });
      return jpeg ? Buffer.from(jpeg, 'base64') : null;
    } finally {
      this.waiting.delete(id);
    }
  }

  private open(): Promise<BrowserWindow> {
    // It's only needed while a deck's pictures are being made.
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => { if (this.waiting.size === 0) this.close(); else this.open(); }, IDLE_FOR);
    if (!this.browser) {
      this.browser = this.create();
      this.browser.catch(() => { this.browser = null; });
    }
    return this.browser;
  }

  private async create(): Promise<BrowserWindow> {
    const w = new BrowserWindow({
      show: false, width: 400, height: 300,
      webPreferences: { session: this.session(), preload: this.preload, contextIsolation: true, sandbox: true, offscreen: true, backgroundThrottling: false },
    });
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    w.webContents.on('will-navigate', (e) => e.preventDefault());
    w.webContents.on('render-process-gone', () => this.close());
    const ready = new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timed out')), TIMEOUT);
      ipcMain.once('pp:draw-ready', () => { clearTimeout(t); resolve(); });
    });
    // At Google's address, so the drawing's images come with the profile's cookies; nothing in it can run.
    const html = fs.readFileSync(path.join(this.staticDir, 'draw.html'), 'utf8');
    await w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`, { baseURLForDataURL: PAGE });
    await ready;
    return w;
  }

  private close(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    const b = this.browser;
    this.browser = null;
    void b?.then((w) => { if (!w.isDestroyed()) w.destroy(); }, () => undefined);
    for (const done of this.waiting.values()) done(null);
  }

  dispose(): void {
    this.disposed = true;
    this.close();
  }
}

// ---- The drawings in the player's page ----

function endOfString(s: string, from: number): number {
  for (let i = from; i < s.length; i++) {
    if (s[i] === '\\') i++;
    else if (s[i] === "'") return i;
  }
  return -1;
}

/** A JavaScript string's value, or null if it isn't one. */
function unescapeJs(s: string): string | null {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c !== '\\') { out += c; continue; }
    if (i + 1 >= s.length) return null;
    const e = s[++i];
    const digits = e === 'x' ? 2 : e === 'u' ? 4 : 0;
    if (digits) {
      const hex = s.slice(i + 1, i + 1 + digits);
      if (hex.length < digits || !/^[0-9a-f]+$/i.test(hex)) return null;
      out += String.fromCharCode(parseInt(hex, 16));
      i += digits;
    } else {
      out += ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', '0': '\0' } as Record<string, string>)[e] ?? e;
    }
  }
  return out;
}

/**
 * The slides' drawings by their ids. The page has, for each slide,
 *   SK_svgData = '…'; … SK_viewerApp.setPageData('id', SK_svgData, …)
 * Like the rest of the page this isn't documented; whatever can't be found is left out.
 */
export function parseDrawings(html: string): Map<string, string> {
  const data = "SK_svgData = '", set = "setPageData('";
  const drawings = new Map<string, string>();
  let at = 0;
  while ((at = html.indexOf(data, at)) >= 0) {
    const start = at + data.length;
    const end = endOfString(html, start);
    if (end < 0) break;
    at = end;
    let idAt = html.slice(end, end + 600).indexOf(set);
    if (idAt < 0) continue;
    idAt += end + set.length;
    const idEnd = endOfString(html, idAt);
    if (idEnd < 0) break;
    const svg = unescapeJs(html.slice(start, end));
    const id = unescapeJs(html.slice(idAt, idEnd));
    if (svg?.startsWith('<svg') && id !== null) drawings.set(id, svg);
  }
  return drawings;
}
