import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeWav } from '../src/tools/vocal-split/lib/wav.ts';
import { cacheKey, fingerprint, loadStems, readResult, saveStems } from '../src/tools/vocal-split/lib/stem-cache.ts';
import { BANDS, FRAMES, RATE, STEP, WINDOW, WIDTH, hamming, Spectrum, starts, type Stereo } from '../src/tools/vocal-split/lib/roformer/spectrum.ts';
import { finish } from '../src/tools/vocal-split/lib/roformer/mix.ts';
import { readWeights } from '../src/tools/vocal-split/lib/roformer/weights.ts';

function pair(size: number, level = 0): Stereo {
  return [new Float32Array(size).fill(level), new Float32Array(size).fill(level)];
}

test('11 秒窗口覆盖短音频、完整尾窗和非整步长的最后一帧', () => {
  assert.deepEqual(starts(1), [0]);
  assert.deepEqual(starts(WINDOW), [0]);
  assert.deepEqual(starts(WINDOW + STEP), [0, STEP]);
  assert.deepEqual(starts(WINDOW + STEP + 1), [0, STEP, STEP + 1]);
  assert.deepEqual(starts(20 * RATE), [0, 6 * RATE, 9 * RATE]);
});

test('60 个重叠频带符合模型的输入维度', () => {
  assert.equal(FRAMES, 1101);
  assert.deepEqual(BANDS.map(({ width }) => width), [
    28,24,24,24,24,24,24,24,24,24,24,24,24,24,24,28,28,28,36,36,
    36,40,40,44,52,52,52,60,64,68,76,80,80,88,96,104,112,116,124,132,
    144,156,164,176,188,200,216,228,244,264,284,304,320,344,372,396,420,452,488,520,
  ]);
});

test('复数单位掩码还原左右声道的脉冲，包含首尾和短输入的零填充', () => {
  const stft = new Spectrum((_, n) => new Float32Array(n).fill(1));
  const src = pair(5000), out = pair(5000);
  src[0][0] = .5;
  src[0][4999] = -.2;
  src[1][1025] = -.8;
  stft.analyse(src, 0);
  const masks = new Float32Array(FRAMES * WIDTH * 2);
  let pos = 0;
  for (const { width } of BANDS) {
    for (let t = 0; t < FRAMES; t++) {
      // GLU with a zero gate multiplies the real part by 0.5.
      for (let j = 0; j < width; j += 2) masks[pos+j] = 2;
      pos += 2*width;
    }
  }
  stft.synthesise(masks, out, 0);
  for (let c = 0; c < 2; c++) {
    for (let i = 0; i < out[c].length; i++) assert.ok(Math.abs(out[c][i] / hamming[i] - src[c][i]) < 1e-6);
  }
});

test('双模型保留无人声段，密集段最多混入 14.5%，两轨相加还原输入', () => {
  const len = RATE * 8;
  const mix = pair(len, .2), primary = pair(len, .2), other = pair(len, .1);
  for (const channel of mix) channel.fill(.4, 2 * RATE, 5 * RATE);
  const { instrumental, vocals } = finish(mix, primary, other);
  assert.equal(vocals[0][0], 0);
  assert.equal(vocals[1][len - 1], 0);
  assert.ok(Math.abs(instrumental[1][RATE*3] - .1855) < 1e-6);
  for (let i = 0; i < len; i += 19) {
    const expected = i >= 2*RATE && i < 5*RATE ? .4 : .2;
    assert.ok(Math.abs(instrumental[0][i] + vocals[0][i] - expected) < 1e-6);
  }
});

test('单模型保留原有动态，两轨同时限峰，不输出 NaN', () => {
  const { instrumental, vocals } = finish(pair(1, .6), pair(1, 1.2));
  assert.ok(Math.abs(instrumental[0][0] - .87) < 1e-6);
  assert.ok(Math.abs(vocals[0][0] + .435) < 1e-6);
  assert.throws(() => finish(pair(1), pair(1, NaN)), /模型输出异常/);
  const silent = finish(pair(1), pair(1), pair(1));
  assert.equal(silent.instrumental[0][0], 0);
});

