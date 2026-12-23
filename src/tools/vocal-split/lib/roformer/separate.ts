import { createGraph, openDevice } from './gpu.ts';
import { finish } from './mix.ts';
import { hamming, Spectrum, starts, WINDOW, type Stereo } from './spectrum.ts';
import { loadWeights, WEIGHTS, type Model } from './weights.ts';

type Notify = (stage: { kind: 'loading'; model: string }
  | { kind: 'download'; model: string; loaded: number; total: number }
  | { kind: 'ready'; device: 'webgpu' }
  | { kind: 'progress'; done: number; total: number }) => void;

async function prepare(device: GPUDevice, key: Model, notify: Notify) {
  const model = WEIGHTS[key].name;
  notify({ kind: 'loading', model });
  const weights = await loadWeights(key, (loaded, total) => notify({ kind: 'download', model, loaded, total }));
  notify({ kind: 'loading', model });
  return { spectrum: new Spectrum(weights), run: await createGraph(device, weights) };
}

async function infer(mix: Stereo, key: Model, notify: Notify) {
  const length = mix[0].length;
  const offsets = starts(length);
  // Acquire a real device before starting the large download.
  const device = await openDevice();
  try {
    const { spectrum, run } = await prepare(device, key, notify);
    const output: Stereo = [new Float32Array(length), new Float32Array(length)];
    const weight = new Float32Array(length);
    notify({ kind: 'ready', device: 'webgpu' });
    for (const [index, start] of offsets.entries()) {
      spectrum.analyse(mix, start);
      await run(spectrum.input, values => spectrum.synthesise(values, output, start));
      const count = Math.min(length - start, WINDOW);
      for (let i = 0; i < count; i++) weight[start+i] += hamming[i];
      notify({ kind: 'progress', done: index + 1, total: offsets.length });
    }
    for (const channel of output) {
      for (let i = 0; i < length; i++) channel[i] /= weight[i];
    }
    return output;
  } finally {
    // Never keep two sets of weights in GPU memory at once.
    device.destroy();
  }
}

export async function separate(mix: Stereo, dual: boolean, notify: Notify) {
  const primary = await infer(mix, 'unwa', notify);
  const second = dual ? await infer(mix, 'becruily', notify) : undefined;
  return finish(mix, primary, second);
}
