// @ts-check
import {
  blankNonFontCssUrls,
  buildFontSrc,
  escapeXmlText,
  fillCssPlaceholder,
  inlineCssImports,
  isSafeFontDataUrl,
  isSnapshotToken,
  listFontFaces,
  normalizeFontFamily,
  pickFontSource,
  rewriteFontFaces,
  TRANSPARENT_PIXEL,
} from '@miyoo/schema/snapshot-css';
import {
  createSnapshotExternalQueue,
  DEFAULT_EXTERNAL_QUEUE_CONCURRENCY,
  resolveSnapshotTaskPriority,
  SNAPSHOT_PRIORITIES,
} from './snapshot-external-queue.mjs';

/** @public */
export {
  createSnapshotExternalQueue,
  DEFAULT_EXTERNAL_QUEUE_CONCURRENCY,
  resolveSnapshotTaskPriority,
  SNAPSHOT_PRIORITIES,
};

export const DEFAULT_DEVELOP_QUEUE_CONCURRENCY = 2;
export const SAMPLE_GRID_SIZE = 16;
export const MONOCHROME_RATIO_THRESHOLD = 0.97;
export const MONOCHROME_COLOR_DIFF_THRESHOLD = 12;
export const PARTIAL_IMAGE_FAILURE_RATIO = 0.25;

const MAX_EXTERNAL_STYLES = 16;
const MAX_EXTERNAL_FONTS = 8;
const MAX_EXTERNAL_IMAGES = 32;
const MAX_SNAPSHOT_SVG_CHARS = 12 * 1024 * 1024;
const MAX_SNAPSHOT_RESOLVED_SVG_CHARS = 32 * 1024 * 1024;
const MAX_SNAPSHOT_DIM = 4096;
const MAX_SNAPSHOT_PIXELS = 4 * 1024 * 1024;
const ALLOWED_SNAPSHOT_MIMES = new Set(['image/webp', 'image/png', 'image/jpeg', 'image/gif', 'image/avif']);
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const TOKEN_NONCE_RE = /((?:data:)?miyoo-snapshot-(?:img|font|css)-\d+-)[a-f0-9]{16}/gi;
const ZERO_NONCE = '0000000000000000';

/**
 * 剥离冻结稿中的随机 nonce，生成与随机占位符无关的稳定内容表示。
 */
export function stripSnapshotNonce(/** @type {any} */ frozen) {
  if (!frozen || typeof frozen !== 'object') return '';
  if (frozen.bytes !== undefined) {
    const view = ArrayBuffer.isView(frozen.bytes)
      ? new Uint8Array(frozen.bytes.buffer, frozen.bytes.byteOffset, frozen.bytes.byteLength)
      : (frozen.bytes instanceof ArrayBuffer ? new Uint8Array(frozen.bytes) : null);
    if (!view) return '';
    let head = '';
    const step = Math.max(1, Math.floor(view.length / 64));
    for (let i = 0; i < view.length; i += step) head += view[i].toString(16).padStart(2, '0');
    return `bytes:${frozen.mime || 'image/webp'}:${view.length}:${head}`;
  }
  const nonce = typeof frozen.nonce === 'string' && /^[a-f0-9]{16}$/i.test(frozen.nonce) ? frozen.nonce : '';
  const cleanText = (/** @type {any} */ raw) => {
    if (typeof raw !== 'string' || !raw) return '';
    const step1 = nonce ? raw.replaceAll(nonce, ZERO_NONCE) : raw;
    return step1.replace(TOKEN_NONCE_RE, `$1${ZERO_NONCE}`);
  };
  const normList = (/** @type {any} */ list, /** @type {any} */ field) => (Array.isArray(list)
    ? list.map((/** @type {any} */ item) => `${cleanText(item?.token || '')}->${item?.[field] || ''}`).join('|')
    : '');
  const families = Array.isArray(frozen.usedFontFamilies)
    ? [...frozen.usedFontFamilies].map(normalizeFontFamily).filter(Boolean).sort().join(',')
    : '';
  return [
    Math.round(Number(frozen.outW) || 0),
    Math.round(Number(frozen.outH) || 0),
    frozen.bgColor || '',
    normList(frozen.externalStyles, 'href'),
    normList(frozen.externalFonts, 'url'),
    normList(frozen.externalImages, 'url'),
    families,
    cleanText(frozen.svgXml || ''),
  ].join('\n');
}

