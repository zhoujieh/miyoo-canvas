// @ts-check
import { projectUrl, withPageTokenHeaders } from '../canvas/project-path.mjs';
import { VOICE_WAVE_BARS } from './voice-audio.mjs';
import { VOICE_STREAM_DEFAULT_CHUNK_MS, VOICE_STREAM_SAMPLE_RATE } from './voice-local-stream-client.mjs';

export const VOICE_PAUSE_POLISH_MS = 900;
export const VOICE_STATUS_CACHE_MS = 30_000;
export const MAX_VOICE_LOCKED_SEGMENTS = 32;
export const MAX_VOICE_LOCKED_SEGMENT_LEN = 500;

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const LEADING_PUNCT_RE = /^[，。、；：！？,.;:!?)）\]】…]/;
const SENTENCE_BOUNDARY_RE = /[。！？!?；;\n]/;

function needsSpaceBetween(/** @type {any} */ left, /** @type {any} */ right) {
  if (!left || !right) return false;
  if (/\s$/.test(left) || /^\s/.test(right)) return false;
  if (LEADING_PUNCT_RE.test(right)) return false;
  const lastChar = left[left.length - 1];
  const firstChar = right[0];
  if (CJK_RE.test(lastChar) && CJK_RE.test(firstChar)) return false;
  if (CJK_RE.test(lastChar) || CJK_RE.test(firstChar)) return false;
  return true;
}

/**
 * 判断本地语音运行时状态是否需要后台静默触发 `prepare` 下载（兼容 `#234` 的 `idle`+`!offlineReady` 与 `#235` 的 `not_installed`）。
 */
export function shouldTriggerRuntimePrepare(/** @type {any} */ status) {
  if (!status || typeof status !== 'object') return false;
  if (status.supported === false || status.state === 'unsupported') return false;
  if (status.state === 'not_installed') return true;
  return status.state === 'idle' && !status.offlineReady;
}

/**
 * 从会话累计转写文本中剥离已定稿消费的原始前缀，仅返回尚未定稿的新增片段（防止每次停顿后重复拼接前句）。
 */
export function extractUnconsumedTranscriptDelta(cumulativeText = '', consumedPrefix = '') {
  const full = typeof cumulativeText === 'string' ? cumulativeText.trim() : '';
  const consumed = typeof consumedPrefix === 'string' ? consumedPrefix.trim() : '';
  if (!full) return '';
  if (!consumed) return full;
  if (full.startsWith(consumed)) return full.slice(consumed.length).trimStart();
  let lcp = 0;
  const minLen = Math.min(full.length, consumed.length);
  while (lcp < minLen && full[lcp] === consumed[lcp]) lcp += 1;
  if (lcp > 0 && lcp >= Math.floor(consumed.length * 0.6)) {
    return full.slice(lcp).trimStart();
  }
  return full.length <= consumed.length ? '' : full.slice(consumed.length).trimStart();
}

/**
 * 合并已定稿文本与当前未定稿半句（中英混排智能间距，避免多余空格）。
 */
export function mergeConfirmedAndDraft(confirmedText = '', activeClause = '') {
  const confirmed = typeof confirmedText === 'string' ? confirmedText : '';
  const draft = typeof activeClause === 'string' ? activeClause : '';
  if (!confirmed) return draft;
  if (!draft) return confirmed;
  return needsSpaceBetween(confirmed, draft) ? `${confirmed} ${draft}` : `${confirmed}${draft}`;
}

/**
 * 在指定光标偏移处插入语音听写文本（缺省或越界时自动追加到末尾）。
 */
