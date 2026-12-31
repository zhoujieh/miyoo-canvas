// @ts-check
import { projectUrl, withPageTokenHeaders } from '../lib/project-path.mjs';
import { mergeConfirmedAndDraft, splitTextForInlineRender } from '../lib/voice-inline-text.mjs';
import { VOICE_API } from './voice-api.mjs';
import { normalizeVoiceApiConfig, preferencesStore } from '../workspace/preferences.mjs';
import {
  VOICE_PAUSE_POLISH_MS,
  createPausePolishController,
  deterministicPausePolishClient,
  replaceFinalizedSegmentInText,
} from './voice-pause-polish.mjs';
import { resamplePcmLinear, startLocalStreamPcmCapture } from './voice-pcm-capture.mjs';

export {
  VOICE_PAUSE_POLISH_MS,
  createPausePolishController,
  deterministicPausePolishClient,
  mergeConfirmedAndDraft,
  replaceFinalizedSegmentInText,
  resamplePcmLinear,
  splitTextForInlineRender,
  startLocalStreamPcmCapture,
};
export const VOICE_STATUS_CACHE_MS = 30_000;
export const MAX_VOICE_LOCKED_SEGMENTS = 32;
export const MAX_VOICE_LOCKED_SEGMENT_LEN = 500;

const SENTENCE_BOUNDARY_RE = /[。！？!?；;\n]/;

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
  getVoiceApiConfig = () => preferencesStore?.getSnapshot()?.voiceApiConfig,
} = {}) {
  const resolveFetch = () => (typeof fetchImpl === 'function' ? fetchImpl() : fetchImpl);
  const resolveUrl = (/** @type {any} */ subpath) => (baseUrl ? `${baseUrl.replace(/\/+$/, '')}${subpath}` : projectUrl(subpath));
  const state = /** @type {Record<string, any>} */ ({
    stream: { status: null, fetchedAt: 0, prepareSent: false, inflight: null },
    polish: { status: null, fetchedAt: 0, prepareSent: false, inflight: null },
  });

  async function requestJson(/** @type {any} */ subpath, /** @type {any} */ { method = 'GET', body, signal, extraHeaders = {} } = {}) {
    const fn = resolveFetch();
    if (typeof fn !== 'function') return null;
    const headers = withPageTokenHeaders(
      { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...extraHeaders },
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
      if (autoPrepare && (shouldTriggerRuntimePrepare(slot.status) || (kind === 'polish' && slot.status.state === 'ready' && slot.status.running === false))) {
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
        if (autoPrepare && (shouldTriggerRuntimePrepare(next) || (kind === 'polish' && next.state === 'ready' && next.running === false))) {
          triggerPrepareSilently(kind, preparePath);
        }
        return next;
      })
      .catch((/** @type {unknown} */ err) => { console.debug?.("[voice-companion] probe", err); return { state: 'unavailable', supported: false }; })
      .finally(() => { slot.inflight = null; });
    return slot.inflight;
  }

  async function checkAndPrepareStream(/** @type {any} */ opts) {
    return checkStatus('stream', VOICE_API.streamStatus, VOICE_API.streamPrepare, opts);
  }

  async function checkAndPreparePolish(/** @type {any} */ opts) {
    return checkStatus('polish', VOICE_API.polishStatus, VOICE_API.polishPrepare, opts);
  }

  async function requestPolish(/** @type {any} */ { mode = 'pause', text = '', hotwords = [], lockedSegments = [], voiceAutoStructure = true, signal } = {}) {
    const raw = typeof text === 'string' ? text.trim() : '';
    if (!raw) return { ok: false, text: '', rawText: '', changed: false, tier: 'tier1', source: 'empty', degraded: true, runtimeState: 'idle' };
    if (isPublicReview) return { ok: false, text: raw, rawText: raw, changed: false, tier: 'deterministic-fallback', source: 'disabled', degraded: true, runtimeState: 'unavailable' };
    try {
      const cfg = normalizeVoiceApiConfig(typeof getVoiceApiConfig === 'function' ? getVoiceApiConfig() : null);
      /** @type {Record<string, string>} */ const extraHeaders = {};
      if (cfg.apiBaseUrl) extraHeaders['X-Miyoo-Voice-Api-Base-Url'] = cfg.apiBaseUrl;
      if (cfg.apiKey) extraHeaders['X-Miyoo-Voice-Api-Key'] = cfg.apiKey;
      if (cfg.model) extraHeaders['X-Miyoo-Voice-Model'] = cfg.model;
      const resolvedMode = mode === 'submit' || mode === 'stop' ? mode : 'pause';
      const payload = await requestJson(VOICE_API.polish, {
        method: 'POST',
        extraHeaders,
        body: {
          mode: resolvedMode,
          text: raw,
          hotwords: Array.isArray(hotwords) ? hotwords : [],
          lockedSegments: Array.isArray(lockedSegments) ? lockedSegments : [],
          voiceAutoStructure: voiceAutoStructure !== false,
        },
        signal,
      });
      if (payload && typeof payload === 'object') {
        const runtimeState = typeof payload.runtimeState === 'string' ? payload.runtimeState : 'unknown';
        if (shouldTriggerRuntimePrepare({ state: runtimeState, offlineReady: runtimeState === 'ready' })) {
          triggerPrepareSilently('polish', VOICE_API.polishPrepare);
        }
        const polished = typeof payload.text === 'string' && payload.text.trim()
          ? payload.text.trim()
          : (typeof payload.summary === 'string' && payload.summary.trim() ? payload.summary.trim() : raw);
        return {
          ok: true,
          text: polished,
          rawText: typeof payload.rawText === 'string' ? payload.rawText : raw,
          changed: typeof payload.changed === 'boolean' ? payload.changed : polished !== raw,
          tier: typeof payload.tier === 'string' ? payload.tier : 'tier1',
          source: payload.source || 'local-llm',
          degraded: Boolean(payload.degraded),
          guardrailTriggered: Boolean(payload.guardrailTriggered),
          runtimeState,
        };
      }
    } catch {
      // 网络或中止异常静默回退原文
    }
    return { ok: false, text: raw, rawText: raw, changed: false, tier: 'deterministic-fallback', source: 'fallback', degraded: true, runtimeState: 'unavailable' };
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

