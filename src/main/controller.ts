// Owns the presentation's state and makes the two outputs' frames. With the live player attached, the slides are
// Google's own player (animations and video included) and navigation goes to it; without it, slides are still
// pictures. Everything here runs on the main process's one thread.
import { nativeImage, type NativeImage } from 'electron';
import { swapRedBlue, toFrame, renderHolding, renderPresenterBackground, composePresenter, renderSlide, thumbnail, type Frame, type PresenterBackground } from './frames';
import type { LivePresenter } from './live';
import type { PresentationLoader } from './loader';
import type { LocalDecks } from './local';
import {
  buildShow, masterIdFromUrl, masterUrl, PictureQuality,
  type DisplayInfo, type LoadedPresentation, type LoadedShow, type MasterDeck, type OutputKind, type OutputStatus,
  type RecentPresentation, type ShowPart, type ShowSlide, type SlideMedia, type SlidePicture, type VideoCommand, type VideoInfo,
} from './model';
import type { Outputs } from './ndi';
import type { LiveFrame } from './player';
import type { Settings } from './settings';

export const MIN_FONT = 12;
export const MAX_FONT = 300;
const FONT_STEP = 4;
const SCROLL_LINES = 3;
const REVISION_POLL = 30e3;
const PRESENTER_EVERY = 66; // ms: the presenter view's current slide is redrawn at up to 15 frames a second

export interface PresentationState {
  url: string; presentationId: string | null; title: string | null;
  /** Goes up on every load, so slide thumbnails' addresses change. */
  version: number;
  loadedRevision: number | null; latestRevision: number | null;
  /** The deck has been edited since it was opened or refreshed. */
  outOfDate: boolean;
  thumbnailCount: number; slide: number; slideCount: number;
  notesFontSize: number; notesAutoFit: boolean; notesEffectiveFontSize: number; notesScroll: number; notesMaxScroll: number; notes: string;
  loading: boolean; loadingId: string | null; loadingTitle: string | null; loadingRefresh: boolean;
  live: boolean; video: VideoInfo | null; status: string;
  slidesNdiName: string | null; notesNdiName: string | null; slidesReceivers: number; notesReceivers: number;
  ndiError: string | null; ndiDiscovery: string | null; liveError: string | null;
  recent: RecentPresentation[]; media: SlideMedia[]; isMaster: boolean; deckId: string | null; pageId: string | null;
  skipped: number[]; parts: ShowPart[]; missingPictures: number[]; oldPictures: number[]; googleExpired: boolean;
  nextPreview: string; masterDecks: MasterDeck[]; displays: DisplayInfo[]; slidesOutput: OutputStatus | null; notesOutput: OutputStatus | null;
}

export interface ControllerHooks {
  settings: Settings;
  save: () => void;
  loader: PresentationLoader;
  local: LocalDecks;
  ndi: Outputs;
  googleExpired: () => boolean;
  displays: () => { list: DisplayInfo[]; slides: OutputStatus | null; notes: OutputStatus | null };
  frameChanged: (kind: OutputKind) => void;
}

export class PresentationController {
  private s: Settings;
  readonly width: number;
  readonly height: number;
  private live: LivePresenter | null = null;
  private liveId: string | null = null;  // the presentation in the live player
  private liveCount = 0;                  // the slide count it reports (0 = not yet)
  private liveSlide = 0;                  // and the slide it's on
  private liveSlideParam: string | null = null; // e.g. "id.p62", to keep the place on refresh
  private video: VideoInfo | null = null;
  private show: LoadedShow | null = null;
  private index = 0;
  private fontSize: number;
  private autoFit: boolean;
  private effectiveFontSize: number;
  private scroll = 0;
  private maxScroll = 0;
  private url: string;
  private loading = false;
  private loadingId: string | null = null;
  private loadingTitle: string | null = null;
  private loadingRefresh = false;
  private status = 'Ready';
  private liveError: string | null = null;
  // Starts from the clock so thumbnail addresses (cached by the browser) never repeat across runs.
  private versionValue = Date.now();
  private frameVersionValue = 0;
  private slideImage: NativeImage | null = null;
  private slideFrameValue: Frame | null = null;
  private notesFrameValue: Frame | null = null;
  private notesCanvas: ReturnType<typeof composePresenter> | null = null;
  private background: PresenterBackground | null = null;
  private backgroundFor = '';
  private presenterTimer: NodeJS.Timeout | null = null;
  private presenterAt = 0;
  private pictures: AbortController | null = null;
  private pictureNews = 0;
  private lookingAt: { show: LoadedShow; from: number; to: number } | null = null;
  private liveReady: (() => void) | null = null;
  private revisions = new Map<string, { loaded: number | null; latest: number | null }>();
  private revisionPoll: NodeJS.Timeout | null = null;
  private thumbs = new Map<string, Buffer>();
  private drawnNext: [SlidePicture | null, PictureQuality] = [null, PictureQuality.None];
  private drawnCurrent: [SlidePicture | null, PictureQuality] = [null, PictureQuality.None];
  private loadQueue: Promise<unknown> = Promise.resolve();
  private listeners: (() => void)[] = [];
  private renderQueue: Promise<unknown> = Promise.resolve();

