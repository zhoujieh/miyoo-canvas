export const TRANSPARENT_PIXEL =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

const HIGH_PRIORITY_REASONS = new Set(['initial', 'route', 'auth', 'image', 'storage', 'load']);
const VALID_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/=]+$/i;
const VALID_TOKEN_RE = /^data:miyoo-snapshot-img-\d+-[a-f0-9]{16}$/;
const MAX_EXTERNAL_IMAGES = 32;
const MAX_IMAGE_DIM = 1200;
const ALLOWED_SNAPSHOT_MIMES = new Set(['image/webp', 'image/png', 'image/jpeg', 'image/gif', 'image/avif']);
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const MAX_SNAPSHOT_SVG_CHARS = 12 * 1024 * 1024;
const MAX_SNAPSHOT_RESOLVED_SVG_CHARS = 32 * 1024 * 1024;
const MAX_SNAPSHOT_DIM = 4096;
const MAX_SNAPSHOT_PIXELS = 4 * 1024 * 1024;

export function readPageToken(doc = typeof document === 'undefined' ? null : document) {
  return doc?.querySelector?.('meta[name="miyoo-page-token"]')?.getAttribute?.('content') || '';
}

/**
 * In-memory LRU + TTL cache for downscaled external snapshot image data URLs.
 * Never persisted to disk and holds only public unauthenticated raster images.
 */
export function createExternalImageCache({ limit = 64, ttlMs = 5 * 60_000, now = () => Date.now() } = {}) {
  const entries = new Map();
  return {
    get size() { return entries.size; },
    get(url) {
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
    set(url, dataUrl) {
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
 * Multi-timing client snapshot capture scheduler with debounce, max-wait cap,
 * continuous-mutation backoff, and immediate flush for pre-unload transitions.
 */
export function createSnapshotCaptureScheduler({
  initialDelayMs = 150,
  debounceMs = 450,
  maxWaitMs = 2000,
  minIntervalMs = 800,
  maxBackoffMs = 5000,
  capture,
  now = () => Date.now(),
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = id => clearTimeout(id),
} = {}) {
  let dirtyRevision = 0;
  let capturedRevision = -1;
  let inFlight = null;
  let inFlightRevision = -1;
  let debounceTimer = null;
  let maxWaitTimer = null;
  let lastCaptureAt = -Infinity;
  let consecutiveBusy = 0;
  let disposed = false;

  function clearTimers() {
    if (debounceTimer !== null) {
      cancel(debounceTimer);
      debounceTimer = null;
    }
    if (maxWaitTimer !== null) {
      cancel(maxWaitTimer);
      maxWaitTimer = null;
    }
  }

  function effectiveMinInterval() {
    if (consecutiveBusy <= 3) return minIntervalMs;
    return Math.min(maxBackoffMs, minIntervalMs * (2 ** (consecutiveBusy - 3)));
  }

  function scheduleNext(isInitial) {
    if (disposed || inFlight || dirtyRevision <= capturedRevision) return;
    const elapsed = now() - lastCaptureAt;
    const cooldown = isInitial ? 0 : Math.max(0, effectiveMinInterval() - elapsed);
    const delay = Math.max(isInitial ? initialDelayMs : debounceMs, cooldown);
    if (debounceTimer !== null) cancel(debounceTimer);
    debounceTimer = schedule(() => {
      debounceTimer = null;
      void runCapture();
    }, delay);
    if (maxWaitTimer === null && !isInitial) {
      maxWaitTimer = schedule(() => {
        maxWaitTimer = null;
        void runCapture();
      }, Math.max(maxWaitMs, cooldown));
    }
  }

  function runCapture() {
    if (disposed) return Promise.resolve(false);
    if (inFlight) return inFlight;
    if (capturedRevision >= 0 && dirtyRevision <= capturedRevision) return Promise.resolve(false);
    clearTimers();
    const targetRev = dirtyRevision;
    inFlightRevision = targetRev;
    let raw;
    try {
      raw = Promise.resolve(capture(targetRev));
    } catch {
      raw = Promise.resolve(false);
    }
    const current = raw.then(
      ok => Boolean(ok !== false),
      () => false,
    ).then(ok => {
      lastCaptureAt = now();
      if (inFlight === current) inFlight = null;
      if (ok && targetRev > capturedRevision) capturedRevision = targetRev;
      if (dirtyRevision > targetRev) {
        consecutiveBusy += 1;
        if (!disposed) scheduleNext(false);
      } else {
        consecutiveBusy = 0;
      }
      return ok;
    });
    inFlight = current;
    return current;
  }

  function markDirty(reason = 'dom') {
    if (disposed) return;
    dirtyRevision += 1;
    if (HIGH_PRIORITY_REASONS.has(reason)) consecutiveBusy = 0;
    scheduleNext(reason === 'initial' && capturedRevision < 0);
  }

  async function flush() {
    if (disposed) return false;
    if (inFlight) {
      const runningRev = inFlightRevision;
      await inFlight;
      if (disposed) return false;
      if (dirtyRevision > runningRev && dirtyRevision > capturedRevision) {
        return runCapture();
      }
      return capturedRevision >= 0;
    }
    if (capturedRevision >= 0 && dirtyRevision <= capturedRevision) return true;
    return runCapture();
  }

  function reset() {
    clearTimers();
    dirtyRevision += 1;
    capturedRevision = -1;
    consecutiveBusy = 0;
  }

  function dispose() {
    disposed = true;
    clearTimers();
  }

  return {
    markDirty,
    flush,
    reset,
    dispose,
    isDirty: () => capturedRevision < 0 || dirtyRevision > capturedRevision || inFlight !== null,
    isInFlight: () => inFlight !== null,
    get capturedRevision() { return capturedRevision; },
    get dirtyRevision() { return dirtyRevision; },
  };
}

async function defaultBlobToDataUrl(blob) {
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
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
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
export async function resolveExternalSnapshotImages({
  svgXml,
  externalImages,
  boardId,
  endpoint,
  imageCache,
  pageToken = readPageToken(),
  fetchFn = typeof fetch === 'function' ? fetch : null,
  blobToDataUrl = defaultBlobToDataUrl,
  signal,
  concurrency = 4,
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
    const cached = imageCache?.get?.(url);
    if (cached && VALID_DATA_IMAGE_RE.test(cached)) {
      resolved.set(token, cached);
    } else {
      const list = uniqueUrls.get(url) ?? [];
      list.push(token);
      uniqueUrls.set(url, list);
    }
  }

  const urlEntries = [...uniqueUrls.entries()];
  if (urlEntries.length && fetchFn && endpoint && !signal?.aborted) {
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
            headers: {
              'Content-Type': 'application/json',
              ...(pageToken ? { 'X-Miyoo-Page-Token': pageToken } : {}),
            },
            body: JSON.stringify({ boardId, url }),
          });
          if (response.ok) {
            const blob = await response.blob();
            if (!signal?.aborted && blob && blob.size > 0) {
              const candidate = await blobToDataUrl(blob);
              if (VALID_DATA_IMAGE_RE.test(candidate)) {
                dataUrl = candidate;
                imageCache?.set?.(url, candidate);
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
export async function rasterizeSnapshotResult(result, {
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
  if (typeof result.bgColor === 'string' && result.bgColor.length > 0 && result.bgColor.length <= 64) {
    ctx.fillStyle = result.bgColor;
    ctx.fillRect(0, 0, outW, outH);
  }
  ctx.drawImage(svgImg, 0, 0, outW, outH);
  return await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', 0.84));
}
