// @ts-check
import { projectUrl, withPageTokenHeaders } from '../lib/project-path.mjs';
import { decodeAudioBlobToPcm16k } from './voice-audio.mjs';
import { VOICE_API } from './voice-api.mjs';

export const BROWSER_STT_WORKER_URL = '/ui/voice-stt-worker.js';
export const BROWSER_STT_IDLE_TTL_MS = 3 * 60 * 1000;
export const BROWSER_STT_TRANSCRIBE_TIMEOUT_MS = 45_000;
export const BROWSER_STT_POLL_INTERVAL_MS = 1000;

export const INITIAL_BROWSER_STT_STATUS = Object.freeze({
  enabled: false,
  state: 'not_installed', // 'not_installed' | 'downloading' | 'ready' | 'error'
  totalBytes: 0,
  downloadedBytes: 0,
  modelId: '',
  error: '',
});

export function normalizeBrowserSttStatus(/** @type {any} */ raw) {
  if (!raw || typeof raw !== 'object' || raw.enabled === false) {
    return INITIAL_BROWSER_STT_STATUS;
  }
  const state = raw.state === 'downloading' || raw.state === 'ready' || raw.state === 'error'
    ? raw.state
    : 'not_installed';
  const totalBytes = Number.isFinite(raw.totalBytes) && raw.totalBytes >= 0 ? Math.round(raw.totalBytes) : 0;
  const downloadedBytes = Number.isFinite(raw.downloadedBytes) && raw.downloadedBytes >= 0
    ? Math.min(totalBytes || Infinity, Math.round(raw.downloadedBytes))
    : 0;
  return {
    enabled: true,
    state,
    totalBytes,
    downloadedBytes,
    modelId: typeof raw.modelId === 'string' ? raw.modelId : '',
    error: typeof raw.error === 'string' ? raw.error : '',
  };
}

export function formatBrowserSttSize(/** @type {any} */ bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '240 MB';
  const mb = Math.round(bytes / (1024 * 1024));
  return `${Math.max(1, mb)} MB`;
}

export function computeBrowserSttPercent(/** @type {any} */ status) {
  if (!status || !status.totalBytes) return 0;
  return Math.max(0, Math.min(100, Math.round((status.downloadedBytes / status.totalBytes) * 100)));
}

export function describeBrowserSttStatus(/** @type {any} */ status) {
  const state = status?.state || 'not_installed';
  const sizeText = formatBrowserSttSize(status?.totalBytes);
  if (state === 'downloading') {
    const pct = computeBrowserSttPercent(status);
    return { detail: `下载中 ${pct}%`, actionLabel: '取消', actionKind: 'cancel' };
  }
  if (state === 'ready') {
    return { detail: `已就绪 · ${sizeText}`, actionLabel: '清理缓存', actionKind: 'clear' };
  }
  if (state === 'error') {
    return { detail: status?.error || '下载失败，请重试', actionLabel: '重试', actionKind: 'download' };
  }
  return { detail: `约 ${sizeText}（仅首次）`, actionLabel: '下载', actionKind: 'download' };
}

async function requestBrowserSttApi(/** @type {any} */ subpath, /** @type {any} */ { method = 'GET', fetchImpl = fetch, doc, signal } = {}) {
  const res = await fetchImpl(projectUrl(subpath), {
    method,
    headers: withPageTokenHeaders({}, doc),
    signal,
  });
  if (!res.ok) {
    let message = '离线语音模型请求失败';
    try {
      const data = await res.json();
      if (typeof data?.message === 'string' && data.message.trim()) {
        message = data.message.trim();
      }
    } catch { /* 非 JSON 错误体忽略 */ }
    throw new Error(message);
  }
  return normalizeBrowserSttStatus(await res.json());
}

export function fetchBrowserSttStatus(/** @type {any} */ opts) {
  return requestBrowserSttApi(VOICE_API.sttBrowserStatus, { ...opts, method: 'GET' });
}

export function startBrowserSttDownload(/** @type {any} */ opts) {
  return requestBrowserSttApi(VOICE_API.sttBrowserDownload, { ...opts, method: 'POST' });
}

export function cancelBrowserSttDownload(/** @type {any} */ opts) {
  return requestBrowserSttApi(VOICE_API.sttBrowserCancel, { ...opts, method: 'POST' });
}

