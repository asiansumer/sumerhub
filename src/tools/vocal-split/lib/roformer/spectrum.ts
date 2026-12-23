import FFT from 'fft.js';
import type { Weights } from './weights.ts';

export const RATE = 44100;
const FFT_SIZE = 2048, HOP = 441, BINS = FFT_SIZE / 2 + 1;
export const WINDOW = RATE * 11, STEP = RATE * 6;
export const FRAMES = WINDOW / HOP + 1;
export type Stereo = [Float32Array, Float32Array];

export function starts(length: number) {
  const end = Math.max(0, length - WINDOW);
  const offsets: number[] = [];
  for (let i = 0; i < end; i += STEP) offsets.push(i);
  offsets.push(end);
  return offsets;
}

// Slaney Mel edges. Adjacent bands share bins. Carry DC and Nyquist in the outer bands.
const top = 15 + 27 * Math.log(RATE / 2000) / Math.log(6.4);
function edge(i: number) {
  const mel = i * top / 61;
  const hz = mel < 15 ? mel * 200 / 3 : 1000 * Math.pow(6.4, (mel - 15) / 27);
  return hz * FFT_SIZE / RATE;
}
export const BANDS = Array.from({ length: 60 }, (_, i) => {
  const begin = i ? Math.floor(edge(i)) + 1 : 0;
  const end = i === 59 ? BINS : Math.ceil(edge(i + 2));
  return { begin, width: (end - begin) * 4 };
});
export const WIDTH = BANDS.reduce((s, b) => s + b.width, 0);
const invCount = new Float32Array(BINS);
for (const { begin, width } of BANDS) {
  for (let k = 0; k < width / 4; k++) invCount[begin + k]++;
}
for (let i = 0; i < BINS; i++) invCount[i] = 1 / invCount[i];

const hann = Float32Array.from({ length: FFT_SIZE }, (_, k) => .5 - .5 * Math.cos(2 * Math.PI * k / FFT_SIZE));
const denom = new Float32Array(WINDOW);
for (let t = 0; t < FRAMES; t++) {
  const at = t * HOP - FFT_SIZE / 2;
  for (let j = 0; j < FFT_SIZE; j++) if (at + j >= 0 && at + j < WINDOW) denom[at + j] += hann[j] ** 2;
}
export const hamming = Float32Array.from({ length: WINDOW }, (_, i) => .54 - .46 * Math.cos(2 * Math.PI * i / (WINDOW - 1)));

export class Spectrum {
  private fft = new FFT(FFT_SIZE);
  private wave = new Float64Array(FFT_SIZE);
  private bins = new Float64Array(FFT_SIZE * 2);
  private time = new Float64Array(FFT_SIZE * 2);
  private raw = new Float32Array(FRAMES * BINS * 4);
  private masks = new Float32Array(this.raw.length);
  input = new Float32Array(FRAMES * WIDTH);
  private norms: Float32Array[];

  constructor(weights: Weights) {
    this.norms = BANDS.map(({ width }, i) => weights(134 + 3 * i, width).slice());
  }

  // Layout in every bin: left real, left imaginary, right real, right imaginary.
  analyse(stereo: Stereo, offset: number) {
    const { fft, wave, bins, raw, input } = this;
    for (let c = 0; c < 2; c++) {
      const channel = stereo[c];
      for (let t = 0; t < FRAMES; t++) {
        const at = t * HOP - FFT_SIZE / 2;
        for (let k = 0; k < FFT_SIZE; k++) {
          const i = Math.abs(at + k);
          const j = i < WINDOW ? i : 2 * WINDOW - 2 - i;
          wave[k] = (channel[offset + j] ?? 0) * hann[k];
        }
        fft.realTransform(bins, wave);
        let dest = t * BINS * 4 + 2 * c;
        for (let k = 0; k < BINS * 2; k += 2, dest += 4) {
          raw[dest] = bins[k]; raw[dest + 1] = bins[k + 1];
        }
      }
    }
    let pos = 0;
    BANDS.forEach(({ begin, width }, i) => {
      const gamma = this.norms[i];
      for (let t = 0; t < FRAMES; t++) {
        const base = (t * BINS + begin) * 4;
        let squares = 0;
        for (let k = 0; k < width; k++) squares += raw[base + k] ** 2;
        const rms = Math.sqrt(width) / Math.max(Math.sqrt(squares), 1e-12);
        for (let k = 0; k < width; k++) input[pos++] = raw[base + k] * rms * gamma[k];
      }
    });
  }

  // Per-band GLU, complex mask, then inverse STFT with squared-window compensation.
  synthesise(values: Float32Array, output: Stereo, offset: number) {
    const { masks, raw, fft, bins, time } = this;
    masks.fill(0);
    let pos = 0;
    for (const { begin, width } of BANDS) {
      for (let t = 0; t < FRAMES; t++) {
        const base = (t * BINS + begin) * 4;
        for (let i = 0; i < width; i++) masks[base + i] += values[pos + i] / (1 + Math.exp(-values[pos + i + width]));
        pos += width * 2;
      }
    }
    const length = Math.min(WINDOW, output[0].length - offset);
    for (let c = 0; c < 2; c++) {
      const out = output[c];
      for (let t = 0; t < FRAMES; t++) {
        let i = t * BINS * 4 + c * 2;
        for (let k = 0; k < BINS; k++, i += 4) {
          bins[k * 2] = (raw[i] * masks[i] - raw[i + 1] * masks[i + 1]) * invCount[k];
          bins[k * 2 + 1] = (raw[i] * masks[i + 1] + raw[i + 1] * masks[i]) * invCount[k];
        }
        fft.completeSpectrum(bins); fft.inverseTransform(time, bins);
        const at = t * HOP - FFT_SIZE / 2;
        const limit = Math.min(FFT_SIZE, length - at);
        for (let k = Math.max(0, -at); k < limit; k++) {
          const n = at + k;
          out[offset + n] += time[k * 2] * hann[k] * hamming[n] / denom[n];
        }
      }
    }
  }
}
