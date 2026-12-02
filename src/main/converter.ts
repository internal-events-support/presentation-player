// Draws a PowerPoint file's slides, with PowerPoint where it's installed (Windows), otherwise LibreOffice (Windows and
// Linux). The result is kept, so a file only has to be converted again after it's been changed.
import { exportWithPowerPoint, findLibreOffice, killTree } from '@neriftafu/app-core/main/platform';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const KEPT = 30; // conversions
let queue: Promise<unknown> = Promise.resolve();

/** Returns a PDF, or a folder with a picture per slide (1.png, 2.png…). `key` identifies the file and its version. */
export function convert(root: string, pptx: string, key: string, width: number, height: number, signal?: AbortSignal): Promise<string> {
  const run = queue.then(() => convertNow(root, pptx, key, width, height, signal));
  queue = run.catch(() => undefined); // one at a time
  return run;
}

async function convertNow(root: string, pptx: string, key: string, width: number, height: number, signal?: AbortSignal): Promise<string> {
  const conversions = path.join(root, 'Converted');
  const folder = path.join(conversions, `${key}-${width}x${height}`);
  const done = path.join(folder, 'done.txt');
  try {
    const result = fs.readFileSync(done, 'utf8');
    if (result && fs.existsSync(path.join(folder, result))) {
      const now = new Date();
      fs.utimesSync(folder, now, now);
      return path.join(folder, result);
    }
  } catch { /* not converted yet */ }

  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder, { recursive: true });
  // A copy, so it doesn't matter if the file is open somewhere, and nothing can change the original.
  const copy = path.join(folder, 'slides' + path.extname(pptx));
  fs.copyFileSync(pptx, copy);

  let error: string | null = null;
  try {
    for (const engine of [
      () => exportWithPowerPoint(copy, path.join(folder, 'pictures'), width, height),
      () => libreOffice(root, copy, folder, signal),
    ]) {
      try {
        const made = await engine();
        if (!made) continue; // not installed
        fs.rmSync(copy, { force: true });
        fs.writeFileSync(done, path.basename(made));
        prune(conversions);
        return made;
      } catch (e) {
        if (signal?.aborted) throw e;
        error = (e as Error).message;
      }
    }
    throw new Error(error
      ? `This PowerPoint file couldn't be converted. ${error}`
      : 'Opening PowerPoint files needs PowerPoint or LibreOffice on this computer, to draw the slides. LibreOffice is free, from libreoffice.org. Or save the presentation as a PDF and open that.');
  } catch (e) {
    fs.rmSync(folder, { recursive: true, force: true }); // nothing to keep, least of all the copy
    throw e;
  }
}

function libreOffice(root: string, pptx: string, folder: string, signal?: AbortSignal): Promise<string | null> {
  const exe = findLibreOffice();
  if (!exe) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    // Its own profile, so it works while LibreOffice is open.
    const args = [
      `-env:UserInstallation=${pathToFileURL(path.join(root, 'LibreOffice')).href}`,
      '--headless', '--norestore', '--convert-to',
      'pdf:impress_pdf_Export:{"ExportHiddenSlides":{"type":"boolean","value":"true"}}',
      '--outdir', folder, pptx,
    ];
    const c = spawn(exe, args, { windowsHide: true, stdio: 'ignore' });
    const stop = () => { if (c.pid) killTree(c.pid); };
    const timer = setTimeout(() => { stop(); reject(new Error('LibreOffice took too long.')); }, 5 * 60e3);
    signal?.addEventListener('abort', stop, { once: true });
    c.on('error', (e) => { clearTimeout(timer); reject(new Error(`LibreOffice couldn't start. ${e.message}`)); });
    c.on('exit', () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      if (signal?.aborted) return reject(new Error('Cancelled'));
      const pdf = path.join(folder, path.basename(pptx, path.extname(pptx)) + '.pdf');
      if (fs.existsSync(pdf)) resolve(pdf);
      else reject(new Error("LibreOffice couldn't read it."));
    });
  });
}

function prune(conversions: string): void {
  try {
    const dirs = fs.readdirSync(conversions, { withFileTypes: true }).filter((d) => d.isDirectory())
      .map((d) => ({ p: path.join(conversions, d.name), t: fs.statSync(path.join(conversions, d.name)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const d of dirs.slice(KEPT)) fs.rmSync(d.p, { recursive: true, force: true });
  } catch { /* next time */ }
}
