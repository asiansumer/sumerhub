import { RATE, type Stereo } from './spectrum.ts';

const BLOCK = RATE / 10;
const smooth = (x: number) => .5 - .5 * Math.cos(Math.PI * Math.max(0, Math.min(1, x)));

// Track sustained vocal activity with lookahead so short gaps between words,
// breaths and reverb tails are not switched back to the original recording.
function envelopes(mix: Stereo, primary: Stereo) {
  const n = Math.ceil(mix[0].length / BLOCK);
  const music = new Float32Array(n), voice = new Float32Array(n);
  for (let i = 0; i < mix[0].length; i++) {
    const j = Math.floor(i / BLOCK);
    for (let c = 0; c < 2; c++) {
      const inst = primary[c][i];
      music[j] += inst * inst;
      voice[j] += (mix[c][i] - inst) ** 2;
    }
  }
  // Base density on the song's own loud sections, independent of master level.
  const ordered = music.slice().sort();
  const loud = ordered[Math.floor(n * .85)] || 1e-12;
  const on = new Float32Array(n + 1), blend = new Float32Array(n + 1);
  for (let i = 0; i < n; i++) {
    let activity = 0, power = 0, count = 0;
    for (let j = Math.max(0, i-10); j <= Math.min(n-1, i+10); j++) {
      const ratio = voice[j] / Math.max(music[j], loud * 1e-6);
      const margin = j < i ? 10 : 7;
      const fade = smooth((margin - Math.abs(j-i)) / 4);
      activity = Math.max(activity, fade * smooth((10 * Math.log10(ratio) + 50) / 12));
      power += music[j];
      count++;
    }
    on[i] = activity;
    blend[i] = .145 * smooth((10 * Math.log10(power / count / loud) + 9) / 6);
  }
  on[n] = on[n-1];
  blend[n] = blend[n-1];
  return { on, blend };
}

/** Reuse the input buffers as the complementary vocal stem. Apply one gain to both. */
export function finish(mix: Stereo, primary: Stereo, second?: Stereo) {
  const curve = second && envelopes(mix, primary);
  let peak = 0;
  for (let i = 0; i < mix[0].length; i++) {
    const j = Math.floor(i / BLOCK), f = smooth((i % BLOCK) / BLOCK);
    const on = curve ? curve.on[j] * (1-f) + curve.on[j+1] * f : 1;
    const ratio = curve ? curve.blend[j] * (1-f) + curve.blend[j+1] * f : 0;
    for (let c = 0; c < 2; c++) {
      const orig = mix[c][i], a = primary[c][i];
      const inst = second ? orig + on * (a + ratio * (second[c][i] - a) - orig) : a;
      primary[c][i] = inst;
      mix[c][i] = orig - inst;
      peak = Math.max(peak, Math.abs(inst), Math.abs(orig - inst));
    }
  }
  if (!Number.isFinite(peak)) throw new Error('模型输出异常，建议切换到 Demucs');
  const gain = peak > .87 ? .87 / peak : 1;
  if (gain < 1) {
    for (const channel of [...primary, ...mix]) {
      for (let i = 0; i < channel.length; i++) channel[i] *= gain;
    }
  }
  return { instrumental: primary, vocals: mix };
}
