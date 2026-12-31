// @ts-check
import { projectUrl, withPageTokenHeaders } from '../canvas/project-path.mjs';

export const VOICE_STREAM_SAMPLE_RATE = 16_000;
export const VOICE_STREAM_DEFAULT_CHUNK_MS = 180;
export const VOICE_STREAM_DEFAULT_CHUNK_SAMPLES = Math.round((VOICE_STREAM_SAMPLE_RATE * VOICE_STREAM_DEFAULT_CHUNK_MS) / 1000);
// 默认最多在内存保留 5 分钟 16kHz 单声道原音，直至发送成功或显式清空
const DEFAULT_MAX_RETAINED_SAMPLES = VOICE_STREAM_SAMPLE_RATE * 60 * 5;
const MAX_FALLBACK_POST_SAMPLES = VOICE_STREAM_SAMPLE_RATE * 20;

function bytesToBase64(/** @type {any} */ bytes) {
  if (typeof (/** @type {any} */ (globalThis).Buffer) === 'function') {
    return (/** @type {any} */ (globalThis).Buffer).from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

export function float32ToBase64(/** @type {any} */ samples) {
  const src = samples instanceof Float32Array ? samples : Float32Array.from(samples || []);
  return bytesToBase64(new Uint8Array(src.buffer, src.byteOffset, src.byteLength));
}

export function int16ToBase64(/** @type {any} */ samples) {
  const src = samples instanceof Int16Array ? samples : Int16Array.from(samples || []);
  return bytesToBase64(new Uint8Array(src.buffer, src.byteOffset, src.byteLength));
}

export function encodeSamplesToBase64(/** @type {any} */ samples, format = 'pcm_s16le') {
  if (format === 'pcm_s16le') {
    if (samples instanceof Int16Array) return int16ToBase64(samples);
    const out = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i += 1) {
      const clamped = Math.max(-1, Math.min(1, samples[i] || 0));
      out[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    }
    return int16ToBase64(out);
  }
  return float32ToBase64(samples);
}

/** 合并同类型采样数组队列。 @param {any[]} chunks @param {string} chunkFormat */
function mergeTypedChunks(chunks, chunkFormat) {
  if (chunks.length === 1) return chunks[0];
  let total = 0;
  for (const part of chunks) total += part?.length || 0;
  const merged = chunkFormat === 'pcm_s16le' ? new Int16Array(total) : new Float32Array(total);
  let offset = 0;
  for (const part of chunks) {
    if (!part?.length) continue;
    merged.set(part, offset);
    offset += part.length;
  }
  return merged;
}

async function requestStreamApi(/** @type {any} */ subpath, /** @type {any} */ {
  method = 'GET',
  body,
  fetchImpl = globalThis.fetch,
  doc,
  baseUrl = '',
  signal,
} = {}) {
  const url = baseUrl ? `${baseUrl.replace(/\/+$/, '')}${subpath}` : projectUrl(subpath);
  const headers = withPageTokenHeaders(
    body !== undefined ? { 'Content-Type': 'application/json' } : {},
    doc,
  );
  const res = await fetchImpl(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal,
  });
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  if (!res.ok) {
    const err = /** @type {any} */ (new Error(payload?.message || `本地流式语音请求失败（HTTP ${res.status}）`));
    err.status = res.status;
    err.code = payload?.code || 'ASR_REQUEST_FAILED';
    throw err;
  }
  return payload;
}

export function fetchVoiceStreamStatus(/** @type {any} */ opts) {
  return requestStreamApi('/api/voice/stream/status', { ...opts, method: 'GET' });
}

export function prepareVoiceStreamRuntime(/** @type {any} */ opts) {
  return requestStreamApi('/api/voice/stream/prepare', { ...opts, method: 'POST', body: {} });
}

/** 将内存中尚未定稿的 PCM 通过新会话一次性送服务端 Pass-2 兜底定稿。 */
async function recoverBufferedPcmViaPass2(/** @type {any[]} */ chunks, /** @type {{ sampleRate: number, chunkFormat: string, fetchImpl: any, doc: any, baseUrl: string, signal?: AbortSignal }} */ opts) {
  if (!chunks.length) return { empty: true, text: '', isFinal: true, pass2: false };
  const merged = mergeTypedChunks(chunks, opts.chunkFormat);
  if (!merged.length) return { empty: true, text: '', isFinal: true, pass2: false };
  const { sampleRate, chunkFormat, fetchImpl, doc, baseUrl, signal } = opts;
  const started = await requestStreamApi('/api/voice/stream/session', { method: 'POST', body: { action: 'start', sampleRate, format: chunkFormat }, fetchImpl, doc, baseUrl, signal });
  const sid = started.sessionId;
  try {
    for (let off = 0; off < merged.length; off += MAX_FALLBACK_POST_SAMPLES) {
      const slice = merged.subarray(off, Math.min(merged.length, off + MAX_FALLBACK_POST_SAMPLES));
      await requestStreamApi('/api/voice/stream/session', { method: 'POST', body: { action: 'chunk', sessionId: sid, format: chunkFormat, audioBase64: encodeSamplesToBase64(slice, chunkFormat) }, fetchImpl, doc, baseUrl, signal });
    }
    return await requestStreamApi('/api/voice/stream/session', { method: 'POST', body: { action: 'finish', sessionId: sid }, fetchImpl, doc, baseUrl, signal });
  } catch (err) {
    void requestStreamApi('/api/voice/stream/session', { method: 'POST', body: { action: 'cancel', sessionId: sid }, fetchImpl, doc, baseUrl })
      .catch((/** @type {unknown} */ cancelErr) => { console.debug?.('[voice-stream] recovery-cancel', cancelErr); });
    throw err;
  }
}

/** @param {any} samples @param {string} chunkFormat */
function toTypedPcmSamples(samples, chunkFormat) {
  if (chunkFormat === 'pcm_s16le') {
    if (samples instanceof Int16Array) return new Int16Array(samples);
    const src = samples || [];
    const out = new Int16Array(src.length);
    for (let i = 0; i < src.length; i += 1) {
      const clamped = Math.max(-1, Math.min(1, src[i] || 0));
      out[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    }
    return out;
  }
  return samples instanceof Float32Array ? new Float32Array(samples) : Float32Array.from(samples || []);
}

/** 停顿切段执行器（顶层函数以控制工厂函数体量）。 @param {any} st @param {any} opts */
async function executeFinalizeSegment(st, { segmentId, signal } = {}) {
  await st.drainPending({ includeFinalize: false });
  const sessionId = st.activeSessionId;
  if (!sessionId) return { segmentId: segmentId || '', text: '', empty: true, pass2: false, isFinal: true };
  const buffered = st.segmentRetainedChunks;
  st.segmentRetainedChunks = [];
  st.lastPartialText = '';
  const { sampleRate, chunkFormat, fetchImpl, doc, baseUrl } = st.cfg;
  if (st.transientStreamError) {
    const prevErr = st.transientStreamError;
    st.transientStreamError = null;
    st.queuedChunks = [];
    try {
      const recovered = await recoverBufferedPcmViaPass2(buffered, { sampleRate, chunkFormat, fetchImpl, doc, baseUrl, signal });
      const reopened = await requestStreamApi('/api/voice/stream/session', { method: 'POST', body: { action: 'start', sampleRate, format: chunkFormat }, fetchImpl, doc, baseUrl, signal })
        .catch((/** @type {unknown} */ err) => { console.debug?.('[voice-stream] reopen', err); return null; });
      if (reopened?.sessionId) {
        if (st.activeSessionId === sessionId) {
          st.activeSessionId = reopened.sessionId;
        } else {
          void requestStreamApi('/api/voice/stream/session', { method: 'POST', body: { action: 'cancel', sessionId: reopened.sessionId }, fetchImpl, doc, baseUrl })
            .catch((/** @type {unknown} */ err) => { console.debug?.('[voice-stream] reopen-cancel', err); });
        }
      }
      const text = typeof recovered?.text === 'string' ? recovered.text.trim() : '';
      return { segmentId: segmentId || '', text, empty: Boolean(recovered?.empty || !text), pass2: Boolean(recovered?.pass2), isFinal: true };
    } catch {
      st.transientStreamError = prevErr;
      st.segmentRetainedChunks = buffered;
      return { segmentId: segmentId || '', text: '', empty: true, pass2: false, isFinal: true };
    }
  }
  const data = await requestStreamApi('/api/voice/stream/session', { method: 'POST', body: { action: 'finalize_segment', sessionId, segmentId }, fetchImpl, doc, baseUrl, signal });
  const text = typeof data?.text === 'string' ? data.text.trim() : '';
  const empty = Boolean(data?.empty || !text);
  return { ...data, segmentId: data?.segmentId || segmentId || '', text: empty ? '' : text, empty, isFinal: true };
}

/** 停录封口执行器。 @param {any} st @param {any} opts */
async function executeFinishStream(st, { signal } = {}) {
  await st.drainPending();
  const sessionId = st.activeSessionId;
  if (!sessionId) return { empty: true, text: '', isFinal: true };
  st.activeSessionId = null;
  st.queuedChunks = [];
  const buffered = st.segmentRetainedChunks;
  st.segmentRetainedChunks = [];
  const { sampleRate, chunkFormat, fetchImpl, doc, baseUrl, onEmpty, onFinal, onError } = st.cfg;
  try {
    let data;
    if (st.transientStreamError) {
      void requestStreamApi('/api/voice/stream/session', { method: 'POST', body: { action: 'cancel', sessionId }, fetchImpl, doc, baseUrl })
        .catch((/** @type {unknown} */ err) => { console.debug?.('[voice-stream] cancel-stale', err); });
      data = await recoverBufferedPcmViaPass2(buffered.length ? buffered : st.retainedChunks, { sampleRate, chunkFormat, fetchImpl, doc, baseUrl, signal });
      st.transientStreamError = null;
    } else {
      data = await requestStreamApi('/api/voice/stream/session', { method: 'POST', body: { action: 'finish', sessionId }, fetchImpl, doc, baseUrl, signal });
    }
    st.setStreaming(false);
    st.lastFailedSessionId = null;
    const text = typeof data?.text === 'string' ? data.text.trim() : '';
    const empty = Boolean(data?.empty || !text);
    if (empty) { onEmpty?.(data); onFinal?.('', { ...data, empty: true, text: '' }); return { ...data, empty: true, text: '', isFinal: true }; }
    onFinal?.(text, { ...data, empty: false, text });
    return { ...data, empty: false, text, isFinal: true };
  } catch (err) {
    st.lastFailedSessionId = sessionId;
    st.setStreaming(false);
    onError?.(err, { canRetry: st.retainedSampleCount > 0 });
    throw err;
  }
}

/**
 * 本地低延迟流式语音客户端（`pcm_s16le` + 单飞自动合并队列 + 按段 Pass-2 定稿 + 瞬态容错兜底）。
 */
export function createVoiceLocalStreamClient(/** @type {any} */ {
  fetchImpl = globalThis.fetch, doc = undefined, baseUrl = '', sampleRate = VOICE_STREAM_SAMPLE_RATE,
  chunkFormat = 'pcm_s16le', maxRetainedSamples = DEFAULT_MAX_RETAINED_SAMPLES,
  onPartial = undefined, onFinal = undefined, onEmpty = undefined, onError = undefined, onStatus = undefined,
} = {}) {
  /** @type {any} */
  const st = {
    activeSessionId: null, lastFailedSessionId: null, lastPartialText: '',
    retainedChunks: [], retainedSampleCount: 0, segmentRetainedChunks: [],
    isStreaming: false, queuedChunks: [], inflightDrain: null, inflightFinalize: null, transientStreamError: null,
    cfg: { fetchImpl, doc, baseUrl, sampleRate, chunkFormat, onPartial, onFinal, onEmpty, onError },
    setStreaming(/** @type {boolean} */ next) { st.isStreaming = next; onStatus?.(next ? 'listening' : 'idle'); },
    drainPending,
  };

  function resetRetainedBuffer() { st.retainedChunks = []; st.retainedSampleCount = 0; st.segmentRetainedChunks = []; }
  function retainSamples(/** @type {any} */ samples) {
    const arr = toTypedPcmSamples(samples, chunkFormat);
    if (arr.length === 0) return arr;
    const allowed = Math.min(arr.length, Math.max(0, maxRetainedSamples - st.retainedSampleCount));
    if (allowed > 0) {
      const slice = allowed === arr.length ? arr : arr.subarray(0, allowed);
      st.retainedChunks.push(slice); st.retainedSampleCount += allowed; st.segmentRetainedChunks.push(slice);
    }
    return arr;
  }
  const getRetainedAudio = () => (st.retainedSampleCount === 0 ? null : mergeTypedChunks(st.retainedChunks, chunkFormat));
  const hasRetryableAudio = () => st.retainedSampleCount > 0;
  const confirmSent = () => { resetRetainedBuffer(); st.lastPartialText = ''; st.transientStreamError = null; };

  async function start(/** @type {any} */ { clearRetained = true, signal } = {}) {
    if (st.activeSessionId) await cancel().catch((/** @type {unknown} */ err) => { console.debug?.('[voice-stream]', err); });
    else if (st.lastFailedSessionId) {
      const staleId = st.lastFailedSessionId; st.lastFailedSessionId = null;
      await requestStreamApi('/api/voice/stream/session', { method: 'POST', body: { action: 'cancel', sessionId: staleId }, fetchImpl, doc, baseUrl }).catch((/** @type {unknown} */ err) => { console.debug?.('[voice-stream]', err); });
    }
    if (clearRetained) resetRetainedBuffer(); else st.segmentRetainedChunks = [];
    st.queuedChunks = []; st.inflightDrain = null; st.transientStreamError = null; st.lastPartialText = '';
    const data = await requestStreamApi('/api/voice/stream/session', { method: 'POST', body: { action: 'start', sampleRate, format: chunkFormat }, fetchImpl, doc, baseUrl, signal });
    st.activeSessionId = data.sessionId;
    st.setStreaming(true);
    return data;
  }

  function startDrainLoop(/** @type {AbortSignal | undefined} */ signal) {
    if (st.inflightDrain) return st.inflightDrain;
    st.inflightDrain = (async () => {
      let lastRes = { empty: !st.lastPartialText, text: st.lastPartialText, isFinal: false };
      while (st.queuedChunks.length > 0 && st.activeSessionId && !st.transientStreamError) {
        const merged = mergeTypedChunks(st.queuedChunks.splice(0, st.queuedChunks.length), chunkFormat);
        if (!merged.length) continue;
        try {
          const data = await requestStreamApi('/api/voice/stream/session', { method: 'POST', body: { action: 'chunk', sessionId: st.activeSessionId, format: chunkFormat, audioBase64: encodeSamplesToBase64(merged, chunkFormat) }, fetchImpl, doc, baseUrl, signal });
          lastRes = data;
          if (typeof data?.text === 'string' && data.text !== st.lastPartialText) { st.lastPartialText = data.text; onPartial?.(data.text, data); }
        } catch (err) { st.transientStreamError = err; onError?.(err, { canRetry: hasRetryableAudio(), transient: true }); break; }
      }
      return lastRes;
    })().finally(() => {
      st.inflightDrain = null;
      if (st.queuedChunks.length > 0 && st.activeSessionId && !st.transientStreamError) void startDrainLoop(undefined);
    });
    return st.inflightDrain;
  }

  function pushAudioChunk(/** @type {any} */ samples, /** @type {any} */ { record = true, signal } = {}) {
    const copy = record ? retainSamples(samples) : toTypedPcmSamples(samples, chunkFormat);
    if (!st.activeSessionId) return Promise.reject(new Error('流式语音会话尚未启动'));
    if (copy.length === 0) return Promise.resolve({ empty: !st.lastPartialText, text: st.lastPartialText, isFinal: false });
    if (st.transientStreamError) return Promise.resolve({ empty: !st.lastPartialText, text: st.lastPartialText, isFinal: false, bufferedForPass2: true });
    st.queuedChunks.push(copy);
    return startDrainLoop(signal);
  }

  async function drainPending({ includeFinalize = true } = {}) {
    while (st.inflightDrain || (includeFinalize && st.inflightFinalize)) {
      if (st.inflightDrain) {
        await st.inflightDrain.catch((/** @type {unknown} */ err) => { console.debug?.('[voice-stream] drain', err); });
      }
      if (includeFinalize && st.inflightFinalize) {
        await st.inflightFinalize.catch((/** @type {unknown} */ err) => { console.debug?.('[voice-stream] finalize', err); });
      }
    }
    if (st.queuedChunks.length > 0 && st.activeSessionId && !st.transientStreamError) {
      await startDrainLoop(undefined).catch((/** @type {unknown} */ err) => { console.debug?.('[voice-stream] drain', err); });
      if (includeFinalize && st.inflightFinalize) {
        await drainPending({ includeFinalize });
      }
    }
  }

  function finalizeSegment(/** @type {any} */ opts) {
    const prev = st.inflightFinalize;
    const run = (async () => {
      if (prev) await prev.catch((/** @type {unknown} */ err) => { console.debug?.('[voice-stream] prev-finalize', err); });
      return await executeFinalizeSegment(st, opts);
    })();
    st.inflightFinalize = run;
    return run.finally(() => {
      if (st.inflightFinalize === run) st.inflightFinalize = null;
    });
  }
  const finish = (/** @type {any} */ opts) => executeFinishStream(st, opts);

  async function cancel() {
    const sessionId = st.activeSessionId || st.lastFailedSessionId;
    st.activeSessionId = null; st.lastFailedSessionId = null; st.queuedChunks = []; st.transientStreamError = null;
    st.setStreaming(false);
    if (!sessionId) return { status: 'cancelled', empty: true, text: '' };
    return await requestStreamApi('/api/voice/stream/session', { method: 'POST', body: { action: 'cancel', sessionId }, fetchImpl, doc, baseUrl })
      .catch((/** @type {unknown} */ err) => { console.debug?.('[voice-stream] cancel', err); return { status: 'cancelled', empty: true, text: '' }; });
  }

  async function retryLast(/** @type {any} */ { chunkSize = VOICE_STREAM_DEFAULT_CHUNK_SAMPLES, signal } = {}) {
    const snapshot = getRetainedAudio();
    if (!snapshot || snapshot.length === 0) throw new Error('没有可重转的暂存录音');
    const step = Math.max(160, Math.round(chunkSize));
    await start({ clearRetained: false, signal });
    try {
      for (let offset = 0; offset < snapshot.length; offset += step) {
        await pushAudioChunk(snapshot.subarray(offset, Math.min(snapshot.length, offset + step)), { record: false, signal });
      }
      return await finish({ signal });
    } catch (err) {
      await cancel().catch((/** @type {unknown} */ cancelErr) => { console.debug?.('[voice-stream]', cancelErr); });
      throw err;
    }
  }

  async function dispose() { await cancel(); resetRetainedBuffer(); st.lastPartialText = ''; }
  return { start, pushAudioChunk, finalizeSegment, finish, cancel, retryLast, confirmSent, hasRetryableAudio, getRetainedAudio, isStreaming: () => st.isStreaming, dispose };
}
