// Reads the audio and video on each slide from the model data in the deck's editor page. Google doesn't document this
// format, so everything here is best effort: anything unexpected is skipped rather than failing the load.
//
// The page splits the model over several scripts, each with "var modelChunk = {...}". The entries are in
// {"parts":[{"commands":[...]}],"revision":N}; until late 2026 they were in {"chunk":[...]}, still read in case.
//
//   [12, pageId, index, kind, ...]                 a page; kind 0 = slide (1 layout, 2 master)
//   [3, shapeId, type, transform, props, pageId]   an object; type 157 = video; props are key/value pairs:
//                                                  57 = source (1 YouTube, 2 Drive), 58 = file or video id,
//                                                  119 = muted (video), 124 = plays automatically (audio)
//   [44, shapeId, fileName, ...]                   the file name of a video or audio object
//   [35, shapeId, 0, [0, 19, 1, trigger], pageId]  "play" animation; trigger 1 = on click, 2/3 automatic
import type { SlideMedia } from './model';

type Entry = unknown[];

const int = (e: Entry, i: number): number | null => (i < e.length && typeof e[i] === 'number' ? Math.trunc(e[i] as number) : null);
const str = (e: Entry, i: number): string | null => (i < e.length && typeof e[i] === 'string' ? (e[i] as string) : null);
const asInt = (v: unknown) => (typeof v === 'number' ? Math.trunc(v) : null);
const asStr = (v: unknown) => (typeof v === 'string' ? v : null);

function entries(html: string): Entry[] {
  const out: Entry[] = [];
  for (const m of html.matchAll(/var modelChunk = (\{.*?\});\s*(?:var|DOCS_modelChunkLoadStart|<\/script>)/gs)) {
    try {
      const model = JSON.parse(m[1]) as { parts?: { commands?: unknown[] }[]; chunk?: unknown[] };
      if (Array.isArray(model.parts)) {
        for (const p of model.parts) if (Array.isArray(p?.commands)) for (const c of p.commands) if (Array.isArray(c)) out.push(c);
      } else if (Array.isArray(model.chunk)) {
        for (const c of model.chunk) if (Array.isArray(c)) out.push(c);
      }
    } catch { /* a chunk we can't read */ }
  }
  return out;
}

function slideIds(all: Entry[]): string[] {
  const pages = all.filter((e) => int(e, 0) === 12 && int(e, 3) === 0 && str(e, 1) !== null)
    .sort((a, b) => (int(a, 2) ?? Number.MAX_SAFE_INTEGER) - (int(b, 2) ?? Number.MAX_SAFE_INTEGER));
  return [...new Set(pages.map((e) => str(e, 1)!))];
}

/** The ids of all the deck's slides in order, including skipped ones (empty if unreadable). */
export function pageIds(html: string): string[] {
  try { return slideIds(entries(html)); } catch { return []; }
}

export function parseMedia(html: string): SlideMedia[] {
  try {
    const all = entries(html);
    const numbers = new Map(slideIds(all).map((id, i) => [id, i + 1]));
    const names = new Map<string, string | null>();
    for (const e of all) if (int(e, 0) === 44 && str(e, 1) && !names.has(str(e, 1)!)) names.set(str(e, 1)!, str(e, 2));
    const triggers = new Map<string, number | null>();
    for (const e of all) {
      if (int(e, 0) !== 35 || !str(e, 1) || triggers.has(str(e, 1)!)) continue;
      const a = e[3];
      triggers.set(str(e, 1)!, Array.isArray(a) && a.length > 3 ? asInt(a[3]) : null);
    }
    const media: SlideMedia[] = [];
    for (const e of all) {
      if (int(e, 0) !== 3) continue;
      const id = str(e, 1), pageId = str(e, 5);
      if (!id || !pageId || !numbers.has(pageId) || !Array.isArray(e[4])) continue;
      const list = e[4] as unknown[];
      const props = new Map<number, unknown>();
      for (let i = 0; i + 1 < list.length; i += 2) { const k = asInt(list[i]); if (k !== null && !props.has(k)) props.set(k, list[i + 1]); }
      const slide = numbers.get(pageId)!;
      const fileId = asStr(props.get(58));
      if (int(e, 2) === 157) {
        const start = triggers.has(id) ? (triggers.get(id) === 1 ? 'on click' : 'automatic') : 'manual';
        media.push({
          slide, pageId, kind: 'video', name: names.get(id) ?? null, fileId, start,
          muted: asInt(props.get(119)) === 1, source: asInt(props.get(57)) === 1 ? 'youtube' : 'drive', access: null,
        });
      } else if (fileId && names.has(id)) {
        // Audio: a file-backed object that isn't a video. Audio has no mute option in Slides.
        media.push({
          slide, pageId, kind: 'audio', name: names.get(id) ?? null, fileId,
          start: asInt(props.get(124)) === 1 ? 'automatic' : 'on click', muted: false, source: 'drive', access: null,
        });
      }
    }
    return media.sort((a, b) => a.slide - b.slide || (a.kind === 'video' ? 0 : 1) - (b.kind === 'video' ? 0 : 1));
  } catch {
    return [];
  }
}
