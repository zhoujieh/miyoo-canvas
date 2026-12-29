// @ts-check
import { readPageToken, withPageTokenHeaders } from '../canvas/project-path.mjs';
export { readPageToken };

export const TRANSPARENT_PIXEL =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

export const PAGE_CHANGE_REASONS = Object.freeze(['initial', 'route', 'auth', 'load', 'storage', 'safe-area', 'font']);
const PAGE_CHANGE_SET = new Set(PAGE_CHANGE_REASONS);
export const VALID_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/=]+$/i;
const VALID_TOKEN_RE = /^data:miyoo-snapshot-img-\d+-[a-f0-9]{16}$/;
const MAX_EXTERNAL_IMAGES = 32;
const MAX_IMAGE_DIM = 1200;
const ALLOWED_SNAPSHOT_MIMES = new Set(['image/webp', 'image/png', 'image/jpeg', 'image/gif', 'image/avif']);
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const MAX_SNAPSHOT_SVG_CHARS = 12 * 1024 * 1024;
const MAX_SNAPSHOT_RESOLVED_SVG_CHARS = 32 * 1024 * 1024;
const MAX_SNAPSHOT_DIM = 4096;
const MAX_SNAPSHOT_PIXELS = 4 * 1024 * 1024;

/**
 * In-memory LRU + TTL cache for downscaled external snapshot image data URLs.
 * Never persisted to disk and holds only public unauthenticated raster images.
 */
export function createExternalImageCache(/** @type {any} */ { limit = 256, ttlMs = 30 * 60_000, now = () => Date.now() } = {}) {
  const entries = new Map();
  return {
    get size() { return entries.size; },
    get(/** @type {any} */ url) {
      const entry = entries.get(url);
      if (!entry) return null;
      if (now() - entry.time >= ttlMs) {
        entries.delete(url);
        return null;
      }
      entries.delete(url);
      entries.set(url, entry);
      return entry.dataUrl;
    },
    set(/** @type {any} */ url, /** @type {any} */ dataUrl) {
      if (!url || !dataUrl) return;
      entries.delete(url);
      entries.set(url, { dataUrl, time: now() });
      while (entries.size > limit) {
        entries.delete(entries.keys().next().value);
      }
    },
    clear() { entries.clear(); },
  };
}

/**
 * 快照冻结调度器：
 * - 就绪或页面级变化（initial / route / auth / load / storage / safe-area）后，等待页面稳定（连续 600ms 无脏信号，最多 3s）冻结一次；
 * - 稳定冻结完成后，普通 dom / image / font 变化仅记脏，不触发定时重拍，留待离场（flush）时冻结一次；
 * - warm 保活期忽略普通 dom 变化（轮播、倒计时不记脏、不重拍）。
 */
