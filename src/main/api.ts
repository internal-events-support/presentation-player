// Serves the app's interface (also the web remote for phones) and the HTTP API for remote control (Companion, Stream
// Deck, scripts). Every action works with GET or POST and answers with the current state as JSON. docs/http-api.md
// has the list.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AudioRouter } from './audio';
import type { PresentationController } from './controller';
import type { DisplayOutputs } from './displays';
import type { GoogleAccount } from './google';
import type { PresentationLoader } from './loader';
import type { LocalDecks } from './local';
import { NoAccessError, type MasterDeck } from './model';
import { normaliseDiscovery } from '@neriftafu/app-core/main/ndi';
import { DEFAULT_DEVICE, NO_DEVICE, type Settings } from './settings';

export interface ApiHooks {
  controller: PresentationController;
  settings: Settings;
  save: () => void;
  audio: AudioRouter;
  google: GoogleAccount;
  displays: DisplayOutputs;
  loader: PresentationLoader;
  local: LocalDecks;
  staticDir: string;
  settingsFile: string;
  version: string;
  browse: (many: boolean) => Promise<string[]>;
  restart: () => void;
  update: { status: () => object; setAutomatic: (on: boolean) => void; check: () => void; cantInstall: () => string | null; install: () => void };
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json',
};
const UI_FILES: Record<string, string> = { '/': 'ui/index.html', '/app.css': 'ui/app.css', '/app.js': 'ui/app.js', '/peer-link.js': 'ui/peer-link.js', '/icon.svg': 'ui/icon.svg' };

class HttpError extends Error { constructor(readonly status: number, message: string, readonly data: object = {}) { super(message); } }

/** Settings only read at startup, to tell when a restart is due. */
const startupKeys = ['slidesNdiName', 'notesNdiName', 'ndiDiscoveryServer', 'apiPort', 'remoteAccess', 'width', 'height', 'frameRate'] as const;

function settingsDto(s: Settings) {
  return {
    slidesNdiName: s.slidesNdiName, notesNdiName: s.notesNdiName, ndiDiscoveryServer: s.ndiDiscoveryServer, apiPort: s.apiPort,
    remoteAccess: s.remoteAccess, width: s.width, height: s.height, frameRate: s.frameRate,
    // Read-only here: audio changes through PUT /api/audio, the presenter view through PUT /api/presenter.
    audioOutputDevice: s.audioOutputDevice, audioOutputVolume: s.audioOutputVolume, audioMonitorDevice: s.audioMonitorDevice,
    audioMonitorVolume: s.audioMonitorVolume, audioAsioBufferMs: s.audioAsioBufferMs, nextPreview: s.nextPreview,
  };
}

/** The addresses other devices can use: real networks, which have a gateway (so not WSL or host-only adapters). */
function lanAddresses(): string[] {
  const out: string[] = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (/^(lo|docker|veth|br-|virbr|vEthernet)/i.test(name)) continue;
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) out.push(a.address);
  }
  return [...new Set(out)];
}

export class ApiServer {
  readonly appToken = crypto.randomBytes(16).toString('hex').toUpperCase();
  port = 0;
  remoteEnabled = false;
  warning: string | null = null;
  private server: http.Server | null = null;
  private running: ReturnType<typeof settingsDto>;
  private sockets = new Set<import('node:net').Socket>();

  constructor(private h: ApiHooks) {
    this.running = settingsDto(h.settings);
  }

  get localUrl(): string { return `http://127.0.0.1:${this.port}/`; }

  async start(): Promise<void> {
    const s = this.h.settings;
    try {
      await this.listen(s.remoteAccess ? '0.0.0.0' : '127.0.0.1', s.apiPort);
      this.remoteEnabled = s.remoteAccess;
    } catch {
      // Keep the interface working on a port of its own; remote control is off.
      await this.listen('127.0.0.1', 0);
      this.remoteEnabled = false;
      this.warning = `Port ${s.apiPort} is already in use, so remote control is off. Pick another port in Settings.`;
    }
    this.h.local.port = this.port;
  }

