import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SettingsFile } from '../src/main/settings';

test('settings from version 2 carry over, and are saved in the same form', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-settings-'));
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, JSON.stringify({
    LastUrl: 'https://docs.google.com/presentation/d/abc/edit', NotesFontSize: 60, ApiPort: 9090, SlidesNdiName: 'Hall A',
    SlidesOutput: { Mode: 'display', Display: '\\\\?\\DISPLAY#X', DisplayName: 'Projector', Window: null },
    Recent: [{ Id: 'abc', Url: 'u', Title: 'T', SlideCount: 3, LastOpened: '2026-11-30T10:00:00+00:00' }],
    MasterDecks: [{ Id: 'm1', Name: 'Day 1', Parts: [{ Url: 'u', Title: 'T', SkipStart: 1, SkipEnd: 0 }] }],
    Window: { X: 10, Y: 20, Width: 1200, Height: 800, Maximized: true },
  }));
  const s = new SettingsFile(file).load();
  assert.equal(s.lastUrl, 'https://docs.google.com/presentation/d/abc/edit');
  assert.equal(s.notesFontSize, 60);
  assert.equal(s.apiPort, 9090);
  assert.equal(s.slidesNdiName, 'Hall A');
  assert.equal(s.notesNdiName, 'Presentation Notes'); // not in the file: the default
  assert.equal(s.slidesOutput.mode, 'display');
  assert.equal(s.recent[0].slideCount, 3);
  assert.equal(s.masterDecks[0].parts[0].skipStart, 1);
  assert.deepEqual(s.window, { x: 10, y: 20, width: 1200, height: 800, maximized: true });
  s.notesFontSize = 72;
  new SettingsFile(file).save(s);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.NotesFontSize, 72);
  assert.equal(saved.MasterDecks[0].Parts[0].SkipStart, 1);
  assert.equal(saved.SlidesOutput.DisplayName, 'Projector');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a missing or broken settings file gives the defaults', () => {
  const s = new SettingsFile(path.join(os.tmpdir(), 'nope', 'settings.json')).load();
  assert.equal(s.apiPort, 8080);
  assert.equal(s.width, 1920);
  assert.equal(s.slidesOutput.mode, 'off');
});
