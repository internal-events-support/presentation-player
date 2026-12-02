// Opens Google Slides decks without OAuth, from the pages Google's own player and editor load, and from the deck's
// exports. A deck must be shared as "Anyone with the link can view", or with the Google account signed in through the
// app, whose profile the requests go through. Files on this computer go to local.ts.
import type { Session } from 'electron';
import { align, fromPlayer, parsePlayerPages, pdfPages, type PlayerPage } from './alignment';
import { parseDrawings, type SlideDrawer } from './drawer';
import type { GoogleAccount } from './google';
import type { LocalDecks } from './local';
import { parseMedia, pageIds } from './mediaparser';
import { NoAccessError, PictureQuality, type DeckSlide, type DeckSummary, type LoadedPresentation, type MasterDeck, type SlideMedia, type SlidePicture } from './model';
import { htmlDecode } from './notes';
import { renderAll } from './pdf';
import type { PictureStore } from './pictures';
import { exportSlides, readTitle, Zip } from './pptx';

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
});

/** Google is asking to slow down, or having a moment: worth trying again shortly. */
const isBusy = (status: number) => [429, 500, 502, 503, 504].includes(status);

// Google only allows a handful of exports of a deck at once ("429 Too Many Requests").
const PREVIEW_WORKERS = 2;
const PREVIEWS_AHEAD = 5;
const DRAW_WORKERS = 3;
const DRAW_WIDTH = 960;
const DRAW_FAILURES = 5; // in a row: it isn't working
const CACHED_DECKS = 8;

export class PresentationLoader {
  // Pictures of recently opened decks, by deck and revision, so going back to an unchanged deck is instant.
  private cache: { id: string; revision: number; pictures: Map<string, SlidePicture> }[] = [];

  constructor(private google: GoogleAccount, private local: LocalDecks, private store: PictureStore, private drawer: SlideDrawer) {}

  private get session(): Session { return this.google.session; }

  private fetch(url: string, init: RequestInit = {}): Promise<Response> {
    return this.session.fetch(url, { credentials: 'include', ...init, headers: { 'Accept-Language': 'en-US', ...(init.headers as Record<string, string>) } });
  }

  /** The presentation's id, from an edit or view address, a bare id or the path of a file. */
  extractId(urlOrId: string): string | null {
    const u = urlOrId.trim();
    const file = this.local.pathOf(u);
    if (file) return this.local.idFor(file);
    if (u.includes('/presentation/d/e/')) return null; // "Publish to web" addresses can't be exported
    const m = /\/presentation\/d\/([a-zA-Z0-9_-]{20,})/.exec(u);
    if (m) return m[1];
    return /^[a-zA-Z0-9_-]{20,}$/.test(u) ? u : null;
  }

  async load(url: string, width: number, height: number, signal?: AbortSignal): Promise<LoadedPresentation> {
    const file = this.local.pathOf(url);
    if (file) return this.local.load(file, width, height, (m) => this.checkMedia(m, signal), signal);
    try {
      return await this.open(url, width, height, signal);
    } catch (e) {
      if (!(e instanceof NoAccessError) || !this.google.signedIn) throw e;
      // Being refused may mean Google has just ended the session; then say that instead.
      await this.google.checkNow();
      if (!this.google.expired) throw e;
      return this.open(url, width, height, signal); // signed out it may be public; otherwise the error says to sign in
    }
  }