  private listen(host: string, port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => void this.handle(req, res));
      server.on('connection', (sock) => { this.sockets.add(sock); sock.on('close', () => this.sockets.delete(sock)); });
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        this.server = server;
        this.port = (server.address() as import('node:net').AddressInfo).port;
        resolve();
      });
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
      for (const s of this.sockets) s.destroy(); // long-lived streams mustn't hold up closing
    });
  }

  private privileged(req: http.IncomingMessage): boolean {
    const ip = req.socket.remoteAddress ?? '';
    return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip) && req.headers['x-app-token'] === this.appToken;
  }

  private isLocal(req: http.IncomingMessage): boolean { return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? ''); }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Browser-based control panels on other origins may use it (simple requests only: the privileged endpoints need
    // a header this doesn't allow).
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
    const url = new URL(req.url ?? '/', 'http://x');
    try {
      if (await this.route(req, res, url)) return;
      this.json(res, 404, { error: 'Not found' });
    } catch (e) {
      if (res.headersSent) { res.end(); return; }
      if (e instanceof HttpError) this.json(res, e.status, { error: e.message, ...e.data });
      else this.json(res, 500, { error: (e as Error).message });
    }
  }

  private json(res: http.ServerResponse, status: number, body: unknown): void {
    const data = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(data) }).end(data);
  }

  private state(res: http.ServerResponse): void { this.json(res, 200, this.h.controller.getState()); }

  private async body<T>(req: http.IncomingMessage): Promise<T | null> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > 4 << 20) throw new HttpError(413, 'Too much');
      chunks.push(c as Buffer);
    }
    if (!size) return null;
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T; } catch { throw new HttpError(400, 'That isn\'t JSON.'); }
  }

  private need(req: http.IncomingMessage): void {
    if (!this.privileged(req)) throw new HttpError(403, 'Only the app itself can do that.');
  }

  private async route(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
    const p = url.pathname;
    const m = req.method ?? 'GET';
    const action = m === 'GET' || m === 'POST';
    const c = this.h.controller;
    const s = this.h.settings;

    // ---- Interface ----
    if (m === 'GET' && UI_FILES[p]) { this.file(res, path.join(this.h.staticDir, UI_FILES[p])); return true; }
    if (m === 'GET' && p.startsWith('/css/') && /^\/css\/[a-z-]+\.css$/.test(p)) { this.file(res, path.join(this.h.staticDir, p.slice(1))); return true; }
    if (m === 'GET' && p.startsWith('/local/')) {
      const r = await this.h.local.serve(p);
      if (!r) return false;
      if (r.status !== 200) { res.writeHead(r.status).end(); return true; }
      if (r.cache) res.setHeader('Cache-Control', r.cache);
      if (r.asset) this.file(res, path.join(this.h.staticDir, r.asset));
      else if (r.file) this.media(req, res, r.file, r.type ?? 'application/octet-stream');
      else res.writeHead(200, { 'Content-Type': r.type ?? 'application/octet-stream' }).end(r.body);
      return true;
    }

    // ---- State ----
    if (m === 'GET' && p === '/api/state') { this.state(res); return true; }
    if (m === 'GET' && p === '/api/events') { this.events(req, res); return true; }
    if (m === 'GET' && p === '/api/info') {
      this.json(res, 200, {
        port: this.port, remoteEnabled: this.remoteEnabled,
        remoteUrls: this.remoteEnabled ? lanAddresses().map((a) => `http://${a}:${this.port}/`) : [],
        warning: this.warning, isLocal: this.isLocal(req), settingsPath: this.h.settingsFile, version: this.h.version,
      });
      return true;
    }

    // ---- Presentation ----
    if (action && p === '/api/load') {
      let target = url.searchParams.get('url');
      if (!target?.trim() && /json/.test(req.headers['content-type'] ?? '')) target = (await this.body<{ url?: string }>(req))?.url ?? null;
      if (!target?.trim()) throw new HttpError(400, 'Provide a url (query string or JSON body {"url": "..."}).');
      const file = this.h.local.pathOf(target);
      if (!this.privileged(req) && file) {
        target = this.knownFile(file);
        if (!target) throw new HttpError(403, 'Files can only be opened from the app itself the first time. After that they can be opened from here.');
      }
      await this.load(res, target);
      return true;
    }
    if (m === 'POST' && p === '/api/browse') {
      this.need(req);
      this.json(res, 200, { files: await this.h.browse(url.searchParams.get('many') === 'true') });
      return true;
    }
    if (action && p === '/api/refresh') { await this.load(res, null); return true; }
    if (action && p === '/api/close') { await c.close(); this.state(res); return true; }
    const recent = /^\/api\/recent\/(.+)$/.exec(p);
    if (m === 'DELETE' && recent) { c.removeRecent(decodeURIComponent(recent[1])); this.state(res); return true; }

    // ---- Navigation ----
    if (action && p === '/api/next') { c.next(); this.state(res); return true; }
    if (action && (p === '/api/previous' || p === '/api/prev')) { c.previous(); this.state(res); return true; }
    const go = /^\/api\/goto\/(-?\d+)$/.exec(p);
    if (action && go) {
      const n = Number(go[1]);
      const count = c.getState().slideCount;
      if (n < 1 || n > count) throw new HttpError(400, `Slide must be between 1 and ${count}.`);
      c.goTo(n);
      this.state(res);
      return true;
    }

    // ---- Video ----
    const video = /^\/api\/video\/(play|pause|toggle|restart)$/.exec(p);
    if (action && video) { c.controlVideo(video[1] as 'play'); this.state(res); return true; }

    // ---- Audio ----
    if (m === 'GET' && p === '/api/audio/devices') { this.json(res, 200, { devices: this.h.audio.list(), error: this.h.audio.error, asio: null }); return true; }
    if (m === 'GET' && p === '/api/meter') { this.meter(req, res); return true; }
    if (m === 'PUT' && p === '/api/audio') {
      this.need(req);
      const dto = await this.body<{ outputDevice?: string; outputVolume?: number; monitorDevice?: string; monitorVolume?: number }>(req);
      if (!dto) throw new HttpError(400, 'Missing audio settings.');
      s.audioOutputDevice = dto.outputDevice?.trim() || DEFAULT_DEVICE;
      s.audioOutputVolume = clamp(Number(dto.outputVolume ?? 100), 0, 100);
      s.audioMonitorDevice = dto.monitorDevice?.trim() || NO_DEVICE;
      s.audioMonitorVolume = clamp(Number(dto.monitorVolume ?? 100), 0, 100);
      this.h.audio.configure(s);
      this.h.save();
      await new Promise((r) => setTimeout(r, 300)); // the device has a moment to open, so its error comes back here
      this.json(res, 200, { error: this.h.audio.error, asio: null });
      return true;
    }
    if (m === 'POST' && p === '/api/audio/asio-panel') { this.need(req); res.writeHead(204).end(); return true; }

    // ---- Outputs on this computer's displays ----
    const output = /^\/api\/outputs\/(slides|notes)$/.exec(p);
    if (m === 'PUT' && output) {
      this.need(req);
      const dto = await this.body<{ mode?: string; display?: string }>(req);
      const error = this.h.displays.set(output[1] as 'slides', dto?.mode ?? 'off', dto?.display ?? null);
      if (error) throw new HttpError(400, error);
      this.state(res);
      return true;
    }

    // ---- Notes ----
    const notes: Record<string, () => void> = {
      '/api/notes/increase': () => c.increaseNotes(), '/api/notes/decrease': () => c.decreaseNotes(),
      '/api/notes/autofit/on': () => c.setAutoFit(true), '/api/notes/autofit/off': () => c.setAutoFit(false),
      '/api/notes/autofit/toggle': () => c.toggleAutoFit(), '/api/notes/scroll/down': () => c.scrollDown(),
      '/api/notes/scroll/up': () => c.scrollUp(), '/api/notes/scroll/top': () => c.scrollTop(),
    };
    if (action && notes[p]) { notes[p](); this.state(res); return true; }
    const size = /^\/api\/notes\/size\/([0-9.]+)$/.exec(p);
    if (action && size) { c.setNotesSize(Number(size[1])); this.state(res); return true; }

    // ---- Pictures ----
    if (m === 'GET' && (p === '/api/preview/slide.png' || p === '/api/preview/notes.png')) {
      const png = p.endsWith('slide.png') ? await c.slidePng() : await c.notesPng();
      if (!png) res.writeHead(404).end(); else res.writeHead(200, { 'Content-Type': 'image/png' }).end(png);
      return true;
    }
    const stream = /^\/api\/stream\/(slide|notes)(\.mjpg)?$/.exec(p);
    if (m === 'GET' && stream) { this.mjpeg(req, res, stream[1] === 'notes', Number(url.searchParams.get('w') ?? 960)); return true; }
    const thumb = /^\/api\/slides\/(\d+)\.jpg$/.exec(p);
    if (m === 'GET' && thumb) {
      const { jpeg, old } = await c.thumbnail(Number(thumb[1]), Number(url.searchParams.get('w') ?? 320));
      if (!jpeg) { res.writeHead(404).end(); return true; }
      // Addresses carry ?v=<version>. One from before the deck was edited will be replaced.
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': old ? 'no-store' : 'public, max-age=31536000, immutable' }).end(jpeg);
      return true;
    }
    if (m === 'POST' && p === '/api/strip/looking') {
      c.lookAt(Number(url.searchParams.get('from')), Number(url.searchParams.get('to')));
      res.writeHead(204).end();
      return true;
    }

    // ---- Master decks ----
    if (m === 'GET' && p === '/api/masters') { this.json(res, 200, c.getState().masterDecks); return true; }
    if (m === 'PUT' && p === '/api/masters') {
      this.need(req);
      const deck = await this.body<MasterDeck>(req);
      if (!deck) throw new HttpError(400, 'Missing master deck.');
      deck.name = String(deck.name ?? '').trim();
      deck.parts = Array.isArray(deck.parts) ? deck.parts : [];
      if (!deck.name) throw new HttpError(400, 'Give the master deck a name.');
      if (!deck.parts.length) throw new HttpError(400, 'Add at least one presentation.');
      for (const part of deck.parts) {
        part.url = String(part.url ?? '');
        part.title = String(part.title ?? '');
        if (!this.h.loader.extractId(part.url)) throw new HttpError(400, `That isn't a Google Slides link or a file: ${part.url}`);
        part.skipStart = clamp(Math.trunc(Number(part.skipStart) || 0), 0, 9999);
        part.skipEnd = clamp(Math.trunc(Number(part.skipEnd) || 0), 0, 9999);
      }
      this.json(res, 200, c.saveMaster({ id: String(deck.id ?? ''), name: deck.name, parts: deck.parts }));
      return true;
    }
    const master = /^\/api\/masters\/(.+)$/.exec(p);
    if (m === 'DELETE' && master) { this.need(req); c.deleteMaster(decodeURIComponent(master[1])); this.state(res); return true; }
    if (m === 'POST' && p === '/api/deck-summary') {
      this.need(req);
      const dto = await this.body<{ url?: string }>(req);
      try {
        this.json(res, 200, await this.h.loader.summarise(dto?.url ?? ''));
      } catch (e) {
        if (e instanceof NoAccessError) this.json(res, 502, { error: e.message, code: 'no-access', presentationId: e.deckId });
        else this.json(res, 502, { error: (e as Error).message });
      }
      return true;
    }

    // ---- The app (its own window only) ----
    if (m === 'PUT' && p === '/api/presenter') {
      this.need(req);
      c.setNextPreview((await this.body<{ nextPreview?: string }>(req))?.nextPreview ?? 'full');
      this.state(res);
      return true;
    }
    if (m === 'GET' && p === '/api/settings') { this.json(res, 200, settingsDto(s)); return true; }
    if (m === 'GET' && p === '/api/settings/running') { this.json(res, 200, this.running); return true; }
    if (m === 'PUT' && p === '/api/settings') {
      this.need(req);
      const dto = await this.body<ReturnType<typeof settingsDto>>(req);
      if (!dto) throw new HttpError(400, 'Missing settings.');
      const slides = String(dto.slidesNdiName ?? '').trim(), notesName = String(dto.notesNdiName ?? '').trim();
      const discovery = normaliseDiscovery(dto.ndiDiscoveryServer);
      if (!slides || !notesName) throw new HttpError(400, "NDI source names can't be empty.");
      if (discovery === null) throw new HttpError(400, 'Discovery server should be an address like 192.168.1.10 or ndi-ds.local:5959. Separate several with commas.');
      if (slides === notesName) throw new HttpError(400, 'The two NDI sources need different names.');
      if (!(dto.apiPort >= 1024 && dto.apiPort <= 65535)) throw new HttpError(400, 'Port must be between 1024 and 65535.');
      if (!(dto.width >= 640 && dto.width <= 3840 && dto.height >= 360 && dto.height <= 2160)) throw new HttpError(400, 'Unsupported resolution.');
      if (!(dto.frameRate >= 1 && dto.frameRate <= 60)) throw new HttpError(400, 'Frame rate must be between 1 and 60.');
      Object.assign(s, { slidesNdiName: slides, notesNdiName: notesName, ndiDiscoveryServer: discovery, apiPort: Math.trunc(dto.apiPort),
        remoteAccess: !!dto.remoteAccess, width: Math.trunc(dto.width), height: Math.trunc(dto.height), frameRate: Math.trunc(dto.frameRate) });
      this.h.save();
      const now = settingsDto(s);
      this.json(res, 200, { saved: true, restartRequired: startupKeys.some((k) => now[k] !== this.running[k]) });
      return true;
    }
    // The Google account is the app's own: remotes can't see who's signed in or change it.
    const account = () => ({ signedIn: this.h.google.signedIn, expired: this.h.google.expired, email: this.h.google.email });
    if (m === 'GET' && p === '/api/google') { this.need(req); this.json(res, 200, account()); return true; }
    if (m === 'POST' && p === '/api/google/signin') {
      this.need(req);
      const error = await this.h.google.signInWindow();
      if (error) throw new HttpError(400, error);
      this.json(res, 200, account());
      return true;
    }
    if (m === 'POST' && p === '/api/google/signout') { this.need(req); await this.h.google.signOut(); this.json(res, 200, account()); return true; }
    if (m === 'POST' && p === '/api/google/request-access') {
      this.need(req);
      const dto = await this.body<{ kind?: string; id?: string }>(req);
      if (!dto?.id || !/^[A-Za-z0-9_-]{10,100}$/.test(dto.id)) throw new HttpError(400, 'Missing or invalid id.');
      const target = dto.kind === 'presentation' ? `https://docs.google.com/presentation/d/${dto.id}/edit`
        : dto.kind === 'file' ? `https://drive.google.com/file/d/${dto.id}/view` : null;
      if (!target) throw new HttpError(400, 'Kind must be "presentation" or "file".');
      const error = this.h.google.showRequestAccess(target);
      if (error) throw new HttpError(400, error);
      this.json(res, 200, {});
      return true;
    }
    if (m === 'POST' && p === '/api/app/restart') { this.need(req); this.json(res, 200, {}); this.h.restart(); return true; }
    if (m === 'GET' && p === '/api/update') { this.need(req); this.json(res, 200, this.h.update.status()); return true; }
    if (m === 'PUT' && p === '/api/update') {
      this.need(req);
      const dto = await this.body<{ automatic?: boolean }>(req);
      if (typeof dto?.automatic === 'boolean') this.h.update.setAutomatic(dto.automatic);
      this.json(res, 200, this.h.update.status());
      return true;
    }
    if (m === 'POST' && p === '/api/update/check') { this.need(req); this.h.update.check(); this.json(res, 202, {}); return true; }
    if (m === 'POST' && p === '/api/update/install') {
      this.need(req);
      const error = this.h.update.cantInstall();
      if (error) throw new HttpError(409, error);
      this.json(res, 200, {});
      this.h.update.install();
      return true;
    }
    return false;
  }

  /** Remotes can open files that have been opened in the app before, but not look through the computer. */
  private knownFile(file: string): string | null {
    const st = this.h.controller.getState();
    const known = [...st.recent.map((r) => r.url), ...st.masterDecks.flatMap((md) => md.parts.map((pt) => pt.url)), st.url];
    return known.find((k) => {
      const f = this.h.local.pathOf(k);
      return f !== null && f.toLowerCase() === file.toLowerCase();
    }) ?? null;
  }

  private async load(res: http.ServerResponse, url: string | null): Promise<void> {
    try {
      await this.h.controller.load(url);
      this.state(res);
    } catch (e) {
      if (e instanceof NoAccessError) {
        // The interface offers to request access to the deck.
        const id = e.deckId ?? this.h.loader.extractId(url ?? this.h.controller.getState().url);
        this.json(res, 502, { error: e.message, code: this.h.google.expired ? 'signed-out' : 'no-access', presentationId: id });
      } else this.json(res, 502, { error: (e as Error).message });
    }
  }

  private file(res: http.ServerResponse, file: string): void {
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'Content-Length': data.length }).end(data);
    });
  }

  /** A video or audio file, with ranges, so players can seek. */
  private media(req: http.IncomingMessage, res: http.ServerResponse, file: string, type: string): void {
    let size: number;
    try { size = fs.statSync(file).size; } catch { res.writeHead(404).end(); return; }
    const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range ?? '');
    let start = 0, end = size - 1;
    if (range) {
      if (range[1]) start = Number(range[1]);
      if (range[2]) end = Math.min(Number(range[2]), size - 1);
      if (!range[1] && range[2]) { start = Math.max(0, size - Number(range[2])); end = size - 1; }
      if (start > end || start >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end(); return; }
    }
    res.writeHead(range ? 206 : 200, {
      'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
    });
    fs.createReadStream(file, { start, end }).pipe(res);
  }

  /** Server-Sent Events: the state whenever it changes, and at least once a second (for the receiver counts). */
  private events(req: http.IncomingMessage, res: http.ServerResponse): void {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    let last = '';
    let timer: NodeJS.Timeout | null = null;
    const push = () => {
      const json = JSON.stringify(this.h.controller.getState());
      if (json !== last) { last = json; res.write(`data: ${json}\n\n`); }
    };
    // Changes often come several at once: they go as one.
    const soon = () => { if (!timer) timer = setTimeout(() => { timer = null; push(); }, 30); };
    const every = setInterval(push, 1000);
    const stop = this.h.controller.onChanged(soon);
    push();
    req.on('close', () => {
      stop();
      clearInterval(every);
      if (timer) clearTimeout(timer);
    });
  }

  /** Server-Sent Events with the audio level (linear peak per channel), about 16 times a second while there's sound. */
  private meter(req: http.IncomingMessage, res: http.ServerResponse): void {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    let wasActive = true;
    const t = setInterval(() => {
      const [l, r] = this.h.audio.getLevels();
      const active = l > 0.0005 || r > 0.0005;
      if (active || wasActive) res.write(`data: {"l":${l.toFixed(4)},"r":${r.toFixed(4)}}\n\n`);
      wasActive = active;
    }, 60);
    req.on('close', () => clearInterval(t));
  }

  /** Motion JPEG of an output, for the interface's monitors. */
  private mjpeg(req: http.IncomingMessage, res: http.ServerResponse, notes: boolean, w: number): void {
    const width = clamp(Math.trunc(w) || 960, 160, 1920);
    res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame', 'Cache-Control': 'no-cache, no-store' });
    res.write('--frame\r\n');
    let lastVersion = -1, last: Buffer | null = null, lastSent = 0, busy = false, closed = false;
    const send = (jpeg: Buffer) => {
      res.write(`Content-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`);
      res.write(jpeg);
      res.write('\r\n--frame\r\n');
      lastSent = Date.now();
    };
    const t = setInterval(async () => {
      if (busy || closed) return;
      const c = this.h.controller;
      if (c.frameVersion !== lastVersion) {
        busy = true;
        lastVersion = c.frameVersion;
        try {
          const jpeg = notes ? await c.notesPreview(width) : await c.slidePreview(width);
          if (jpeg && !closed) {
            last = jpeg;
            // Browsers show an MJPEG part only once the next one starts arriving, so each new frame goes twice.
            send(jpeg);
            send(jpeg);
          }
        } finally { busy = false; }
      } else if (last && Date.now() - lastSent > 1000) send(last); // keep-alive
    }, 40);
    req.on('close', () => { closed = true; clearInterval(t); });
  }
}

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);
