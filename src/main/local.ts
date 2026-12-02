// PDF and PowerPoint files. They play in a page of the app's own that behaves like Google's player (static/local.html),
// so everything else works with them as it does with Google decks: stepping, master decks, video and audio. The page
// and what it needs are served by the app's own web server, under an address only the players know.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pdfPages } from './alignment';
import { convert } from './converter';
import { PictureQuality, SlidePicture, type DeckSlide, type DeckSummary, type LoadedPresentation, type SlideMedia } from './model';
import { Pdf } from './pdf';
import { readPages, youTubeId, Zip, type PptxPage } from './pptx';

const POWERPOINT = ['.pptx', '.ppsx', '.pptm', '.ppsm'];
const TYPES: Record<string, string> = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/webm', '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.flac': 'audio/flac',
};

/** What can be opened, for the file dialog. */
export const FILE_FILTERS = [
  { name: 'Presentations', extensions: ['pptx', 'ppsx', 'pptm', 'ppsm', 'pdf'] },
  { name: 'PowerPoint', extensions: ['pptx', 'ppsx', 'pptm', 'ppsm'] },
  { name: 'PDF', extensions: ['pdf'] },
];

interface Clip {
  kind: string; youTube: string | null; file: string | null; start: string; muted: boolean; loop: boolean; volume: number;
  x: number; y: number; w: number; h: number; from: number; cut: number;
}

/** A PDF or PowerPoint file that's open. */
class LocalDeck {
  private pages = new Map<number, Promise<Buffer | null>>();
  private drawing: Promise<unknown> = Promise.resolve();
  files = new Map<string, { file: string; type: string }>();
  clips: Clip[][] = [];
  pdf: Pdf | null = null;
  pdfPages: number[] | null = null; // the PDF's page for each slide, -1 if it has none
  pictures: string | null = null;

  constructor(readonly id: string, readonly title: string, readonly version: number, readonly slides: DeckSlide[],
    readonly media: SlideMedia[], private width: number, private height: number) {}

  /** What the player page needs to know. */
  describe() {
    return {
      pages: this.slides.map((s, i) => ({ s, i })).filter((x) => !x.s.skipped)
        .map((x) => ({ id: x.s.pageId, image: `page/${x.i}?v=${this.version}`, clips: this.clips[x.i] ?? [] })),
    };
  }

  /** A slide's picture as PNG. Drawn the first time it's asked for. */
  page(slide: number): Promise<Buffer | null> {
    let p = this.pages.get(slide);
    if (!p) {
      p = this.draw(slide);
      this.pages.set(slide, p);
    }
    return p;
  }

  private async draw(slide: number): Promise<Buffer | null> {
    try {
      if (this.pictures) return fs.readFileSync(path.join(this.pictures, `${slide + 1}.png`));
      const page = this.pdfPages ? this.pdfPages[slide] : slide;
      if (page < 0 || !this.pdf) return null;
      const run = this.drawing.then(() => this.pdf!.page(page, this.width, this.height));
      this.drawing = run.catch(() => undefined);
      return await run;
    } catch {
      return null;
    }
  }
}

export class LocalDecks {
  private open = new Map<string, LocalDeck>();
  private paths = new Map<string, string>(); // by id
  private secret = crypto.randomBytes(16).toString('hex').toUpperCase();
  /** Where the app's web server is. */
  port = 0;

  constructor(private dataDir: string) {}

  /** The full path of a file, if that's what the text is ("Copy as path" puts quotes around it). */
  pathOf(text: string): string | null {
    let t = text.trim().replace(/^"+|"+$/g, '').trim();
    if (/^file:/i.test(t)) {
      try { t = fileURLToPath(t); } catch { return null; }
    }
    if (t.length <= 2 || !path.isAbsolute(t) || /^[\\/](?![\\/])/.test(t) && path.sep === '\\') return null;
    return path.resolve(t);
  }

  idFor(file: string): string {
    const id = 'file-' + crypto.createHash('sha256').update(file.toUpperCase(), 'utf8').digest('hex').slice(0, 24);
    this.paths.set(id, file);
    return id;
  }

  isLocal(id: string): boolean { return id.startsWith('file-'); }

  /** Goes up when the file is changed. Null if it can't be read just now. */
  revision(id: string): number | null {
    const file = this.paths.get(id);
    try { return file && fs.existsSync(file) ? Math.floor(fs.statSync(file).mtimeMs) : null; } catch { return null; }
  }

  playerUrl(id: string): string { return `http://127.0.0.1:${this.port}/local/${this.secret}/d/${id}/embed?start=false`; }

  /** Lets go of files that aren't in the show any more. */
  keep(ids: Set<string>): void {
    for (const [id, deck] of this.open) {
      if (ids.has(id)) continue;
      this.open.delete(id);
      void deck.pdf?.close();
    }
  }