  constructor(private h: ControllerHooks) {
    this.s = h.settings;
    this.width = this.s.width;
    this.height = this.s.height;
    this.url = this.s.lastUrl;
    this.fontSize = Math.min(Math.max(this.s.notesFontSize, MIN_FONT), MAX_FONT);
    this.effectiveFontSize = this.fontSize;
    this.autoFit = this.s.autoFitNotes;
    this.renderStaticSlide();
  }

  /** Calls f whenever the state changes, until the returned function is called. */
  onChanged(f: () => void): () => void {
    this.listeners.push(f);
    return () => { this.listeners = this.listeners.filter((l) => l !== f); };
  }
  private changed(): void { for (const f of this.listeners) f(); }
  notifyChanged(): void { this.changed(); }

  get frameVersion(): number { return this.frameVersionValue; }

  /** Connects the live player; from now on it drives the slide output and navigation. */
  attachLive(live: LivePresenter): void {
    this.live = live;
    live.on.slideChanged = (slide, count, param) => this.onLiveSlide(slide, count, param);
    live.on.frame = (f) => this.onLiveFrame(f);
    live.on.video = (v) => { this.video = v; this.changed(); };
  }

  setLiveError(message: string): void { this.liveError = message; this.changed(); }

  // The slides that are presented, and all of them including skipped ones.
  private get count(): number { return this.show?.slides.length ?? this.liveCount; }
  private get total(): number { return this.show?.strip.length ?? this.liveCount; }
  private get current(): ShowSlide | null { return this.show && this.index >= 0 && this.index < this.show.slides.length ? this.show.slides[this.index] : null; }
  private get number(): number { return this.current?.number ?? (this.count > 0 ? this.index + 1 : 0); }
  private get hasDeck(): boolean { return !!this.show || this.liveCount > 0; }

  // The whole show's revision: the sum over its decks, so it goes up when any of them is edited.
  private revision(latest: boolean): number | null {
    let sum: number | null = null;
    for (const r of this.revisions.values()) {
      const v = latest ? r.latest : r.loaded;
      if (v !== null) sum = (sum ?? 0) + v;
    }
    return sum;
  }

  private get outOfDate(): boolean { return [...this.revisions.values()].some((r) => r.latest !== null && r.loaded !== null && r.latest > r.loaded); }

  private picturesAt(quality: PictureQuality): number[] {
    return this.show?.strip.map((s, i) => (s.slide.picture.quality === quality ? i + 1 : 0)).filter(Boolean) ?? [];
  }

  getState(): PresentationState {
    const current = this.current;
    const d = this.h.displays();
    return {
      url: this.url, presentationId: this.show?.id ?? null, title: this.show?.title ?? null, version: this.versionValue,
      loadedRevision: this.revision(false), latestRevision: this.revision(true), outOfDate: this.outOfDate,
      thumbnailCount: this.show?.strip.length ?? 0, slide: this.count > 0 ? this.number : 0, slideCount: this.total,
      notesFontSize: this.fontSize, notesAutoFit: this.autoFit, notesEffectiveFontSize: this.effectiveFontSize,
      notesScroll: this.scroll, notesMaxScroll: this.maxScroll, notes: this.notesFor(this.index)?.text ?? '',
      loading: this.loading, loadingId: this.loading ? this.loadingId : null, loadingTitle: this.loading ? this.loadingTitle : null,
      loadingRefresh: this.loading && this.loadingRefresh, live: !!this.live, video: this.video, status: this.status,
      slidesNdiName: this.h.ndi.slides?.name ?? null, notesNdiName: this.h.ndi.notes?.name ?? null,
      slidesReceivers: this.h.ndi.slides?.receivers ?? 0, notesReceivers: this.h.ndi.notes?.receivers ?? 0,
      ndiError: this.h.ndi.error, ndiDiscovery: this.h.ndi.discovery, liveError: this.liveError,
      recent: [...this.s.recent], media: this.show?.media ?? [], isMaster: this.show?.isMaster ?? false,
      deckId: current ? this.show!.parts[current.part].deckId : this.show?.parts[0]?.deckId ?? null,
      pageId: current?.slide.pageId ?? null,
      skipped: this.show?.strip.filter((s) => s.slide.skipped).map((s) => s.number) ?? [],
      parts: this.show?.parts ?? [], missingPictures: this.picturesAt(PictureQuality.None), oldPictures: this.picturesAt(PictureQuality.Old),
      googleExpired: this.h.googleExpired(), nextPreview: this.s.nextPreview,
      masterDecks: this.s.masterDecks.map((m) => ({ ...m, url: masterUrl(m) })),
      displays: d.list, slidesOutput: d.slides, notesOutput: d.notes,
    };
  }

