'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { FileRejection } from 'react-dropzone';
import { PiArrowDown, PiPauseFill, PiPlayFill } from 'react-icons/pi';
import DropArea from '@/components/drop-area';
import { downloadZip } from '@/lib/download';
import { formatSize } from '@/lib/format';
import VocalSplitPreview from './preview';
import { fingerprint, loadStems, saveStems } from './lib/stem-cache';
import { STEMS, type Device, type Mode, type SplitRequest, type SplitResponse, type Stem, type Stems } from './types';

const MAX_FILE_SIZE = 300 * 1024 * 1024;
const MAX_SECONDS = 12 * 60;
const ACCEPT = { 'audio/*': ['.mp3', '.flac', '.wav', '.m4a', '.aac', '.ogg', '.opus', '.aif', '.aiff'] };
const LABELS: Record<Stem, { name: string; note: string }> = {
  vocals: { name: '人声', note: '可能带有混响和乐器残留' },
  instrumental: { name: '伴奏', note: '原曲去掉人声' },
  drums: { name: '鼓', note: '伴奏里的鼓' },
  bass: { name: '贝斯', note: '伴奏里的低音' },
  other: { name: '其他乐器', note: '吉他、键盘、合成器等' },
};

const MODES = {
  unwa: { title: '纯伴奏', detail: 'Unwa Inst V1 (E) Plus · 首次约 913 MB · 需 WebGPU' },
  blend: { title: '双模型', detail: 'Unwa + becruily · 共约 1.83 GB · 需 WebGPU' },
  demucs: { title: '多轨', detail: 'Demucs v4 · 首次约 181 MB · 支持 CPU' },
};
const modelSize = (bytes: number) => Math.round(bytes / 1e6) + ' MB';

type Job = {
  id: string; name: string; duration: number;
  mode: Mode; model?: string;
  phase: 'decoding' | 'download' | 'loading' | 'working' | 'saving' | 'done' | 'error';
  cache?: 'hit' | 'saved' | 'unavailable';
  loaded?: number; total?: number; done?: number; segments?: number;
  device?: Device; seconds?: number; error?: string;
  stems?: { stem: Stem; blob: Blob; url: string }[];
};

function resultRows(mode: Mode, files: Stems) {
  const order: readonly Stem[] = mode === 'demucs' ? STEMS : ['instrumental', 'vocals'];
  return order.flatMap(stem => {
    const blob = files[stem];
    return blob ? [{ stem, blob, url: URL.createObjectURL(blob) }] : [];
  });
}

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
const span = (seconds: number) => seconds < 90 ? `${Math.max(1, Math.round(seconds))} 秒` : `${Math.round(seconds / 60)} 分钟`;

