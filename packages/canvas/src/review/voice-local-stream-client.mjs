// @ts-check
import { projectUrl, withPageTokenHeaders } from '../canvas/project-path.mjs';

export const VOICE_STREAM_SAMPLE_RATE = 16_000;
export const VOICE_STREAM_DEFAULT_CHUNK_MS = 180;
export const VOICE_STREAM_DEFAULT_CHUNK_SAMPLES = Math.round((VOICE_STREAM_SAMPLE_RATE * VOICE_STREAM_DEFAULT_CHUNK_MS) / 1000);
// 默认最多在内存保留 5 分钟 16kHz 单声道原音，直至发送成功或显式清空
const DEFAULT_MAX_RETAINED_SAMPLES = VOICE_STREAM_SAMPLE_RATE * 60 * 5;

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

export function encodeSamplesToBase64(/** @type {any} */ samples, format = 'pcm_f32le') {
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

/**
 * 本地低延迟流式语音客户端：
 * - 增量推送 PCM 音频分片，在 0.2s 级节奏持续回调 `onPartial(text)` / `onFinal(text)`；
 * - 最近一次录音原音始终保留在内存中直至调用 `confirmSent()`，遇瞬态异常可调用 `retryLast()` 重转避免用户重说。
 */
export function createVoiceLocalStreamClient(/** @type {any} */ {
  fetchImpl = globalThis.fetch,
  doc = undefined,
  baseUrl = '',
  sampleRate = VOICE_STREAM_SAMPLE_RATE,
  chunkFormat = 'pcm_f32le',
  maxRetainedSamples = DEFAULT_MAX_RETAINED_SAMPLES,
  onPartial = undefined,
  onFinal = undefined,
  onEmpty = undefined,
  onError = undefined,
  onStatus = undefined,
} = {}) {
  let activeSessionId = /** @type {any} */ (null);
  let lastFailedSessionId = /** @type {any} */ (null);
  let lastPartialText = '';
  let retainedChunks = /** @type {any[]} */ ([]);
  let retainedSampleCount = 0;
  let isStreaming = false;
  let pendingChain = Promise.resolve();

  function setStreaming(/** @type {any} */ next) {
    isStreaming = next;
    onStatus?.(next ? 'listening' : 'idle');
  }

  function resetRetainedBuffer() {
    retainedChunks = [];
    retainedSampleCount = 0;
  }

  function toTypedSamples(/** @type {any} */ samples) {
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

  function retainSamples(/** @type {any} */ samples) {
    const arr = toTypedSamples(samples);
    if (arr.length === 0) return arr;
    if (retainedSampleCount + arr.length > maxRetainedSamples) {
      const allowed = Math.max(0, maxRetainedSamples - retainedSampleCount);
      if (allowed > 0) {
        retainedChunks.push(arr.subarray(0, allowed));
        retainedSampleCount += allowed;
      }
      return arr;
    }
    retainedChunks.push(arr);
    retainedSampleCount += arr.length;
    return arr;
  }

  function getRetainedAudio() {
    if (retainedSampleCount === 0) return null;
    const merged = chunkFormat === 'pcm_s16le'
      ? new Int16Array(retainedSampleCount)
      : new Float32Array(retainedSampleCount);
    let offset = 0;
    for (const chunk of retainedChunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    return merged;
  }

  function hasRetryableAudio() {
    return retainedSampleCount > 0;
  }

  function confirmSent() {
    resetRetainedBuffer();
    lastPartialText = '';
  }

  async function start(/** @type {any} */ { clearRetained = true, signal } = {}) {
    if (activeSessionId) {
      await cancel().catch((/** @type {unknown} */ err) => { console.debug?.("[voice-stream]", err); });
    } else if (lastFailedSessionId) {
      const staleId = lastFailedSessionId;
      lastFailedSessionId = null;
      await requestStreamApi('/api/voice/stream/session', {
        method: 'POST',
        body: { action: 'cancel', sessionId: staleId },
        fetchImpl,
        doc,
        baseUrl,
      }).catch((/** @type {unknown} */ err) => { console.debug?.("[voice-stream]", err); });
    }
    if (clearRetained) {
      resetRetainedBuffer();
    }
    lastPartialText = '';
    const data = await requestStreamApi('/api/voice/stream/session', {
      method: 'POST',
      body: { action: 'start', sampleRate, format: chunkFormat },
      fetchImpl,
      doc,
      baseUrl,
      signal,
    });
    activeSessionId = data.sessionId;
    pendingChain = Promise.resolve();
    setStreaming(true);
    return data;
  }

  function pushAudioChunk(/** @type {any} */ samples, /** @type {any} */ { record = true, signal } = {}) {
    const copy = record ? retainSamples(samples) : (samples instanceof Float32Array ? samples : Float32Array.from(samples || []));
    const task = pendingChain.then(async () => {
      if (!activeSessionId) {
        throw new Error('流式语音会话尚未启动');
      }
      if (copy.length === 0) return { empty: !lastPartialText, text: lastPartialText, isFinal: false };
      const data = await requestStreamApi('/api/voice/stream/session', {
        method: 'POST',
        body: {
          action: 'chunk',
          sessionId: activeSessionId,
          format: chunkFormat,
          audioBase64: encodeSamplesToBase64(copy, chunkFormat),
        },
        fetchImpl,
        doc,
        baseUrl,
        signal,
      });
      if (typeof data?.text === 'string' && data.text !== lastPartialText) {
        lastPartialText = data.text;
        onPartial?.(data.text, data);
      }
      return data;
    }).catch(err => {
      onError?.(err, { canRetry: hasRetryableAudio() });
      throw err;
    });
    pendingChain = task.catch((/** @type {unknown} */ err) => { console.debug?.("[voice-stream]", err); });
    return task;
  }

  async function finish(/** @type {any} */ { signal } = {}) {
    await pendingChain;
    const sessionId = activeSessionId;
    if (!sessionId) {
      return { empty: true, text: '', isFinal: true };
    }
    activeSessionId = null;
    try {
      const data = await requestStreamApi('/api/voice/stream/session', {
        method: 'POST',
        body: { action: 'finish', sessionId },
        fetchImpl,
        doc,
        baseUrl,
        signal,
      });
      setStreaming(false);
      lastFailedSessionId = null;
      const text = typeof data?.text === 'string' ? data.text.trim() : '';
      const empty = Boolean(data?.empty || !text);
      if (empty) {
        onEmpty?.(data);
        onFinal?.('', { ...data, empty: true, text: '' });
        return { ...data, empty: true, text: '', isFinal: true };
      }
      onFinal?.(text, { ...data, empty: false, text });
      return { ...data, empty: false, text, isFinal: true };
    } catch (err) {
      // 转写失败时保留原音在内存，供用户直接点击重转避免重说，并记录待回收会话 ID
      lastFailedSessionId = sessionId;
      setStreaming(false);
      onError?.(err, { canRetry: hasRetryableAudio() });
      throw err;
    }
  }

  async function cancel() {
    const sessionId = activeSessionId || lastFailedSessionId;
    activeSessionId = null;
    lastFailedSessionId = null;
    setStreaming(false);
    if (!sessionId) return { status: 'cancelled', empty: true, text: '' };
    return await requestStreamApi('/api/voice/stream/session', {
      method: 'POST',
      body: { action: 'cancel', sessionId },
      fetchImpl,
      doc,
      baseUrl,
    }).catch((/** @type {unknown} */ err) => { console.debug?.("[voice-stream] cancel", err); return { status: 'cancelled', empty: true, text: '' }; });
  }

  async function retryLast(/** @type {any} */ { chunkSize = VOICE_STREAM_DEFAULT_CHUNK_SAMPLES, signal } = {}) {
    const snapshot = getRetainedAudio();
    if (!snapshot || snapshot.length === 0) {
      throw new Error('没有可重转的暂存录音');
    }
    const step = Math.max(160, Math.round(chunkSize));
    await start({ clearRetained: false, signal });
    try {
      for (let offset = 0; offset < snapshot.length; offset += step) {
        const slice = snapshot.subarray(offset, Math.min(snapshot.length, offset + step));
        await pushAudioChunk(slice, { record: false, signal });
      }
      return await finish({ signal });
    } catch (err) {
      await cancel().catch((/** @type {unknown} */ err) => { console.debug?.("[voice-stream]", err); });
      throw err;
    }
  }

  async function dispose() {
    await cancel();
    resetRetainedBuffer();
    lastPartialText = '';
  }

  return {
    start,
    pushAudioChunk,
    finish,
    cancel,
    retryLast,
    confirmSent,
    hasRetryableAudio,
    getRetainedAudio,
    isStreaming: () => isStreaming,
    dispose,
  };
}
