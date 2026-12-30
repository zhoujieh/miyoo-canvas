// @ts-check
import { VOICE_WAVE_BARS } from './voice-audio.mjs';
import { VOICE_STREAM_DEFAULT_CHUNK_MS, VOICE_STREAM_SAMPLE_RATE } from './voice-local-stream-client.mjs';

const PCM_WORKLET_NAME = 'miyoo-voice-pcm-processor';
const PCM_WORKLET_SOURCE = `
class MiyooVoicePcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buf = [];
    this._len = 0;
    this.port.onmessage = (event) => {
      if (event && event.data === 'flush') {
        this._emit(true);
        this.port.postMessage({ type: 'flushed' });
      }
    };
  }
  _emit(force) {
    if (this._len === 0) return;
    if (!force && this._len < 1024) return;
    const out = new Float32Array(this._len);
    let offset = 0;
    for (let i = 0; i < this._buf.length; i += 1) {
      out.set(this._buf[i], offset);
      offset += this._buf[i].length;
    }
    this._buf = [];
    this._len = 0;
    this.port.postMessage({ type: 'pcm', samples: out }, [out.buffer]);
  }
  process(inputs) {
    const input = inputs && inputs[0] && inputs[0][0];
    if (input && input.length > 0) {
      const copy = new Float32Array(input.length);
      copy.set(input);
      this._buf.push(copy);
      this._len += copy.length;
      if (this._len >= 1024) this._emit(false);
    }
    return true;
  }
}
registerProcessor('${PCM_WORKLET_NAME}', MiyooVoicePcmProcessor);
`;