  private async open(url: string, width: number, height: number, signal?: AbortSignal): Promise<LoadedPresentation> {
    const id = this.extractId(url);
    if (!id) throw new Error("That doesn't look like a Google Slides link (https://docs.google.com/presentation/d/<id>/edit) or the path of a PowerPoint or PDF file.");
    // The player's page has the slides and notes, the editor's page the title, revision and media. Both are small, so
    // the deck opens quickly; the pictures follow.
    const pageTask = this.pageInfo(id, signal);
    const playerHtml = await this.playerPage(id, signal);
    const player = parsePlayerPages(playerHtml);
    const page = await pageTask;

    let slides: DeckSlide[];
    let title = page.title;
    if (player.length > 0) slides = fromPlayer(player);
    else {
      // Couldn't read the player's page: fall back to the exports, which also say why if there's no access.
      const base = `https://docs.google.com/presentation/d/${id}/export`;
      const [pdf, pptx] = await Promise.all([this.download(`${base}/pdf`, '%PDF', signal), this.download(`${base}/pptx`, 'PK', signal)]);
      const pngs: Buffer[] = [];
      await renderAll(pdf, width, height, (_, png) => pngs.push(png), signal);
      const zip = new Zip(pptx);
      title ??= readTitle(zip);
      slides = align(exportSlides(zip), pngs, page.pageIds, player as PlayerPage[]);
    }
    this.reuseCached(id, page.revision, slides);
    this.store.load(id, page.revision, slides);
    return {
      id, title: title?.trim() || 'Untitled presentation', slides, revision: page.revision, media: page.media,
      mediaAccess: this.checkMedia(page.media, signal),
      drawings: slides.every((s) => s.picture.quality >= PictureQuality.Preview) ? new Map() : parseDrawings(playerHtml),
    };
  }

  private reuseCached(id: string, revision: number | null, slides: DeckSlide[]): void {
    for (const c of this.cache) {
      if (c.id !== id) continue;
      // Pictures from another revision stand in until the new ones arrive.
      for (const s of slides) {
        const p = s.pageId ? c.pictures.get(s.pageId) : undefined;
        if (p) s.picture.offer(p.data, c.revision === revision ? p.quality : PictureQuality.Old);
      }
    }
  }

  private cachePictures(deck: LoadedPresentation): void {
    if (deck.revision === null) return;
    const pictures = new Map<string, SlidePicture>();
    for (const s of deck.slides) if (s.pageId && s.picture.quality > PictureQuality.None && !pictures.has(s.pageId)) pictures.set(s.pageId, s.picture);
    if (!pictures.size) return;
    this.cache = [{ id: deck.id, revision: deck.revision, pictures }, ...this.cache.filter((c) => c.id !== deck.id)].slice(0, CACHED_DECKS);
  }