export function createSnapshotCaptureScheduler(/** @type {any} */ {
  settleMs = 600,
  initialDelayMs,
  debounceMs,
  maxWaitMs = 3000,
  mode: initialMode = 'live',
  shouldRecaptureOnResource = null,
  capture,
  schedule = (/** @type {any} */ fn, /** @type {any} */ ms) => setTimeout(fn, ms),
  cancel = (/** @type {any} */ id) => clearTimeout(id),
} = {}) {
  const quietMs = Number.isFinite(debounceMs)
    ? Math.max(0, debounceMs)
    : (Number.isFinite(initialDelayMs) ? Math.max(0, initialDelayMs) : Math.max(0, settleMs));
  const initialQuietMs = Number.isFinite(initialDelayMs) ? Math.max(0, initialDelayMs) : quietMs;
  const capWaitMs = Math.max(quietMs, Number.isFinite(maxWaitMs) ? maxWaitMs : 3000);

  let currentMode = initialMode === 'warm' ? 'warm' : 'live';
  let dirtyRevision = 0;
  let capturedRevision = 0;
  let settleCycleActive = false;
  let pendingPageChangeWhileInFlight = false;
  /** @type {any} */
  let inFlight = null;
  let inFlightRevision = 0;
  /** @type {any} */
  let settleTimer = null;
  /** @type {any} */
  let maxWaitTimer = null;
  let disposed = false;

  function clearTimers() {
    if (settleTimer !== null) {
      cancel(settleTimer);
      settleTimer = null;
    }
    if (maxWaitTimer !== null) {
      cancel(maxWaitTimer);
      maxWaitTimer = null;
    }
  }

  function scheduleSettleTimers(isInitial = false) {
    if (disposed || inFlight || !settleCycleActive) return;
    const delay = isInitial ? initialQuietMs : quietMs;
    if (settleTimer !== null) cancel(settleTimer);
    settleTimer = schedule(() => {
      settleTimer = null;
      void runCapture({ departure: false });
    }, delay);
    if (maxWaitTimer === null) {
      maxWaitTimer = schedule(() => {
        maxWaitTimer = null;
        void runCapture({ departure: false });
      }, Math.max(capWaitMs, delay));
    }
  }

  function runCapture(/** @type {any} */ meta = {}) {
    if (disposed) return Promise.resolve(false);
    if (inFlight) return inFlight;
    if (dirtyRevision <= capturedRevision) {
      settleCycleActive = false;
      clearTimers();
      return Promise.resolve(false);
    }
    clearTimers();
    settleCycleActive = false;
    const targetRev = dirtyRevision;
    inFlightRevision = targetRev;
    let raw;
    try {
      raw = Promise.resolve(capture(targetRev, meta));
    } catch {
      raw = Promise.resolve(false);
    }
    const current = raw.then(
      (/** @type {any} */ ok) => Boolean(ok !== false),
      () => false,
    ).then((/** @type {any} */ ok) => {
      if (inFlight === current) inFlight = null;
      if (ok && targetRev > capturedRevision) capturedRevision = targetRev;
      if (pendingPageChangeWhileInFlight) {
        pendingPageChangeWhileInFlight = false;
        if (!disposed && dirtyRevision > capturedRevision) {
          settleCycleActive = true;
          scheduleSettleTimers(false);
        }
      }
      return ok;
    });
    inFlight = current;
    return current;
  }

  function markDirty(reason = 'dom') {
    if (disposed) return;
    if (currentMode === 'warm' && reason === 'dom') return;
    const isPageChange = PAGE_CHANGE_SET.has(reason);
    const shouldUpgradeResource = !isPageChange
      && currentMode === 'live'
      && reason === 'image'
      && !settleCycleActive
      && Boolean(shouldRecaptureOnResource?.());
    dirtyRevision += 1;
    if (isPageChange || shouldUpgradeResource) {
      if (inFlight) {
        pendingPageChangeWhileInFlight = true;
        return;
      }
      const isInitial = reason === 'initial' && capturedRevision === 0 && !settleCycleActive;
      settleCycleActive = true;
      scheduleSettleTimers(isInitial);
      return;
    }
    if (settleCycleActive && !inFlight) {
      scheduleSettleTimers(false);
    }
  }

  async function flush(/** @type {any} */ meta = { departure: true }) {
    if (disposed) return false;
    clearTimers();
    settleCycleActive = false;
    pendingPageChangeWhileInFlight = false;
    if (inFlight) {
      const runningRev = inFlightRevision;
      await inFlight;
      if (disposed) return false;
      if (dirtyRevision > runningRev && dirtyRevision > capturedRevision) {
        return runCapture(meta);
      }
      return capturedRevision > 0 && dirtyRevision <= capturedRevision;
    }
    if (dirtyRevision <= capturedRevision) return true;
    return runCapture(meta);
  }

  function setMode(/** @type {any} */ nextMode) {
    currentMode = nextMode === 'warm' ? 'warm' : 'live';
  }

  function reset() {
    clearTimers();
    settleCycleActive = false;
    pendingPageChangeWhileInFlight = false;
    dirtyRevision = 0;
    capturedRevision = 0;
  }

  function dispose() {
    disposed = true;
    settleCycleActive = false;
    pendingPageChangeWhileInFlight = false;
    clearTimers();
  }

  return {
    markDirty,
    flush,
    setMode,
    reset,
    dispose,
    get mode() { return currentMode; },
    isDirty: () => dirtyRevision > capturedRevision || inFlight !== null,
    isInFlight: () => inFlight !== null,
    get capturedRevision() { return capturedRevision; },
    get dirtyRevision() { return dirtyRevision; },
  };
}

