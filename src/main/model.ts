// What a presentation is made of, as the app keeps it, and what it tells the interface (GET /api/state).

/** A stretch of bold and/or italic text in the notes. */
export interface NoteStyle { start: number; length: number; bold: boolean; italic: boolean }

/** Speaker notes: the plain text plus where it's bold or italic. */
export interface NoteText { text: string; styles: NoteStyle[] }

export const EMPTY_NOTES: NoteText = { text: '', styles: [] };

/** How good a slide's picture is. Old is from before a refresh. */
export enum PictureQuality { None = 0, Old = 1, Preview = 2, Full = 3 }

/** A slide's picture (PNG or JPEG), which arrives some time after the deck opens. */
export class SlidePicture {
  data: Buffer | null = null;
  quality = PictureQuality.None;

  /** Uses a picture unless there's already a better one. */
  offer(data: Buffer | null | undefined, quality: PictureQuality): boolean {
    if (!data || quality <= this.quality) return false;
    this.data = data;
    this.quality = quality;
    return true;
  }
}

/**
 * A slide as loaded from its deck. pageId is Google's id for it, playerNumber its number in Google's player (0 when
 * it's skipped there), clickSteps how many clicks its animations take before Next moves on, and startsByItself
 * whether it plays an animation, video or audio as soon as it's shown.
 */
export interface DeckSlide {
  pageId: string | null;
  skipped: boolean;
  notes: NoteText;
  picture: SlidePicture;
  playerNumber: number;
  clickSteps: number;
  startsByItself: boolean;
}

/**
 * A video or audio clip on a slide, as set up in the deck. slide is the slide's number in the show. start is
 * "automatic", "on click" or "manual". source is "drive", "youtube" or "file". access says whether it will play here:
 * "ok", "no access", "private", "not embeddable", "unsupported", "missing", or null if it couldn't be checked.
 */
export interface SlideMedia {
  slide: number;
  pageId: string;
  kind: 'video' | 'audio';
  name: string | null;
  fileId: string | null;
  start: string;
  muted: boolean;
  source: string;
  access: string | null;
}

/** A deck as opened. slides are all of them, including skipped (hidden) ones; their pictures come later. */
export interface LoadedPresentation {
  id: string;
  title: string;
  slides: DeckSlide[];
  revision: number | null;
  media: SlideMedia[];
  /** media, once it's known whether each clip can be played. */
  mediaAccess: Promise<SlideMedia[]>;
  /** Drawings (SVG) of the slides that haven't got a picture from one yet, by page id. */
  drawings: Map<string, string>;
}

/** What the master deck editor shows about a deck. */
export interface DeckSummary { id: string; title: string; slides: number; skipped: number[] }

/** One deck in a master deck. skipStart/skipEnd leave out that many slides from its start and end. */
export interface MasterPart { url: string; title: string; skipStart: number; skipEnd: number }

/**
 * A show made of several decks, played as one. Only the links are kept: the slides are pulled from the decks each
 * time it's opened or refreshed. The skips count from each end, so slides added in the middle come along by themselves.
 */
export interface MasterDeck { id: string; name: string; parts: MasterPart[]; url?: string }

export const MASTER_PREFIX = 'master:';
export const masterUrl = (m: MasterDeck) => MASTER_PREFIX + m.id;

/** The id in a "master:…" link, or null for any other link. */
export function masterIdFromUrl(url: string): string | null {
  const u = url.trim();
  return u.toLowerCase().startsWith(MASTER_PREFIX) ? u.slice(MASTER_PREFIX.length).trim() : null;
}

export interface RecentPresentation { id: string; url: string; title: string; slideCount: number; lastOpened: string }

/** A slide as the live player needs to know it. */
export interface LivePage { pageId: string; playerNumber: number; clickSteps: number; startsByItself: boolean }

/** One deck of a master deck, for the live player. pages are the slides shown, allPages all of the deck's. */
export interface LivePart {
  deckId: string;
  pages: LivePage[];
  allPages: LivePage[];
  trimmedStart: boolean;
  trimmedEnd: boolean;
  mediaJson: string;
}

/** A slide in the show. number is its place among all the slides, from 1; skipped slides have one too. */
export interface ShowSlide { part: number; number: number; slide: DeckSlide }

/** A deck in the show: one for a normal presentation, several for a master deck. */
export interface ShowPart { deckId: string; title: string; revision: number | null; stripStart: number; firstSlide: number; slideCount: number }