/** 将任意采样率 Float32 PCM 线性重采样为目标采样率（默认 16kHz）。 */
export function resamplePcmLinear(/** @type {any} */ samples, /** @type {any} */ sourceRate, targetRate = VOICE_STREAM_SAMPLE_RATE) {
  const src = samples instanceof Float32Array ? samples : Float32Array.from(samples || []);
  if (!src.length || !Number.isFinite(sourceRate) || sourceRate <= 0 || sourceRate === targetRate) return src;
  const ratio = sourceRate / targetRate;
  const outLength = Math.max(1, Math.round(src.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = src[idx] ?? 0;
    const b = src[Math.min(src.length - 1, idx + 1)] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

/** 挂接 128 帧 AudioWorkletNode（不支持时返回 null 交由上层回退 ScriptProcessorNode）。 @param {{ audioCtx: any, source: any, mutedGain: any, onSamples: (samples: Float32Array) => void, onFlushed: () => void }} opts */
async function attachPcmWorklet({ audioCtx, source, mutedGain, onSamples, onFlushed }) {
  if (typeof AudioWorkletNode !== 'function' || typeof audioCtx.audioWorklet?.addModule !== 'function' || typeof Blob !== 'function' || typeof URL?.createObjectURL !== 'function') {
    return null;
  }
  let workletUrl = null;
  try {
    workletUrl = URL.createObjectURL(new Blob([PCM_WORKLET_SOURCE], { type: 'application/javascript' }));
    await audioCtx.audioWorklet.addModule(workletUrl);
    const node = new AudioWorkletNode(audioCtx, PCM_WORKLET_NAME, { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
    node.port.onmessage = (/** @type {any} */ event) => {
      const msg = event?.data;
      if (msg?.type === 'pcm' && msg.samples instanceof Float32Array) onSamples(msg.samples);
      else if (msg?.type === 'flushed') onFlushed();
    };
    source.connect(node);
    node.connect(mutedGain);
    mutedGain.connect(audioCtx.destination);
    return { node, workletUrl };
  } catch {
    if (workletUrl) { try { URL.revokeObjectURL(workletUrl); } catch { /* 清理忽略 */ } }
    return null;
  }
}

/** 启动声波可视化 rAF 循环。 @param {any} audioCtx @param {any} source @param {(levels: number[]) => void} onLevels @param {() => boolean} isDisposed */
function startLevelAnalyser(audioCtx, source, onLevels, isDisposed) {
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 64;
  analyser.smoothingTimeConstant = 0.72;
  source.connect(analyser);
  const freqData = new Uint8Array(analyser.frequencyBinCount);
  let rafId = /** @type {any} */ (null);
  const tick = () => {
    if (isDisposed()) return;
    analyser.getByteFrequencyData(freqData);
    const levels = [];
    const bucketSize = Math.max(1, Math.floor(freqData.length / VOICE_WAVE_BARS));
    for (let i = 0; i < VOICE_WAVE_BARS; i += 1) {
      let sum = 0;
      for (let j = 0; j < bucketSize; j += 1) sum += freqData[i * bucketSize + j] || 0;
      levels.push(Math.max(0.18, Math.min(1, (sum / (bucketSize * 255)) * 1.45 + 0.16)));
    }
    onLevels(levels);
    rafId = requestAnimationFrame(tick);
  };
  rafId = requestAnimationFrame(tick);
  return () => { if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; } };
}

/**
 * 启动 16kHz 单声道 PCM 实时采集：
 * - 优先 `new AudioContext({ sampleRate: 16000 })` + `AudioWorkletNode`（128 帧=8ms，停录 `flush` 零残余）；
 * - 保持浏览器默认 WebRTC 音频处理，不支持 AudioWorklet 时优雅回退 `ScriptProcessorNode`。
 */
export async function startLocalStreamPcmCapture(/** @type {any} */ {
  onChunk, onLevels, onTrackEnded,
  targetSampleRate = VOICE_STREAM_SAMPLE_RATE,
  chunkMs = VOICE_STREAM_DEFAULT_CHUNK_MS,
} = {}) {
  const nav = typeof navigator !== 'undefined' ? navigator : null;
  if (!nav?.mediaDevices?.getUserMedia) throw new Error('当前浏览器不支持麦克风采集');
  const AudioCtx = typeof AudioContext !== 'undefined' ? AudioContext : /** @type {any} */ (globalThis).webkitAudioContext;
  if (!AudioCtx) throw new Error('当前浏览器不支持 AudioContext');

  const stream = await nav.mediaDevices.getUserMedia({ audio: true });
  let audioCtx = /** @type {any} */ (null);
  let source = /** @type {any} */ (null);
  let processor = /** @type {any} */ (null);
  let worklet = /** @type {{ node: any, workletUrl: string } | null} */ (null);
  let flushAckResolve = /** @type {(() => void) | null} */ (null);
  let mutedGain = /** @type {any} */ (null);
  let stopLevels = /** @type {(() => void) | null} */ (null);
  let disposed = false;

  const chunkSamples = Math.max(160, Math.round((targetSampleRate * chunkMs) / 1000));
  let pcmQueue = /** @type {Float32Array[]} */ ([]);
  let pcmQueueLen = 0;

  function flushQueue(forceAll = false) {
    if (pcmQueueLen === 0 || (!forceAll && pcmQueueLen < chunkSamples)) return;
    const merged = new Float32Array(pcmQueueLen);
    let offset = 0;
    for (const part of pcmQueue) { merged.set(part, offset); offset += part.length; }
    pcmQueue = [];
    pcmQueueLen = 0;
    let cursor = 0;
    while (cursor + chunkSamples <= merged.length) { onChunk?.(merged.slice(cursor, cursor + chunkSamples)); cursor += chunkSamples; }
    if (cursor < merged.length) {
      if (forceAll) onChunk?.(merged.slice(cursor));
      else { const rest = merged.slice(cursor); pcmQueue.push(rest); pcmQueueLen = rest.length; }
    }
  }

  const pushSamples = (/** @type {Float32Array} */ input) => {
    if (disposed || !input?.length) return;
    const rate = audioCtx?.sampleRate || targetSampleRate;
    const resampled = rate === targetSampleRate ? input : resamplePcmLinear(input, rate, targetSampleRate);
    pcmQueue.push(resampled);
    pcmQueueLen += resampled.length;
    flushQueue(false);
  };
  const handleTrackEnded = () => { if (!disposed) onTrackEnded?.(); };

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (flushAckResolve) { const done = flushAckResolve; flushAckResolve = null; done(); }
    stopLevels?.(); stopLevels = null;
    if (worklet) {
      try { worklet.node.port.onmessage = null; worklet.node.disconnect(); } catch { /* 清理忽略 */ }
      try { URL.revokeObjectURL(worklet.workletUrl); } catch { /* 清理忽略 */ }
      worklet = null;
    }
    if (processor) { processor.onaudioprocess = null; try { processor.disconnect(); } catch { /* 清理忽略 */ } processor = null; }
    try { source?.disconnect(); mutedGain?.disconnect(); } catch { /* 清理忽略 */ }
    source = null; mutedGain = null;
    for (const track of stream.getTracks()) { track.removeEventListener?.('ended', handleTrackEnded); track.stop(); }
    if (audioCtx) { const ctx = audioCtx; audioCtx = null; void ctx.close().catch((/** @type {unknown} */ err) => { console.debug?.('[voice-companion] close', err); }); }
  }

  try {
    try { audioCtx = new AudioCtx({ sampleRate: targetSampleRate }); } catch { audioCtx = new AudioCtx(); }
    source = audioCtx.createMediaStreamSource(stream);
    mutedGain = audioCtx.createGain();
    mutedGain.gain.value = 0;
    if (typeof onLevels === 'function') stopLevels = startLevelAnalyser(audioCtx, source, onLevels, () => disposed);
    worklet = await attachPcmWorklet({
      audioCtx, source, mutedGain, onSamples: pushSamples,
      onFlushed: () => { flushQueue(true); if (flushAckResolve) { const done = flushAckResolve; flushAckResolve = null; done(); } },
    });
    if (!worklet && typeof audioCtx.createScriptProcessor === 'function') {
      processor = audioCtx.createScriptProcessor(2048, 1, 1);
      processor.onaudioprocess = (/** @type {any} */ event) => {
        const input = event?.inputBuffer?.getChannelData?.(0);
        if (input?.length) pushSamples(input);
      };
      source.connect(processor);
      processor.connect(mutedGain);
      mutedGain.connect(audioCtx.destination);
    }
    for (const track of stream.getAudioTracks()) track.addEventListener?.('ended', handleTrackEnded);
  } catch (err) { dispose(); throw err; }

  async function stopAsync() {
    if (disposed) return;
    if (worklet) {
      await new Promise(resolve => {
        const timer = setTimeout(() => { flushAckResolve = null; resolve(undefined); }, 40);
        flushAckResolve = () => { clearTimeout(timer); resolve(undefined); };
        try { worklet?.node.port.postMessage('flush'); } catch { clearTimeout(timer); flushAckResolve = null; resolve(undefined); }
      });
    }
    flushQueue(true);
    dispose();
  }

  return {
    stop() { if (worklet) { try { worklet.node.port.postMessage('flush'); } catch { /* 忽略 */ } } flushQueue(true); dispose(); },
    stopAsync,
    cancel() { pcmQueue = []; pcmQueueLen = 0; dispose(); },
    dispose,
  };
}
