// A deck's slides come from several places that don't all include the skipped ones: the PPTX has every slide and
// says which are hidden, the PDF and the player may or may not leave those out. This lines them up.
import { EMPTY_NOTES, PictureQuality, SlidePicture, type DeckSlide, type NoteText } from './model';
import { notesFromHtml } from './notes';

/** A slide in the PPTX export: whether it's hidden ("skipped" in Google Slides) and its notes. */
export interface PptxSlide { hidden: boolean; notes: NoteText }

/** A slide in Google's player. clickSteps is how many clicks its animations take. */
export interface PlayerPage { pageId: string; clickSteps: number; startsByItself: boolean; hidden: boolean; notes: NoteText }

const picture = (png: Buffer | null): SlidePicture => {
  const p = new SlidePicture();
  p.offer(png, PictureQuality.Full);
  return p;
};

/**
 * pptx: every slide, in order. pngs: the PDF's pages, with or without the hidden slides. modelPageIds: slide ids from
 * the editor page, including hidden slides (may be empty). player: the player's slides (may be empty).
 */
export function align(pptx: PptxSlide[], pngs: Buffer[], modelPageIds: string[], player: PlayerPage[]): DeckSlide[] {
  let visibleCount = pptx.filter((s) => !s.hidden).length;
  // The PPTX doesn't match the PDF at all: trust the PDF, and nothing is known to be hidden.
  if (pptx.length !== pngs.length && visibleCount !== pngs.length) {
    pptx = pngs.map((_, i) => (i < pptx.length ? { ...pptx[i], hidden: false } : { hidden: false, notes: EMPTY_NOTES }));
    visibleCount = pptx.length;
  }
  const pdfHasHidden = pngs.length === pptx.length;
  const modelMatches = modelPageIds.length === pptx.length;
  const playerHasHidden = player.length === pptx.length;
  const playerMatches = playerHasHidden || player.length === visibleCount;

  const result: DeckSlide[] = [];
  let visible = 0;
  for (let i = 0; i < pptx.length; i++) {
    const hidden = pptx[i].hidden;
    const pdfIndex = pdfHasHidden ? i : hidden ? -1 : visible;
    let playerIndex = !playerMatches ? -1 : playerHasHidden ? i : hidden ? -1 : visible;
    // Matching by id is the surest, when both lists have them.
    if (modelMatches && player.length > 0) playerIndex = player.findIndex((p) => p.pageId === modelPageIds[i]);
    const page = playerIndex >= 0 && !hidden ? player[playerIndex] : null;
    result.push({
      pageId: page?.pageId ?? (modelMatches ? modelPageIds[i] : null),
      skipped: hidden,
      notes: pptx[i].notes,
      picture: picture(pdfIndex >= 0 && pdfIndex < pngs.length ? pngs[pdfIndex] : null),
      playerNumber: hidden ? 0 : page ? playerIndex + 1 : visible + 1,
      clickSteps: page?.clickSteps ?? 0,
      startsByItself: page?.startsByItself ?? false,
    });
    if (!hidden) visible++;
  }
  return result;
}

/** The slides from the player's page alone, which has everything but the pictures. */
export function fromPlayer(player: PlayerPage[]): DeckSlide[] {
  return player.map((p, i) => ({
    pageId: p.pageId, skipped: p.hidden, notes: p.notes, picture: new SlidePicture(),
    playerNumber: p.hidden ? 0 : i + 1, clickSteps: p.clickSteps, startsByItself: p.startsByItself,
  }));
}

/** Which of the deck's slides each of the PDF's pages is. The PDF may leave out hidden slides. */
export function pdfPages(slides: DeckSlide[], pageCount: number): number[] {
  const all = slides.map((_, i) => i);
  const order = pageCount === slides.length ? all : all.filter((i) => !slides[i].skipped);
  return order.slice(0, pageCount);
}

/** Reads a JSON value that starts at `from` in `text` (the rest of the page follows it). */
function jsonAt(text: string, from: number): unknown {
  let depth = 0, inString = false;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') {
      depth--;
      if (depth === 0) return JSON.parse(text.slice(from, i + 1));
    }
  }
  throw new Error('unterminated');
}

/**
 * Reads the slides from the player's page. Its data isn't documented; what it looks like:
 *   var viewerData = {…, docData: [[width, height], [slide, …], …], …}
 *   slide = [pageId, index, title, [audio, …], [video, …], …, [steps, startsByItself, ms], …, notesHtml, …]
 * with the animation at position 7, the notes at 9, and 0 at 12 when the slide is hidden. An audio clip's position
 * 5 is 1 when it plays by itself.
 */
export function parsePlayerPages(html: string): PlayerPage[] {
  try {
    const key = 'docData: ';
    const start = html.indexOf(key);
    if (start < 0) return [];
    const data = jsonAt(html, start + key.length) as unknown[];
    const pages: PlayerPage[] = [];
    for (const slide of data[1] as unknown[][]) {
      let steps = 0;
      let byItself = false;
      const anim = slide.length > 7 ? slide[7] : null;
      if (Array.isArray(anim) && anim.length > 1) {
        steps = Array.isArray(anim[0]) ? anim[0].length : 0;
        byItself = steps > 0 && anim[1] === true;
      }
      const clicks = byItself ? steps - 1 : steps;
      if (Array.isArray(slide[3]))
        for (const audio of slide[3]) byItself ||= Array.isArray(audio) && audio.length > 5 && audio[5] === 1;
      const notes = slide.length > 9 && typeof slide[9] === 'string' ? notesFromHtml(slide[9]) : { text: '', styles: [] };
      const hidden = slide.length > 12 && slide[12] === 0;
      pages.push({ pageId: typeof slide[0] === 'string' ? slide[0] : '', clickSteps: clicks, startsByItself: byItself, hidden, notes });
    }
    return pages;
  } catch {
    return [];
  }
}
