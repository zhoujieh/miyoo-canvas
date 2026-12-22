/**
 * 快照冻结阶段在业务页 iframe 内的资源直连补全（页面级缓存，全部不带 Cookie 跨域直连）。
 * 读不到的资源由调用方登记占位，交给画布宿主经受控端点补全。
 */

import { fontMimeFor, MAX_SNAPSHOT_FONT_BYTES } from '@miyoo/schema/snapshot-css';

export { fontMimeFor };
export const DIRECT_FETCH_TIMEOUT_MS = 1500;
export const MAX_DIRECT_FONT_BYTES = MAX_SNAPSHOT_FONT_BYTES;
export const MAX_IMAGE_DIM = 1200;
const MAX_CSS_CHARS = 2 * 1024 * 1024;
const MAX_SNAPSHOT_SIDE = 2400;
const MAX_SNAPSHOT_PIXELS = 4 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 96;

/** 元素矩形是否与视口相交（首屏判定）。 */
export function isRectInViewport(rect, width, height) {
  if (!rect) return false;
  return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < height && rect.left < width;
}

/** 输出倍率：请求 1～2，最长边 ≤ 2400、总像素 ≤ 4M。 */
export function resolveSnapshotScale(width, height, requested) {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const wanted = Number.isFinite(requested) ? Math.min(2, Math.max(1, requested)) : 1;
  return Math.min(wanted, MAX_SNAPSHOT_SIDE / Math.max(w, h), Math.sqrt(MAX_SNAPSHOT_PIXELS / (w * h)));
}

/** 图片按「显示尺寸 × 2」缩放（最长边上限 1200，不放大）。 */
export function imageTargetSize(naturalW, naturalH, displayW, displayH) {
  if (!naturalW || !naturalH) return null;
  const displayLong = Math.max(displayW || 0, displayH || 0);
  const targetLong = Math.min(MAX_IMAGE_DIM, displayLong > 0 ? Math.ceil(displayLong * 2) : MAX_IMAGE_DIM);
  const scale = Math.min(1, targetLong / Math.max(naturalW, naturalH));
  return { width: Math.max(1, Math.round(naturalW * scale)), height: Math.max(1, Math.round(naturalH * scale)) };
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise(resolve => { timer = setTimeout(() => resolve(null), Math.max(0, ms)); }),
  ]).finally(() => clearTimeout(timer));
}

function remember(cache, key, factory) {
  if (cache.has(key)) return cache.get(key);
  const promise = Promise.resolve().then(factory).catch(() => null);
  cache.set(key, promise);
  while (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
  return promise;
}

function blobToDataUrl(blob) {
  return new Promise(resolve => {
    try {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    } catch {
      resolve(null);
    }
  });
}

/**
 * 页面级资源直连器：同一 URL 只请求一次（Promise 缓存），每次冻结按预算超时，不中断底层请求。
 */
export function createSnapshotAssetFetcher({ fetchImpl = (...args) => fetch(...args) } = {}) {
  const cssCache = new Map();
  const fontCache = new Map();
  const imageCache = new Map();
  const corsInit = { mode: 'cors', credentials: 'omit' };

  function fetchCss(href, budgetMs = DIRECT_FETCH_TIMEOUT_MS) {
    const pending = remember(cssCache, href, async () => {
      const response = await fetchImpl(href, corsInit);
      if (!response?.ok) return null;
      const type = (response.headers?.get?.('content-type') || '').toLowerCase();
      if (type && !type.includes('text/css') && !type.includes('text/plain')) return null;
      const text = await response.text();
      return typeof text === 'string' && text.length <= MAX_CSS_CHARS ? text : null;
    });
    return withTimeout(pending, Math.min(DIRECT_FETCH_TIMEOUT_MS, budgetMs));
  }

  /** 返回 { dataUrl } / { tooBig: true } / null。 */
  function fetchFont(url, { sameOrigin = false, budgetMs = DIRECT_FETCH_TIMEOUT_MS } = {}) {
    const pending = remember(fontCache, url, async () => {
      const response = await fetchImpl(url, sameOrigin ? { credentials: 'same-origin' } : corsInit);
      if (!response?.ok) return null;
      const declared = Number(response.headers?.get?.('content-length'));
      if (Number.isFinite(declared) && declared > MAX_DIRECT_FONT_BYTES) return { tooBig: true };
      const mime = fontMimeFor(url, response.headers?.get?.('content-type'));
      if (!mime) return null;
      const buffer = await response.arrayBuffer();
      if (!buffer || buffer.byteLength === 0) return null;
      if (buffer.byteLength > MAX_DIRECT_FONT_BYTES) return { tooBig: true };
      const dataUrl = await blobToDataUrl(new Blob([buffer], { type: mime }));
      return dataUrl ? { dataUrl } : null;
    });
    return withTimeout(pending, Math.min(DIRECT_FETCH_TIMEOUT_MS, budgetMs));
  }

  /** 跨域图片 CORS 直连后按显示尺寸 × 2 缩放为 WebP data URL；失败返回 null。 */
  function fetchImage(url, { displayW = 0, displayH = 0, budgetMs = DIRECT_FETCH_TIMEOUT_MS } = {}) {
    const pendingBlob = remember(imageCache, url, async () => {
      const response = await fetchImpl(url, corsInit);
      if (!response?.ok) return null;
      const blob = await response.blob();
      return blob && blob.size > 0 && /^image\//i.test(blob.type || 'image/') ? blob : null;
    });
    return withTimeout(pendingBlob.then(async blob => {
      if (!blob || typeof createImageBitmap !== 'function') return null;
      const bitmap = await createImageBitmap(blob);
      try {
        const size = imageTargetSize(bitmap.width, bitmap.height, displayW, displayH);
        if (!size) return null;
        const canvas = document.createElement('canvas');
        canvas.width = size.width;
        canvas.height = size.height;
        canvas.getContext('2d').drawImage(bitmap, 0, 0, size.width, size.height);
        return canvas.toDataURL('image/webp', 0.85);
      } finally {
        bitmap.close?.();
      }
    }).catch(() => null), Math.min(DIRECT_FETCH_TIMEOUT_MS, budgetMs));
  }

  return { fetchCss, fetchFont, fetchImage };
}
