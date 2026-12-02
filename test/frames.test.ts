import assert from 'node:assert/strict';
import test from 'node:test';
import { composePresenter, NotesLayout, renderHolding, renderPresenterBackground, renderSlide, swapRedBlue, toFrame } from '../src/main/frames';
import { notesFromHtml } from '../src/main/notes';

test('notes wrap between words and fit', () => {
  const layout = new NotesLayout(notesFromHtml('<p>The quick brown fox jumps over the lazy dog, again and again and again.</p>'));
  const one = layout.height(20, 10_000);
  const narrow = layout.height(20, 200);
  assert.ok(narrow > one * 2, `${narrow} vs ${one}`);
  const fit = layout.largestFitting({ width: 800, height: 400 }, 12, 300);
  assert.ok(fit >= 12 && fit <= 300);
  assert.ok(layout.height(fit, 800) <= 400);
  assert.ok(layout.height(fit + 1, 800) > 400 || fit + 1 > layout.wholeWordSize(800));
});

test('frames are the output size, and holding screens are drawn', async () => {
  const hold = toFrame(renderHolding('slides', 640, 360));
  assert.equal(hold.data.length, 640 * 360 * 4);
  const slide = await renderSlide(null, 320, 180);
  assert.equal(slide.width, 320);
  const bg = await renderPresenterBackground({
    notes: notesFromHtml('<p>Hello</p>'), index: 0, count: 3, nextPicture: null, hasNext: true, nextHalfWidth: false,
    fontSize: 48, autoFit: true, minFontSize: 12, maxFontSize: 300, scroll: 0, width: 1920, height: 1080,
  });
  assert.ok(bg.fontSize > 48, 'auto-fit makes short notes big');
  // The controller hands it the slide already sized to fit.
  const w = Math.round(bg.currentRect.width), h = Math.round(bg.currentRect.height);
  const red = Buffer.alloc(w * h * 4);
  for (let i = 0; i < red.length; i += 4) { red[i] = 255; red[i + 3] = 255; }
  const c = composePresenter(bg, { data: red, width: w, height: h });
  const px = c.getContext('2d').getImageData(Math.round(bg.currentRect.x + bg.currentRect.width / 2), Math.round(bg.currentRect.y + bg.currentRect.height / 2), 1, 1).data;
  assert.deepEqual([...px], [255, 0, 0, 255]);
  assert.deepEqual([...swapRedBlue(Buffer.from([1, 2, 3, 4]))], [3, 2, 1, 4]);
});
