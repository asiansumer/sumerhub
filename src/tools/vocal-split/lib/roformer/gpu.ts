/// <reference types="@webgpu/types" />
import { BANDS, FRAMES, WIDTH } from './spectrum.ts';
import * as shaders from './shaders.ts';
import type { Weights } from './weights.ts';

const DIM = 384, HEADS = 8, HEAD_SIZE = 64, HIDDEN = 1536;
const INNER = HEADS * HEAD_SIZE;
const TIME_BATCH = 3, FREQ_BATCH = 54;
const PAD_TIME = Math.ceil(FRAMES / 4) * 4;
const BATCH_ROWS = Math.max(TIME_BATCH * PAD_TIME, FREQ_BATCH * BANDS.length);

export async function openDevice() {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter || adapter.info?.isFallbackAdapter) throw new Error('此模型需要 WebGPU 硬件加速，请换用新版 Chrome 或选择 Demucs');
  return adapter.requestDevice();
}

type Command = (pass: GPUComputePassEncoder) => void;

// Plan once per checkpoint, then replay for each window. Even the largest
// attention matrix (3 sequences of 8 heads) fits a 128 MiB storage binding.
export async function createGraph(device: GPUDevice, weights: Weights) {
  let error: Error | undefined;
  device.onuncapturederror = e => { error = new Error(e.error.message); };
  void device.lost.then(info => { error = new Error('GPU 连接中断 ' + info.message); });
  device.pushErrorScope('out-of-memory');
  device.pushErrorScope('validation');

  const kernels = new Map<string, GPUComputePipeline>();
  await Promise.all(Object.entries(shaders).map(async ([name, code]) => {
    const shader = device.createShaderModule({ code, label: name });
    kernels.set(name, await device.createComputePipelineAsync({
      label: name, layout: 'auto', compute: { module: shader, entryPoint: 'main' },
    }));
  }));

  const storage = GPUBufferUsage.STORAGE;
  const alloc = (count: number, extra = 0) => device.createBuffer({ size: 4 * count, usage: storage | extra });
  function upload(src: Float32Array, k = 1) {
    const b = device.createBuffer({ size: src.byteLength, usage: storage, mappedAtCreation: true });
    const dst = new Float32Array(b.getMappedRange());
    if (k === 1) dst.set(src);
    else {
      // Linear weights in the checkpoint are [out, in]. Transpose in tiles
      // while copying to avoid keeping another CPU copy of the model.
      const n = src.length / k;
      for (let start = 0; start < n; start += 32) {
        const end = Math.min(start + 32, n);
        for (let i = 0; i < k; i++) {
          for (let j = start; j < end; j++) dst[i*n+j] = src[j*k+i];
        }
      }
    }
    b.unmap();
    return b;
  }
  const matrix = (sid: number, k: number, n: number) => upload(weights(sid, k*n), k);
  const vector = (sid: number, n = DIM) => upload(weights(sid, n));
  const zero = alloc(HIDDEN);
  const angles = upload(Float32Array.from({ length: FRAMES * HEAD_SIZE }, (_, i) => {
    const angle = Math.floor(i / HEAD_SIZE) * Math.pow(10000, -((i & 62) / HEAD_SIZE));
    return i % 2 ? Math.sin(angle) : Math.cos(angle);
  }));

  const groups: Command[][] = [[]];
  const params = new Uint32Array(4096 * 64);
  const uniforms = device.createBuffer({ size: params.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  let index = 0;
  function dispatch(name: keyof typeof shaders, buffers: GPUBuffer[], args: number[], x: number, y = 1, z = 1) {
    const pipeline = kernels.get(name)!;
    const offset = index++ * 256;
    params.set(args, offset / 4);
    const bind = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: uniforms, offset, size: 32 } },
        ...buffers.map((buffer, i) => ({ binding: i + 1, resource: { buffer } })),
      ],
    });
    groups[groups.length - 1].push(pass => {
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bind);
      pass.dispatchWorkgroups(x, y, z);
    });
  }
  function mm(x: GPUBuffer, w: GPUBuffer, y: GPUBuffer, m: number, k: number, n: number,
    bias = zero, activation = 0, from = 0, to = 0, batch = 1) {
    dispatch('multiply', [x, w, bias, y], [m, k, n, activation, from, to], Math.ceil(n / 64), Math.ceil(m / 64), batch);
  }

  const input = alloc(FRAMES * WIDTH, GPUBufferUsage.COPY_DST);
  const output = alloc(FRAMES * WIDTH * 2, GPUBufferUsage.COPY_SRC);
  const staging = device.createBuffer({ size: output.size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  let x = alloc(FRAMES * BANDS.length * DIM);
  let y = alloc(FRAMES * BANDS.length * DIM);
  let pos = 0;
  BANDS.forEach(({ width }, band) => {
    const id = 135 + 3 * band;
    mm(input, matrix(id, width, DIM), x, FRAMES, width, DIM, vector(id+1), 0, pos, band * FRAMES * DIM);
    pos += FRAMES * width;
  });

  const normal = alloc(BATCH_ROWS * DIM), skip = alloc(BATCH_ROWS * DIM);
  const projection = alloc(BATCH_ROWS * HIDDEN), hidden = alloc(BATCH_ROWS * HIDDEN);
  const q = alloc(BATCH_ROWS * INNER), kt = alloc(BATCH_ROWS * INNER), v = alloc(BATCH_ROWS * INNER);
  const gates = alloc(BATCH_ROWS * HEADS), merged = alloc(BATCH_ROWS * INNER);
  const scores = alloc(HEADS * TIME_BATCH * PAD_TIME * PAD_TIME);

  for (let layer = 0; layer < 12; layer++) {
    // Rotary frequencies use storage 0 and 12, shared across layers.
    const id = layer === 0 ? 1 : 2 + 11 * layer;
    const attentionNorm = vector(id), qkv = matrix(id+1, DIM, 3 * INNER);
    const gate = matrix(id+2, DIM, HEADS), gateBias = vector(id+3, HEADS);
    const project = matrix(id+4, INNER, DIM), ffNorm = vector(id+5);
    const ff1 = matrix(id+6, DIM, HIDDEN), bias1 = vector(id+7, HIDDEN);
    const ff2 = matrix(id+8, HIDDEN, DIM), bias2 = vector(id+9), finalNorm = vector(id+10);
    const time = layer % 2 === 0;
    const length = time ? FRAMES : BANDS.length;
    const sequences = time ? BANDS.length : FRAMES;
    const batch = time ? TIME_BATCH : FREQ_BATCH;
    const padded = Math.ceil(length / 4) * 4;
    groups.push([]);
    for (let i = 0; i < sequences; i += batch) {
      const count = Math.min(batch, sequences - i);
      const heads = HEADS * count, rows = count * length, offset = i * length;
      dispatch('norm', [x, zero, attentionNorm, skip, normal], [0, offset], rows);
      mm(normal, qkv, projection, rows, DIM, 3 * INNER);
      mm(normal, gate, gates, rows, DIM, HEADS, gateBias);
      dispatch('rotary', [projection, angles, q, kt, v], [length, padded], 1, Math.ceil(padded / 8), heads);
      mm(q, kt, scores, padded, HEAD_SIZE, padded, zero, 0, 0, 0, heads);
      dispatch('softmax', [scores], [length, padded], padded, heads);
      mm(scores, v, q, padded, padded, HEAD_SIZE, zero, 0, 0, 0, heads);
      dispatch('merge', [q, gates, merged], [length, padded], rows);
      mm(merged, project, projection, rows, INNER, DIM);
      dispatch('norm', [x, projection, ffNorm, skip, normal], [1, offset], rows);
      mm(normal, ff1, hidden, rows, DIM, HIDDEN, bias1, 1);
      mm(hidden, ff2, projection, rows, HIDDEN, DIM, bias2);
      dispatch('norm', [skip, projection, finalNorm, normal, y], [layer === 11 ? 3 : 2, 0, length, sequences, i], rows);
    }
    [x, y] = [y, x];
  }

  pos = 0;
  BANDS.forEach(({ width }, band) => {
    if (band % 10 === 0) groups.push([]);
    const id = 314 + 6 * band;
    mm(x, matrix(id, DIM, HIDDEN), hidden, FRAMES, DIM, HIDDEN, vector(id+1, HIDDEN), 2, band * FRAMES * DIM);
    mm(hidden, matrix(id+2, HIDDEN, HIDDEN), projection, FRAMES, HIDDEN, HIDDEN, vector(id+3, HIDDEN), 2);
    mm(projection, matrix(id+4, HIDDEN, 2*width), output, FRAMES, HIDDEN, 2*width, vector(id+5, 2*width), 0, 0, pos);
    pos += 2 * FRAMES * width;
  });
  device.queue.writeBuffer(uniforms, 0, params);
  const invalid = await device.popErrorScope(), oom = await device.popErrorScope();
  if (invalid || oom) throw new Error(invalid?.message ?? oom?.message);

  return async (samples: Float32Array<ArrayBuffer>, consume: (values: Float32Array) => void) => {
    device.queue.writeBuffer(input, 0, samples);
    for (const commands of groups) {
      if (error) throw error;
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      for (const command of commands) command(pass);
      pass.end();
      if (commands === groups[groups.length - 1]) encoder.copyBufferToBuffer(output, 0, staging, 0, output.size);
      device.queue.submit([encoder.finish()]);
    }
    await staging.mapAsync(GPUMapMode.READ);
    try {
      if (error) throw error;
      consume(new Float32Array(staging.getMappedRange()));
    } finally {
      staging.unmap();
    }
  };
}
