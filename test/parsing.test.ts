import assert from 'node:assert/strict';
import test from 'node:test';
import { align, fromPlayer, parsePlayerPages, pdfPages } from '../src/main/alignment';
import { parseDrawings } from '../src/main/drawer';
import { parseRevision, parseTitle } from '../src/main/loader';
import { pageIds, parseMedia } from '../src/main/mediaparser';
import { buildShow, masterIdFromUrl, PictureQuality, SlidePicture, type LoadedPresentation } from '../src/main/model';
import { notesFromHtml } from '../src/main/notes';
import { readPages, readTitle, youTubeId, Zip } from '../src/main/pptx';
import { CLIPS, makePptx } from './fixtures';

test('notes from the player keep bold and italic, and trim the ends', () => {
  const n = notesFromHtml('<p> <b>Hello</b> <span style="font-style:italic">there</span></p><p>Next&amp;line<br>end&nbsp;</p>');
  assert.equal(n.text, 'Hello there\nNext&line\nend');
  assert.deepEqual(n.styles, [{ start: 0, length: 5, bold: true, italic: false }, { start: 6, length: 5, bold: false, italic: true }]);
  assert.deepEqual(notesFromHtml(''), { text: '', styles: [] });
  assert.equal(notesFromHtml('<span style="font-weight:700">x</span>').styles[0].bold, true);
});

const playerHtml = (slides: unknown[]) => `<script>var viewerData = {foo: 1, docData: ${JSON.stringify([[960, 540], slides, []])}, bar: 2};</script>`;

test('soft line breaks in notes become new lines', () => {
  assert.equal(notesFromHtml('<p>Sources:\uFFFDa\u000bb\r\nc</p>').text, 'Sources:\na\nb\nc');
});

test('the player page gives slides, clicks, hidden slides and notes', () => {
  const pages = parsePlayerPages(playerHtml([
    ['p1', 0, 'One', [], [], 0, 0, [[[1], [2]], false, 0], 0, '<p>First</p>', 0, 0, 1],
    ['p2', 1, 'Two', [[0, 0, 0, 0, 0, 1]], [], 0, 0, null, 0, '', 0, 0, 0],
    ['p3', 2, 'Three', [], [], 0, 0, [[[1], [2], [3]], true, 0], 0, null, 0, 0, 1],
  ]));
  assert.equal(pages.length, 3);
  assert.deepEqual(pages.map((p) => [p.pageId, p.clickSteps, p.startsByItself, p.hidden]), [['p1', 2, false, false], ['p2', 0, true, true], ['p3', 2, true, false]]);
  assert.equal(pages[0].notes.text, 'First');
  assert.deepEqual(parsePlayerPages('<html>nothing</html>'), []);
  const slides = fromPlayer(pages);
  assert.deepEqual(slides.map((s) => s.playerNumber), [1, 0, 3]);
});

test('lining up the exports: hidden slides missing from the PDF', () => {
  const png = (n: number) => Buffer.from([n]);
  const pptx = [{ hidden: false, notes: notesFromHtml('a') }, { hidden: true, notes: notesFromHtml('b') }, { hidden: false, notes: notesFromHtml('c') }];
  const slides = align(pptx, [png(1), png(3)], ['p1', 'p2', 'p3'], []);
  assert.deepEqual(slides.map((s) => [s.pageId, s.skipped, s.playerNumber, s.picture.data?.[0] ?? null, s.notes.text]),
    [['p1', false, 1, 1, 'a'], ['p2', true, 0, null, 'b'], ['p3', false, 2, 3, 'c']]);
  assert.deepEqual(pdfPages(slides, 2), [0, 2]);
  assert.deepEqual(pdfPages(slides, 3), [0, 1, 2]);
});

test('media on slides from the editor page', () => {
  const chunk = { parts: [{ commands: [
    [12, 'pB', 1, 0], [12, 'pA', 0, 0], [12, 'layout', 0, 1],
    [3, 'v1', 157, [], [57, 1, 58, 'yt12345678a', 119, 1], 'pB'],
    [3, 'a1', 1, [], [58, 'driveFile', 124, 1], 'pA'],
    [44, 'v1', 'Video.mp4'], [44, 'a1', 'Song.mp3'],
    [35, 'v1', 0, [0, 19, 1, 1], 'pB'],
  ] }], revision: 7 };
  const html = `<script>var modelChunk = ${JSON.stringify(chunk)}; var x = 1;</script>`;
  assert.deepEqual(pageIds(html), ['pA', 'pB']);
  const media = parseMedia(html);
  assert.deepEqual(media.map((m) => [m.slide, m.kind, m.source, m.fileId, m.start, m.muted, m.name]),
    [[1, 'audio', 'drive', 'driveFile', 'automatic', false, 'Song.mp3'], [2, 'video', 'youtube', 'yt12345678a', 'on click', true, 'Video.mp4']]);
});