export default function VocalSplit() {
  const [mode, setMode] = useState<Mode>('blend');
  const source = useRef<File | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [message, setMessage] = useState('');
  const [playing, setPlaying] = useState<Stem | null>(null);
  const [zipBusy, setZipBusy] = useState(false);
  const jobRef = useRef<Job | null>(null);
  const worker = useRef<Worker | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const startedAt = useRef(0);
  const [, tick] = useState(0);

  const update = useCallback((next: Job | null) => { jobRef.current = next; setJob(next); }, []);
  const patch = useCallback((id: string, change: Partial<Job>) => {
    if (jobRef.current?.id === id) update({ ...jobRef.current, ...change });
  }, [update]);
  const release = (target: Job | null) => { target?.stems?.forEach(stem => URL.revokeObjectURL(stem.url)); };
  const stopAudio = useCallback(() => { audio.current?.pause(); audio.current = null; setPlaying(null); }, []);

  const start = useCallback(async (files: File[], rejected: FileRejection[] = []) => {
    const file = files[0];
    if (!file) { setMessage(rejected.length ? '这个文件不是音频，或者超过了 300 MB。' : ''); return; }
    const busy = jobRef.current && !['done', 'error'].includes(jobRef.current.phase);
    if (busy) { setMessage('正在分离上一首，等它完成或者点「取消」再换。'); return; }
    setMessage(files.length > 1 ? '一次分离一首，先处理第一首。' : '');
    stopAudio(); release(jobRef.current);
    const id = crypto.randomUUID();
    source.current = file;
    update({ id, name: file.name, duration: 0, phase: 'decoding', mode });
    let decoded: AudioBuffer, key: string | null;
    try {
      // decodeAudioData 会接管缓冲区，先用同一份字节找缓存。命中时不解码也不启动 Worker。
      const bytes = await file.arrayBuffer();
      key = await fingerprint(bytes);
      if (jobRef.current?.id !== id) return;
      const saved = await loadStems(key, mode, 'vocal-split');
      if (jobRef.current?.id !== id) return;
      if (saved) {
        patch(id, { phase: 'done', cache: 'hit', duration: saved.duration, stems: resultRows(mode, saved.stems) });
        return;
      }
      decoded = await new OfflineAudioContext(2, 1, 44100).decodeAudioData(bytes);
    }
    catch { patch(id, { phase: 'error', error: '读不出这个文件，可能不是音频或者已损坏。' }); return; }
    if (jobRef.current?.id !== id) return;
    if (decoded.duration > MAX_SECONDS) { patch(id, { phase: 'error', error: `这首有 ${clock(decoded.duration)}，最长支持 ${MAX_SECONDS / 60} 分钟。` }); return; }
    const left = decoded.getChannelData(0).slice();
    const right = decoded.numberOfChannels > 1 ? decoded.getChannelData(1).slice() : left.slice();
    patch(id, { duration: decoded.duration, phase: 'loading' });

    if (mode !== 'demucs') { worker.current?.terminate(); worker.current = null; }
    if (!worker.current) worker.current = new Worker(new URL('./split.worker.ts', import.meta.url), { type: 'module' });
    const current = worker.current;
    current.onmessage = async ({ data }: MessageEvent<SplitResponse>) => {
      if (data.id !== id || jobRef.current?.id !== id) return;
      if (data.kind === 'error' || (data.kind === 'done' && mode !== 'demucs')) {
        current.terminate(); worker.current = null;
      }
      if (data.kind === 'loading') patch(id, { phase: 'loading', model: data.model });
      else if (data.kind === 'download') patch(id, { phase: 'download', loaded: data.loaded, total: data.total, model: data.model });
      else if (data.kind === 'ready') { startedAt.current = performance.now(); patch(id, { phase: 'working', device: data.device, done: 0, segments: undefined }); }
      else if (data.kind === 'progress') patch(id, { done: data.done, segments: data.total });
      else if (data.kind === 'done') {
        patch(id, { phase: 'saving' });
        const saved = await saveStems(key, mode, data.stems);
        if (jobRef.current?.id !== id) return;
        patch(id, {
          phase: 'done', cache: saved ? 'saved' : 'unavailable', device: data.device,
          seconds: data.seconds, stems: resultRows(mode, data.stems),
        });
      } else patch(id, { phase: 'error', error: data.error });
    };
    current.onerror = () => { patch(id, { phase: 'error', error: '分离失败，可能是内存不够。刷新页面后换一首短一点的试试。' }); current.terminate(); worker.current = null; };
    const request: SplitRequest = { id, left, right, mode };
    current.postMessage(request, [left.buffer, right.buffer]);
  }, [mode, patch, stopAudio, update]);

  function cancel() {
    source.current = null;
    worker.current?.terminate(); worker.current = null;
    stopAudio(); release(jobRef.current); update(null); setMessage('');
  }

  useEffect(() => () => {
    worker.current?.terminate(); audio.current?.pause(); release(jobRef.current); jobRef.current = null;
  }, []);

  // 分离时每秒刷新一次「还要多久」。
  const working = job?.phase === 'working';
  useEffect(() => {
    if (!working) return;
    const timer = setInterval(() => tick(n => n + 1), 1000);
    return () => clearInterval(timer);
  }, [working]);

  function toggle(stem: Stem, url: string) {
    if (playing === stem) { stopAudio(); return; }
    const position = audio.current?.currentTime ?? 0;
    audio.current?.pause();
    // 换一条听的时候接着刚才的位置放，方便对比。
    const next = new Audio(url);
    next.currentTime = position;
    next.onended = () => { if (audio.current === next) { audio.current = null; setPlaying(null); } };
    audio.current = next; setPlaying(stem);
    void next.play().catch(() => setPlaying(null));
  }

  const base = job?.name.replace(/\.[^.]+$/, '') ?? '';
  const fileName = (stem: Stem) => `${base} - ${LABELS[stem].name}.wav`;
  async function downloadAll() {
    if (!job?.stems || zipBusy) return;
    setZipBusy(true);
    try { await downloadZip(job.stems.map(({ stem, blob }) => ({ name: fileName(stem), blob })), `${base} - 分离.zip`); }
    catch { setMessage('打包失败，请单独下载。'); }
    finally { setZipBusy(false); }
  }

  const fraction = job?.phase === 'download' && job.total ? job.loaded! / job.total
    : job?.phase === 'working' && job.segments ? job.done! / job.segments : 0;
  const elapsed = (performance.now() - startedAt.current) / 1000;
  const remaining = job?.phase === 'working' && job.done && job.segments ? elapsed / job.done * (job.segments - job.done) : null;
  const active = job && !['done', 'error'].includes(job.phase);
  const stage = job?.mode === 'blend' && job.model ? (job.model.startsWith('Unwa') ? '1/2 · ' : '2/2 · ') : '';

  return (
    <div className="tool">
      <div className="panel">
        <div className="controls split-modes">
          <div className="segmented" role="group" aria-label="分离模式">
            {(Object.keys(MODES) as Mode[]).map(key => (
              <button key={key} aria-pressed={mode === key} disabled={Boolean(active) || zipBusy} onClick={() => setMode(key)}>{MODES[key].title}</button>
            ))}
          </div>
          <span aria-live="polite">{MODES[mode].detail}</span>
          {job && !active && job.mode !== mode && (
            <button className="link" disabled={zipBusy} onClick={() => source.current && void start([source.current])}>用{MODES[mode].title}重新分离</button>
          )}
        </div>
        <DropArea accept={ACCEPT} maxSize={MAX_FILE_SIZE} multiple={false} compact={Boolean(job)} disabled={Boolean(active) || zipBusy} onFiles={start}
          title="把一首歌拖到这里" hint="支持 MP3、FLAC、WAV、M4A 等，一次一首" compactTitle={active ? '正在分离…' : '换一首'} compactButton="选择文件" preview={<VocalSplitPreview />} inputLabel="选择一首歌" />

        {message && <p className="message" role="status">{message}</p>}

        {job && active && (
          <div className="progress" role="status">
            <div className="progress-label">
              <span>
                {stage}{job.phase === 'decoding' ? '正在读取…'
                  : job.phase === 'saving' ? '正在保存本机分轨…'
                  : job.phase === 'download' ? `正在下载 ${job.model ?? 'Demucs'} · ${modelSize(job.loaded ?? 0)} / ${modelSize(job.total ?? 0)}`
                  : job.phase === 'loading' ? `正在准备 ${job.model ?? '模型'}…`
                  : `正在分离（${job.device === 'webgpu' ? '显卡加速' : 'CPU'}）${remaining !== null ? `，本轮约剩 ${span(remaining)}` : ''}`}
              </span>
              <span>{fraction ? `${Math.round(fraction * 100)}%` : ''}</span>
            </div>
            <div className="bar"><span style={{ width: `${fraction * 100}%` }} /></div>
          </div>
        )}

        {job && (
          <section aria-label="分离结果">
            <div className="results-head">
              <span title={job.name} className="split-name">
                {MODES[job.mode].title} · {job.name}{job.duration ? ` · ${clock(job.duration)}` : ''}
                {job.seconds !== undefined && ` · 用时 ${span(job.seconds)}${job.device === 'webgpu' ? '（显卡加速）' : ''}`}
              </span>
              <div>
                <button className="link" onClick={cancel} disabled={zipBusy}>{active ? '取消' : '清空'}</button>
                {job.phase === 'done' && <button className="button" onClick={downloadAll} disabled={zipBusy}>{zipBusy ? '打包中…' : '全部下载'}</button>}
              </div>
            </div>
            {job.phase === 'error' && <p className="message"><span className="row-error">{job.error}</span></p>}
            {job.cache === 'hit' && <p className="message" role="status">已从本机缓存载入分轨。</p>}
            {job.cache === 'unavailable' && <p className="message" role="status">浏览器未能保存本次分轨，仍可试听和下载。</p>}
            {job.phase === 'done' && job.stems && (
              <ul className="rows">
                {job.stems.map(({ stem, blob, url }) => (
                  <li key={stem} className={'row' + (playing === stem ? ' playing' : '') + (stem === 'drums' ? ' split-minor' : '')}>
                    <button className="icon" onClick={() => toggle(stem, url)} aria-label={(playing === stem ? '暂停 ' : '试听 ') + LABELS[stem].name}>
                      {playing === stem ? <PiPauseFill size={15} /> : <PiPlayFill size={15} />}
                    </button>
                    <div className="row-text"><strong>{LABELS[stem].name}</strong><span>{LABELS[stem].note}</span></div>
                    <span className="row-meta optional">{formatSize(blob.size)}</span>
                    <a className="icon" href={url} download={fileName(stem)} aria-label={'下载 ' + LABELS[stem].name}><PiArrowDown size={16} /></a>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </div>

      <dl className="notes">
        <div><dt>自己唱</dt><dd>默认用「双模型」混合两次分离结果，尽量保留前奏和间奏。想更快试听，可以选「纯伴奏」。两种模式都导出伴奏和人声两条 24 位 WAV。</dd></div>
        <div><dt>单独取鼓和贝斯</dt><dd>选「多轨」，还能分别下载鼓、贝斯和其他乐器。电脑不支持 WebGPU 时，也可以用这个模式，CPU 处理会慢一些。</dd></div>
        <div><dt>本机处理</dt><dd>歌曲不会上传。模型按需下载，分轨和「跟唱录音」共用本机缓存，保留最近 5 次结果。同一浏览器里再选相同文件和模式，就能直接试听和下载。</dd></div>
      </dl>
      <p className="fine">
        纯伴奏和双模型使用 MelBand RoFormer（Unwa Inst V1 (E) Plus 和 <a href="https://huggingface.co/becruily/mel-band-roformer-instrumental" target="_blank" rel="noopener noreferrer">becruily Instrumental</a>）。
        多轨使用 Meta 的 <a href="https://github.com/facebookresearch/demucs" target="_blank" rel="noopener noreferrer">Demucs v4</a>（MIT），
        浏览器版本来自 <a href="https://github.com/timcsy/demucs-web" target="_blank" rel="noopener noreferrer">timcsy/demucs-web</a>（MIT），
        用 <a href="https://github.com/microsoft/onnxruntime" target="_blank" rel="noopener noreferrer">ONNX Runtime Web</a>（MIT）运行。模型文件从 Hugging Face 下载。
      </p>
    </div>
  );
}
