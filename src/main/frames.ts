// Draws the output frames: the slides, the holding screens and the presenter view with its notes. The same canvas
// draws them on Windows and Linux. Frames are packed 4 bytes a pixel, in RGBA (drawn here) or BGRA (from the player).
import { createCanvas, loadImage, type Canvas, type Image, type SKRSContext2D } from '@napi-rs/canvas';
import type { NoteText } from './model';

export interface Frame { width: number; height: number; format: 'RGBA' | 'BGRA'; data: Buffer }
export interface Rect { x: number; y: number; width: number; height: number }

const FONT = '"Segoe UI", "Noto Sans", "DejaVu Sans", "Liberation Sans", Arial, sans-serif';
const MUTED = 'rgb(150,150,150)';
const FRAME = 'rgb(80,80,80)';

export const toFrame = (c: Canvas): Frame => {
  const img = c.getContext('2d').getImageData(0, 0, c.width, c.height);
  return { width: c.width, height: c.height, format: 'RGBA', data: Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength) };
};

/** Swaps red and blue in place: BGRA ↔ RGBA. */
export function swapRedBlue(data: Buffer): Buffer {
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    data[i] = data[i + 2];
    data[i + 2] = r;
  }
  return data;
}

export function fitRect(src: { width: number; height: number }, area: Rect): Rect {
  const scale = Math.min(area.width / src.width, area.height / src.height);
  const w = src.width * scale, h = src.height * scale;
  return { x: area.x + (area.width - w) / 2, y: area.y + (area.height - h) / 2, width: w, height: h };
}

async function image(data: Buffer): Promise<Image | null> {
  try { return await loadImage(data); } catch { return null; }
}

/** A slide's picture fitted to the output, on black. */
export async function renderSlide(picture: Buffer | null, width: number, height: number): Promise<Canvas> {
  const c = createCanvas(width, height);
  const g = c.getContext('2d');
  g.fillStyle = '#000';
  g.fillRect(0, 0, width, height);
  const img = picture ? await image(picture) : null;
  if (img) {
    g.imageSmoothingQuality = 'high';
    const r = fitRect(img, { x: 0, y: 0, width, height });
    g.drawImage(img, r.x, r.y, r.width, r.height);
  }
  return c;
}

/** A slide as a JPEG thumbnail of the given width, in the output's shape. */
export async function thumbnail(picture: Buffer, outW: number, outH: number, width: number, quality: number): Promise<Buffer> {
  const h = Math.max(1, Math.round((outH * width) / outW));
  const c = await renderSlide(picture, width, h);
  return c.encode('jpeg', quality);
}

export type HoldingScene = 'slides' | 'presenter';

/**
 * The frame sent while no presentation is open: a dark, softly lit background with the app's mark and a short
 * message (audience-friendly on the slides, instructional on the presenter view).
 */
export function renderHolding(scene: HoldingScene, width: number, height: number): Canvas {
  const c = createCanvas(width, height);
  const g = c.getContext('2d');
  const u = width / 1920;
  const bg = g.createLinearGradient(0, 0, 0, height);
  bg.addColorStop(0, 'rgb(12,12,17)');
  bg.addColorStop(1, 'rgb(22,21,30)');
  g.fillStyle = bg;
  g.fillRect(0, 0, width, height);

  // Soft accent glow behind the mark.
  const cx = width / 2, cy = height / 2 - 90 * u;
  g.save();
  g.translate(cx, cy);
  g.scale(1, 760 / 1240);
  const glow = g.createRadialGradient(0, 0, 0, 0, 0, 620 * u);
  glow.addColorStop(0, 'rgba(124,108,255,0.18)');
  glow.addColorStop(1, 'rgba(124,108,255,0)');
  g.fillStyle = glow;
  g.beginPath();
  g.arc(0, 0, 620 * u, 0, Math.PI * 2);
  g.fill();
  g.restore();

  // The mark: a screen with a play symbol.
  const markW = 150 * u, markH = 98 * u, markTop = height / 2 - 150 * u;
  g.strokeStyle = 'rgba(255,255,255,0.78)';
  g.lineWidth = 9 * u;
  g.lineJoin = 'round';
  g.lineCap = 'round';
  g.beginPath();
  g.roundRect(cx - markW / 2, markTop, markW, markH, 16 * u);
  g.stroke();
  g.beginPath();
  g.moveTo(cx - 32 * u, markTop + markH + 30 * u);
  g.lineTo(cx + 32 * u, markTop + markH + 30 * u);
  g.stroke();
  g.fillStyle = 'rgba(255,255,255,0.86)';
  g.beginPath();
  g.moveTo(cx - 14 * u, markTop + 28 * u);
  g.lineTo(cx - 14 * u, markTop + markH - 28 * u);
  g.lineTo(cx + 22 * u, markTop + markH / 2);
  g.closePath();
  g.fill();

  const [title, sub] = scene === 'slides'
    ? ['The presentation will begin shortly', '']
    : ['No presentation open', 'Open a presentation in Presentation Player'];
  g.textAlign = 'center';
  g.textBaseline = 'top';
  const titleTop = markTop + markH + 90 * u;
  g.fillStyle = 'rgba(255,255,255,0.92)';
  g.font = `600 ${52 * u}px ${FONT}`;
  g.fillText(title, width / 2, titleTop);
  if (sub) {
    g.fillStyle = 'rgba(255,255,255,0.55)';
    g.font = `${30 * u}px ${FONT}`;
    g.fillText(sub, width / 2, titleTop + 86 * u);
  }
  return c;
}