  /** Someone is looking at these slides in the strip (numbers from 1), so their pictures come first. */
  lookAt(from: number, to: number): void { this.lookingAt = this.show ? { show: this.show, from, to } : null; }

  private looking(show: LoadedShow): Set<SlidePicture> {
    const l = this.lookingAt;
    return l && l.show === show && l.to >= l.from
      ? new Set(show.strip.filter((s) => s.number >= l.from && s.number <= l.to).map((s) => s.slide.picture)) : new Set();
  }

  /** A JPEG thumbnail of a slide by its number (from 1), or null if it has none yet. old: from before an edit. */
  async thumbnail(place: number, width: number): Promise<{ jpeg: Buffer | null; old: boolean }> {
    const show = this.show;
    if (!show || place < 1 || place > show.strip.length) return { jpeg: null, old: false };
    const pic = show.strip[place - 1].slide.picture;
    if (!pic.data) return { jpeg: null, old: false };
    const w = Math.min(Math.max(width, 64), 1920);
    const old = pic.quality === PictureQuality.Old;
    const key = `${place - 1}|${w}|${old}|${pic.quality}`;
    const cached = this.thumbs.get(key);
    if (cached) return { jpeg: cached, old };
    const jpeg = await thumbnail(pic.data, this.width, this.height, w, 85);
    if (this.show === show) this.thumbs.set(key, jpeg);
    return { jpeg, old };
  }

  /** Closes the open presentation: both outputs go to the holding screens. */
  close(): Promise<void> {
    return this.gate(async () => {
      this.show = null;
      this.stopPictures();
      this.url = '';
      this.index = 0;
      this.scroll = 0;
      this.video = null;
      this.liveId = null;
      this.liveCount = 0;
      this.liveSlide = 0;
      this.liveSlideParam = null;
      this.status = 'Ready';
      this.stopRevisionPoll();
      this.versionValue++;
      this.thumbs.clear();
      this.invalidateNotes();
      this.renderStaticSlide();
      this.live?.unload();
      this.s.lastUrl = '';
      this.h.save();
      this.changed();
    });
  }

  private gate<T>(f: () => Promise<T>): Promise<T> {
    const run = this.loadQueue.then(f);
    this.loadQueue = run.catch(() => undefined);
    return run;
  }

  /** Saves a master deck (new when it has no id), and returns it. */
  saveMaster(deck: MasterDeck): MasterDeck {
    if (!deck.id) deck.id = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    const plain: MasterDeck = { id: deck.id, name: deck.name, parts: deck.parts };
    const i = this.s.masterDecks.findIndex((m) => m.id === deck.id);
    if (i >= 0) this.s.masterDecks[i] = plain; else this.s.masterDecks.push(plain);
    this.h.save();
    this.changed();
    return { ...plain, url: masterUrl(plain) };
  }

  deleteMaster(id: string): void {
    this.s.masterDecks = this.s.masterDecks.filter((m) => m.id !== id);
    this.h.save();
    this.changed();
  }

  /** Width of the next slide in the presenter view: "full" or "half". */
  setNextPreview(value: string): void {
    this.s.nextPreview = value === 'half' ? 'half' : 'full';
    this.invalidateNotes();
    this.renderNotes();
    this.h.save();
    this.changed();
  }

  removeRecent(id: string): void {
    this.s.recent = this.s.recent.filter((r) => r.id !== id);
    this.h.save();
    this.changed();
  }