export async function defaultBlobToDataUrl(/** @type {any} */ blob) {
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'sync';
    img.src = objectUrl;
    await img.decode();
    const natW = img.naturalWidth || 1;
    const natH = img.naturalHeight || 1;
    const scale = Math.min(1, MAX_IMAGE_DIM / Math.max(natW, natH));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(natW * scale));
    canvas.height = Math.max(1, Math.round(natH * scale));
    const drawCtx = canvas.getContext('2d');
    if (!drawCtx) return null;
    drawCtx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const webp = canvas.toDataURL('image/webp', 0.84);
    return VALID_DATA_IMAGE_RE.test(webp) ? webp : canvas.toDataURL('image/png');
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Fetch external image placeholders via the controlled canvas-host proxy endpoint,
 * downscale to raster data URLs, and substitute them into the serialized SVG snapshot.
 */
export async function resolveExternalSnapshotImages(/** @type {any} */ {
  svgXml,
  externalImages,
  boardId,
  endpoint,
  imageCache,
  externalQueue = null,
  priority = 1,
  visible = true,
  scope = '',
  pageToken = readPageToken(),
  fetchFn = typeof fetch === 'function' ? fetch : null,
  blobToDataUrl = defaultBlobToDataUrl,
  signal,
  concurrency = 3,
}) {
  if (typeof svgXml !== 'string' || !Array.isArray(externalImages) || !externalImages.length) {
    return svgXml;
  }
  const items = [];
  const seenTokens = new Set();
  for (const entry of externalImages) {
    if (items.length >= MAX_EXTERNAL_IMAGES) break;
    if (!entry || typeof entry.token !== 'string' || typeof entry.url !== 'string') continue;
    if (!VALID_TOKEN_RE.test(entry.token) || seenTokens.has(entry.token)) continue;
    seenTokens.add(entry.token);
    items.push(entry);
  }
  if (!items.length) return svgXml;

  const resolved = new Map();
  const uniqueUrls = new Map();
  for (const { token, url } of items) {
    const cacheKey = scope ? `${scope}\0${url}` : url;
    const cached = imageCache?.get?.(cacheKey) ?? (!scope ? null : imageCache?.get?.(url));
    if (cached && VALID_DATA_IMAGE_RE.test(cached)) {
      resolved.set(token, cached);
    } else {
      const list = uniqueUrls.get(url) ?? [];
      list.push(token);
      uniqueUrls.set(url, list);
    }
  }

  const urlEntries = [...uniqueUrls.entries()];
  if (urlEntries.length && !signal?.aborted) {
    if (externalQueue) {
      await Promise.all(urlEntries.map(async (/** @type {any} */ [url, tokens]) => {
        const res = await externalQueue.fetchImage({
          boardId,
          url,
          priority,
          visible,
          signal,
          scope,
          ...(endpoint ? { endpoint } : {}),
          pageToken,
          decodeBlob: blobToDataUrl,
          ...(fetchFn ? { doFetch: fetchFn } : {}),
          ...(imageCache ? { cache: imageCache } : {}),
        });
        const dataUrl = res?.ok && res.dataUrl ? res.dataUrl : TRANSPARENT_PIXEL;
        for (const token of tokens) resolved.set(token, dataUrl);
      }));
    } else if (fetchFn && endpoint) {
      const headers = pageToken
        ? { 'Content-Type': 'application/json', 'X-Miyoo-Page-Token': pageToken }
        : withPageTokenHeaders({ 'Content-Type': 'application/json' });
      let cursor = 0;
      const workers = Array.from({ length: Math.min(concurrency, urlEntries.length) }, async () => {
        while (cursor < urlEntries.length && !signal?.aborted) {
          const [url, tokens] = urlEntries[cursor++];
          let dataUrl = TRANSPARENT_PIXEL;
          try {
            const response = await fetchFn(endpoint, {
              method: 'POST',
              credentials: 'same-origin',
              signal,
              headers,
              body: JSON.stringify({ boardId, url }),
            });
            if (response.ok) {
              const blob = await response.blob();
              if (!signal?.aborted && blob && blob.size > 0) {
                const candidate = await blobToDataUrl(blob);
                if (VALID_DATA_IMAGE_RE.test(candidate)) {
                  dataUrl = candidate;
                  imageCache?.set?.(scope ? `${scope}\0${url}` : url, candidate);
                }
              }
            }
          } catch {
            dataUrl = TRANSPARENT_PIXEL;
          }
          for (const token of tokens) resolved.set(token, dataUrl);
        }
      });
      await Promise.all(workers);
    }
  }

  let output = svgXml;
  for (const { token } of items) {
    output = output.replaceAll(token, resolved.get(token) || TRANSPARENT_PIXEL);
  }
  return output;
}