export function insertTextAtOffset(baseText = '', insertText = '', /** @type {any} */ offset = null) {
  const base = typeof baseText === 'string' ? baseText : '';
  const incoming = typeof insertText === 'string' ? insertText : '';
  if (!incoming) {
    const safeOffset = Number.isInteger(offset) && offset >= 0 && offset <= base.length ? offset : base.length;
    return { text: base, before: base.slice(0, safeOffset), after: base.slice(safeOffset), nextOffset: safeOffset };
  }
  const safeOffset = Number.isInteger(offset) && offset >= 0 && offset <= base.length ? offset : base.length;
  const rawBefore = base.slice(0, safeOffset);
  const rawAfter = base.slice(safeOffset);
  const prefix = mergeConfirmedAndDraft(rawBefore, incoming);
  const text = mergeConfirmedAndDraft(prefix, rawAfter);
  return { text, before: rawBefore, after: rawAfter, nextOffset: prefix.length };
}

/**
 * 构建音字同框双色渲染模型（支持光标位置中段续录时保留后文）。
 */
export function splitTextForInlineRender(finalText = '', activeClause = '', /** @type {any} */ insertOffset = null) {
  const base = typeof finalText === 'string' ? finalText : '';
  const draft = typeof activeClause === 'string' ? activeClause : '';
  if (!draft) {
    return { beforeText: base, draftText: '', afterText: '', combinedText: base, hasDraft: false };
  }
  const safeOffset = Number.isInteger(insertOffset) && insertOffset >= 0 && insertOffset <= base.length
    ? insertOffset
    : base.length;
  const rawBefore = base.slice(0, safeOffset);
  const rawAfter = base.slice(safeOffset);
  const leadGap = needsSpaceBetween(rawBefore, draft) ? ' ' : '';
  const tailGap = needsSpaceBetween(draft, rawAfter) ? ' ' : '';
  const draftDisplay = `${leadGap}${draft}${tailGap}`;
  return {
    beforeText: rawBefore,
    draftText: draftDisplay,
    afterText: rawAfter,
    combinedText: `${rawBefore}${draftDisplay}${rawAfter}`,
    hasDraft: Boolean(draft.trim()),
  };
}

/**
 * 从前后文本差异中提取用户手动编辑的片段并加入 `lockedSegments`，
 * 确保后续停顿顺句或提交整理绝不覆盖用户的手改内容。
 */