  /** The slides output now, as JPEG at most maxWidth wide. */
  async slidePreview(maxWidth: number, quality = 82): Promise<Buffer | null> {
    const img = this.slideImage;
    if (!img) return null;
    const size = img.getSize();
    const w = Math.min(maxWidth, size.width);
    return (w < size.width ? img.resize({ width: w, quality: 'good' }) : img).toJPEG(quality);
  }

  /** The presenter view now, as JPEG at most maxWidth wide. */
  async notesPreview(maxWidth: number, quality = 82): Promise<Buffer | null> {
    const c = this.notesCanvas;
    if (!c) return null;
    const jpeg = await c.encode('jpeg', quality);
    if (maxWidth >= c.width) return jpeg;
    return nativeImage.createFromBuffer(jpeg).resize({ width: maxWidth, quality: 'good' }).toJPEG(quality);
  }

  async slidePng(): Promise<Buffer | null> { return this.slideImage?.toPNG() ?? null; }
  async notesPng(): Promise<Buffer | null> { return this.notesCanvas ? this.notesCanvas.encode('png') : null; }

  frame(kind: OutputKind): Frame | null { return kind === 'slides' ? this.slideFrameValue : this.notesFrameValue; }

  /** Loads (or reloads) a presentation. Null refreshes the one that's open, keeping the place. */
  load(url: string | null): Promise<void> {
    const u = (url ?? this.url).trim();
    if (!u) return Promise.reject(new Error('No presentation set.'));
    return this.gate(() => this.loadNow(u));
  }

  private async loadNow(urlIn: string): Promise<void> {
    let url = urlIn;
    const masterId = masterIdFromUrl(url);
    let master: MasterDeck | null = null;
    if (masterId !== null) {
      master = this.s.masterDecks.find((m) => m.id === masterId) ?? this.s.masterDecks.find((m) => m.name.toLowerCase() === masterId.toLowerCase()) ?? null;
      if (!master) throw new Error('That master deck no longer exists.');
      url = masterUrl(master);
    }
    const id = master ? masterUrl(master) : this.h.loader.extractId(url);
    this.loading = true;
    this.loadingId = id;
    this.loadingRefresh = id !== null && id === this.show?.id;
    this.loadingTitle = master?.name ?? (this.loadingRefresh ? this.show?.title ?? null : this.s.recent.find((r) => r.id === id)?.title ?? null);
    this.status = 'Loading presentation…';
    // A single deck starts loading in the player straight away. A master deck's player needs to know its slides
    // first, so whatever is on screen stays until everything has downloaded. Nor does the player have a file to
    // play until it's been read.
    if (!master && id && this.live && !this.h.local.isLocal(id)) {
      const same = id === this.liveId;
      if (!same) { this.liveCount = 0; this.liveSlide = 0; this.liveSlideParam = null; }
      this.liveId = id;
      this.live.load(id, same ? this.liveSlideParam : null);
    }
    this.changed();

    let loaded: LoadedShow;
    let decks: LoadedPresentation[];
    try {
      decks = master ? await this.h.loader.loadParts(master, this.width, this.height) : [await this.h.loader.load(url, this.width, this.height)];
      loaded = master
        ? buildShow(masterUrl(master), master.name, true, master.parts.map((p, i) => ({ deck: decks[i], skipStart: p.skipStart, skipEnd: p.skipEnd })))
        : buildShow(decks[0].id, decks[0].title, false, [{ deck: decks[0], skipStart: 0, skipEnd: 0 }]);
      if (master && !loaded.slides.length) throw new Error('Every slide of this master deck is left out. Lower the numbers of slides to skip.');
    } catch (e) {
      this.loading = false;
      this.status = 'Load failed: ' + (e as Error).message;
      this.changed();
      throw e;
    }

    this.h.local.keep(new Set(loaded.parts.map((p) => p.deckId)));
    // Refreshing stays on the same slide, even if slides were added before it.
    const was = this.current;
    const sameShow = this.show?.id === loaded.id;
    let keep = -1;
    if (sameShow && was?.slide.pageId) {
      // The same deck can be in a master deck twice: prefer the one it was in.
      const deckId = this.show!.parts[was.part].deckId;
      const same = loaded.slides.map((s, i) => (s.slide.pageId === was.slide.pageId && loaded.parts[s.part].deckId === deckId ? i : -1)).filter((i) => i >= 0);
      if (same.length) keep = same.find((i) => loaded.slides[i].part === was.part) ?? same[0];
    }
    this.show = loaded;
    this.url = url;
    this.status = `Loaded ${loaded.strip.length} slides at ${new Date().toTimeString().slice(0, 8)}`;
    this.versionValue++;
    this.thumbs.clear();
    this.startRevisionPoll(loaded.parts);

    if (master) {
      this.index = keep >= 0 ? keep : sameShow ? clamp(this.index, 0, loaded.slides.length - 1) : 0;
      this.liveId = loaded.id;
      this.liveCount = 0; // hold the output until the player is on the slide
      this.liveSlide = 0;
      this.liveSlideParam = null;
      this.video = null;
      this.live?.loadShow(loaded.liveParts, this.index + 1);
      // Keep the names shown in the editor up to date.
      master.parts.forEach((p, i) => { p.title = loaded.parts[i].title; });
    } else {
      if (this.h.local.isLocal(loaded.id) && this.live) {
        this.index = keep >= 0 ? keep : sameShow ? clamp(this.index, 0, Math.max(0, loaded.slides.length - 1)) : 0;
        this.liveId = loaded.id;
        this.liveCount = 0;
        this.liveSlide = 0;
        this.liveSlideParam = null;
        this.video = null;
        this.live.load(loaded.id, loaded.slides.length ? 'id.' + loaded.slides[this.index].slide.pageId : null);
      }
      if (!this.live && keep >= 0) this.index = keep;
      else if (!this.live && !sameShow) this.index = 0;
      else if (this.liveCount > 0) this.index = this.liveIndex() ?? this.index;
      this.index = clamp(this.index, 0, Math.max(0, this.count - 1));
      // The live player uses this to find the current slide's audio for Play/Pause/Rewind.
      this.live?.setMedia(loaded.media);
      this.s.recent = [
        { id: loaded.id, url, title: loaded.title, slideCount: loaded.strip.length, lastOpened: new Date().toISOString() },
        ...this.s.recent.filter((r) => r.id !== loaded.id),
      ].slice(0, 8);
      if (this.liveCount > 0 && this.liveCount !== loaded.slides.length && this.liveCount !== loaded.strip.length)
        this.status += ` (player reports ${this.liveCount}; notes may be misaligned)`;
    }
    this.invalidateNotes();
    if (!this.live || (this.liveCount === 0 && !sameShow)) this.renderStaticSlide();
    else this.renderNotes();
    this.startPictures(loaded, [...new Map(decks.map((d) => [d.id, d])).values()]);
    let liveReady: Promise<void> = Promise.resolve();
    if (this.live && this.liveCount === 0) liveReady = new Promise<void>((r) => { this.liveReady = r; });
    this.changed();

    // It's open once its slide is on the output, which the player usually has ready by now.
    await Promise.race([liveReady, new Promise((r) => setTimeout(r, 8000))]);
    this.liveReady = null;
    this.loading = false;
    this.s.lastUrl = url;
    this.h.save();
    this.changed();
  }