/** What's open: a single deck, or the chosen slides of several. */
export interface LoadedShow {
  id: string;
  title: string;
  isMaster: boolean;
  parts: ShowPart[];
  /** Every slide in order, including the skipped ones. */
  strip: ShowSlide[];
  /** The slides that are presented. */
  slides: ShowSlide[];
  media: SlideMedia[];
  /** What the live player needs to play a master deck (empty for a single deck). */
  liveParts: LivePart[];
}

/**
 * The video or audio on the current slide. kind is "video" or "audio"; state is playing, paused, ended, buffering or
 * ready; quality is a YouTube quality level and best the highest it has; position and duration are in whole seconds.
 */
export interface VideoInfo {
  state: string; quality: string; best: string; resolution: string; available: string; playerSize: string;
  kind: string; position: number; duration: number;
}

export type VideoCommand = 'play' | 'pause' | 'toggle' | 'restart';

/** A connected display. */
export interface DisplayInfo { id: string; name: string; x: number; y: number; width: number; height: number; primary: boolean; app: boolean }

/** An output's placement; not connected when the display it fills isn't there. */
export interface OutputStatus { mode: string; display: string; displayName: string; connected: boolean }

export type OutputKind = 'slides' | 'notes';

/** A deck can't be opened by the signed-in account, or by anyone without signing in. */
export class NoAccessError extends Error {
  constructor(message: string, readonly deckId: string | null = null) { super(message); }
}

/** Builds a show from its decks. */
export function buildShow(id: string, title: string, isMaster: boolean,
  sources: { deck: LoadedPresentation; skipStart: number; skipEnd: number }[]): LoadedShow {
  const parts: ShowPart[] = [];
  const strip: ShowSlide[] = [];
  const slides: ShowSlide[] = [];
  const media: SlideMedia[] = [];
  const live: LivePart[] = [];
  const livePage = (s: DeckSlide): LivePage => ({ pageId: s.pageId ?? '', playerNumber: s.playerNumber, clickSteps: s.clickSteps, startsByItself: s.startsByItself });

  for (const { deck, skipStart, skipEnd } of sources) {
    // The skips count the slides that are presented; hidden ones don't take up a place.
    const playable = deck.slides.map((s, i) => (s.skipped ? -1 : i)).filter((i) => i >= 0);
    const first = Math.min(Math.max(skipStart, 0), playable.length);
    const last = Math.max(first, playable.length - Math.max(0, skipEnd)); // exclusive
    let from = last > first ? playable[first] : 0;
    let to = last > first ? playable[last - 1] + 1 : 0;
    // A normal presentation shows everything, so hidden slides at its ends are listed too.
    if (!isMaster) [from, to] = [0, deck.slides.length];

    const part = parts.length;
    parts.push({ deckId: deck.id, title: deck.title, revision: deck.revision, stripStart: strip.length, firstSlide: strip.length + 1, slideCount: to - from });
    const numbers = new Map<string, number>();
    const pages: LivePage[] = [];
    for (let i = from; i < to; i++) {
      const slide = deck.slides[i];
      const entry: ShowSlide = { part, number: strip.length + 1, slide };
      strip.push(entry);
      if (slide.pageId != null) numbers.set(slide.pageId, entry.number);
      if (slide.skipped) continue;
      slides.push(entry);
      pages.push(livePage(slide));
    }
    for (const m of deck.media) {
      const n = numbers.get(m.pageId);
      if (n !== undefined) media.push({ ...m, slide: n });
    }
    if (isMaster && pages.length > 0) {
      live.push({
        deckId: deck.id, pages, allPages: deck.slides.filter((s) => !s.skipped).map(livePage),
        trimmedStart: first > 0, trimmedEnd: last < playable.length, mediaJson: mediaJson(deck.media),
      });
    }
  }
  return { id, title, isMaster, parts, strip, slides, media: media.sort((a, b) => a.slide - b.slide), liveParts: live };
}

/** Which audio and video each slide has (pageId → clips), for the live player's Play/Pause/Rewind. */
export function mediaJson(media: SlideMedia[]): string {
  const by: Record<string, { kind: string; fileId: string | null }[]> = {};
  for (const m of media) (by[m.pageId] ??= []).push({ kind: m.kind, fileId: m.fileId });
  return JSON.stringify(by);
}