export function extractLockedSegmentOnManualEdit(prevText = '', nextText = '', /** @type {any} */ existingLocked = []) {
  const prev = typeof prevText === 'string' ? prevText : '';
  const next = typeof nextText === 'string' ? nextText : '';
  const baseList = Array.isArray(existingLocked) ? existingLocked.filter(s => typeof s === 'string' && s.trim()) : [];
  if (prev === next) return baseList;
  if (!next.trim()) return [];

  let prefixLen = 0;
  const minLen = Math.min(prev.length, next.length);
  while (prefixLen < minLen && prev[prefixLen] === next[prefixLen]) prefixLen += 1;

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen
    && prev[prev.length - 1 - suffixLen] === next[next.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  // 向两侧扩展至最近句子标点边界，使锁定片段既覆盖新增文字也保护删除后的语境
  let start = prefixLen;
  let end = next.length - suffixLen;
  while (start > 0 && !SENTENCE_BOUNDARY_RE.test(next[start - 1])) start -= 1;
  while (end < next.length && !SENTENCE_BOUNDARY_RE.test(next[end])) end += 1;

  const candidate = next.slice(start, end)
    .trim()
    .slice(0, MAX_VOICE_LOCKED_SEGMENT_LEN);
  if (!candidate) return baseList;

  // 剔除与新文本已不匹配的旧锁定片段，再追加最新手改片段并按最长优先去重
  const filtered = baseList.filter(seg => seg !== candidate && next.includes(seg));
  const merged = [...filtered, candidate]
    .filter((seg, idx, arr) => arr.indexOf(seg) === idx)
    .sort((a, b) => b.length - a.length)
    .slice(0, MAX_VOICE_LOCKED_SEGMENTS);
  return merged;
}

const NON_EDIT_KEYS = new Set([
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
  'Home', 'End', 'PageUp', 'PageDown', 'Tab',
  'Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Escape',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
]);

/**
 * 判断录音期间按键是否属于用户主动改字意图（命中即自动暂停收音，Enter/Esc/方向键不误停）。
 */
export function shouldAutoPauseOnKeyDown(/** @type {any} */ event) {
  if (!event || event.defaultPrevented) return false;
  const key = String(event.key ?? '');
  if (!key || NON_EDIT_KEYS.has(key)) return false;
  if (key === 'Enter' && !event.shiftKey) return false;
  if (event.metaKey || event.ctrlKey) {
    const lower = key.toLowerCase();
    return lower === 'v' || lower === 'x' || lower === 'z' || lower === 'y';
  }
  if (event.altKey) return false;
  if (key === 'Backspace' || key === 'Delete' || key === 'Enter') return true;
  return key.length === 1;
}

/**
 * 将任意采样率 Float32 PCM 线性重采样为目标采样率（默认 16kHz）。
 */
export function resamplePcmLinear(/** @type {any} */ samples, /** @type {any} */ sourceRate, targetRate = VOICE_STREAM_SAMPLE_RATE) {
  const src = samples instanceof Float32Array ? samples : Float32Array.from(samples || []);
  if (!src.length || !Number.isFinite(sourceRate) || sourceRate <= 0 || sourceRate === targetRate) {
    return src;
  }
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

/**
 * 创建本地流式语音与顺句小模型运行时协调器：
 * - 自动查询 `/api/voice/stream/status` 与 `/api/voice/polish/status`；
 * - 未安装时在后台静默触发 `prepare`，绝不阻塞用户也绝不弹报错；
 * - 公网评审模式完全禁用，直接返回 `unavailable`。
 */
export function createVoiceRuntimeCoordinator(/** @type {any} */ {
  fetchImpl = () => globalThis.fetch,
  doc = undefined,
  baseUrl = '',
  isPublicReview = false,
  cacheMs = VOICE_STATUS_CACHE_MS,
  now = () => Date.now(),
} = {}) {
  const resolveFetch = () => (typeof fetchImpl === 'function' ? fetchImpl() : fetchImpl);
  const resolveUrl = (/** @type {any} */ subpath) => (baseUrl ? `${baseUrl.replace(/\/+$/, '')}${subpath}` : projectUrl(subpath));
  const state = /** @type {Record<string, any>} */ ({
    stream: { status: null, fetchedAt: 0, prepareSent: false, inflight: null },
    polish: { status: null, fetchedAt: 0, prepareSent: false, inflight: null },
  });

  async function requestJson(/** @type {any} */ subpath, /** @type {any} */ { method = 'GET', body, signal } = {}) {
    const fn = resolveFetch();
    if (typeof fn !== 'function') return null;
    const headers = withPageTokenHeaders(
      body !== undefined ? { 'Content-Type': 'application/json' } : {},
      doc,
    );
    const res = await fn(resolveUrl(subpath), {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
    let payload = null;
    try { payload = await res.json(); } catch { payload = null; }
    if (!res.ok) return null;
    return payload;
  }

  function triggerPrepareSilently(/** @type {any} */ kind, /** @type {any} */ subpath) {
    const slot = state[kind];
    if (slot.prepareSent || isPublicReview) return;
    slot.prepareSent = true;
    void requestJson(subpath, { method: 'POST', body: {} })
      .then(payload => {
        if (payload && typeof payload === 'object') {
          slot.status = payload;
          slot.fetchedAt = now();
        }
      })
      .catch(() => {
        // 后台预热失败静默吞错，保留后续平滑重试机会
        slot.prepareSent = false;
      });
  }

  async function checkStatus(/** @type {any} */ kind, /** @type {any} */ statusPath, /** @type {any} */ preparePath, /** @type {any} */ { force = false, autoPrepare = true } = {}) {
    if (isPublicReview) return { state: 'unavailable', supported: false };
    const slot = state[kind];
    const age = now() - slot.fetchedAt;
    if (!force && slot.status && age < cacheMs) {
      if (autoPrepare && shouldTriggerRuntimePrepare(slot.status)) {
        triggerPrepareSilently(kind, preparePath);
      }
      return slot.status;
    }
    if (slot.inflight) return slot.inflight;
    slot.inflight = requestJson(statusPath, { method: 'GET' })
      .then(payload => {
        const next = payload && typeof payload === 'object' ? payload : { state: 'unavailable', supported: false };
        slot.status = next;
        slot.fetchedAt = now();
        if (autoPrepare && shouldTriggerRuntimePrepare(next)) {
          triggerPrepareSilently(kind, preparePath);
        }
        return next;
      })
      .catch((/** @type {unknown} */ err) => { console.debug?.("[voice-companion] probe", err); return { state: 'unavailable', supported: false }; })
      .finally(() => { slot.inflight = null; });
    return slot.inflight;
  }

  async function checkAndPrepareStream(/** @type {any} */ opts) {
    return checkStatus('stream', '/api/voice/stream/status', '/api/voice/stream/prepare', opts);
  }

  async function checkAndPreparePolish(/** @type {any} */ opts) {
    return checkStatus('polish', '/api/voice/polish/status', '/api/voice/polish/prepare', opts);
  }

  async function requestPolish(/** @type {any} */ { mode = 'pause', text = '', hotwords = [], lockedSegments = [], signal } = {}) {
    const raw = typeof text === 'string' ? text.trim() : '';
    if (!raw) return { ok: false, text: '', source: 'empty', degraded: true, runtimeState: 'idle' };
    if (isPublicReview) return { ok: false, text: raw, source: 'disabled', degraded: true, runtimeState: 'unavailable' };
    try {
      const payload = await requestJson('/api/voice/polish', {
        method: 'POST',
        body: {
          mode: mode === 'submit' ? 'submit' : 'pause',
          text: raw,
          hotwords: Array.isArray(hotwords) ? hotwords : [],
          lockedSegments: Array.isArray(lockedSegments) ? lockedSegments : [],
        },
        signal,
      });
      if (payload && typeof payload === 'object') {
        const runtimeState = typeof payload.runtimeState === 'string' ? payload.runtimeState : 'unknown';
        if (shouldTriggerRuntimePrepare({ state: runtimeState, offlineReady: runtimeState === 'ready' })) {
          triggerPrepareSilently('polish', '/api/voice/polish/prepare');
        }
        const polished = typeof payload.text === 'string' && payload.text.trim()
          ? payload.text.trim()
          : (typeof payload.summary === 'string' && payload.summary.trim() ? payload.summary.trim() : raw);
        return {
          ok: true,
          text: polished,
          source: payload.source || 'local-llm',
          degraded: Boolean(payload.degraded),
          runtimeState,
        };
      }
    } catch {
      // 网络或中止异常静默回退原文
    }
    return { ok: false, text: raw, source: 'fallback', degraded: true, runtimeState: 'unavailable' };
  }

  function resetCache() {
    state.stream = { status: null, fetchedAt: 0, prepareSent: false, inflight: null };
    state.polish = { status: null, fetchedAt: 0, prepareSent: false, inflight: null };
  }

  return {
    checkAndPrepareStream,
    checkAndPreparePolish,
    requestPolish,
    resetCache,
    getCachedStreamState: () => state.stream.status?.state ?? 'unknown',
    getCachedPolishState: () => state.polish.status?.state ?? 'unknown',
  };
}

/**
 * 创建 0.9s 停顿顺句防抖控制器：
 * - 带 `editVersion` 版本号保护，手动编辑/新语音到达后丢弃过期顺句回包，绝不覆盖用户改字；
 * - 顺句不可用或失败时仍将未定稿半句柔和转正定稿，确保体验连续顺畅。
 */
export function createPausePolishController(/** @type {any} */ {
  delayMs = VOICE_PAUSE_POLISH_MS,
  polishFn = null,
  getContext = () => ({}),
  onPolishingChange = null,
  onFinalize = null,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  let timer = /** @type {any} */ (null);
  let editVersion = 0;
  let pendingClause = '';
  let pendingRawSnapshot = '';

  function clearPendingTimer() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }

  function invalidate() {
    editVersion += 1;
    pendingClause = '';
    pendingRawSnapshot = '';
    clearPendingTimer();
    onPolishingChange?.(false);
  }

  function schedule(/** @type {any} */ clause, rawSnapshot = '') {
    const trimmed = typeof clause === 'string' ? clause.trim() : '';
    clearPendingTimer();
    pendingClause = trimmed;
    pendingRawSnapshot = typeof rawSnapshot === 'string' ? rawSnapshot.trim() : '';
    if (!trimmed) return;
    const capturedVersion = editVersion;
    timer = setTimer(() => {
      timer = null;
      const targetClause = pendingClause;
      const capturedRaw = pendingRawSnapshot;
      pendingClause = '';
      pendingRawSnapshot = '';
      if (!targetClause || capturedVersion !== editVersion) return;
      if (typeof polishFn !== 'function') {
        onFinalize?.(targetClause, { version: capturedVersion, source: 'raw', rawSnapshot: capturedRaw });
        return;
      }
      const ctx = getContext() || {};
      onPolishingChange?.(true);
      void Promise.resolve(polishFn({
        mode: 'pause',
        text: targetClause,
        hotwords: ctx.hotwords || [],
        lockedSegments: ctx.lockedSegments || [],
      }))
        .then(res => {
          if (capturedVersion !== editVersion) return;
          const nextText = typeof res?.text === 'string' && res.text.trim() ? res.text.trim() : targetClause;
          onFinalize?.(nextText, { version: capturedVersion, source: res?.source || 'polish', rawSnapshot: capturedRaw });
        })
        .catch(() => {
          if (capturedVersion !== editVersion) return;
          onFinalize?.(targetClause, { version: capturedVersion, source: 'fallback', rawSnapshot: capturedRaw });
        })
        .finally(() => {
          if (capturedVersion === editVersion) onPolishingChange?.(false);
        });
    }, delayMs);
  }

  function consumePending() {
    clearPendingTimer();
    const clause = pendingClause;
    pendingClause = '';
    pendingRawSnapshot = '';
    return clause;
  }

  return {
    schedule,
    invalidate,
    consumePending,
    getVersion: () => editVersion,
    hasPending: () => Boolean(timer !== null || pendingClause),
  };
}

/**
 * 启动 16kHz 单声道 PCM 实时采集（供本地 Zipformer 流式听写 + 声波可视化共用同一麦克风流）。
 * 通过静音 GainNode 驱动 ScriptProcessorNode，零回声啸叫；停止或取消时幂等释放全部音轨与 AudioContext。
 */
export async function startLocalStreamPcmCapture(/** @type {any} */ {
  onChunk,
  onLevels,
  onTrackEnded,
  targetSampleRate = VOICE_STREAM_SAMPLE_RATE,
  chunkMs = VOICE_STREAM_DEFAULT_CHUNK_MS,
} = {}) {
  const nav = typeof navigator !== 'undefined' ? navigator : null;
  if (!nav?.mediaDevices?.getUserMedia) {
    throw new Error('当前浏览器不支持麦克风采集');
  }
  const AudioCtx = typeof AudioContext !== 'undefined' ? AudioContext : /** @type {any} */ (globalThis).webkitAudioContext;
  if (!AudioCtx) {
    throw new Error('当前浏览器不支持 AudioContext');
  }

  const stream = await nav.mediaDevices.getUserMedia({ audio: true });
  let audioCtx = /** @type {any} */ (null);
  let source = /** @type {any} */ (null);
  let processor = /** @type {any} */ (null);
  let mutedGain = /** @type {any} */ (null);
  let rafId = /** @type {any} */ (null);
  let disposed = false;

  const chunkSamples = Math.max(160, Math.round((targetSampleRate * chunkMs) / 1000));
  let pcmQueue = /** @type {any[]} */ ([]);
  let pcmQueueLen = 0;

  function flushQueue(forceAll = false) {
    if (pcmQueueLen === 0) return;
    if (!forceAll && pcmQueueLen < chunkSamples) return;
    const merged = new Float32Array(pcmQueueLen);
    let offset = 0;
    for (const part of pcmQueue) {
      merged.set(part, offset);
      offset += part.length;
    }
    pcmQueue = [];
    pcmQueueLen = 0;
    let cursor = 0;
    while (cursor + chunkSamples <= merged.length) {
      onChunk?.(merged.slice(cursor, cursor + chunkSamples));
      cursor += chunkSamples;
    }
    if (cursor < merged.length) {
      if (forceAll) {
        onChunk?.(merged.slice(cursor));
      } else {
        const rest = merged.slice(cursor);
        pcmQueue.push(rest);
        pcmQueueLen = rest.length;
      }
    }
  }

  const handleTrackEnded = () => {
    if (!disposed) onTrackEnded?.();
  };

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (processor) {
      processor.onaudioprocess = null;
      try { processor.disconnect(); } catch { /* 清理忽略 */ }
      processor = null;
    }
    try { source?.disconnect(); } catch { /* 清理忽略 */ }
    try { mutedGain?.disconnect(); } catch { /* 清理忽略 */ }
    source = null;
    mutedGain = null;
    for (const track of stream.getTracks()) {
      track.removeEventListener?.('ended', handleTrackEnded);
      track.stop();
    }
    if (audioCtx) {
      const ctx = audioCtx;
      audioCtx = null;
      void ctx.close().catch((/** @type {unknown} */ err) => { console.debug?.("[voice-companion] close", err); });
    }
  }

  try {
    audioCtx = new AudioCtx();
    source = audioCtx.createMediaStreamSource(stream);

    if (typeof onLevels === 'function') {
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 64;
      analyser.smoothingTimeConstant = 0.72;
      source.connect(analyser);
      const freqData = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        if (disposed) return;
        analyser.getByteFrequencyData(freqData);
        const levels = [];
        const bucketSize = Math.max(1, Math.floor(freqData.length / VOICE_WAVE_BARS));
        for (let i = 0; i < VOICE_WAVE_BARS; i += 1) {
          let sum = 0;
          for (let j = 0; j < bucketSize; j += 1) sum += freqData[i * bucketSize + j] || 0;
          const avg = sum / (bucketSize * 255);
          levels.push(Math.max(0.18, Math.min(1, avg * 1.45 + 0.16)));
        }
        onLevels(levels);
        rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
    }

    if (typeof audioCtx.createScriptProcessor === 'function') {
      processor = audioCtx.createScriptProcessor(2048, 1, 1);
      mutedGain = audioCtx.createGain();
      mutedGain.gain.value = 0;
      processor.onaudioprocess = (/** @type {any} */ event) => {
        if (disposed) return;
        const input = event?.inputBuffer?.getChannelData?.(0);
        if (!input || !input.length) return;
        const resampled = resamplePcmLinear(input, audioCtx.sampleRate, targetSampleRate);
        pcmQueue.push(resampled);
        pcmQueueLen += resampled.length;
        flushQueue(false);
      };
      source.connect(processor);
      processor.connect(mutedGain);
      mutedGain.connect(audioCtx.destination);
    }

    for (const track of stream.getAudioTracks()) {
      track.addEventListener?.('ended', handleTrackEnded);
    }
  } catch (err) {
    dispose();
    throw err;
  }

  return {
    stop() {
      flushQueue(true);
      dispose();
    },
    cancel() {
      pcmQueue = [];
      pcmQueueLen = 0;
      dispose();
    },
    dispose,
  };
}
