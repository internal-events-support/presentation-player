// The two NDI outputs, through the NDI addon from @neriftafu/app-core. Each sends its latest frame at the output's
// frame rate, repeating it while nothing changes.
import { applyNdiConfig, loadNdi, normaliseDiscovery, type Ndi, type NdiSender } from '@neriftafu/app-core/main/ndi';
import type { Frame } from './frames';

export class Output {
  constructor(private sender: NdiSender, readonly name: string) {}

  send(frame: Frame): void {
    this.sender.sendVideo(frame.data, frame.width, frame.height, frame.format === 'BGRA' ? 'BGRX' : 'RGBX');
  }

  /** Receivers watching. Each receiver opens two connections. */
  get receivers(): number {
    try { return Math.floor((this.sender.stats().connections + 1) / 2); } catch { return 0; }
  }

  dispose(): void { try { this.sender.destroy(); } catch { /* gone */ } }
}

export interface Outputs { slides: Output | null; notes: Output | null; error: string | null; discovery: string | null }

/** Starts NDI and both outputs. A discovery server has to be set before NDI starts. */
export function startNdi(appRoot: string, configDir: string, o: { slidesName: string; notesName: string; discovery: string; width: number; height: number; fps: number }): Outputs {
  applyNdiConfig(configDir, o.discovery);
  const discovery = normaliseDiscovery(o.discovery) || null;
  const { ndi, error } = loadNdi(appRoot);
  if (!ndi) return { slides: null, notes: null, error: /could not load|isn't there/i.test(error) ? 'NDI runtime not found. Install NDI Tools or the NDI Runtime from ndi.video.' : `NDI unavailable: ${error}`, discovery };
  try {
    return { slides: sender(ndi, o.slidesName, o.fps), notes: sender(ndi, o.notesName, o.fps), error: null, discovery };
  } catch (e) {
    return { slides: null, notes: null, error: `NDI unavailable: ${(e as Error).message}`, discovery };
  }
}

function sender(ndi: Ndi, name: string, fps: number): Output {
  const s = new ndi.Sender(name, { idleMs: 0 });
  s.setCadence(fps, 1);
  return new Output(s, name);
}
