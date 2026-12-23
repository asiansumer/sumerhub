/** 把左右声道的浮点采样写成 16 或 24 位 PCM WAV。 */
export function encodeWav(left: Float32Array, right: Float32Array, sampleRate: number, bits: 16 | 24 = 16): Blob {
  const frames = left.length;
  const stride = bits / 4;
  const buffer = new ArrayBuffer(44 + frames * stride);
  const view = new DataView(buffer);
  const text = (offset: number, value: string) => { for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i)); };
  text(0, 'RIFF'); view.setUint32(4, 36 + frames * stride, true); text(8, 'WAVE');
  text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 2, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * stride, true); view.setUint16(32, stride, true); view.setUint16(34, bits, true);
  text(36, 'data'); view.setUint32(40, frames * stride, true);
  const scale = 2 ** (bits - 1);
  function write(at: number, sample: number) {
    const v = Math.max(-1, Math.min(1, sample));
    const value = Math.round(v * (v < 0 ? scale : scale - 1));
    view.setInt16(at, value, true);
    if (bits === 24) view.setInt8(at + 2, value >> 16);
  }
  for (let i = 0; i < frames; i++) {
    write(44 + i * stride, left[i]);
    write(44 + i * stride + stride / 2, right[i]);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}
