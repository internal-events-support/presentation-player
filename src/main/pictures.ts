// Keeps the pictures of recently opened Google decks on disk, so opening one again doesn't have to wait for them.
// They're only used once Google has let the deck be opened, and go when signing out.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PictureQuality, type DeckSlide } from './model';

const KEPT_DECKS = 12;
// Google's ids depend on upper and lower case, which file names on Windows don't.
const name = (id: string) => crypto.createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 24).toUpperCase();

export class PictureStore {
  private epochValue = 0;
  constructor(private root: string) {}

  /** Changes when everything is cleared. Pictures of decks opened before that aren't kept. */
  get epoch(): number { return this.epochValue; }

  private deckFolder(id: string) { return path.join(this.root, name(id)); }

  /** Gives the slides the pictures there are. Those of another revision stand in until new ones arrive. */
  load(deckId: string, revision: number | null, slides: DeckSlide[]): void {
    try {
      const folder = this.deckFolder(deckId);
      if (!fs.existsSync(folder)) return;
      const now = new Date();
      fs.utimesSync(folder, now, now); // the least recently opened go first
      const kept = fs.readdirSync(folder, { withFileTypes: true }).filter((d) => d.isDirectory())
        .map((d) => ({ name: d.name, dir: path.join(folder, d.name), t: fs.statSync(path.join(folder, d.name)).mtimeMs }))
        .sort((a, b) => Number(b.name === String(revision)) - Number(a.name === String(revision)) || b.t - a.t);
      for (const k of kept) {
        const quality = k.name === String(revision) ? PictureQuality.Preview : PictureQuality.Old;
        for (const s of slides) {
          if (!s.pageId || s.picture.quality >= quality) continue;
          const file = path.join(k.dir, name(s.pageId) + '.jpg');
          if (fs.existsSync(file)) s.picture.offer(fs.readFileSync(file), quality);
        }
      }
    } catch { /* they'll be fetched */ }
  }

  save(epoch: number, deckId: string, revision: number | null, pageId: string, picture: Buffer): void {
    if (revision === null || epoch !== this.epochValue) return;
    try {
      const folder = path.join(this.deckFolder(deckId), String(revision));
      fs.mkdirSync(folder, { recursive: true });
      const file = path.join(folder, name(pageId) + '.jpg');
      const part = `${file}.${process.pid}.part`;
      fs.writeFileSync(part, picture);
      fs.renameSync(part, file);
    } catch { /* not kept this time */ }
  }

  /** Tidies up, once a deck has all its pictures. */
  finish(deckId: string, revision: number | null): void {
    if (revision === null) return;
    try {
      const deck = this.deckFolder(deckId);
      if (fs.existsSync(path.join(deck, String(revision))))
        for (const d of fs.readdirSync(deck)) if (d !== String(revision)) fs.rmSync(path.join(deck, d), { recursive: true, force: true });
      if (fs.existsSync(this.root)) {
        const decks = fs.readdirSync(this.root).map((d) => ({ p: path.join(this.root, d), t: fs.statSync(path.join(this.root, d)).mtimeMs })).sort((a, b) => b.t - a.t);
        for (const d of decks.slice(KEPT_DECKS)) fs.rmSync(d.p, { recursive: true, force: true });
      }
    } catch { /* next time */ }
  }

  clear(): void {
    this.epochValue++;
    try { fs.rmSync(this.root, { recursive: true, force: true }); } catch { /* in use by another copy */ }
  }
}