/**
 * 计算去掉 nonce 后的冻结稿指纹（双 32 位哈希 + 长度，零异步开销）。
 */
export function computeSnapshotFingerprint(/** @type {any} */ frozen) {
  const normalized = stripSnapshotNonce(frozen);
  if (!normalized) return '';
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + ((i & 0xff) << 8);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${normalized.length}:${(h1 >>> 0).toString(16).padStart(8, '0')}:${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * 16×16（或任意 N 像素 RGBA 采样）单色坏图检测：
 * ≥97% 像素与主色 RGBA 欧氏距离 < 阈值时判为单色坏图。
 */
export function isMonochromeRgbaSample(/** @type {any} */ rgba, /** @type {any} */ {
  ratioThreshold = MONOCHROME_RATIO_THRESHOLD,
  colorDiffThreshold = MONOCHROME_COLOR_DIFF_THRESHOLD,
} = {}) {
  if (!rgba || typeof rgba.length !== 'number' || rgba.length < 4) return true;
  const pixelCount = Math.floor(rgba.length / 4);
  if (pixelCount <= 0) return true;

  const buckets = new Map();
  for (let p = 0; p < pixelCount; p++) {
    const idx = p * 4;
    const r = rgba[idx], g = rgba[idx + 1], b = rgba[idx + 2], a = rgba[idx + 3];
    const key = ((r >> 3) << 15) | ((g >> 3) << 10) | ((b >> 3) << 5) | (a >> 3);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { count: 0, sumR: 0, sumG: 0, sumB: 0, sumA: 0 };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    bucket.sumR += r;
    bucket.sumG += g;
    bucket.sumB += b;
    bucket.sumA += a;
  }

  const topBuckets = [...buckets.values()].sort((/** @type {any} */ x, /** @type {any} */ y) => y.count - x.count).slice(0, 3);
  const thresholdSq = colorDiffThreshold * colorDiffThreshold;
  let maxNear = 0;
  for (const candidate of topBuckets) {
    const r0 = candidate.sumR / candidate.count;
    const g0 = candidate.sumG / candidate.count;
    const b0 = candidate.sumB / candidate.count;
    const a0 = candidate.sumA / candidate.count;
    let near = 0;
    for (let p = 0; p < pixelCount; p++) {
      const idx = p * 4;
      const dr = rgba[idx] - r0, dg = rgba[idx + 1] - g0, db = rgba[idx + 2] - b0, da = rgba[idx + 3] - a0;
      if (dr * dr + dg * dg + db * db + da * da < thresholdSq) near += 1;
    }
    if (near > maxNear) maxNear = near;
  }
  return (maxNear / pixelCount) >= ratioThreshold;
}

/**
 * 综合 16×16 像素采样与资源补全统计，输出 `bad` | `partial` | `good`。
 */
export function assessSnapshotQuality(/** @type {any} */ {
  rgba = null,
  isMonochrome = false,
  unresolvedStyles = 0,
  unresolvedFonts = 0,
  pendingImages = 0,
  failedImages = 0,
  totalImages = 0,
  ratioThreshold = MONOCHROME_RATIO_THRESHOLD,
  colorDiffThreshold = MONOCHROME_COLOR_DIFF_THRESHOLD,
} = {}) {
  if (isMonochrome || (rgba && isMonochromeRgbaSample(rgba, { ratioThreshold, colorDiffThreshold }))) {
    return 'bad';
  }
  if (unresolvedStyles > 0 || unresolvedFonts > 0 || pendingImages > 0) return 'partial';
  if (totalImages > 0 && (failedImages / totalImages) > PARTIAL_IMAGE_FAILURE_RATIO) return 'partial';
  return 'good';
}

/**
 * 解码持久化或服务端快照 Blob，校验代际守卫后提交至快照控制器，未被采纳时立即回收 ObjectURL。
 */
export async function decodeAndCommitSnapshotBlob(/** @type {any} */ blob, /** @type {any} */ { canCommit, commit }) {
  if (!blob) return null;
  const url = URL.createObjectURL(blob);
  let adopted = false;
  try {
    const decoded = new Image();
    decoded.src = url;
    await decoded.decode();
    if (canCommit && !canCommit()) return null;
    if (commit(url) === false) return null;
    adopted = true;
    return url;
  } catch {
    return null;
  } finally {
    if (!adopted) URL.revokeObjectURL(url);
  }
}

async function defaultRasterizeSvg(/** @type {any} */ { svgXml, outW, outH, bgColor, signal }) {
  const svgImg = new Image();
  svgImg.decoding = 'sync';
  svgImg.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgXml);
  await svgImg.decode();
  if (signal?.aborted) return null;
  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  if (typeof bgColor === 'string' && bgColor.length > 0 && bgColor.length <= 64) {
    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, outW, outH);
  }
  ctx.drawImage(svgImg, 0, 0, outW, outH);

  let rgba = null;
  try {
    const sample = document.createElement('canvas');
    sample.width = SAMPLE_GRID_SIZE;
    sample.height = SAMPLE_GRID_SIZE;
    const sampleCtx = sample.getContext('2d', { willReadFrequently: true }) || sample.getContext('2d');
    if (sampleCtx) {
      sampleCtx.drawImage(canvas, 0, 0, SAMPLE_GRID_SIZE, SAMPLE_GRID_SIZE);
      rgba = sampleCtx.getImageData(0, 0, SAMPLE_GRID_SIZE, SAMPLE_GRID_SIZE)?.data ?? null;
    }
  } catch {
    rgba = null;
  }
  return {
    rgba,
    toBlob: () => new Promise((/** @type {any} */ resolve) => canvas.toBlob(resolve, 'image/webp', 0.84)),
  };
}