test("the editor page's title and revision", () => {
  assert.equal(parseTitle('<title>Day 1 plenary - Google Slides</title>'), 'Day 1 plenary');
  assert.equal(parseTitle('<title>Q&amp;A - Presentaciones de Google</title>'), 'Q&A');
  assert.equal(parseTitle('<title>Google Slides</title>'), null);
  assert.equal(parseRevision('"revision":3 … "revision":12 … "revision":9'), 12);
  assert.equal(parseRevision('none'), null);
});

test('drawings in the player page', () => {
  const html = `x SK_svgData = '<svg viewBox=\\"0 0 1 1\\">\\u003crect/>\\x3c/svg>'; y SK_viewerApp.setPageData('p\\'1', SK_svgData, 1); SK_svgData = 'not svg'; SK_viewerApp.setPageData('p2', SK_svgData)`;
  const d = parseDrawings(html);
  assert.deepEqual([...d.keys()], ["p'1"]);
  assert.equal(d.get("p'1"), '<svg viewBox="0 0 1 1"><rect/></svg>');
});

test('a PowerPoint file: order, hidden slides, notes, title and clips', () => {
  const zip = new Zip(makePptx([
    { notes: '<a:p><a:r><a:rPr b="1"/><a:t>Bold</a:t></a:r><a:r><a:t> and </a:t></a:r><a:r><a:rPr i="1"/><a:t>italic</a:t></a:r></a:p><a:p><a:r><a:t>Line two</a:t></a:r></a:p>' },
    { hidden: true, notes: '<a:p><a:r><a:t>Hidden</a:t></a:r></a:p>' },
    { clips: CLIPS },
  ], { 'ppt/media/clip.mp4': new Uint8Array([0, 0, 0]) }));
  const pages = readPages(zip);
  assert.equal(readTitle(zip), 'Fixture deck');
  assert.deepEqual(pages.map((p) => [p.id, p.hidden]), [['s256', false], ['s257', true], ['s258', false]]);
  assert.equal(pages[0].notes.text, 'Bold and italic\nLine two');
  assert.deepEqual(pages[0].notes.styles.map((s) => [s.start, s.length, s.bold, s.italic]), [[0, 4, true, false], [9, 6, false, true]]);
  const [video, tube] = pages[2].clips;
  assert.equal(video.entry, 'ppt/media/clip.mp4');
  assert.equal(video.start, 'on click');
  assert.equal(video.muted, true);
  assert.equal(video.loop, true);
  assert.equal(video.volume, 0.5);
  assert.deepEqual([video.trimStart, video.trimEnd], [1.5, 0.5]);
  assert.deepEqual(video.at, { x: 0.1, y: 0.1, width: 0.5, height: 0.5 });
  assert.equal(tube.link, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(tube.start, 'automatic');
  assert.equal(youTubeId(tube.link), 'dQw4w9WgXcQ');
  assert.equal(youTubeId('https://youtu.be/dQw4w9WgXcQ?t=3'), 'dQw4w9WgXcQ');
  assert.equal(youTubeId('https://example.com/x'), null);
  assert.throws(() => new Zip(new Uint8Array([1, 2, 3])), /isn't a PowerPoint file/);
});

const deck = (id: string, hidden: boolean[]): LoadedPresentation => ({
  id, title: id.toUpperCase(), revision: 1, media: [], mediaAccess: Promise.resolve([]), drawings: new Map(),
  slides: hidden.map((h, i) => {
    const picture = new SlidePicture();
    picture.offer(Buffer.from([i]), PictureQuality.Full);
    return { pageId: `${id}${i + 1}`, skipped: h, notes: { text: '', styles: [] }, picture, playerNumber: h ? 0 : i + 1, clickSteps: 0, startsByItself: false };
  }),
});

test('a show from one deck lists every slide; a master deck skips from each end', () => {
  const one = buildShow('a', 'A', false, [{ deck: deck('a', [false, true, false]), skipStart: 0, skipEnd: 0 }]);
  assert.deepEqual(one.strip.map((s) => s.number), [1, 2, 3]);
  assert.deepEqual(one.slides.map((s) => s.number), [1, 3]);
  assert.equal(one.liveParts.length, 0);

  const master = buildShow('master:x', 'X', true, [
    { deck: deck('a', [false, true, false, false]), skipStart: 1, skipEnd: 1 }, // the hidden slide doesn't count
    { deck: deck('b', [false, false]), skipStart: 0, skipEnd: 0 },
  ]);
  assert.deepEqual(master.slides.map((s) => s.slide.pageId), ['a3', 'b1', 'b2']);
  assert.deepEqual(master.parts.map((p) => [p.deckId, p.firstSlide, p.slideCount]), [['a', 1, 1], ['b', 2, 2]]);
  assert.deepEqual(master.liveParts.map((p) => [p.trimmedStart, p.trimmedEnd, p.pages.length]), [[true, true, 1], [false, false, 2]]);
  assert.equal(masterIdFromUrl('Master: Day 1 '), 'Day 1');
  assert.equal(masterIdFromUrl('https://x'), null);
});