  /**
   * Gets the deck's pictures. Google takes a while to make the PDF with all of them (the best part of a minute for a
   * few hundred slides), so meanwhile they're made from the drawings in the player's page, at a lower resolution.
   * Without a drawing, Google's own preview is fetched for the slides that matter most: those next to `current`, and
   * those being looked at in the strip.
   */
  async loadPictures(deck: LoadedPresentation, width: number, height: number, current: () => number,
    lookingAt: () => Set<SlidePicture>, changed: () => void, signal: AbortSignal): Promise<void> {
    if (deck.slides.every((s) => s.picture.quality === PictureQuality.Full)) return;
    if (this.local.isLocal(deck.id)) {
      await this.local.loadPictures(deck, current, changed, signal);
      return;
    }
    const epoch = this.store.epoch;
    const taken = new Set<number>();
    const drawing = new Set<number>();
    let pdfFailed = false;
    let quietUntil = 0;
    let drawFailures = 0;
    const previews = new AbortController();
    const stopPreviews = () => previews.abort();
    signal.addEventListener('abort', stopPreviews, { once: true });

    const near = (i: number, at: number) => i >= at - 1 && i <= at + PREVIEWS_AHEAD;
    // What's coming up matters most, then what's being looked at.
    const order = (i: number, at: number, looking: Set<SlidePicture>) =>
      (near(i, at) ? 0 : looking.has(deck.slides[i].picture) ? 100_000 : 200_000) + (i >= at ? i - at : (at - i) * 3);
    const pick = (ok: (i: number) => boolean, at: number, looking: Set<SlidePicture>) => {
      let best = -1, score = Infinity;
      for (let i = 0; i < deck.slides.length; i++) {
        if (!ok(i)) continue;
        const o = order(i, at, looking);
        if (o < score) { score = o; best = i; }
      }
      return best;
    };

    const draw = async () => {
      for (;;) {
        if (signal.aborted) return;
        const at = current(), looking = lookingAt();
        const place = pick((i) => !drawing.has(i) && !!deck.slides[i].pageId && deck.drawings.has(deck.slides[i].pageId!), at, looking);
        if (place < 0) break;
        drawing.add(place);
        const slide = deck.slides[place];
        const svg = deck.drawings.get(slide.pageId!);
        if (!svg) continue;
        const jpeg = slide.picture.quality >= PictureQuality.Preview ? null : await this.drawer.draw(svg, DRAW_WIDTH, signal);
        const failed = !jpeg && slide.picture.quality < PictureQuality.Preview;
        if (jpeg) {
          this.store.save(epoch, deck.id, deck.revision, slide.pageId!, jpeg);
          if (slide.picture.offer(jpeg, PictureQuality.Preview)) changed();
        }
        deck.drawings.delete(slide.pageId!); // if it failed, the previews take it from here
        if (failed && ++drawFailures >= DRAW_FAILURES) deck.drawings.clear();
        else if (!failed) drawFailures = 0;
      }
      deck.drawings.clear();
    };

    const previewsLoop = async () => {
      let refusals = 0;
      while (refusals < 12) {
        const stop = previews.signal;
        stop.throwIfAborted();
        const finishing = pdfFailed;
        const at = current(), looking = lookingAt();
        const place = pick((i) => !taken.has(i) && !!deck.slides[i].pageId && deck.slides[i].picture.quality < PictureQuality.Preview
          && !deck.drawings.has(deck.slides[i].pageId!) && (finishing || near(i, at) || looking.has(deck.slides[i].picture)), at, looking);
        if (place < 0) {
          if (finishing && deck.drawings.size === 0) return;
          await sleep(400, stop); // the PDF and drawings are on their way; the operator may move on meanwhile
          continue;
        }
        taken.add(place);
        const wait = quietUntil - Date.now();
        if (wait > 0) await sleep(wait, stop);
        const slide = deck.slides[place];
        try {
          const r = await this.fetch(`https://docs.google.com/presentation/d/${deck.id}/export/jpeg?id=${deck.id}&pageid=${encodeURIComponent(slide.pageId!)}`, { signal: AbortSignal.any([stop, AbortSignal.timeout(60e3)]) });
          if (isBusy(r.status)) {
            refusals++;
            quietUntil = Date.now() + Math.min(15000, 1500 * refusals);
            taken.delete(place); // it'll be tried again
            continue;
          }
          const type = r.headers.get('content-type') ?? '';
          if (!r.ok || !/^image\/(jpeg|png)/.test(type)) continue;
          const picture = Buffer.from(await r.arrayBuffer());
          this.store.save(epoch, deck.id, deck.revision, slide.pageId!, picture);
          if (slide.picture.offer(picture, PictureQuality.Preview)) changed();
        } catch (e) {
          if (stop.aborted) throw e;
          /* try the next one */
        }
      }
    };

    // The PDF is asked for first: it's the one request that brings everything.
    const pdfTask = this.download(`https://docs.google.com/presentation/d/${deck.id}/export/pdf`, '%PDF', signal, true);
    const drawTask = Promise.all(Array.from({ length: DRAW_WORKERS }, draw));
    const previewTask = Promise.all(Array.from({ length: PREVIEW_WORKERS }, previewsLoop));
    try {
      const pdf = await pdfTask;
      let places: number[] | null = null;
      await renderAll(pdf, width, height, (page, png) => {
        if (places && page < places.length && deck.slides[places[page]].picture.offer(png, PictureQuality.Full)) changed();
      }, signal, (pages) => { places = pdfPages(deck.slides, pages); });
      // Hidden slides may not be in the PDF; their previews are all there is.
      if (deck.slides.every((s) => s.picture.quality >= PictureQuality.Preview)) previews.abort();
    } catch (e) {
      if (signal.aborted) throw e;
      // Downloading may be turned off for this deck: get every slide's preview instead.
    } finally {
      pdfFailed = true; // from here on, whatever is still missing is up to the previews
      this.cachePictures(deck); // even if another deck is being opened before they've all arrived
    }
    try { await previewTask; } catch (e) { if (signal.aborted) throw e; }
    await drawTask;
    signal.removeEventListener('abort', stopPreviews);
    this.cachePictures(deck);
    if (deck.slides.every((s) => s.picture.quality >= PictureQuality.Preview)) this.store.finish(deck.id, deck.revision);
  }