  /** The next animation build or slide, like a clicker. */
  next(): boolean {
    if (this.live) { this.live.next(); return true; }
    return this.goToIndexStatic((i) => i + 1);
  }

  previous(): boolean {
    if (this.live) { this.live.previous(); return true; }
    return this.goToIndexStatic((i) => i - 1);
  }

  /** Goes to a slide by its number. A skipped slide isn't shown, so it goes to the next one that is. */
  goTo(slideNumber: number): boolean {
    let index: number, target: number;
    if (this.show) {
      index = this.show.slides.findIndex((s) => s.number >= slideNumber);
      if (index < 0) index = this.show.slides.length - 1; // only skipped slides after it
      if (index < 0) return false;
      // A master deck's player counts the slides that are shown; a single deck's has Google's numbering.
      target = this.show.isMaster ? index + 1 : this.show.slides[index].slide.playerNumber;
    } else {
      index = slideNumber - 1;
      target = slideNumber;
    }
    if (!this.live) return this.goToIndexStatic(() => index);
    this.live.goTo(target);
    return true;
  }

  controlVideo(command: VideoCommand): boolean {
    if (!this.live) return false;
    this.live.video(command);
    return true;
  }

  private goToIndexStatic(next: (i: number) => number): boolean {
    const count = this.count;
    if (!count) return false;
    const target = next(this.index);
    if (target < 0 || target >= count || target === this.index) return false;
    this.index = target;
    this.scroll = 0;
    this.invalidateNotes();
    this.renderStaticSlide();
    this.changed();
    return true;
  }