/**
 * 冲印单份冻结快照：
 * 补 externalStyles（含 CSS import 与 usedFontFamilies 字体）→ 补 externalFonts → 补 externalImages → 光栅化 → 16×16 质量关。
 */
export async function developFrozenSnapshot(/** @type {any} */ frozen, /** @type {any} */ {
  boardId,
  externalQueue,
  priority = SNAPSHOT_PRIORITIES.VISIBLE,
  visible = true,
  scope = '',
  pageToken,
  signal = null,
  rasterizeSvg = defaultRasterizeSvg,
} = {}) {
  if (!frozen || typeof frozen !== 'object' || signal?.aborted) return null;
  if (frozen.bytes !== undefined) {
    const rawBytes = frozen.bytes;
    const byteLength = ArrayBuffer.isView(rawBytes) || rawBytes instanceof ArrayBuffer ? rawBytes.byteLength : -1;
    if (byteLength <= 0 || byteLength > MAX_SNAPSHOT_BYTES || (frozen.mime !== undefined && typeof frozen.mime !== 'string')) {
      return null;
    }
    const mime = typeof frozen.mime === 'string' && frozen.mime
      ? frozen.mime.split(';')[0].trim().toLowerCase()
      : 'image/webp';
    if (!ALLOWED_SNAPSHOT_MIMES.has(mime)) return null;
    return {
      blob: new Blob([rawBytes], { type: mime }),
      quality: 'good',
      stats: { unresolvedStyles: 0, unresolvedFonts: 0, failedImages: 0, totalImages: 0 },
    };
  }

  if (typeof frozen.svgXml !== 'string' || !frozen.svgXml || frozen.svgXml.length > MAX_SNAPSHOT_SVG_CHARS) return null;
  if (!Number.isFinite(frozen.outW) || !Number.isFinite(frozen.outH)) return null;
  const outW = Math.round(frozen.outW), outH = Math.round(frozen.outH);
  if (outW < 1 || outH < 1 || outW > MAX_SNAPSHOT_DIM || outH > MAX_SNAPSHOT_DIM || outW * outH > MAX_SNAPSHOT_PIXELS) {
    return null;
  }

  let unresolvedStyles = Math.max(0, Number(frozen.quality?.unresolvedStyles) || 0);
  let unresolvedFonts = Math.max(0, Number(frozen.quality?.unresolvedFonts) || 0);
  const droppedImages = Math.max(0, Number(frozen.quality?.droppedImages) || 0);
  const pendingImages = Math.max(0, Number(frozen.quality?.pendingImages) || 0);
  const usedFamilies = new Set((frozen.usedFontFamilies ?? []).map(normalizeFontFamily).filter(Boolean));
  let fontBudgetLeft = MAX_EXTERNAL_FONTS;

  const collectValid = (/** @type {any} */ list, /** @type {any} */ kind, /** @type {any} */ field, /** @type {any} */ cap) => {
    const items = [];
    const seen = new Set();
    for (const item of list ?? []) {
      if (items.length >= cap) break;
      if (!item || !isSnapshotToken(kind, item.token) || typeof item[field] !== 'string' || !item[field]) continue;
      if (seen.has(item.token)) continue;
      seen.add(item.token);
      items.push(item);
    }
    return items;
  };
  const styleItems = collectValid(frozen.externalStyles, 'css', 'href', MAX_EXTERNAL_STYLES);
  const fontItems = collectValid(frozen.externalFonts, 'font', 'url', MAX_EXTERNAL_FONTS);
  const imageItems = collectValid(frozen.externalImages, 'img', 'url', MAX_EXTERNAL_IMAGES);
  fontBudgetLeft = Math.max(0, fontBudgetLeft - fontItems.length);

  const fetchCssText = async (/** @type {any} */ url) => {
    if (!externalQueue) return null;
    const res = await externalQueue.fetchCss({ boardId, url, priority, visible, signal, scope, pageToken });
    return res?.ok && typeof res.css === 'string' ? res.css : null;
  };

  const resolveStyleEntry = async (/** @type {any} */ { token, href }) => {
    const rawCss = await fetchCssText(href);
    if (signal?.aborted) return { token, escapedCss: '' };
    if (typeof rawCss !== 'string') {
      unresolvedStyles += 1;
      return { token, escapedCss: '' };
    }
    const inlined = await inlineCssImports({ css: rawCss, baseHref: href, fetchCss: fetchCssText, maxDepth: 2 });
    if (signal?.aborted) return { token, escapedCss: '' };
    unresolvedStyles += inlined.unresolved;

    let css = inlined.css;
    if (/@font-face/i.test(css)) {
      const styleFonts = new Map();
      const fontJobs = [];
      for (const face of listFontFaces(css)) {
        if (!usedFamilies.has(face.family)) continue;
        const source = pickFontSource(face.sources);
        if (!source || styleFonts.has(source.url)) continue;
        if (isSafeFontDataUrl(source.url)) {
          styleFonts.set(source.url, { ok: true, dataUrl: source.url.trim() });
          continue;
        }
        if (!/^https?:\/\//i.test(source.url) || !externalQueue || fontBudgetLeft <= 0) {
          styleFonts.set(source.url, { ok: false });
          continue;
        }
        fontBudgetLeft -= 1;
        styleFonts.set(source.url, null);
        fontJobs.push(
          externalQueue.fetchFont({ boardId, url: source.url, priority, visible, signal, scope, pageToken })
            .then((/** @type {any} */ res) => ({ url: source.url, res })),
        );
      }
      for (const { url, res } of await Promise.all(fontJobs)) styleFonts.set(url, res);
      if (signal?.aborted) return { token, escapedCss: '' };
      css = rewriteFontFaces(css, (/** @type {any} */ face) => {
        if (!usedFamilies.has(face.family)) return null;
        const source = pickFontSource(face.sources);
        if (!source) return undefined;
        const locals = face.sources.filter((/** @type {any} */ s) => s.local).map((/** @type {any} */ s) => s.text);
        const resolved = styleFonts.get(source.url);
        if (resolved?.ok && resolved.dataUrl) {
          return [...locals, buildFontSrc(resolved.dataUrl, source.format)].join(', ');
        }
        if (!resolved?.tooBig) unresolvedFonts += 1;
        return locals.length ? locals.join(', ') : null;
      });
    }
    return { token, escapedCss: escapeXmlText(blankNonFontCssUrls(css)) };
  };

  const groupByUrl = (/** @type {any} */ items) => {
    const unique = new Map();
    for (const { token, url } of items) {
      const list = unique.get(url) ?? [];
      list.push(token);
      unique.set(url, list);
    }
    return [...unique.entries()];
  };

  const resolveFontEntries = async () => {
    const resolved = new Map();
    await Promise.all(groupByUrl(fontItems).map(async (/** @type {any} */ [url, tokens]) => {
      const res = externalQueue
        ? await externalQueue.fetchFont({ boardId, url, priority, visible, signal, scope, pageToken })
        : { ok: false };
      if (signal?.aborted) return;
      if (res?.ok && res.dataUrl) {
        for (const tok of tokens) resolved.set(tok, res.dataUrl);
      } else {
        if (!res?.tooBig) unresolvedFonts += tokens.length;
        for (const tok of tokens) resolved.set(tok, 'data:,');
      }
    }));
    return resolved;
  };

  const resolveImageEntries = async () => {
    const resolved = new Map();
    let failedCount = 0;
    await Promise.all(groupByUrl(imageItems).map(async (/** @type {any} */ [url, tokens]) => {
      const res = externalQueue
        ? await externalQueue.fetchImage({ boardId, url, priority, visible, signal, scope, pageToken })
        : { ok: false, dataUrl: TRANSPARENT_PIXEL };
      if (signal?.aborted) return;
      if (res?.ok && res.dataUrl) {
        for (const tok of tokens) resolved.set(tok, res.dataUrl);
      } else {
        failedCount += tokens.length;
        for (const tok of tokens) resolved.set(tok, TRANSPARENT_PIXEL);
      }
    }));
    return { resolved, failedCount };
  };

  const [resolvedStyles, resolvedFonts, resolvedImagesInfo] = await Promise.all([
    Promise.all(styleItems.map(resolveStyleEntry)),
    resolveFontEntries(),
    resolveImageEntries(),
  ]);
  if (signal?.aborted) return null;

  let xml = frozen.svgXml;
  for (const { token, escapedCss } of resolvedStyles) xml = fillCssPlaceholder(xml, token, escapedCss);
  for (const { token } of fontItems) xml = xml.replaceAll(token, resolvedFonts.get(token) || 'data:,');
  for (const { token } of imageItems) xml = xml.replaceAll(token, resolvedImagesInfo.resolved.get(token) || TRANSPARENT_PIXEL);
  if (xml.length > MAX_SNAPSHOT_RESOLVED_SVG_CHARS) return null;

  const failedImages = resolvedImagesInfo.failedCount + droppedImages;
  const totalImages = imageItems.length + droppedImages;
  const rasterized = await rasterizeSvg({ svgXml: xml, outW, outH, bgColor: frozen.bgColor, signal });
  if (!rasterized || signal?.aborted) return null;

  const quality = assessSnapshotQuality({
    rgba: rasterized.rgba ?? null,
    unresolvedStyles,
    unresolvedFonts,
    pendingImages,
    failedImages,
    totalImages,
  });
  const stats = { unresolvedStyles, unresolvedFonts, failedImages, totalImages };
  if (quality === 'bad') return { blob: null, quality: 'bad', stats };

  const blob = rasterized instanceof Blob
    ? rasterized
    : (rasterized.blob ?? (typeof rasterized.toBlob === 'function' ? await rasterized.toBlob() : null));
  if (!blob || signal?.aborted) return null;
  return { blob, quality, stats };
}