// ---- Notes ----

type Style = 0 | 1 | 2 | 3; // bold 1, italic 2
const REF = 100;
const SMALLEST_FOR_WHOLE_WORDS = 24; // below this, an endless word is split rather than shrunk
const fontFor = (size: number, style: Style) => `${style & 2 ? 'italic ' : ''}${style & 1 ? 'bold ' : ''}${size}px ${FONT}`;
const lineHeight = (size: number) => size * 1.33;
// Plain notes were inset by a sixth of their size each side; kept, so the edge doesn't move.
const inset = (size: number) => size / 6;
const textWidth = (size: number, width: number) => Math.max(1, width - inset(size) * 2);

const isCjk = (c: string) => /[⺀-鿿가-힯豈-﫿＀-￯]/.test(c);

/** Where a line may start inside a run of text without spaces: after a hyphen, and in long addresses. */
function canBreakBefore(token: string, i: number): boolean {
  const before = token[i - 1], at = token[i];
  if (isCjk(before) || isCjk(at)) return !'、。，．）」』】！？：；'.includes(at);
  if ('-–—'.includes(before)) return i > 1 && /\p{L}/u.test(at);
  return token.length > 20 && '/?&=_.'.includes(before) && !'/?&=_.'.includes(at);
}

interface Piece { text: string; style: Style; width: number }
interface Word { pieces: Piece[]; width: number; spaceAfter: number; endsLine: boolean }

/** Wraps and draws notes, with bold and italic, starting new lines between words. Words are measured once and scaled. */
export class NotesLayout {
  private words: Word[] = [];
  private widths = new Map<string, number>();
  private g: SKRSContext2D;

  constructor(notes: NoteText) {
    this.g = createCanvas(4, 4).getContext('2d');
    this.split(notes);
  }

  private measure(text: string, style: Style): number {
    const key = `${style}|${text}`;
    let w = this.widths.get(key);
    if (w === undefined) {
      this.g.font = fontFor(REF, style);
      w = this.g.measureText(text).width;
      this.widths.set(key, w);
    }
    return w;
  }

  private split(notes: NoteText): void {
    const text = notes.text;
    const styles = new Array<Style>(text.length).fill(0);
    for (const s of notes.styles) styles.fill(((s.bold ? 1 : 0) | (s.italic ? 2 : 0)) as Style, s.start, s.start + s.length);
    let i = 0;
    while (i < text.length) {
      let pieces: Piece[] = [];
      const tokenStart = i;
      while (i < text.length && !' \t\n\v'.includes(text[i])) i++;
      const token = text.slice(tokenStart, i);
      for (let at = 0; at < token.length;) {
        if (at > 0 && canBreakBefore(token, at) && pieces.length) {
          this.words.push({ pieces, width: pieces.reduce((a, p) => a + p.width, 0), spaceAfter: 0, endsLine: false });
          pieces = [];
        }
        const start = at++;
        const style = styles[tokenStart + start];
        while (at < token.length && styles[tokenStart + at] === style && !canBreakBefore(token, at)) at++;
        const part = token.slice(start, at);
        pieces.push({ text: part, style, width: this.measure(part, style) });
      }
      let space = 0;
      while (i < text.length && (text[i] === ' ' || text[i] === '\t')) {
        space += this.measure(' ', styles[i]) * (text[i] === '\t' ? 4 : 1);
        i++;
      }
      const ends = i < text.length && (text[i] === '\n' || text[i] === '\v');
      if (ends) i++;
      this.words.push({ pieces, width: pieces.reduce((a, p) => a + p.width, 0), spaceAfter: space, endsLine: ends });
    }
  }

