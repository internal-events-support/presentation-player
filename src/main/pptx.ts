// What's read from a PowerPoint file directly: its slides in order, which are hidden, the notes, and the video and
// audio. The pictures of the slides come from PowerPoint or LibreOffice (converter.ts).
import { DOMParser, type Document, type Element } from '@xmldom/xmldom';
import { unzipSync } from 'fflate';
import { EMPTY_NOTES, type NoteText } from './model';
import { NotesBuilder } from './notes';

const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const P14 = 'http://schemas.microsoft.com/office/powerpoint/2010/main';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';

/** A video or audio clip on a slide. Its place is in fractions of the slide. */
export interface PptxClip {
  shapeId: number;
  kind: 'video' | 'audio';
  name: string;
  /** Where the clip is inside the file, or null when it isn't in there. */
  entry: string | null;
  /** Where it is otherwise: a web address or another file. */
  link: string | null;
  at: { x: number; y: number; width: number; height: number };
  /** "automatic", "on click" or "manual". */
  start: string;
  order: number;
  muted: boolean;
  loop: boolean;
  volume: number;
  /** Seconds cut from the start, and from the end. */
  trimStart: number;
  trimEnd: number;
}

export interface PptxPage { id: string; hidden: boolean; notes: NoteText; clips: PptxClip[] }

/** A .pptx (or the PPTX export of a Google deck), opened. */
export class Zip {
  private files: Record<string, Uint8Array>;

  constructor(data: Uint8Array) {
    try { this.files = unzipSync(data); } catch { throw new Error("This isn't a PowerPoint file, or it's damaged."); }
  }

  has(path: string): boolean { return path in this.files; }
  bytes(path: string): Uint8Array | null { return this.files[path] ?? null; }

  xml(path: string): Document | null {
    const b = this.files[path];
    if (!b) return null;
    try { return new DOMParser({ onError: () => undefined }).parseFromString(new TextDecoder().decode(b), 'application/xml'); } catch { return null; }
  }
}

const kids = (e: Element | null | undefined, ns: string, name: string): Element[] =>
  e ? Array.from(e.childNodes).filter((n): n is Element => n.nodeType === 1 && (n as Element).namespaceURI === ns && (n as Element).localName === name) : [];
const kid = (e: Element | null | undefined, ns: string, name: string): Element | null => kids(e, ns, name)[0] ?? null;
const all = (e: Element | Document | null | undefined, ns: string, name: string): Element[] => (e ? Array.from(e.getElementsByTagNameNS(ns, name)) : []);
const attr = (e: Element | null | undefined, name: string, ns?: string): string | null =>
  e ? (ns ? e.getAttributeNS(ns, name) : e.getAttribute(name)) || null : null;
