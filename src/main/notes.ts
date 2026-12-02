// Speaker notes: plain text plus where it's bold or italic.
import { EMPTY_NOTES, type NoteStyle, type NoteText } from './model';

/** Collects runs of text, then trims the ends. */
export class NotesBuilder {
  private text = '';
  private styles: NoteStyle[] = [];

  get isEmpty(): boolean { return this.text.length === 0; }

  append(text: string | null | undefined, bold = false, italic = false): void {
    if (!text) return;
    // A soft line break in Google's notes arrives as a vertical tab, a line separator or, mangled, as U+FFFD.
    text = text.replace(/\r\n?|[\v\u2028\u2029\uFFFD]/g, '\n');
    if (bold || italic) {
      const last = this.styles[this.styles.length - 1];
      if (last && last.start + last.length === this.text.length && last.bold === bold && last.italic === italic) last.length += text.length;
      else this.styles.push({ start: this.text.length, length: text.length, bold, italic });
    }
    this.text += text;
  }

  build(): NoteText {
    const all = this.text;
    const text = all.trim();
    if (!text) return EMPTY_NOTES;
    const cut = all.length - all.trimStart().length;
    const styles: NoteStyle[] = [];
    for (const s of this.styles) {
      const start = Math.max(0, s.start - cut);
      const end = Math.min(text.length, s.start + s.length - cut);
      if (end > start) styles.push({ ...s, start, length: end - start });
    }
    return { text, styles };
  }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function htmlDecode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Notes as Google's player has them: paragraphs of text with styled spans. */
export function notesFromHtml(html: string | null | undefined): NoteText {
  if (!html) return EMPTY_NOTES;
  const text = new NotesBuilder();
  const styles: { tag: string; bold: boolean; italic: boolean }[] = [];
  const re = /<(\/?)([a-zA-Z0-9]+)([^>]*)>|[^<]+/g;
  for (const m of html.matchAll(re)) {
    if (m[2] === undefined) {
      const top = styles[styles.length - 1];
      text.append(htmlDecode(m[0]).replace(/​/g, '').replace(/ /g, ' '), top?.bold ?? false, top?.italic ?? false);
      continue;
    }
    const tag = m[2].toLowerCase();
    if (m[1]) {
      while (styles.length > 0 && styles.pop()!.tag !== tag) { /* unwinds to it */ }
      continue;
    }
    if (tag === 'br') { text.append('\n'); continue; }
    if ((tag === 'p' || tag === 'li') && !text.isEmpty) text.append('\n');
    const top = styles[styles.length - 1];
    let b = top?.bold ?? false, i = top?.italic ?? false;
    if (tag === 'b' || tag === 'strong') b = true;
    if (tag === 'i' || tag === 'em') i = true;
    const attrs = m[3];
    const w = /font-weight:\s*([a-z0-9]+)/.exec(attrs);
    if (w) b = w[1] === 'bold' || (Number(w[1]) >= 600);
    const st = /font-style:\s*([a-z]+)/.exec(attrs);
    if (st) i = st[1] === 'italic' || st[1] === 'oblique';
    styles.push({ tag, bold: b, italic: i });
  }
  return text.build();
}