  private onLiveSlide(slide: number, count: number, param: string | null): void {
    this.liveReady?.();
    this.liveCount = count;
    this.liveSlide = slide;
    this.liveSlideParam = param;
    const index = this.liveIndex();
    if (index === null) return;
    if (index !== this.index) {
      this.index = index;
      this.scroll = 0;
    }
    this.invalidateNotes();
    this.renderNotes();
    this.changed();
  }

  /** The show's slide the player is on, or null if it isn't one of them. */
  private liveIndex(): number | null {
    const show = this.show;
    if (!show || this.liveId !== show.id) return clamp(this.liveSlide - 1, 0, Math.max(0, this.liveCount - 1)); // its slides are still downloading
    if (!show.isMaster && this.liveSlideParam?.startsWith('id.')) {
      const page = this.liveSlideParam.slice(3);
      const i = show.slides.findIndex((s) => s.slide.pageId === page);
      if (i >= 0) return i;
    }
    if (!show.isMaster) {
      const i = show.slides.findIndex((s) => s.slide.playerNumber === this.liveSlide);
      if (i >= 0) return i;
    }
    return show.isMaster && this.liveSlide >= 1 && this.liveSlide <= show.slides.length ? this.liveSlide - 1 : null;
  }

  private onLiveFrame(f: LiveFrame): void {
    if (this.liveCount === 0) return; // not ready, or switching decks
    try {
      const cropped = f.image.crop({ x: f.margin, y: f.margin, width: f.viewportWidth - 2 * f.margin, height: f.contentHeight - 2 * f.margin });
      const size = cropped.getSize();
      if (size.width === this.width && size.height === this.height) this.setSlideImage(cropped);
      else {
        // Not quite the output's shape: fitted, on black.
        const fit = Math.min(this.width / size.width, this.height / size.height);
        const w = Math.max(1, Math.round(size.width * fit)), h = Math.max(1, Math.round(size.height * fit));
        const scaled = cropped.resize({ width: w, height: h, quality: 'good' }).toBitmap();
        const out = Buffer.alloc(this.width * this.height * 4);
        for (let i = 3; i < out.length; i += 4) out[i] = 255;
        const ox = Math.floor((this.width - w) / 2), oy = Math.floor((this.height - h) / 2);
        for (let y = 0; y < h; y++) scaled.copy(out, ((oy + y) * this.width + ox) * 4, y * w * 4, (y + 1) * w * 4);
        this.setSlideImage(nativeImage.createFromBitmap(out, { width: this.width, height: this.height }));
      }
      this.schedulePresenter();
    } catch { /* skip frames that can't be used */ }
  }

  // ---- Notes ----

  // While auto-fit is on, A+ and A- start from the fitted size and switch back to choosing it.
  increaseNotes(): void { this.setNotesSize((this.autoFit ? this.effectiveFontSize : this.fontSize) + FONT_STEP); }
  decreaseNotes(): void { this.setNotesSize((this.autoFit ? this.effectiveFontSize : this.fontSize) - FONT_STEP); }

  /** A chosen notes size (turns auto-fit off). */
  setNotesSize(size: number): void {
    size = clamp(size, MIN_FONT, MAX_FONT);
    if (size === this.fontSize && !this.autoFit) return;
    this.fontSize = size;
    this.autoFit = false;
    this.invalidateNotes();
    this.renderNotes();
    this.s.notesFontSize = size;
    this.s.autoFitNotes = false;
    this.h.save();
    this.changed();
  }

  /** When on, notes are drawn at the largest size that fits without scrolling. */
  setAutoFit(on: boolean): void {
    if (this.autoFit === on) return;
    this.autoFit = on;
    this.scroll = 0;
    this.invalidateNotes();
    this.renderNotes();
    this.s.autoFitNotes = on;
    this.h.save();
    this.changed();
  }

  toggleAutoFit(): void { this.setAutoFit(!this.autoFit); }
  scrollDown(): void { this.scrollBy(1); }
  scrollUp(): void { this.scrollBy(-1); }

  private scrollBy(direction: number): void {
    const step = this.effectiveFontSize * 1.33 * SCROLL_LINES;
    const target = clamp(this.scroll + direction * step, 0, this.maxScroll);
    if (target === this.scroll) return;
    this.scroll = target;
    this.invalidateNotes();
    this.renderNotes();
    this.changed();
  }

  scrollTop(): void {
    if (this.scroll === 0) return;
    this.scroll = 0;
    this.invalidateNotes();
    this.renderNotes();
    this.changed();
  }

