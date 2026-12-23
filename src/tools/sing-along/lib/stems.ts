import type { SplitRequest, SplitResponse, Stems } from '../../vocal-split/types';

export type SplitMode = 'blend' | 'demucs';
export type SplitEvent = Exclude<SplitResponse, { kind: 'done' | 'error' }>;

/** 与「人声伴奏分离」共用分离器和模型文件缓存。 */
export function split(audio: AudioBuffer, mode: SplitMode, onEvent: (event: SplitEvent) => void): { cancel: () => void; result: Promise<Stems> } {
  const worker = new Worker(new URL('../../vocal-split/split.worker.ts', import.meta.url), { type: 'module' });
  const id = crypto.randomUUID();
  const result = new Promise<Stems>((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<SplitResponse>) => {
      if (data.id !== id) return;
      if (data.kind === 'done') { worker.terminate(); resolve(data.stems); }
      else if (data.kind === 'error') { worker.terminate(); reject(new Error(data.error)); }
      else onEvent(data);
    };
    worker.onerror = () => { worker.terminate(); reject(new Error('分离失败，可能是内存不够。')); };
  });
  const left = audio.getChannelData(0).slice(), right = audio.getChannelData(1).slice();
  const request: SplitRequest = { id, left, right, mode };
  worker.postMessage(request, [left.buffer, right.buffer]);
  return { cancel: () => worker.terminate(), result };
}