/**
 * Rasterize a captureSnapshot() result (raw bytes or SVG XML + optional external placeholders)
 * into a WebP Blob suitable for URL.createObjectURL().
 */
export async function rasterizeSnapshotResult(/** @type {any} */ result, /** @type {any} */ {
  boardId,
  endpoint,
  imageCache,
  pageToken,
  signal,
  resolveExternal = resolveExternalSnapshotImages,
} = {}) {
  if (!result || typeof result !== 'object') return null;
  if (result.bytes !== undefined) {
    const rawBytes = result.bytes;
    const byteLength = ArrayBuffer.isView(rawBytes) || rawBytes instanceof ArrayBuffer ? rawBytes.byteLength : -1;
    if (byteLength <= 0 || byteLength > MAX_SNAPSHOT_BYTES) return null;
    if (result.mime !== undefined && typeof result.mime !== 'string') return null;
    const mime = typeof result.mime === 'string' && result.mime
      ? result.mime.split(';')[0].trim().toLowerCase()
      : 'image/webp';
    if (!ALLOWED_SNAPSHOT_MIMES.has(mime)) return null;
    return new Blob([rawBytes], { type: mime });
  }
  if (typeof result.svgXml !== 'string' || !result.svgXml || result.svgXml.length > MAX_SNAPSHOT_SVG_CHARS) return null;
  if (!Number.isFinite(result.outW) || !Number.isFinite(result.outH)) return null;
  const outW = Math.round(result.outW);
  const outH = Math.round(result.outH);
  if (outW < 1 || outH < 1 || outW > MAX_SNAPSHOT_DIM || outH > MAX_SNAPSHOT_DIM || outW * outH > MAX_SNAPSHOT_PIXELS) {
    return null;
  }
  let xml = result.svgXml;
  if (Array.isArray(result.externalImages) && result.externalImages.length > 0) {
    xml = await resolveExternal({
      svgXml: xml,
      externalImages: result.externalImages,
      boardId,
      endpoint,
      imageCache,
      pageToken,
      signal,
    });
    if (signal?.aborted || typeof xml !== 'string' || xml.length > MAX_SNAPSHOT_RESOLVED_SVG_CHARS) return null;
  }
  const svgImg = new Image();
  svgImg.decoding = 'sync';
  svgImg.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
  await svgImg.decode();
  if (signal?.aborted) return null;
  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  if (typeof result.bgColor === 'string' && result.bgColor.length > 0 && result.bgColor.length <= 64) {
    ctx.fillStyle = result.bgColor;
    ctx.fillRect(0, 0, outW, outH);
  }
  ctx.drawImage(svgImg, 0, 0, outW, outH);
  return await new Promise((/** @type {any} */ resolve) => canvas.toBlob(resolve, 'image/webp', 0.84));
}