  private notesFor(i: number) { return this.show && i >= 0 && i < this.show.slides.length ? this.show.slides[i].slide.notes : null; }
  private pictureFor(i: number) { return this.show && i >= 0 && i < this.show.slides.length ? this.show.slides[i].slide.picture.data : null; }

  private invalidateNotes(): void { this.background = null; }

  // ---- Frames ----

  private setSlideImage(image: NativeImage): void {
    this.slideImage = image;
    const size = image.getSize();
    this.slideFrameValue = { width: size.width, height: size.height, format: 'BGRA', data: image.toBitmap() };
    this.h.ndi.slides?.send(this.slideFrameValue);
    this.frameVersionValue++;
    this.h.frameChanged('slides');
  }

  /** Draws in order, one at a time: the canvas work is asynchronous, and frames mustn't overtake each other. */
  private render(f: () => Promise<void>): void {
    this.renderQueue = this.renderQueue.then(f).catch(() => undefined);
  }

  private renderStaticSlide(): void {
    const show = this.show, index = this.index;
    this.render(async () => {
      if (show !== this.show || index !== this.index) return; // a newer one follows
      // The picture isn't here yet: leave what's on the output rather than cut to black.
      if (this.hasDeck && !this.pictureFor(index) && this.slideImage) { await this.renderNotesNow(); return; }
      const pic = this.current?.slide.picture ?? null;
      this.drawnCurrent = [pic, pic?.quality ?? PictureQuality.None];
      const c = this.hasDeck ? await renderSlide(this.pictureFor(index), this.width, this.height) : renderHolding('slides', this.width, this.height);
      const rgba = toFrame(c);
      this.setSlideImage(nativeImage.createFromBitmap(swapRedBlue(Buffer.from(rgba.data)), { width: rgba.width, height: rgba.height }));
      await this.renderNotesNow();
    });
  }

  private renderNotes(): void { this.render(() => this.renderNotesNow()); }

  /** The presenter view's current slide follows the live player, at up to 15 frames a second. */
  private schedulePresenter(): void {
    if (this.presenterTimer) return;
    const wait = Math.max(0, PRESENTER_EVERY - (Date.now() - this.presenterAt));
    this.presenterTimer = setTimeout(() => {
      this.presenterTimer = null;
      this.presenterAt = Date.now();
      this.renderNotes();
    }, wait);
  }

  private async renderNotesNow(): Promise<void> {
    if (!this.hasDeck) {
      this.setNotes(renderHolding('presenter', this.width, this.height));
      return;
    }
    const key = `${this.index}|${this.scroll}|${this.fontSize}|${this.autoFit}|${this.s.nextPreview}|${this.show?.id}`;
    if (!this.background || this.backgroundFor !== key) {
      const next = this.show && this.index + 1 < this.show.slides.length ? this.show.slides[this.index + 1].slide.picture : null;
      this.drawnNext = [next, next?.quality ?? PictureQuality.None];
      this.background = await renderPresenterBackground({
        notes: this.notesFor(this.index), index: this.number - 1, count: this.total, nextPicture: this.pictureFor(this.index + 1),
        hasNext: this.index + 1 < this.count, nextHalfWidth: this.s.nextPreview === 'half', fontSize: this.fontSize, autoFit: this.autoFit,
        minFontSize: MIN_FONT, maxFontSize: MAX_FONT, scroll: this.scroll, width: this.width, height: this.height,
      });
      this.backgroundFor = key;
      this.scroll = this.background.scroll;
      this.effectiveFontSize = this.background.fontSize;
      this.maxScroll = this.background.maxScroll;
    }
    let slide: { data: Buffer; width: number; height: number } | null = null;
    const img = this.slideImage;
    if (img) {
      const size = img.getSize();
      const r = this.background.currentRect;
      const fit = Math.min(r.width / size.width, r.height / size.height);
      const w = Math.max(1, Math.round(size.width * fit)), h = Math.max(1, Math.round(size.height * fit));
      slide = { data: swapRedBlue(img.resize({ width: w, height: h, quality: 'good' }).toBitmap()), width: w, height: h };
    }
    this.setNotes(composePresenter(this.background, slide));
  }

  private setNotes(c: ReturnType<typeof composePresenter>): void {
    this.notesCanvas = c;
    this.notesFrameValue = toFrame(c);
    this.h.ndi.notes?.send(this.notesFrameValue);
    this.frameVersionValue++;
    this.h.frameChanged('notes');
  }

  // ---- Pictures ----

  private stopPictures(): void {
    this.pictures?.abort();
    this.pictures = null;
  }