  /** Loads every deck of a master deck (a few at a time), in order. */
  async loadParts(master: MasterDeck, width: number, height: number, signal?: AbortSignal): Promise<LoadedPresentation[]> {
    if (!master.parts.length) throw new Error('This master deck has no presentations in it yet.');
    let running = 0;
    const queue: (() => void)[] = [];
    const gate = async <T>(f: () => Promise<T>) => {
      if (running >= 6) await new Promise<void>((r) => queue.push(r));
      running++;
      try { return await f(); } finally { running--; queue.shift()?.(); }
    };
    // The same deck can be in there more than once; it only needs downloading once.
    const byId = new Map<string, Promise<LoadedPresentation>>();
    return Promise.all(master.parts.map((part, i) => {
      const id = this.extractId(part.url);
      if (!id) throw new Error(`Presentation ${i + 1} of this master deck isn't a Google Slides link or a file.`);
      let task = byId.get(id);
      if (!task) {
        task = gate(() => this.load(part.url, width, height, signal)).catch((e: Error) => {
          if (signal?.aborted) throw e;
          const name = part.title.trim() ? `“${part.title}”` : `presentation ${i + 1}`;
          const message = `Couldn't load ${name} from the master deck. ${e.message}`;
          if (e instanceof NoAccessError) throw new NoAccessError(message, this.extractId(part.url));
          throw new Error(message);
        });
        byId.set(id, task);
      }
      return task;
    }));
  }

  /** A deck's title, how many slides it has and which are skipped, without downloading it. */
  async summarise(url: string, signal?: AbortSignal): Promise<DeckSummary> {
    const file = this.local.pathOf(url);
    if (file) return this.local.summarise(file);
    const id = this.extractId(url);
    if (!id) throw new Error("That doesn't look like a Google Slides link.");
    const pageTask = this.pageInfo(id, signal);
    const pages = parsePlayerPages(await this.playerPage(id, signal));
    const page = await pageTask;
    const count = pages.length > 0 ? pages.length : page.pageIds.length;
    if (count === 0) throw this.noAccess(id);
    return { id, title: page.title ?? 'Untitled presentation', slides: count, skipped: pages.map((p, i) => (p.hidden ? i + 1 : 0)).filter(Boolean) };
  }

  async checkMedia(media: SlideMedia[], signal?: AbortSignal): Promise<SlideMedia[]> {
    const timeout = AbortSignal.any([AbortSignal.timeout(15e3), ...(signal ? [signal] : [])]);
    const checks = new Map<string, Promise<string | null>>();
    for (const m of media) {
      if (!m.fileId || m.access !== null) continue;
      const key = `${m.source} ${m.fileId}`;
      if (!checks.has(key)) checks.set(key, this.checkAccess(m.source, m.fileId, timeout).catch(() => null));
    }
    const results = new Map<string, string | null>();
    for (const [k, p] of checks) results.set(k, await p);
    return media.map((m) => (m.fileId && m.access === null && results.has(`${m.source} ${m.fileId}`) ? { ...m, access: results.get(`${m.source} ${m.fileId}`)! } : m));
  }

