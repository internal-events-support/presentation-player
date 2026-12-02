// The live slides output. A single deck plays in one DeckPlayer. A master deck keeps the previous and next decks loaded
// in hidden players, so moving between decks is a straight cut with nothing loading on screen.
import type { Session } from 'electron';
import type { LocalDecks } from './local';
import type { LivePage, LivePart, SlideMedia, VideoCommand, VideoInfo } from './model';
import { mediaJson } from './model';
import { DeckPlayer, type LiveFrame } from './player';

interface Slot { part: number; player: DeckPlayer | null; page: LivePage }

export interface LiveEvents {
  /** (slide from 1, slide count, slide id). For a master deck the numbers count through all of it. */
  slideChanged?: (slide: number, count: number, param: string | null) => void;
  frame?: (f: LiveFrame) => void;
  video?: (v: VideoInfo | null) => void;
  audio?: (samples: Float32Array, rate: number) => void;
}

export class LivePresenter {
  private active: DeckPlayer;
  private disposed = false;
  // Master deck (null while a single deck is open).
  private parts: LivePart[] | null = null;
  private slots: Slot[] = [];
  private part = 0;
  private generation = 0;
  private pending: { part: number; page: LivePage; since: number } | null = null; // the deck being switched to
  private holdFrames = false;
  readonly on: LiveEvents = {};

  constructor(private width: number, private height: number, private fps: number, private session: Session, private preload: string, private local: LocalDecks) {
    this.active = this.create();
  }

  private create(): DeckPlayer {
    const p = new DeckPlayer(this.width, this.height, this.fps, this.session, this.preload, this.local);
    p.on.slideChanged = (slide, count, param) => this.onSlide(p, slide, count, param);
    p.on.frame = (f) => { if (p === this.active && !this.holdFrames) this.on.frame?.(f); };
    p.on.video = (v) => { if (p === this.active) this.on.video?.(v); };
    p.on.audio = (data, rate) => { if (p === this.active) this.on.audio?.(data, rate); };
    p.on.edge = (direction) => this.onEdge(p, direction);
    return p;
  }

  // ---- Single deck ----

  load(presentationId: string, slideParam: string | null): void {
    this.leaveMaster();
    this.active.setRange(null);
    this.active.load(presentationId, slideParam);
  }

  setMedia(media: SlideMedia[]): void { if (!this.parts) this.active.setMedia(mediaJson(media)); }

  /** Stops the player (used when the presentation is closed). */
  unload(): void {
    this.leaveMaster();
    this.active.setRange(null);
    this.active.unload();
  }

  next(): void { this.step(1); }
  previous(): void { this.step(-1); }

  /** Goes to a slide: its number in the player, or in the whole master deck. */
  goTo(slide: number): void {
    if (!this.parts) { this.active.goTo(slide); return; }
    const found = this.find(slide);
    if (found) this.show(found.part, found.page);
  }

  video(command: VideoCommand): void { this.active.video(command); }

  private step(direction: number): void {
    if (this.pending) {
      // Still switching decks. If a deck seems stuck, try loading it again.
      if (Date.now() - this.pending.since < 8000) return;
      this.pending.since = Date.now();
      const { part, page } = this.pending;
      this.slots.find((s) => s.part === part)?.player?.load(this.parts![part].deckId, 'id.' + page.pageId);
      return;
    }
    if (direction > 0) this.active.next();
    else this.active.previous();
  }

  // ---- Master deck ----

  /** Opens a master deck at a slide (from 1, through all of it). */
  loadShow(parts: LivePart[], slide: number): void {
    this.leaveMaster();
    if (!parts.length) { this.active.unload(); return; }
    this.parts = parts;
    const { part, page } = this.find(slide) ?? { part: 0, page: parts[0].pages[0] };
    this.part = part;
    this.slots.push({ part, player: this.active, page });
    this.open(this.active, part, page);
  }

  private leaveMaster(): void {
    this.generation++;
    for (const s of this.slots) if (s.player && s.player !== this.active) s.player.dispose();
    this.slots = [];
    this.parts = null;
    this.pending = null;
    this.holdFrames = false;
    this.part = 0;
    this.active.muted = false;
  }

  private get total(): number { return this.parts!.reduce((a, p) => a + p.pages.length, 0); }
  private offset(part: number): number { return this.parts!.slice(0, part).reduce((a, p) => a + p.pages.length, 0); }

  private find(slide: number): { part: number; page: LivePage } | null {
    for (let i = 0; i < this.parts!.length; i++) {
      const pages = this.parts![i].pages;
      if (slide >= 1 && slide <= pages.length) return { part: i, page: pages[slide - 1] };
      slide -= pages.length;
    }
    return null;
  }

  private open(player: DeckPlayer, part: number, page: LivePage): void {
    const p = this.parts![part];
    player.setMedia(p.mediaJson);
    player.setRange(JSON.stringify({
      first: p.pages[0].pageId, last: p.pages[p.pages.length - 1].pageId, trimmedStart: p.trimmedStart, trimmedEnd: p.trimmedEnd,
      firstSteps: p.pages[0].clickSteps, lastSteps: p.pages[p.pages.length - 1].clickSteps,
    }));
    player.load(p.deckId, 'id.' + page.pageId);
  }