  /** Brings in the pictures, and whether each clip can be played, after a deck has opened. */
  private startPictures(show: LoadedShow, decks: LoadedPresentation[]): void {
    this.stopPictures();
    const ctl = new AbortController();
    this.pictures = ctl;
    let running = 0;
    const queue: (() => void)[] = [];
    for (const deck of decks) {
      void (async () => {
        if (running >= 3) await new Promise<void>((r) => queue.push(r));
        running++;
        try {
          await this.h.loader.loadPictures(deck, this.width, this.height, () => this.placeIn(show, deck), () => this.looking(show), () => this.pictureArrived(show), ctl.signal);
        } catch { /* closed, or no pictures to be had; the live slides don't need them */ }
        finally { running--; queue.shift()?.(); }
        this.pictureArrived(show, true);
      })();
      void deck.mediaAccess.then((checked) => {
        if (this.show !== show) return;
        const access = new Map(checked.filter((m) => m.access !== null).map((m) => [`${m.pageId}|${m.fileId}`, m.access]));
        const ids = new Set(show.strip.filter((s) => show.parts[s.part].deckId === deck.id).map((s) => s.slide.pageId));
        show.media = show.media.map((m) => (m.access === null && ids.has(m.pageId) && access.has(`${m.pageId}|${m.fileId}`) ? { ...m, access: access.get(`${m.pageId}|${m.fileId}`)! } : m));
        this.changed();
      }, () => undefined);
    }
  }

  /** Where in a deck its pictures matter most: the current slide, or the first that's shown. */
  private placeIn(show: LoadedShow, deck: LoadedPresentation): number {
    const at = (this.show === show ? show.slides.slice(this.index).find((s) => show.parts[s.part].deckId === deck.id) : undefined)
      ?? show.slides.find((s) => show.parts[s.part].deckId === deck.id);
    const i = at ? deck.slides.indexOf(at.slide) : -1;
    return i < 0 ? 0 : i;
  }

  private pictureArrived(show: LoadedShow, always = false): void {
    if (this.show !== show) return;
    const next = this.index + 1 < show.slides.length ? show.slides[this.index + 1].slide.picture : null;
    if (this.drawnNext[0] !== next || this.drawnNext[1] !== (next?.quality ?? PictureQuality.None)) {
      this.invalidateNotes();
      this.renderNotes();
    }
    if (!this.live || this.liveCount === 0) {
      const current = this.current?.slide.picture ?? null;
      if (this.drawnCurrent[0] !== current || this.drawnCurrent[1] !== (current?.quality ?? PictureQuality.None)) this.renderStaticSlide();
    }
    // The strip fills in a few times a second rather than for every picture.
    const now = Date.now();
    if (!always && now - this.pictureNews < 250) return;
    this.pictureNews = now;
    this.changed();
  }

  // ---- Revisions ----

  private startRevisionPoll(parts: ShowPart[]): void {
    this.stopRevisionPoll();
    for (const p of parts) this.revisions.set(p.deckId, { loaded: p.revision, latest: p.revision });
    const ids = [...this.revisions.keys()];
    const poll = this.revisionPoll = setInterval(() => void this.pollRevisions(ids, poll), REVISION_POLL);
  }

  private stopRevisionPoll(): void {
    if (this.revisionPoll) clearInterval(this.revisionPoll);
    this.revisionPoll = null;
    this.revisions.clear();
  }

  /**
   * Checks the open decks' revisions every 30 s, so the operator can see when one was edited. It never refreshes by
   * itself; that stays the operator's call.
   */
  private async pollRevisions(ids: string[], poll: NodeJS.Timeout): Promise<void> {
    for (const id of ids) {
      const revision = await this.h.loader.fetchRevision(id).catch(() => null);
      if (revision === null || this.revisionPoll !== poll) continue; // offline or a hiccup: next time
      const r = this.revisions.get(id);
      if (!r) continue;
      // Couldn't read it at load time: start from here.
      if (r.loaded === null) { r.loaded = revision; r.latest = revision; }
      if (r.latest === null || revision >= r.latest) {
        const changed = r.latest !== revision;
        r.latest = revision;
        if (changed) this.changed();
      }
    }
  }

  dispose(): void {
    this.stopRevisionPoll();
    this.stopPictures();
    if (this.presenterTimer) clearTimeout(this.presenterTimer);
    this.h.ndi.slides?.dispose();
    this.h.ndi.notes?.dispose();
  }
}

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));