  /**
   * Whether a clip will play for the signed-in account (or anyone, when signed out). Slides plays Drive videos and
   * audio only for people who can open the file itself, whoever can open the deck.
   */
  private async checkAccess(source: string, fileId: string, signal: AbortSignal): Promise<string | null> {
    if (source === 'youtube') {
      // oEmbed answers 401 when embedding is turned off and 403/404 for private or removed videos.
      const r = await this.fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + fileId)}`, { signal });
      return r.status === 200 ? 'ok' : r.status === 401 ? 'not embeddable' : r.status === 403 || r.status === 404 ? 'private' : null;
    }
    if (source !== 'drive') return null;
    const r = await this.fetch(`https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`, { signal });
    if ([401, 403, 404].includes(r.status)) return 'no access';
    if (r.status !== 200) return null;
    // A sign-in page instead of the file also means no access.
    return new URL(r.url).host.startsWith('accounts.') ? 'no access' : 'ok';
  }

  private async download(url: string, magic: string, signal?: AbortSignal, retry = false): Promise<Buffer> {
    const attempts = retry ? 8 : 2;
    let r: Response;
    for (let attempt = 1; ; attempt++) {
      r = await this.fetch(url, { signal: AbortSignal.any([AbortSignal.timeout(120e3), ...(signal ? [signal] : [])]) });
      if (!isBusy(r.status) || attempt >= attempts) break;
      await sleep(Math.min(20000, 1000 * (1 << attempt)), signal);
    }
    if (r.status === 404) {
      if (this.google.expired) throw this.noAccess();
      // Signed in, Google hides decks the account can't open behind a 404.
      if (this.google.signedIn) throw new NoAccessError(`Presentation not found. Check the link, and that it's shared with ${this.accountName()}.`);
      throw new Error('Presentation not found (404). Check the link.');
    }
    if (r.status === 401 || r.status === 403) throw this.noAccess();
    if (!r.ok) throw new Error(`Google returned ${r.status} ${r.statusText}. Try again in a moment.`);
    // Without access Google answers with a sign-in or "request access" page instead of the file.
    const bytes = Buffer.from(await r.arrayBuffer());
    if (bytes.length < magic.length || bytes.subarray(0, magic.length).toString('latin1') !== magic) throw this.noAccess();
    return bytes;
  }

  private accountName(): string { return this.google.email ?? 'the Google account you\'re signed in with'; }

  noAccess(deckId: string | null = null): NoAccessError {
    return new NoAccessError(this.google.expired
      ? `Google has signed ${this.accountName()} out, so this presentation can't be opened. Sign in again to open it.`
      : this.google.signedIn
        ? `${this.accountName()} can't open this presentation. Ask the owner to share it with that account, or to share it as "Anyone with the link can view".`
        : 'This presentation isn\'t shared publicly. Share it as "Anyone with the link can view", or sign in to a Google account that can open it (Settings → Google account).', deckId);
  }

  /** The deck's current revision, which Google bumps on every edit. Null if it couldn't be read. */
  async fetchRevision(id: string, signal?: AbortSignal): Promise<number | null> {
    return this.local.isLocal(id) ? this.local.revision(id) : (await this.pageInfo(id, signal)).revision;
  }

  /** The page of Google's player, with the slides and drawings of them. Empty if it can't be read. */
  private async playerPage(id: string, signal?: AbortSignal): Promise<string> {
    try {
      const r = await this.fetch(`https://docs.google.com/presentation/d/${id}/embed?start=false`, { signal });
      return r.ok ? await r.text() : '';
    } catch (e) {
      if (signal?.aborted) throw e;
      return '';
    }
  }

  /** The deck's editor page: its name, its revision number, its media and its slides' ids. */
  private async pageInfo(id: string, signal?: AbortSignal): Promise<{ title: string | null; revision: number | null; media: SlideMedia[]; pageIds: string[] }> {
    try {
      const r = await this.fetch(`https://docs.google.com/presentation/d/${id}/edit`, { signal });
      if (!r.ok) return { title: null, revision: null, media: [], pageIds: [] };
      const html = await r.text();
      return { title: parseTitle(html), revision: parseRevision(html), media: parseMedia(html), pageIds: pageIds(html) };
    } catch (e) {
      if (signal?.aborted) throw e;
      return { title: null, revision: null, media: [], pageIds: [] };
    }
  }
}

export function parseTitle(html: string): string | null {
  const m = /<title>(.*?)<\/title>/is.exec(html);
  if (!m) return null;
  let title = htmlDecode(m[1]).trim();
  // Drop the product suffix, which Google localises ("- Google Slides", "- Presentaciones de Google", …).
  const cut = title.lastIndexOf(' - ');
  if (cut > 0 && /google/i.test(title.slice(cut + 3))) title = title.slice(0, cut);
  return !title || title.toLowerCase() === 'google slides' ? null : title;
}

/** The page repeats the revision once per model chunk; take the highest. */
export function parseRevision(html: string): number | null {
  let revision: number | null = null;
  for (const m of html.matchAll(/"revision":(\d+)/g)) {
    const r = Number(m[1]);
    if (r > (revision ?? -1)) revision = r;
  }
  return revision;
}