  // Widths here are at the reference size: multiply by size / REF for pixels.
  private *place(maxWidth: number): Generator<{ piece: Piece; x: number; line: number }> {
    let x = 0, line = 0;
    for (const word of this.words) {
      if (x > 0 && x + word.width > maxWidth) { x = 0; line++; }
      for (const piece of word.pieces) {
        if (word.width <= maxWidth || x + piece.width <= maxWidth || piece.text.length === 1) {
          yield { piece, x, line };
          x += piece.width;
          continue;
        }
        // Too long for a line even at a small size, with nowhere to break: split it.
        let rest = piece.text;
        while (rest.length) {
          let n = rest.length;
          while (n > 1 && x + this.measure(rest.slice(0, n), piece.style) > maxWidth) n--;
          const w = this.measure(rest.slice(0, n), piece.style);
          if (n === 1 && x > 0 && x + w > maxWidth) { x = 0; line++; continue; }
          yield { piece: { text: rest.slice(0, n), style: piece.style, width: w }, x, line };
          rest = rest.slice(n);
          if (rest.length) { x = 0; line++; } else x += w;
        }
      }
      x += word.spaceAfter;
      if (word.endsLine) { x = 0; line++; }
    }
  }

  height(size: number, width: number): number {
    let lines = 1;
    for (const p of this.place((textWidth(size, width) * REF) / size)) lines = p.line + 1;
    return lines * lineHeight(size);
  }

  /** The size at which the longest word only just fits on a line, so none has to be split. */
  wholeWordSize(width: number): number {
    const longest = this.words.reduce((m, w) => Math.max(m, w.width), 0);
    const size = Math.floor((width * REF) / (longest + REF / 3 + 0.5));
    return size >= SMALLEST_FOR_WHOLE_WORDS ? size : Number.MAX_VALUE;
  }

  /** The largest whole size at which the notes fit without scrolling (or the smallest allowed). */
  largestFitting(area: { width: number; height: number }, min: number, max: number): number {
    let lo = Math.ceil(min), hi = Math.floor(Math.min(max, this.wholeWordSize(area.width)));
    if (this.height(lo, area.width) > area.height) return lo;
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2);
      if (this.height(mid, area.width) <= area.height) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  draw(g: SKRSContext2D, color: string, size: number, area: Rect, scroll: number): void {
    const scale = size / REF;
    const lh = lineHeight(size);
    g.fillStyle = color;
    g.textBaseline = 'top';
    g.textAlign = 'left';
    for (const { piece, x, line } of this.place(textWidth(size, area.width) / scale)) {
      const y = area.y - scroll + line * lh;
      if (y + lh < area.y) continue;
      if (y > area.y + area.height) break;
      g.font = fontFor(size, piece.style);
      g.fillText(piece.text, area.x + inset(size) + x * scale, y + size * 0.12);
    }
  }
}

/** The presenter view without its current slide, and where that goes. */
export interface PresenterBackground { canvas: Canvas; currentRect: Rect; scroll: number; maxScroll: number; fontSize: number }

/**
 * The presenter view: the current slide (filled in live by composePresenter) and the next one on the left, and the
 * speaker notes, which scroll, on the right.
 */
