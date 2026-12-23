import { createSHA256 } from 'hash-wasm';

// Pin the exact checkpoints. Only raw float storage records are read, never data.pkl.
export const WEIGHTS = {
  unwa: {
    name: 'Unwa Inst V1 (E) Plus',
    file: 'melband_roformer_inst_v1e_plus.ckpt',
    url: 'https://huggingface.co/lainlives/audio-separator-models/resolve/3b39120409f3c2d50e9cc4c391f4169131e9d643/melband_roformer_inst_v1e_plus.ckpt',
    bytes: 913090472,
    sha: '6a4ddba739f0352407fb6e18b29206b82318ec427fe37fcedb0f83241e4e15fb',
  },
  becruily: {
    name: 'becruily Instrumental',
    file: 'mel_band_roformer_instrumental_becruily.ckpt',
    url: 'https://huggingface.co/becruily/mel-band-roformer-instrumental/resolve/3d8243b43c3174b1307e750c0ecbe2037b26784d/mel_band_roformer_instrumental_becruily.ckpt',
    bytes: 913106900,
    sha: 'a8da6632a1c25efb1c9be783ce9ea367d226d4b918cd6c3717c8b1d7a396041d',
  },
} as const;

export type Model = keyof typeof WEIGHTS;
export type Weights = (storage: number, floats: number) => Float32Array<ArrayBuffer>;

export function readWeights(bytes: Uint8Array<ArrayBuffer>): Weights {
  const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const u16 = (n: number) => d.getUint16(n, true);
  const u32 = (n: number) => d.getUint32(n, true);
  const end = bytes.length - 22;
  if (end < 0 || u32(end) !== 0x06054b50) throw new Error('模型文件格式不对');
  const storage = new Map<number, Float32Array<ArrayBuffer>>();
  const decode = new TextDecoder();
  let entry = u32(end + 16);
  for (let i = 0; i < u16(end + 10); i++) {
    if (u32(entry) !== 0x02014b50) throw new Error('模型目录不完整');
    const size = u32(entry + 24), len = u16(entry + 28);
    const name = decode.decode(bytes.subarray(entry + 46, entry + 46 + len));
    const sid = /\/data\/(\d+)$/.exec(name);
    if (sid) {
      const loc = u32(entry + 42);
      const at = loc + 30 + u16(loc + 26) + u16(loc + 28);
      if (u32(loc) !== 0x04034b50 || u16(entry + 10) || size % 4 || at + size > bytes.length) throw new Error('模型权重损坏');
      storage.set(Number(sid[1]), new Float32Array(bytes.buffer, bytes.byteOffset + at, size / 4));
    }
    entry += 46 + len + u16(entry + 30) + u16(entry + 32);
  }
  return (id, floats) => {
    const values = storage.get(id);
    if (!values || values.length !== floats) throw new Error('模型结构不匹配，权重 ' + id);
    return values;
  };
}

const CACHE = 'sumerhub-melband-v1';

async function checkedBytes(response: Response, key: Model, progress: (n: number) => void) {
  const config = WEIGHTS[key];
  if (!response.ok || !response.body) throw new Error('模型下载失败（' + response.status + '）');
  const bytes = new Uint8Array(config.bytes);
  const reader = response.body.getReader();
  const hash = await createSHA256();
  hash.init();
  let size = 0, last = -1;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (size + value.byteLength > bytes.length) {
      await reader.cancel();
      throw new Error('模型文件大小不对');
    }
    bytes.set(value, size);
    hash.update(value);
    size += value.byteLength;
    if (size - last > 1048576 || size === bytes.length) { progress(size); last = size; }
  }
  if (bytes.length !== size || hash.digest() !== config.sha) throw new Error('模型校验失败，请重新下载');
  return bytes;
}

// Stream the cache write in slices instead of copying another 913 MB at once.
function forCache(bytes: Uint8Array<ArrayBuffer>) {
  let offset = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      const next = offset + 2 ** 21;
      controller.enqueue(bytes.subarray(offset, next));
      offset = next;
    },
  }), { headers: { 'Content-Length': String(bytes.length), 'Content-Type': 'application/octet-stream' } });
}

export async function loadWeights(key: Model, progress: (loaded: number, total: number) => void) {
  const { url, bytes } = WEIGHTS[key];
  const cache = await globalThis.caches?.open(CACHE).catch(() => undefined);
  const hit = await cache?.match(url).catch(() => undefined);
  if (hit) {
    try { return readWeights(await checkedBytes(hit, key, () => {})); }
    catch { await cache?.delete(url).catch(() => {}); }
  }
  progress(0, bytes);
  const raw = await checkedBytes(await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer' }), key, n => progress(n, bytes));
  if (cache) await cache.put(url, forCache(raw)).catch(() => {});
  return readWeights(raw);
}