async function defaultDecodeImageUrl(/** @type {any} */ url) {
  if (typeof Image !== 'function') return;
  const decoded = new Image();
  decoded.src = url;
  await decoded.decode();
}

/**
 * 画布级快照冲印任务队列（挂在 bridges / snapshotController 实例上）：
 * - 并发 1～2（默认 2）；任务键 = snapshotKey；
 * - 组件卸载与显示降级均不取消，仅在 snapshotKey 失效时取消；
 * - 同键新指纹替换旧任务，同键相同指纹跳过冲印。
 */
export function createSnapshotDevelopQueue(/** @type {any} */ {
  concurrency = DEFAULT_DEVELOP_QUEUE_CONCURRENCY,
  controller,
  externalQueue,
  develop = developFrozenSnapshot,
  createObjectURL = (/** @type {any} */ blob) => URL.createObjectURL(blob),
  revokeObjectURL = (/** @type {any} */ url) => URL.revokeObjectURL(url),
  decodeImage = defaultDecodeImageUrl,
  now = () => Date.now(),
} = {}) {
  const maxConcurrency = Number.isFinite(concurrency) && concurrency >= 1
    ? Math.min(2, Math.trunc(concurrency))
    : DEFAULT_DEVELOP_QUEUE_CONCURRENCY;
  const jobsByKey = new Map();
  const completedFingerprints = new Map();
  /** @type {any[]} */
  const pending = [];
  let active = 0;
  let nextSeq = 0;

  const sortPending = () => pending.sort((/** @type {any} */ a, /** @type {any} */ b) => a.priority - b.priority || a.seq - b.seq);
  const removePending = (/** @type {any} */ job) => {
    const idx = pending.indexOf(job);
    if (idx !== -1) pending.splice(idx, 1);
  };

  function cancelJob(/** @type {any} */ job) {
    if (!job || job.cancelled) return;
    job.cancelled = true;
    if (jobsByKey.get(job.snapshotKey) === job) jobsByKey.delete(job.snapshotKey);
    if (!job.started) {
      removePending(job);
      job.resolve({ status: 'cancelled' });
    } else {
      job.abortController.abort();
      job.onActiveCancel?.();
    }
  }

  function isJobStillValid(/** @type {any} */ job) {
    if (job.cancelled || job.abortController.signal.aborted || jobsByKey.get(job.snapshotKey) !== job) return false;
    if (controller) {
      if ((controller.snapshotRevision?.(job.boardId) ?? 0) !== job.revision) return false;
      if ((controller.snapshotEpoch?.() ?? 0) !== job.epoch) return false;
    }
    return true;
  }

  function drain() {
    while (active < maxConcurrency && pending.length > 0) {
      const job = pending.shift();
      if (!isJobStillValid(job)) {
        if (jobsByKey.get(job.snapshotKey) === job) jobsByKey.delete(job.snapshotKey);
        job.resolve({ status: 'cancelled' });
        continue;
      }
      job.started = true;
      active += 1;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        active = Math.max(0, active - 1);
        drain();
      };
      job.onActiveCancel = () => {
        release();
        job.resolve({ status: 'cancelled' });
      };

      void (async () => {
        try {
          const scope = controller?.getResourceCacheScope?.() ?? '';
          const out = await develop(job.frozen, {
            boardId: job.boardId,
            externalQueue,
            priority: job.priority,
            visible: job.priority <= SNAPSHOT_PRIORITIES.VISIBLE,
            scope,
            signal: job.abortController.signal,
          });
          if (!isJobStillValid(job)) return { status: 'cancelled' };
          if (!out) return { status: 'failed' };
          if (out.quality === 'bad' || !out.blob) return { status: 'bad', quality: 'bad', stats: out.stats };
          if (controller?.canAcceptSnapshot && !controller.canAcceptSnapshot(job.snapshotKey, out.quality)) {
            if (job.fingerprint) completedFingerprints.set(job.snapshotKey, job.fingerprint);
            return { status: 'skipped-partial', quality: out.quality, stats: out.stats };
          }
          const url = createObjectURL(out.blob);
          let adopted = false;
          try {
            if (decodeImage) await decodeImage(url);
            if (!isJobStillValid(job)) return { status: 'cancelled' };
            const accepted = controller
              ? controller.setSnapshot(job.snapshotKey, url, { blob: out.blob, capturedAt: now(), quality: out.quality })
              : true;
            if (accepted === false) {
              if (out.quality === 'partial' && job.fingerprint) completedFingerprints.set(job.snapshotKey, job.fingerprint);
              return { status: 'skipped-partial', quality: out.quality, stats: out.stats };
            }
            adopted = true;
            if (job.fingerprint) completedFingerprints.set(job.snapshotKey, job.fingerprint);
            return { status: 'stored', quality: out.quality, url, stats: out.stats };
          } finally {
            if (!adopted) revokeObjectURL(url);
          }
        } catch {
          return isJobStillValid(job) ? { status: 'failed' } : { status: 'cancelled' };
        } finally {
          if (jobsByKey.get(job.snapshotKey) === job) jobsByKey.delete(job.snapshotKey);
          release();
        }
      })().then((/** @type {any} */ res) => job.resolve(res));
    }
  }

  function submit(/** @type {any} */ { snapshotKey, boardId, frozen, priority = SNAPSHOT_PRIORITIES.VISIBLE } = {}) {
    if (!snapshotKey || !boardId || !frozen) return Promise.resolve({ status: 'invalid' });
    const normPriority = Number.isFinite(priority) ? priority : SNAPSHOT_PRIORITIES.VISIBLE;
    const fingerprint = computeSnapshotFingerprint(frozen);
    if (fingerprint && completedFingerprints.get(snapshotKey) === fingerprint) {
      return Promise.resolve({ status: 'deduped', fingerprint });
    }
    const existing = jobsByKey.get(snapshotKey);
    if (existing && !existing.cancelled) {
      if (fingerprint && existing.fingerprint === fingerprint) {
        if (!existing.started && normPriority < existing.priority) {
          existing.priority = normPriority;
          sortPending();
        }
        return existing.promise;
      }
      cancelJob(existing);
    }

    let resolvePromise;
    const promise = new Promise((/** @type {any} */ resolve) => { resolvePromise = resolve; });
    const job = {
      snapshotKey, boardId, frozen, fingerprint, priority: normPriority, seq: ++nextSeq,
      revision: controller?.snapshotRevision?.(boardId) ?? 0,
      epoch: controller?.snapshotEpoch?.() ?? 0,
      abortController: new AbortController(),
      started: false, cancelled: false, onActiveCancel: null, promise, resolve: resolvePromise,
    };
    jobsByKey.set(snapshotKey, job);
    pending.push(job);
    sortPending();
    drain();
    return promise;
  }

  function updatePriority(/** @type {any} */ snapshotKey, /** @type {any} */ priority) {
    const job = jobsByKey.get(snapshotKey);
    if (!job || job.cancelled || job.started || !Number.isFinite(priority) || job.priority === priority) return;
    job.priority = priority;
    sortPending();
  }

  function cancelByKey(/** @type {any} */ snapshotKey) {
    completedFingerprints.delete(snapshotKey);
    const job = jobsByKey.get(snapshotKey);
    if (job) cancelJob(job);
  }

  function cancelByBoard(/** @type {any} */ boardId) {
    if (!boardId) return;
    const prefix = boardId + '\0';
    for (const key of [...completedFingerprints.keys()]) {
      if (key.startsWith(prefix)) completedFingerprints.delete(key);
    }
    for (const [key, job] of [...jobsByKey.entries()]) {
      if (job.boardId === boardId || key.startsWith(prefix)) cancelJob(job);
    }
  }

  function cancelAll() {
    completedFingerprints.clear();
    for (const job of [...jobsByKey.values()]) cancelJob(job);
    jobsByKey.clear();
    pending.length = 0;
  }

  return {
    get activeCount() { return active; },
    get pendingCount() { return pending.length; },
    get maxConcurrency() { return maxConcurrency; },
    hasPendingOrActive: (/** @type {any} */ key) => jobsByKey.has(key),
    lastFingerprint: (/** @type {any} */ key) => completedFingerprints.get(key) ?? null,
    submit,
    updatePriority,
    cancelByKey,
    cancelByBoard,
    cancelAll,
  };
}