export async function renderPresenterBackground(o: {
  notes: NoteText | null; index: number; count: number; nextPicture: Buffer | null; hasNext: boolean; nextHalfWidth: boolean;
  fontSize: number; autoFit: boolean; minFontSize: number; maxFontSize: number; scroll: number; width: number; height: number;
}): Promise<PresenterBackground> {
  const { width, height } = o;
  const c = createCanvas(width, height);
  const g = c.getContext('2d');
  g.fillStyle = '#000';
  g.fillRect(0, 0, width, height);
  const u = width / 1920; // layout unit, so other resolutions scale with it
  const margin = 40 * u;
  const labelFont = `bold ${28 * u}px ${FONT}`;
  const labelH = 28 * u * 1.33;
  let leftW = width * 0.44;
  // Two full-width slides have to fit one above the other.
  if (!o.nextHalfWidth) leftW = Math.min(leftW, (((height - margin * 2 - (labelH + 8 * u) * 2 - 28 * u) / 2) * 16) / 9);

  g.textBaseline = 'top';
  g.font = labelFont;
  g.fillStyle = MUTED;
  g.fillText(o.count > 0 ? `CURRENT  ·  SLIDE ${o.index + 1} / ${o.count}` : 'NO PRESENTATION LOADED', margin, margin);
  const currentRect = { x: margin, y: margin + labelH + 8 * u, width: leftW, height: (leftW * 9) / 16 };

  const nextLabelY = currentRect.y + currentRect.height + 28 * u;
  g.fillText('NEXT', margin, nextLabelY);
  const nextW = o.nextHalfWidth ? leftW / 2 : leftW;
  const nextRect = { x: margin, y: nextLabelY + labelH + 8 * u, width: nextW, height: (nextW * 9) / 16 };
  const next = o.nextPicture ? await image(o.nextPicture) : null;
  if (next) {
    g.imageSmoothingQuality = 'high';
    const r = fitRect(next, nextRect);
    g.drawImage(next, r.x, r.y, r.width, r.height);
  } else if (o.count > 0 && !o.hasNext) {
    g.font = `italic ${30 * u}px ${FONT}`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText('End of presentation', nextRect.x + nextRect.width / 2, nextRect.y + nextRect.height / 2);
    g.textAlign = 'left';
    g.textBaseline = 'top';
  }
  g.strokeStyle = FRAME;
  g.lineWidth = 2 * u;
  for (const r of [currentRect, nextRect]) g.strokeRect(r.x - u, r.y - u, r.width + 2 * u, r.height + 2 * u);

  // Notes column
  const notesX = margin * 2 + leftW;
  const notesW = width - notesX - margin;
  g.font = labelFont;
  g.fillStyle = MUTED;
  g.fillText('NOTES', notesX, margin);
  const view = { x: notesX, y: margin + labelH + 8 * u, width: notesW, height: height - (margin + labelH + 8 * u) - margin };

  let { fontSize, scroll } = o;
  let maxScroll = 0;
  if (!o.notes || !o.notes.text.trim()) {
    if (o.count > 0) {
      g.font = `italic ${fontSize}px ${FONT}`;
      g.fillText('(No speaker notes)', view.x + inset(fontSize), view.y + fontSize * 0.12);
    }
    scroll = 0;
  } else {
    const layout = new NotesLayout(o.notes);
    fontSize = o.autoFit ? layout.largestFitting(view, o.minFontSize, o.maxFontSize) : Math.min(fontSize, layout.wholeWordSize(view.width));
    maxScroll = Math.max(0, layout.height(fontSize, view.width) - view.height);
    scroll = Math.min(Math.max(scroll, 0), maxScroll);
    g.save();
    g.beginPath();
    g.rect(view.x, view.y, view.width, view.height);
    g.clip();
    layout.draw(g, '#fff', fontSize, view, scroll);
    g.restore();

    // Scroll indicators
    g.font = `bold ${26 * u}px ${FONT}`;
    g.fillStyle = 'rgb(255,200,60)';
    g.textAlign = 'right';
    g.textBaseline = 'top';
    if (scroll > 0.5) g.fillText('▲ more', notesX + notesW, margin);
    if (scroll < maxScroll - 0.5) g.fillText('▼ more', notesX + notesW, height - margin + 4 * u);
    g.textAlign = 'left';
  }
  return { canvas: c, currentRect, scroll, maxScroll, fontSize };
}

/** The presenter view with the current slide in it. `slide` is RGBA, already the size of currentRect's fit. */
export function composePresenter(bg: PresenterBackground, slide: { data: Buffer; width: number; height: number } | null): Canvas {
  const c = createCanvas(bg.canvas.width, bg.canvas.height);
  const g = c.getContext('2d');
  g.drawImage(bg.canvas, 0, 0);
  if (slide && slide.width > 0 && slide.height > 0) {
    const r = fitRect(slide, bg.currentRect);
    const img = g.createImageData(slide.width, slide.height);
    img.data.set(slide.data);
    g.putImageData(img, Math.round(r.x), Math.round(r.y));
  }
  return c;
}