  /** Next was pressed on a deck's last slide, or Previous on its first. */
  private onEdge(player: DeckPlayer, direction: number): void {
    if (!this.parts || player !== this.active || this.pending) return;
    const part = this.part + direction;
    if (part < 0 || part >= this.parts.length) return;
    const pages = this.parts[part].pages;
    this.show(part, direction > 0 ? pages[0] : pages[pages.length - 1]);
  }

  private show(part: number, page: LivePage): void {
    this.pending = null;
    if (part === this.part) { send(this.active, page); return; }
    const slot = this.slots.find((s) => s.part === part);
    const p = slot?.player;
    if (p?.ready && p.pageId === page.pageId && !page.startsByItself) {
      this.switchTo(slot!, true); // already waiting on the right slide
      return;
    }
    this.pending = { part, page, since: Date.now() };
    if (p?.ready && p.pageId !== page.pageId) send(p, page);
    else if (p?.ready) p.load(this.parts![part].deckId, 'id.' + page.pageId); // start its media from the top
    else this.want(part, page);
    if (slot) slot.page = page;
  }

  private onSlide(player: DeckPlayer, slide: number, count: number, param: string | null): void {
    if (!this.parts) {
      if (player === this.active) this.on.slideChanged?.(slide, count, param);
      return;
    }
    const pending = this.pending;
    const slot = pending ? this.slots.find((s) => s.part === pending.part) : undefined;
    if (pending && slot && slot.player === player) {
      if (player.pageId === pending.page.pageId) this.switchTo(slot, false);
    } else if (player === this.active) {
      this.report();
    }
  }

  private switchTo(slot: Slot, cached: boolean): void {
    const old = this.active;
    this.pending = null;
    this.active = slot.player!;
    this.part = slot.part;
    if (old !== this.active) {
      old.muted = true;
      old.video('pause');
    }
    this.active.muted = false;
    if (cached && this.active.lastFrame) this.on.frame?.(this.active.lastFrame);
    // Until a fresh picture of the slide is on its way, older ones are held back.
    this.holdFrames = !cached;
    const now = this.active;
    now.repaint();
    setTimeout(() => { if (now === this.active) this.holdFrames = false; }, 120);
    this.report();
    this.on.video?.(this.active.lastVideo);
    this.prepareNeighbours();
  }

  private report(): void {
    const pages = this.parts![this.part].pages;
    const i = pages.findIndex((p) => p.pageId === this.active.pageId);
    if (i < 0) return;
    this.on.slideChanged?.(this.offset(this.part) + i + 1, this.total, null);
    if (this.slots.length === 1) this.prepareNeighbours(); // the show has just opened
  }

  /** Gets the decks either side ready in hidden players. */
  private prepareNeighbours(): void {
    const parts = this.parts!;
    if (this.part + 1 < parts.length) this.want(this.part + 1, waiting(parts[this.part + 1]));
    if (this.part > 0) this.want(this.part - 1, parts[this.part - 1].pages[parts[this.part - 1].pages.length - 1]);
    for (const s of this.slots.filter((s) => Math.abs(s.part - this.part) > 1 && s.player)) {
      this.slots.splice(this.slots.indexOf(s), 1);
      s.player!.dispose();
    }
  }

  private want(part: number, page: LivePage): void {
    let slot = this.slots.find((s) => s.part === part);
    if (slot) {
      slot.page = page;
      if (!slot.player || slot.player === this.active) return;
      if (!slot.player.ready) this.open(slot.player, part, page);
      else if (slot.player.pageId !== page.pageId) send(slot.player, page);
      return;
    }
    slot = { part, player: null, page };
    this.slots.push(slot);
    // Reuse a player that's no longer next to the current deck.
    const spare = this.slots.find((s) => s !== slot && s.player && s.player !== this.active && Math.abs(s.part - this.part) > 1 && s.part !== this.pending?.part);
    if (spare) {
      this.slots.splice(this.slots.indexOf(spare), 1);
      slot.player = spare.player;
      slot.player!.muted = true;
      this.open(slot.player!, part, page);
      return;
    }
    if (this.disposed) return;
    const player = this.create();
    player.muted = true;
    slot.player = player;
    this.open(player, part, slot.page);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const s of this.slots) if (s.player !== this.active) s.player?.dispose();
    this.slots = [];
    this.active.dispose();
  }
}

const send = (player: DeckPlayer, page: LivePage) => { if (page.playerNumber > 0) player.goTo(page.playerNumber); };

/**
 * Where the next deck waits: on its first slide, ready to cut to. If something on it starts by itself it would have
 * played out unseen, so it waits on a quiet slide and goes there when needed.
 */
function waiting(part: LivePart): LivePage {
  const first = part.pages[0];
  if (!first.startsByItself) return first;
  return part.pages.find((p) => !p.startsByItself) ?? part.allPages.find((p) => !p.startsByItself) ?? first;
}