const num = (e: Element | null | undefined, name: string): number | null => {
  const v = attr(e, name);
  if (v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** A path inside the file, from a relationship's target relative to `baseDir`. */
export function resolvePath(baseDir: string, target: string): string {
  if (target.startsWith('/')) return target.replace(/^\/+/, '');
  const parts = baseDir.split('/').filter(Boolean);
  for (const seg of target.split('/')) {
    if (seg === '..') parts.pop();
    else if (seg !== '.' && seg !== '') parts.push(seg);
  }
  return parts.join('/');
}

/** A part's relationships: id → where it points, and whether that's outside the file. */
function relationships(zip: Zip, part: string): Map<string, { target: string; external: boolean }> {
  const dir = part.slice(0, part.lastIndexOf('/') + 1);
  const rels = new Map<string, { target: string; external: boolean }>();
  const doc = zip.xml(`${dir}_rels/${part.slice(dir.length)}.rels`);
  for (const r of all(doc, REL, 'Relationship')) {
    const id = attr(r, 'Id'), target = attr(r, 'Target');
    const external = attr(r, 'TargetMode') === 'External';
    if (id && target) rels.set(id, { target: external ? target : resolvePath(dir, target), external });
  }
  return rels;
}

/** The speaker notes, which live in the shape whose placeholder type is "body". */
export function notesText(doc: Document): NoteText {
  const body = all(doc, P, 'sp').find((sp) => attr(kid(kid(kid(sp, P, 'nvSpPr'), P, 'nvPr'), P, 'ph'), 'type') === 'body');
  const tx = kid(body, P, 'txBody');
  if (!tx) return EMPTY_NOTES;
  const text = new NotesBuilder();
  const on = (run: Element, a: string) => ['1', 'true'].includes(attr(kid(run, A, 'rPr'), a) ?? '');
  for (const para of kids(tx, A, 'p')) {
    if (!text.isEmpty) text.append('\n');
    for (const node of Array.from(para.childNodes)) {
      if (node.nodeType !== 1) continue;
      const el = node as Element;
      if (el.namespaceURI !== A) continue;
      if (el.localName === 'r' || el.localName === 'fld') text.append(kid(el, A, 't')?.textContent ?? '', on(el, 'b'), on(el, 'i'));
      else if (el.localName === 'br') text.append('\n');
    }
  }
  return text.build();
}

/** The document's title, from its properties. */
export function readTitle(zip: Zip): string | null {
  const core = zip.xml('docProps/core.xml');
  const t = core ? all(core, 'http://purl.org/dc/elements/1.1/', 'title')[0]?.textContent?.trim() : null;
  return t || null;
}

/** Every slide, in order. */
export function readPages(zip: Zip): PptxPage[] {
  const presentation = zip.xml('ppt/presentation.xml')?.documentElement;
  if (!presentation) throw new Error("This isn't a PowerPoint file, or it's damaged.");
  const size = kid(presentation, P, 'sldSz');
  const width = num(size, 'cx') ?? 12192000, height = num(size, 'cy') ?? 6858000;
  const rels = relationships(zip, 'ppt/presentation.xml');
  const pages: PptxPage[] = [];
  for (const id of kids(kid(presentation, P, 'sldIdLst'), P, 'sldId')) {
    const rid = attr(id, 'id', R);
    const target = rid ? rels.get(rid) : undefined;
    if (!target) continue;
    const slide = zip.xml(target.target)?.documentElement;
    if (!slide) continue;
    const slideRels = relationships(zip, target.target);
    let notes = EMPTY_NOTES;
    const notesPath = [...slideRels.values()].find((r) => !r.external && /notesSlides\//i.test(r.target))?.target;
    const notesDoc = notesPath ? zip.xml(notesPath) : null;
    if (notesDoc) notes = notesText(notesDoc);
    let clips: PptxClip[];
    try { clips = readClips(slide, slideRels, width, height); } catch { clips = []; } // the slide is still worth showing
    pages.push({ id: 's' + (attr(id, 'id') ?? ''), hidden: ['0', 'false'].includes(attr(slide, 'show') ?? ''), notes, clips });
  }
  return pages;
}

const targetOf = (e: Element): number | null => {
  const t = all(e, P, 'spTgt')[0];
  return t ? num(t, 'spid') : null;
};

/**
 * How each clip starts. The slide's main sequence is a list of clicks, each with the effects it sets off; the ones set
 * off without a click are in there too, before the first click effect.
 */
function starts(slide: Element): Map<number, { start: string; order: number }> {
  const result = new Map<number, { start: string; order: number }>();
  const main = all(kid(slide, P, 'timing'), P, 'cTn').find((t) => attr(t, 'nodeType') === 'mainSeq');
  let order = 0;
  for (const step of Array.from(kid(main, P, 'childTnLst')?.childNodes ?? []).filter((n): n is Element => n.nodeType === 1)) {
    order++;
    const onClick = all(step, P, 'cTn').some((t) => attr(t, 'nodeType') === 'clickEffect');
    for (const cmd of all(step, P, 'cmd')) {
      const id = targetOf(cmd);
      if ((attr(cmd, 'cmd') ?? '').toLowerCase().startsWith('play') && id !== null && !result.has(id))
        result.set(id, { start: onClick ? 'on click' : 'automatic', order });
    }
  }
  return result;
}

/** Where a picture is on the slide, through any groups it's in. */
function place(pic: Element, width: number, height: number) {
  const xfrm = kid(kid(pic, P, 'spPr'), A, 'xfrm');
  if (!xfrm) return { x: 0, y: 0, width: 1, height: 1 }; // it takes its place from the layout
  let x = num(kid(xfrm, A, 'off'), 'x') ?? 0, y = num(kid(xfrm, A, 'off'), 'y') ?? 0;
  let w = num(kid(xfrm, A, 'ext'), 'cx') ?? width, h = num(kid(xfrm, A, 'ext'), 'cy') ?? height;
  for (let g = pic.parentNode as Element | null; g && g.nodeType === 1; g = g.parentNode as Element | null) {
    if (g.namespaceURI !== P || g.localName !== 'grpSp') continue;
    const gx = kid(kid(g, P, 'grpSpPr'), A, 'xfrm');
    const chCx = num(kid(gx, A, 'chExt'), 'cx'), chCy = num(kid(gx, A, 'chExt'), 'cy');
    if (!gx || !(chCx && chCx > 0) || !(chCy && chCy > 0)) continue;
    const sx = (num(kid(gx, A, 'ext'), 'cx') ?? 0) / chCx, sy = (num(kid(gx, A, 'ext'), 'cy') ?? 0) / chCy;
    x = (num(kid(gx, A, 'off'), 'x') ?? 0) + (x - (num(kid(gx, A, 'chOff'), 'x') ?? 0)) * sx;
    y = (num(kid(gx, A, 'off'), 'y') ?? 0) + (y - (num(kid(gx, A, 'chOff'), 'y') ?? 0)) * sy;
    w *= sx;
    h *= sy;
  }
  return { x: x / width, y: y / height, width: w / width, height: h / height };
}

function readClips(slide: Element, rels: Map<string, { target: string; external: boolean }>, width: number, height: number): PptxClip[] {
  const when = starts(slide);
  const clips: PptxClip[] = [];
  for (const pic of all(slide, P, 'pic')) {
    const nvPr = kid(kid(pic, P, 'nvPicPr'), P, 'nvPr');
    const video = kid(nvPr, A, 'videoFile');
    const audio = kid(nvPr, A, 'audioFile') ?? kid(nvPr, A, 'wavAudioFile');
    const file = video ?? audio;
    if (!file || !nvPr) continue;
    // Newer files say where the clip is in an extension; the other is for older versions of PowerPoint.
    const media = all(nvPr, P14, 'media')[0];
    const rid = attr(media, 'embed', R) ?? attr(media, 'link', R) ?? attr(file, 'link', R) ?? attr(file, 'embed', R);
    const target = rid ? rels.get(rid) : undefined;
    if (!target) continue;
    const c = kid(kid(pic, P, 'nvPicPr'), P, 'cNvPr');
    const id = Math.trunc(num(c, 'id') ?? 0);
    const { start, order } = when.get(id) ?? { start: 'manual', order: 0 };
    const node = all(slide, P, 'cMediaNode').find((m) => targetOf(m) === id);
    const trim = kid(media, P14, 'trim');
    clips.push({
      shapeId: id, kind: video ? 'video' : 'audio', name: attr(c, 'name') ?? '',
      entry: target.external ? null : target.target, link: target.external ? target.target : null,
      at: place(pic, width, height), start, order,
      muted: ['1', 'true'].includes(attr(node, 'mute') ?? ''),
      loop: attr(kid(node, P, 'cTn'), 'repeatCount') === 'indefinite',
      volume: Math.min(1, Math.max(0, (num(node, 'vol') ?? 100000) / 100000)),
      trimStart: (num(trim, 'st') ?? 0) / 1000, trimEnd: (num(trim, 'end') ?? 0) / 1000,
    });
  }
  return clips;
}

/** The id of a YouTube video, or null for any other link. */
export function youTubeId(link: string | null): string | null {
  const m = link ? /(?:youtube(?:-nocookie)?\.com\/(?:embed\/|v\/|watch\?(?:.*&)?v=)|youtu\.be\/)([A-Za-z0-9_-]{11})/.exec(link) : null;
  return m ? m[1] : null;
}

/** The slides of a Google deck's PPTX export: hidden or not, and their notes. */
export function exportSlides(zip: Zip): { hidden: boolean; notes: NoteText }[] {
  return readPages(zip).map((p) => ({ hidden: p.hidden, notes: p.notes }));
}