  private check(file: string): void {
    const ext = path.extname(file).toLowerCase();
    if (ext === '.ppt') throw new Error("That's the old PowerPoint format. Save it as .pptx or PDF and open that.");
    if (ext === '.key') throw new Error("Keynote files can't be opened. Export it as PDF or PowerPoint and open that.");
    if (ext !== '.pdf' && !POWERPOINT.includes(ext)) throw new Error('Only PowerPoint (.pptx) and PDF files can be opened.');
    if (!fs.existsSync(file)) throw new Error(`${path.basename(file)} isn't there any more (${path.dirname(file)}).`);
  }

  async load(file: string, width: number, height: number, checkMedia: (m: SlideMedia[]) => Promise<SlideMedia[]>, signal?: AbortSignal): Promise<LoadedPresentation> {
    this.check(file);
    let deck: LocalDeck;
    try {
      deck = await this.openDeck(this.idFor(file), file, Math.floor(fs.statSync(file).mtimeMs), width, height, signal);
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code) throw new Error(`Couldn't read ${path.basename(file)}. ${err.message}`);
      throw e;
    }
    this.open.set(deck.id, deck);
    return { id: deck.id, title: deck.title, slides: deck.slides, revision: deck.version, media: deck.media, mediaAccess: checkMedia(deck.media), drawings: new Map() };
  }

  async summarise(file: string): Promise<DeckSummary> {
    this.check(file);
    const title = path.basename(file, path.extname(file));
    if (path.extname(file).toLowerCase() === '.pdf') {
      const pdf = await Pdf.open(fs.readFileSync(file));
      const n = pdf.pageCount;
      await pdf.close();
      return { id: this.idFor(file), title, slides: n, skipped: [] };
    }
    const pages = readPages(new Zip(fs.readFileSync(file)));
    return { id: this.idFor(file), title, slides: pages.length, skipped: pages.map((p, i) => (p.hidden ? i + 1 : 0)).filter(Boolean) };
  }

  private async openDeck(id: string, file: string, version: number, width: number, height: number, signal?: AbortSignal): Promise<LocalDeck> {
    const title = path.basename(file, path.extname(file));
    if (path.extname(file).toLowerCase() === '.pdf') {
      const pdf = await Pdf.open(fs.readFileSync(file));
      const slides: DeckSlide[] = Array.from({ length: pdf.pageCount }, (_, i) => ({
        pageId: 'p' + (i + 1), skipped: false, notes: { text: '', styles: [] }, picture: new SlidePicture(),
        playerNumber: i + 1, clickSteps: 0, startsByItself: false,
      }));
      const deck = new LocalDeck(id, title, version, slides, [], width, height);
      deck.pdf = pdf;
      deck.clips = slides.map(() => []);
      return deck;
    }

    const key = `${id}-${version}`;
    const zip = new Zip(fs.readFileSync(file));
    const pages = readPages(zip);
    const media: SlideMedia[] = [];
    const files = new Map<string, { file: string; type: string }>();
    const clips = pages.map((p, i) => this.clipsOf(zip, p, i, file, key, files, media));
    let number = 0;
    const slides: DeckSlide[] = pages.map((p) => ({
      pageId: p.id, skipped: p.hidden, notes: p.notes, picture: new SlidePicture(), playerNumber: p.hidden ? 0 : ++number,
      clickSteps: p.clips.filter((c) => c.start === 'on click').length, startsByItself: p.clips.some((c) => c.start === 'automatic'),
    }));
    const deck = new LocalDeck(id, title, version, slides, media, width, height);
    deck.files = files;
    deck.clips = clips;

    const drawn = await convert(this.dataDir, file, key, width, height, signal);
    if (fs.statSync(drawn).isDirectory()) deck.pictures = drawn;
    else {
      deck.pdf = await Pdf.open(fs.readFileSync(drawn));
      // Hidden slides may have been left out.
      const order = pdfPages(slides, deck.pdf.pageCount);
      deck.pdfPages = slides.map((_, slide) => order.indexOf(slide));
    }
    return deck;
  }

  private clipsOf(zip: Zip, page: PptxPage, slide: number, file: string, key: string, files: Map<string, { file: string; type: string }>, media: SlideMedia[]): Clip[] {
    const list: Clip[] = [];
    for (const c of [...page.clips].sort((a, b) => a.order - b.order)) {
      const yt = youTubeId(c.link);
      const ext = path.extname(c.entry ?? c.link ?? '').toLowerCase();
      let name: string | null = null;
      let access: string | null;
      if (yt) access = null;
      else if (!TYPES[ext]) access = 'unsupported';
      else if (c.entry && zip.has(c.entry)) {
        name = path.posix.basename(c.entry);
        if (!files.has(name)) files.set(name, { file: this.extract(zip, c.entry, key, name), type: TYPES[ext] });
        access = 'ok';
      } else {
        const linked = c.link ? this.linked(c.link, file) : null;
        if (linked) {
          name = `linked${files.size + 1}${ext}`;
          files.set(name, { file: linked, type: TYPES[ext] });
          access = 'ok';
        } else access = 'missing';
      }
      media.push({ slide: slide + 1, pageId: page.id, kind: c.kind, name: c.name, fileId: yt ?? name ?? '', start: c.start, muted: c.muted, source: yt ? 'youtube' : 'file', access });
      if (access !== null && access !== 'ok') continue;
      list.push({
        kind: c.kind, youTube: yt, file: name, start: c.start, muted: c.muted, loop: c.loop, volume: c.volume,
        x: c.at.x, y: c.at.y, w: c.at.width, h: c.at.height, from: c.trimStart, cut: c.trimEnd,
      });
    }
    return list;
  }

  /** A clip in a file of its own next to the presentation. Not over the network: opening it would sign in to whatever it names. */
  private linked(link: string, file: string): string | null {
    try {
      let target: string | null;
      if (/^[a-z][a-z0-9+.-]*:/i.test(link) && !/^[a-z]:[\\/]/i.test(link)) target = /^file:/i.test(link) && !/^file:\/\/[^/]/i.test(link) ? fileURLToPath(link) : null;
      else target = path.resolve(path.dirname(file), decodeURIComponent(link));
      if (!target || target.startsWith('\\\\')) return null;
      if (fs.existsSync(target)) return target;
      // It may have been moved along with the presentation.
      const beside = path.join(path.dirname(file), path.basename(target.replace(/\\/g, '/')));
      return fs.existsSync(beside) ? beside : null;
    } catch {
      return null;
    }
  }

  private extract(zip: Zip, entry: string, key: string, name: string): string {
    const root = path.join(this.dataDir, 'Media');
    const folder = path.join(root, key);
    const out = path.join(folder, name);
    const data = zip.bytes(entry)!;
    if (fs.existsSync(out) && fs.statSync(out).size === data.length) return out;
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(out, data);
    // Other versions of the same file, and files that haven't been opened for a while.
    const deck = key.slice(0, key.lastIndexOf('-'));
    for (const d of fs.readdirSync(root, { withFileTypes: true })) {
      if (!d.isDirectory() || d.name === key) continue;
      const old = path.join(root, d.name);
      if (!d.name.startsWith(deck) && fs.statSync(old).mtimeMs > Date.now() - 14 * 86400e3) continue;
      try { fs.rmSync(old, { recursive: true, force: true }); } catch { /* still playing */ }
    }
    return out;
  }

  /** Gets the deck's pictures, those coming up first. */
  async loadPictures(loaded: LoadedPresentation, current: () => number, changed: () => void, signal: AbortSignal): Promise<void> {
    const deck = this.open.get(loaded.id);
    if (!deck) return;
    for (;;) {
      signal.throwIfAborted();
      const at = current();
      let next = -1, best = Infinity;
      loaded.slides.forEach((s, i) => {
        if (s.picture.quality >= PictureQuality.Full) return;
        const order = i >= at ? i - at : (at - i) * 3;
        if (order < best) { best = order; next = i; }
      });
      if (next < 0) return;
      if (loaded.slides[next].picture.offer(await deck.page(next), PictureQuality.Full)) changed();
      else return; // couldn't be drawn
    }
  }

  /** Serves the player page and what it needs: /local/<secret>/d/<id>/<what>. */
  async serve(url: string): Promise<{ status: number; type?: string; body?: Buffer | string; asset?: string; file?: string; cache?: string } | null> {
    const m = /^\/local\/([^/]+)\/d\/([^/]+)\/(.+)$/.exec(url.split('?')[0]);
    if (!m) return null;
    const [, secret, id, what] = m;
    const deck = this.open.get(id);
    if (secret !== this.secret || !deck) return { status: 404 };
    if (what === 'embed') return { status: 200, asset: 'local.html', cache: 'no-cache' };
    if (what === 'clip') return { status: 200, asset: 'local-clip.html', cache: 'no-cache' };
    if (what === 'deck.json') return { status: 200, type: 'application/json', body: JSON.stringify(deck.describe()), cache: 'no-cache' };
    const page = /^page\/(\d+)$/.exec(what);
    if (page) {
      const n = Number(page[1]);
      if (n < 0 || n >= deck.slides.length) return { status: 404 };
      const png = await deck.page(n);
      return png ? { status: 200, type: 'image/png', body: png, cache: 'public, max-age=31536000, immutable' } : { status: 404 };
    }
    if (what.startsWith('media/')) {
      const f = deck.files.get(decodeURIComponent(what.slice(6)));
      return f ? { status: 200, type: f.type, file: f.file } : { status: 404 };
    }
    return { status: 404 };
  }
}