export function clearBrowserSttCache(/** @type {any} */ opts) {
  return requestBrowserSttApi(VOICE_API.sttBrowserCache, { ...opts, method: 'DELETE' });
}

/**
 * 浏览器离线高清转写 Worker 管理器：
 * - 懒启动独立 Web Worker（零首屏开销）；
 * - 空闲 3 分钟自动 terminate 释放内存，下次录音按需重建；
 * - 支持 AbortSignal 随时中止推理并回收 Worker。
 */
export function createBrowserSttClient(/** @type {any} */ {
  workerFactory = () => new Worker(BROWSER_STT_WORKER_URL, { type: 'module' }),
  decodeAudio = decodeAudioBlobToPcm16k,
  idleTimeoutMs = BROWSER_STT_IDLE_TTL_MS,
  transcribeTimeoutMs = BROWSER_STT_TRANSCRIBE_TIMEOUT_MS,
  setTimeoutImpl = globalThis.setTimeout?.bind(globalThis),
  clearTimeoutImpl = globalThis.clearTimeout?.bind(globalThis),
} = {}) {
  let worker = /** @type {any} */ (null);
  let idleTimer = /** @type {any} */ (null);
  let nextReqId = 1;
  let pending = /** @type {any} */ (null);

  function clearIdleTimer() {
    if (idleTimer !== null) {
      clearTimeoutImpl?.(idleTimer);
      idleTimer = null;
    }
  }

  function terminateWorker() {
    clearIdleTimer();
    if (worker) {
      const current = worker;
      worker = null;
      current.onmessage = null;
      current.onerror = null;
      try { current.terminate?.(); } catch { /* 忽略已关闭 Worker */ }
    }
  }

  function scheduleIdleDispose() {
    clearIdleTimer();
    if (!worker || !Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return;
    idleTimer = setTimeoutImpl?.(() => {
      idleTimer = null;
      if (!pending) {
        terminateWorker();
      }
    }, idleTimeoutMs) ?? null;
  }

  function ensureWorker() {
    if (worker) return worker;
    const instance = workerFactory();
    instance.onmessage = (/** @type {any} */ event) => {
      const msg = event?.data;
      if (!msg || !pending || msg.id !== pending.id) return;
      const current = pending;
      pending = null;
      current.cleanup();
      scheduleIdleDispose();
      if (msg.type === 'result') {
        current.resolve(typeof msg.text === 'string' ? msg.text.trim() : '');
      } else {
        current.reject(new Error(msg.message || '浏览器离线转写失败'));
      }
    };
    instance.onerror = (/** @type {any} */ event) => {
      const current = pending;
      pending = null;
      terminateWorker();
      if (current) {
        current.cleanup();
        current.reject(new Error(event?.message || '离线语音 Worker 运行异常'));
      }
    };
    worker = instance;
    return worker;
  }

  async function transcribe(/** @type {any} */ audioBlob, /** @type {any} */ {
    assetBaseUrl = projectUrl(VOICE_API.sttBrowserAssetBase),
    language = 'auto',
    signal,
    timeoutMs = transcribeTimeoutMs,
  } = {}) {
    if (signal?.aborted) {
      throw new DOMException('已取消离线转写', 'AbortError');
    }
    if (pending) {
      throw new Error('已有进行中的离线转写任务');
    }
    clearIdleTimer();
    const pcm = await decodeAudio(audioBlob);
    if (signal?.aborted) {
      scheduleIdleDispose();
      throw new DOMException('已取消离线转写', 'AbortError');
    }
    const activeWorker = ensureWorker();
    const id = nextReqId;
    nextReqId += 1;

    return await new Promise((resolve, reject) => {
      let timeoutTimer = /** @type {any} */ (null);
      const cleanup = () => {
        signal?.removeEventListener?.('abort', onAbort);
        if (timeoutTimer !== null) {
          clearTimeoutImpl?.(timeoutTimer);
          timeoutTimer = null;
        }
      };
      const onAbort = () => {
        if (pending && pending.id === id) {
          pending = null;
        }
        cleanup();
        // 中止推理时立即销毁 Worker 以释放 CPU/内存，下次按需重建
        terminateWorker();
        reject(new DOMException('已取消离线转写', 'AbortError'));
      };
      const onTimeout = () => {
        timeoutTimer = null;
        if (!pending || pending.id !== id) return;
        pending = null;
        cleanup();
        // 超时后立即销毁 Worker，避免页面长期停留在处理中状态
        terminateWorker();
        reject(new Error('离线语音识别超时，请重试'));
      };
      pending = { id, resolve, reject, cleanup };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener?.('abort', onAbort, { once: true });
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timeoutTimer = setTimeoutImpl?.(onTimeout, timeoutMs) ?? null;
      }
      try {
        const transfer = pcm?.buffer instanceof ArrayBuffer ? [pcm.buffer] : [];
        activeWorker.postMessage({ type: 'transcribe', id, pcm, assetBaseUrl, language }, transfer);
      } catch (err) {
        pending = null;
        cleanup();
        terminateWorker();
        reject(err);
      }
    });
  }

  function dispose() {
    if (pending) {
      const current = pending;
      pending = null;
      current.cleanup();
      current.reject(new DOMException('离线语音 Worker 已销毁', 'AbortError'));
    }
    terminateWorker();
  }

  return {
    transcribe,
    dispose,
    isWorkerAlive: () => Boolean(worker),
  };
}

