import { delMany, get, keys, set } from 'idb-keyval';
import { STEMS, type Mode, type Stems } from '../types.ts';

// 沿用跟唱录音的 IndexedDB 和键名。最早的 Demucs 结果没有模式前缀。
const PREFIX = 'sing-along:stems:';
const KEEP = 5;
type Saved = Stems & { savedAt: number };

export function cacheKey(id: string, mode: Mode) {
  return PREFIX + (mode === 'demucs' ? id : mode + ':' + id);
}

/** 按文件内容识别。读取指纹失败时仍可分离，绝不退回到按文件名匹配。 */
export async function fingerprint(source: Blob | ArrayBuffer): Promise<string | null> {
  try {
    const bytes = source instanceof Blob ? await source.arrayBuffer() : source;
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  } catch { return null; }
}

// 只检查本工具的 encodeWav 输出，避免读取整段音频。两种 RoFormer 模式为 24 位，Demucs 为 16 位。
async function validWav(blob: Blob | undefined, size: number, bits: number) {
  if (!(blob instanceof Blob) || blob.size !== size || size <= 44 || (size - 44) % (bits / 4)) return false;
  const h = new DataView(await blob.slice(0, 44).arrayBuffer());
  return h.getUint32(0) === 0x52494646 && h.getUint32(8) === 0x57415645 // RIFF, WAVE
    && h.getUint16(20, true) === 1 && h.getUint16(22, true) === 2
    && h.getUint32(24, true) === 44100 && h.getUint16(34, true) === bits
    && h.getUint32(36) === 0x64617461 && h.getUint32(40, true) === size - 44;
}

export async function readResult(stems: Stems, mode: Mode, tool: 'sing-along' | 'vocal-split') {
  // 旧版跟唱缓存只有两轨，不能当作已经完成的五轨分离。
  const required = mode === 'demucs' && tool === 'vocal-split' ? STEMS : ['instrumental', 'vocals'] as const;
  const size = stems.instrumental?.size;
  const bits = mode === 'demucs' ? 16 : 24;
  const checks = await Promise.all(required.map(track => validWav(stems[track], size, bits)));
  if (!checks.every(Boolean)) return null;
  return { stems, duration: (size - 44) / (44100 * (bits / 4)) };
}

export async function loadStems(id: string | null, mode: Mode, tool: 'sing-along' | 'vocal-split') {
  if (!id) return null;
  try {
    const saved = await get<Saved>(cacheKey(id, mode));
    return saved ? await readResult(saved, mode, tool) : null;
  } catch { return null; }
}

/** 等写入完成再展示结果，用户可以立刻换工具。清理只涉及这两个工具的分轨。 */
export async function saveStems(id: string | null, mode: Mode, stems: Stems): Promise<boolean> {
  if (!id) return false;
  try {
    await set(cacheKey(id, mode), { ...stems, savedAt: Date.now() } satisfies Saved);
  } catch { return false; }
  try {
    const mine = (await keys()).filter((key): key is string => typeof key === 'string' && key.startsWith(PREFIX));
    if (mine.length > KEEP) {
      const dated = await Promise.all(mine.map(async key => ({ key, savedAt: (await get<Saved>(key))?.savedAt ?? 0 })));
      dated.sort((a, b) => b.savedAt - a.savedAt);
      await delMany(dated.slice(KEEP).map(entry => entry.key));
    }
  } catch { /* 写入已成功，稍后再清理过期结果。 */ }
  return true;
}