test('仅按编号读取未压缩的 float32 记录，拒绝截断和形状错误', () => {
  assert.throws(() => readWeights(new Uint8Array(8)), /格式/);
  const name = new TextEncoder().encode('a/data/1');
  const start = 48, center = start + 8, end = center + 46 + name.length;
  const zip = new Uint8Array(end + 22);
  const v = new DataView(zip.buffer);
  v.setUint32(0, 0x04034b50, true);
  v.setUint16(26, name.length, true);
  v.setUint16(28, start - 30 - name.length, true);
  zip.set(name, 30);
  new Float32Array(zip.buffer, start, 2).set([.5, -.25]);
  v.setUint32(center, 0x02014b50, true);
  v.setUint32(center+24, 8, true);
  v.setUint16(center+28, name.length, true);
  zip.set(name, center+46);
  v.setUint32(end, 0x06054b50, true);
  v.setUint16(end+10, 1, true);
  v.setUint32(end+16, center, true);
  const weights = readWeights(zip);
  assert.deepEqual([...weights(1, 2)], [.5, -.25]);
  assert.throws(() => weights(1, 3), /结构/);
  assert.throws(() => weights(2, 2), /结构/);
  v.setUint16(center+10, 8, true);
  assert.throws(() => readWeights(zip), /权重损坏/);
});

test('WAV 双声道的 16 位兼容输出与 24 位小端有符号输出', async () => {
  const l = new Float32Array([1, -.5]), r = new Float32Array([-1, 0]);
  const wav16 = new DataView(await encodeWav(l, r, RATE).arrayBuffer());
  assert.equal(wav16.getUint16(34, true), 16);
  assert.equal(wav16.getInt16(44, true), 32767);
  assert.equal(wav16.getInt16(46, true), -32768);
  const wav = new DataView(await encodeWav(l, r, RATE, 24).arrayBuffer());
  assert.equal(wav.getUint32(4, true), wav.byteLength - 8);
  assert.equal(wav.getUint32(28, true), RATE * 6);
  assert.equal(wav.getUint16(32, true), 6);
  assert.equal(wav.getUint16(34, true), 24);
  assert.equal(wav.getUint32(40, true), 12);
  assert.deepEqual([...new Uint8Array(wav.buffer, 44)], [255,255,127, 0,0,128, 0,0,192, 0,0,0]);
});

test('跟唱和分离按相同字节识别歌曲，文件名不参与匹配，保留旧键名', async () => {
  const bytes = new Uint8Array([1, 2, 3]).buffer;
  const id = await fingerprint(bytes);
  assert.ok(id);
  assert.equal(id, await fingerprint(new File([bytes], 'renamed.wav')));
  assert.notEqual(id, await fingerprint(new File([new Uint8Array([1, 2, 4])], 'renamed.wav')));
  assert.equal(cacheKey(id, 'blend'), 'sing-along:stems:blend:' + id);
  assert.equal(cacheKey(id, 'demucs'), 'sing-along:stems:' + id);
  assert.notEqual(cacheKey(id, 'unwa'), cacheKey(id, 'blend'));
});

test('共享双模型结果可供两个页面直接使用，损坏、截断、长度不符的分轨不能命中', async () => {
  const wav = encodeWav(...pair(441), RATE, 24);
  const stems = { instrumental: wav, vocals: wav };
  for (const tool of ['sing-along', 'vocal-split'] as const) {
    const cached = await readResult(stems, 'blend', tool);
    assert.equal(cached?.duration, .01);
    assert.equal(cached?.stems.instrumental, wav);
    assert.equal(await readResult({ ...stems, vocals: new Blob([new Uint8Array(wav.size)]) }, 'blend', tool), null);
    assert.equal(await readResult({ ...stems, vocals: wav.slice(0, 44) }, 'blend', tool), null);
    assert.equal(await readResult({ ...stems, vocals: encodeWav(...pair(440), RATE, 24) }, 'blend', tool), null);
  }
});

test('旧 Demucs 双轨仅供跟唱使用，完整多轨才能作为多轨结果导出', async () => {
  const wav = encodeWav(...pair(441), RATE);
  const old = { instrumental: wav, vocals: wav };
  assert.ok(await readResult(old, 'demucs', 'sing-along'));
  assert.equal(await readResult(old, 'demucs', 'vocal-split'), null);
  assert.equal(await readResult(old, 'blend', 'sing-along'), null);
  const full = { ...old, drums: wav, bass: wav, other: wav };
  assert.ok(await readResult(full, 'demucs', 'vocal-split'));
  assert.ok(await readResult(full, 'demucs', 'sing-along'));
});

test('无指纹或无法访问 IndexedDB 时，读取按未命中处理，写入给出失败状态', async () => {
  const wav = encodeWav(...pair(10), RATE, 24);
  for (const id of [null, 'unavailable']) {
    assert.equal(await loadStems(id, 'blend', 'vocal-split'), null);
    assert.equal(await saveStems(id, 'blend', { instrumental: wav, vocals: wav }), false);
  }
});