/**
 * 跨组件共享的离线语音模型状态 Store（供全局设置与语音评论链路同步状态与轮询进度）。
 */
export function createBrowserSttStore(/** @type {any} */ {
  fetchStatus = fetchBrowserSttStatus,
  startDownload = startBrowserSttDownload,
  cancelDownload = cancelBrowserSttDownload,
  clearCache = clearBrowserSttCache,
  pollIntervalMs = BROWSER_STT_POLL_INTERVAL_MS,
  setIntervalImpl = globalThis.setInterval?.bind(globalThis),
  clearIntervalImpl = globalThis.clearInterval?.bind(globalThis),
} = {}) {
  /** @type {any} */ let snapshot = INITIAL_BROWSER_STT_STATUS;
  let pollTimer = /** @type {any} */ (null);
  let pollInFlight = false;
  const listeners = new Set();

  function emit() {
    for (const listener of listeners) {
      listener();
    }
  }

  function stopPolling() {
    if (pollTimer !== null) {
      clearIntervalImpl?.(pollTimer);
      pollTimer = null;
    }
  }

  function ensurePolling() {
    if (snapshot.state !== 'downloading') {
      stopPolling();
      return;
    }
    if (pollTimer !== null) return;
    pollTimer = setIntervalImpl?.(() => {
      if (pollInFlight) return;
      pollInFlight = true;
      void fetchStatus()
        .then((/** @type {any} */ next) => setSnapshot(next))
        .catch((/** @type {unknown} */ err) => { console.debug?.("[voice-stt]", err); })
        .finally(() => { pollInFlight = false; });
    }, pollIntervalMs) ?? null;
  }

  function setSnapshot(/** @type {any} */ raw) {
    const next = normalizeBrowserSttStatus(raw);
    if (
      next.enabled === snapshot.enabled
      && next.state === snapshot.state
      && next.totalBytes === snapshot.totalBytes
      && next.downloadedBytes === snapshot.downloadedBytes
      && next.modelId === snapshot.modelId
      && next.error === snapshot.error
    ) {
      ensurePolling();
      return snapshot;
    }
    snapshot = next;
    ensurePolling();
    emit();
    return snapshot;
  }

  async function refresh() {
    const next = await fetchStatus();
    return setSnapshot(next);
  }

  async function download() {
    const next = await startDownload();
    return setSnapshot(next);
  }

  async function cancel() {
    const next = await cancelDownload();
    return setSnapshot(next);
  }

  async function clear() {
    const next = await clearCache();
    return setSnapshot(next);
  }

  function subscribe(/** @type {any} */ listener) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        stopPolling();
      }
    };
  }

  return {
    getSnapshot: () => snapshot,
    subscribe,
    hydrate: setSnapshot,
    refresh,
    download,
    cancel,
    clear,
    dispose: stopPolling,
  };
}

export const browserSttStore = createBrowserSttStore();
export const browserSttClient = createBrowserSttClient();
