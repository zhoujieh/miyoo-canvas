// @ts-check
import {
  fontMimeFor,
  MAX_SNAPSHOT_FONT_BYTES,
  TRANSPARENT_PIXEL,
} from '@miyoo/schema/snapshot-css';
import { projectUrl, withPageTokenHeaders } from '../canvas/project-path.mjs';
import {
  createExternalImageCache,
  defaultBlobToDataUrl,
  VALID_DATA_IMAGE_RE,
} from './snapshot-capture.mjs';

export const SNAPSHOT_PRIORITIES = Object.freeze({
  SELECTED: 0,
  VISIBLE: 1,
  OTHER: 2,
});

export const DEFAULT_EXTERNAL_QUEUE_CONCURRENCY = 3;

const MAX_ASSET_CSS_CHARS = 2 * 1024 * 1024;
const MAX_ASSET_FONT_RESPONSE_BYTES = 1024 * 1024;

export function resolveSnapshotTaskPriority(/** @type {any} */ { selected = false, visible = false } = {}) {
  if (selected) return SNAPSHOT_PRIORITIES.SELECTED;
  if (visible) return SNAPSHOT_PRIORITIES.VISIBLE;
  return SNAPSHOT_PRIORITIES.OTHER;
}

function createSessionLruCache(/** @type {any} */ { limit = 128 } = {}) {
  const entries = new Map();
  return {
    get size() { return entries.size; },
    get(/** @type {any} */ key) {
      if (!entries.has(key)) return undefined;
      const value = entries.get(key);
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set(/** @type {any} */ key, /** @type {any} */ value) {
      if (!key || value === undefined) return;
      entries.delete(key);
      entries.set(key, value);
      while (entries.size > limit) {
        entries.delete(entries.keys().next().value);
      }
    },
    clear() {
      entries.clear();
    },
  };
}

function encodeBytesToBase64(/** @type {any} */ bytes) {
  const chunkSize = 8192;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function buildRequestHeaders(/** @type {any} */ pageToken) {
  if (typeof pageToken === 'string' && pageToken) {
    return { 'Content-Type': 'application/json', 'X-Miyoo-Page-Token': pageToken };
  }
  return withPageTokenHeaders({ 'Content-Type': 'application/json' });
}

/**
 * 全局外链资源队列（图片 + CSS + 字体共用）：
 * - ≤3 并发；
 * - 按任务优先级（选中 0 > 可见在场景 1 > 其他 2）+ 可见标记（visible 优先于非 visible）出队；
 * - 同 URL 在途合并（多个画板同时请求同一资源只发一次请求，高优先级后到可提升排队次序）；
 * - 引用计数取消：单个调用方取消立即脱离，仅当所有等待方均取消时才中断底层网络请求；
 * - 缓存：图片 256 项 / 30 分钟，CSS 与字体按会话 LRU；公网模式按 scope（viewerScope）隔离。
 */
export function createSnapshotExternalQueue(/** @type {any} */ {
  concurrency = DEFAULT_EXTERNAL_QUEUE_CONCURRENCY,
  imageCache = null,
  cssCacheLimit = 128,
  fontCacheLimit = 128,
  fetchFn = (/** @type {any[]} */ ...args) => /** @type {any} */ (fetch)(...args),
  blobToDataUrl = defaultBlobToDataUrl,
  imageEndpoint = () => projectUrl('/api/snapshot-image'),
  assetEndpoint = () => projectUrl('/api/snapshot-asset'),
  now = () => Date.now(),
} = {}) {
  const maxConcurrency = Number.isFinite(concurrency) && concurrency >= 1
    ? Math.trunc(concurrency)
    : DEFAULT_EXTERNAL_QUEUE_CONCURRENCY;
  const images = imageCache ?? createExternalImageCache({ limit: 256, ttlMs: 30 * 60_000, now });
  const cssCache = createSessionLruCache({ limit: cssCacheLimit });
  const fontCache = createSessionLruCache({ limit: fontCacheLimit });
  const inflight = new Map();
  /** @type {any[]} */
  const pending = [];
  let active = 0;
  let nextSeq = 0;

  const rankOf = (/** @type {any} */ priority, /** @type {any} */ visible) => {
    const p = Number.isFinite(priority) ? priority : SNAPSHOT_PRIORITIES.VISIBLE;
    return p * 2 + (visible === false ? 1 : 0);
  };

  function sortPending() {
    pending.sort((/** @type {any} */ a, /** @type {any} */ b) => a.rank - b.rank || a.seq - b.seq);
  }

  function removePending(/** @type {any} */ job) {
    const idx = pending.indexOf(job);
    if (idx !== -1) pending.splice(idx, 1);
  }

  function drain() {
    while (active < maxConcurrency && pending.length > 0) {
      const job = pending.shift();
      if (job.cancelled || job.waiters.size === 0) {
        inflight.delete(job.dedupKey);
        continue;
      }
      job.started = true;
      active += 1;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        inflight.delete(job.dedupKey);
        active = Math.max(0, active - 1);
        drain();
      };
      job.onAllCancelled = release;
      Promise.resolve()
        .then(() => job.execute(job.controller.signal))
        .then(
          (/** @type {any} */ result) => {
            release();
            if (job.cancelled) return;
            for (const waiter of [...job.waiters]) waiter.finish(result);
            job.waiters.clear();
          },
          () => {
            release();
            if (job.cancelled) return;
            for (const waiter of [...job.waiters]) waiter.finish(null);
            job.waiters.clear();
          },
        );
    }
  }

  function enqueueShared(/** @type {any} */ dedupKey, /** @type {any} */ execute, /** @type {any} */ { priority = SNAPSHOT_PRIORITIES.VISIBLE, visible = true, signal = null } = {}) {
    if (signal?.aborted) return Promise.resolve({ aborted: true });
    const rank = rankOf(priority, visible);
    let job = inflight.get(dedupKey);
    if (!job) {
      job = {
        dedupKey,
        rank,
        seq: ++nextSeq,
        started: false,
        cancelled: false,
        controller: new AbortController(),
        waiters: new Set(),
        onAllCancelled: null,
        execute,
      };
      inflight.set(dedupKey, job);
      pending.push(job);
      sortPending();
    } else if (!job.started && rank < job.rank) {
      job.rank = rank;
      sortPending();
    }

    return new Promise((/** @type {any} */ resolve) => {
      let settled = false;
      const waiter = {
        onAbort: null,
        finish(/** @type {any} */ value) {
          if (settled) return;
          settled = true;
          if (signal && waiter.onAbort) {
            signal.removeEventListener('abort', waiter.onAbort);
            waiter.onAbort = null;
          }
          resolve(value);
        },
      };
      if (signal) {
        /** @type {any} */ (waiter).onAbort = () => {
          job.waiters.delete(waiter);
          waiter.finish({ aborted: true });
          if (job.waiters.size === 0 && !job.cancelled) {
            job.cancelled = true;
            inflight.delete(job.dedupKey);
            if (!job.started) {
              removePending(job);
            } else {
              job.controller.abort();
              job.onAllCancelled?.();
            }
          }
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      job.waiters.add(waiter);
      drain();
    });
  }

  const scopedKey = (/** @type {any} */ scope, /** @type {any} */ url) => (scope ? `${scope}\0${url}` : url);
  const resolveUrl = (/** @type {any} */ target) => (typeof target === 'function' ? target() : target);

  async function fetchImage(/** @type {any} */ {
    boardId, url, priority = SNAPSHOT_PRIORITIES.VISIBLE, visible = true, signal = null,
    scope = '', endpoint = imageEndpoint, pageToken, decodeBlob = blobToDataUrl, doFetch = fetchFn, cache = images,
  } = {}) {
    if (!url || typeof url !== 'string') return { ok: false, dataUrl: TRANSPARENT_PIXEL };
    if (signal?.aborted) return { ok: false, aborted: true, dataUrl: TRANSPARENT_PIXEL };
    const cacheKey = scopedKey(scope, url);
    const cached = cache?.get?.(cacheKey);
    if (cached && VALID_DATA_IMAGE_RE.test(cached)) return { ok: true, dataUrl: cached, cached: true };
    const targetEndpoint = resolveUrl(endpoint);
    if (!targetEndpoint || typeof doFetch !== 'function') return { ok: false, dataUrl: TRANSPARENT_PIXEL };
    const result = await enqueueShared(`img\0${cacheKey}`, async (/** @type {any} */ sharedSignal) => {
      const response = await doFetch(targetEndpoint, {
        method: 'POST', credentials: 'same-origin', signal: sharedSignal,
        headers: buildRequestHeaders(pageToken), body: JSON.stringify({ boardId, url }),
      });
      if (!response?.ok) return { ok: false, dataUrl: TRANSPARENT_PIXEL };
      const blob = await response.blob();
      if (sharedSignal.aborted || !blob || blob.size <= 0) return { ok: false, dataUrl: TRANSPARENT_PIXEL };
      const candidate = await decodeBlob(blob);
      if (VALID_DATA_IMAGE_RE.test(candidate)) {
        cache?.set?.(cacheKey, candidate);
        return { ok: true, dataUrl: candidate };
      }
      return { ok: false, dataUrl: TRANSPARENT_PIXEL };
    }, { priority, visible, signal });
    if (!result || result.aborted) return { ok: false, aborted: Boolean(result?.aborted), dataUrl: TRANSPARENT_PIXEL };
    return result;
  }

  async function fetchCss(/** @type {any} */ {
    boardId, url, priority = SNAPSHOT_PRIORITIES.VISIBLE, visible = true, signal = null,
    scope = '', endpoint = assetEndpoint, pageToken, doFetch = fetchFn,
  } = {}) {
    if (!url || typeof url !== 'string') return { ok: false, css: null };
    if (signal?.aborted) return { ok: false, aborted: true, css: null };
    const cacheKey = scopedKey(scope, url);
    const cached = cssCache.get(cacheKey);
    if (typeof cached === 'string') return { ok: true, css: cached, cached: true };
    const targetEndpoint = resolveUrl(endpoint);
    if (!targetEndpoint || typeof doFetch !== 'function') return { ok: false, css: null };
    const result = await enqueueShared(`css\0${cacheKey}`, async (/** @type {any} */ sharedSignal) => {
      const response = await doFetch(targetEndpoint, {
        method: 'POST', credentials: 'same-origin', signal: sharedSignal,
        headers: buildRequestHeaders(pageToken), body: JSON.stringify({ boardId, url, kind: 'css' }),
      });
      if (!response?.ok) return { ok: false, css: null };
      const ct = (response.headers?.get?.('content-type') || '').toLowerCase();
      if (ct && !ct.includes('text/css') && !ct.includes('text/plain')) return { ok: false, css: null };
      const text = await response.text();
      if (sharedSignal.aborted || typeof text !== 'string' || text.length > MAX_ASSET_CSS_CHARS) return { ok: false, css: null };
      cssCache.set(cacheKey, text);
      return { ok: true, css: text };
    }, { priority, visible, signal });
    if (!result || result.aborted) return { ok: false, aborted: Boolean(result?.aborted), css: null };
    return result;
  }

  async function fetchFont(/** @type {any} */ {
    boardId, url, priority = SNAPSHOT_PRIORITIES.VISIBLE, visible = true, signal = null,
    scope = '', endpoint = assetEndpoint, pageToken, doFetch = fetchFn,
  } = {}) {
    if (!url || typeof url !== 'string') return { ok: false, dataUrl: null };
    if (signal?.aborted) return { ok: false, aborted: true, dataUrl: null };
    const cacheKey = scopedKey(scope, url);
    const cached = fontCache.get(cacheKey);
    if (cached) return { ...cached, cached: true };
    const targetEndpoint = resolveUrl(endpoint);
    if (!targetEndpoint || typeof doFetch !== 'function') return { ok: false, dataUrl: null };
    const result = await enqueueShared(`font\0${cacheKey}`, async (/** @type {any} */ sharedSignal) => {
      const response = await doFetch(targetEndpoint, {
        method: 'POST', credentials: 'same-origin', signal: sharedSignal,
        headers: buildRequestHeaders(pageToken), body: JSON.stringify({ boardId, url, kind: 'font' }),
      });
      if (!response?.ok) return { ok: false, dataUrl: null };
      const declared = Number(response.headers?.get?.('content-length'));
      if (Number.isFinite(declared) && declared > MAX_ASSET_FONT_RESPONSE_BYTES) return { ok: false, dataUrl: null };
      if (Number.isFinite(declared) && declared > MAX_SNAPSHOT_FONT_BYTES) {
        const tooBigEntry = { ok: false, tooBig: true, dataUrl: null };
        fontCache.set(cacheKey, tooBigEntry);
        return tooBigEntry;
      }
      const mime = fontMimeFor(url, response.headers?.get?.('content-type') || '');
      if (!mime) return { ok: false, dataUrl: null };
      const buffer = typeof response.arrayBuffer === 'function'
        ? await response.arrayBuffer()
        : (typeof response.blob === 'function' ? await (await response.blob()).arrayBuffer() : null);
      if (sharedSignal.aborted || !buffer || buffer.byteLength <= 0 || buffer.byteLength > MAX_ASSET_FONT_RESPONSE_BYTES) {
        return { ok: false, dataUrl: null };
      }
      if (buffer.byteLength > MAX_SNAPSHOT_FONT_BYTES) {
        const tooBigEntry = { ok: false, tooBig: true, dataUrl: null };
        fontCache.set(cacheKey, tooBigEntry);
        return tooBigEntry;
      }
      const dataUrl = `data:${mime};base64,${encodeBytesToBase64(new Uint8Array(buffer))}`;
      const okEntry = { ok: true, dataUrl };
      fontCache.set(cacheKey, okEntry);
      return okEntry;
    }, { priority, visible, signal });
    if (!result || result.aborted) return { ok: false, aborted: Boolean(result?.aborted), dataUrl: null };
    return result;
  }

  function clearPending() {
    for (const job of [...pending]) {
      job.cancelled = true;
      inflight.delete(job.dedupKey);
      for (const waiter of [...job.waiters]) waiter.finish({ aborted: true });
      job.waiters.clear();
    }
    pending.length = 0;
    for (const job of [...inflight.values()]) {
      job.cancelled = true;
      job.controller.abort();
      for (const waiter of [...job.waiters]) waiter.finish({ aborted: true });
      job.waiters.clear();
    }
    inflight.clear();
  }

  function clearCaches() {
    images.clear();
    cssCache.clear();
    fontCache.clear();
  }

  return {
    get activeCount() { return active; },
    get pendingCount() { return pending.length; },
    get maxConcurrency() { return maxConcurrency; },
    imageCache: images,
    fetchImage,
    fetchCss,
    fetchFont,
    clearCaches,
    clear() {
      clearPending();
      clearCaches();
    },
  };
}
