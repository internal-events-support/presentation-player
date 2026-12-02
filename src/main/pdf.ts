// Draws PDF pages as pictures, with pdf.js and the canvas the frames are drawn with. The same on Windows and Linux.
import { createCanvas } from '@napi-rs/canvas';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// pdf.js is an ES module. It isn't bundled: it's loaded from node_modules as it is, as are its fonts and workers.
type PdfJs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');
type PdfDoc = Awaited<ReturnType<PdfJs['getDocument']>['promise']>;
const esImport = new Function('s', 'return import(s)') as (s: string) => Promise<unknown>;
let pdfjs: Promise<PdfJs> | null = null;

function lib(): Promise<PdfJs> {
  if (!pdfjs) {
    const dir = path.dirname(require.resolve('pdfjs-dist/package.json'));
    pdfjs = esImport(pathToFileURL(path.join(dir, 'legacy', 'build', 'pdf.mjs')).href) as Promise<PdfJs>;
  }
  return pdfjs;
}

export class Pdf {
  private constructor(private doc: PdfDoc) {}

  get pageCount(): number { return this.doc.numPages; }

  static async open(data: Uint8Array): Promise<Pdf> {
    const pdf = await lib();
    const dir = path.dirname(require.resolve('pdfjs-dist/package.json'));
    try {
      const doc = await pdf.getDocument({
        data: new Uint8Array(data), verbosity: 0,
        standardFontDataUrl: path.join(dir, 'standard_fonts') + path.sep,
        cMapUrl: path.join(dir, 'cmaps') + path.sep, cMapPacked: true,
      }).promise;
      return new Pdf(doc);
    } catch (e) {
      if ((e as { name?: string }).name === 'PasswordException') throw new Error('This PDF needs a password. Save a copy without one and open that.');
      throw new Error("This PDF couldn't be read; it may be damaged.");
    }
  }

  /** A page (from 0) as PNG, as large as fits width × height. */
  async page(index: number, width: number, height: number): Promise<Buffer> {
    const page = await this.doc.getPage(index + 1);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(width / base.width, height / base.height);
    const vp = page.getViewport({ scale });
    const canvas = createCanvas(Math.max(1, Math.round(vp.width)), Math.max(1, Math.round(vp.height)));
    const g = canvas.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvas: canvas as unknown as HTMLCanvasElement, canvasContext: g as unknown as CanvasRenderingContext2D, viewport: vp }).promise;
    page.cleanup();
    return canvas.encode('png');
  }

  async close(): Promise<void> { await this.doc.destroy(); }
}

/** Every page of a PDF, as they're drawn. `opened` is told how many there are first. */
export async function renderAll(data: Uint8Array, width: number, height: number, rendered: (page: number, png: Buffer) => void,
  signal?: AbortSignal, opened?: (pages: number) => void): Promise<void> {
  const pdf = await Pdf.open(data);
  try {
    opened?.(pdf.pageCount);
    for (let i = 0; i < pdf.pageCount; i++) {
      signal?.throwIfAborted();
      rendered(i, await pdf.page(i, width, height));
    }
  } finally {
    await pdf.close();
  }
}
