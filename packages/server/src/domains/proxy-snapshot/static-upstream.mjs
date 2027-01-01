// @ts-check
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createGzip, gzip as gzipCallback } from 'node:zlib';
import { mergeBuiltinFramesServices, resolveBuiltinStaticRequest } from '../surfaces/frames/frame-static-service.mjs';
import { within } from '../kernel/project-location.mjs';
import { detectViewportFitFromHtml } from './proxy-html-inject.mjs';

export { mergeBuiltinFramesServices };

const gzipAsync = promisify(gzipCallback);

export const MIN_DYNAMIC_GZIP_BYTES = 16 * 1024;
export const MAX_SYNTHETIC_ETAG_BYTES = 4 * 1024 * 1024;
export const MAX_SAFE_AREA_CSS_CACHE_ENTRIES = 64;

/** @type {Record<string, string>} */
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wasm': 'application/wasm',
};

const NON_FALLBACK_EXTS = new Set([
  '.js', '.mjs', '.css', '.map', '.json', '.xml', '.txt', '.wasm',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.ico',
  '.woff', '.woff2', '.ttf', '.otf', '.mp4', '.webm', '.pdf',
]);

const STATIC_ASSET_EXT_RE = /\.(?:js|mjs|cjs|css|woff2?|ttf|otf|eot|png|jpe?g|gif|webp|avif|svg|ico|wasm|map)$/i;
const HMR_PATH_RE = /(?:^|\/)(?:__webpack_hmr|__vite_ping|@vite\/client|@react-refresh)(?:$|\/)|\.hot-update\.[^/]+$/i;
// 内容哈希段必须紧邻扩展名且前有 `.`/`-`：hex 哈希 ≥8 位且至少含一个 a-f 字母（排除 `style-20240101.css` 这类纯数字日期戳）；
// Vite/Rollup 风格哈希恰为 8 位且同时含数字、大写、小写（排除 `chunk-Components2.js` 这类普通驼峰词）。
const HASHED_HEX_ASSET_RE = /(?:^|\/)[^/]+[.-](?=[0-9a-f]{8,}\.)(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\.(?:js|mjs|cjs|css|woff2?|png|jpe?g|webp|avif|svg|wasm)$/i;
const HASHED_VITE_ASSET_RE = /(?:^|\/)[^/]+[.-](?=[A-Za-z0-9]{8}\.)(?=[A-Za-z0-9]*[0-9])(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*[a-z])[A-Za-z0-9]{8}\.(?:js|mjs|cjs|css|woff2?|png|jpe?g|webp|avif|svg|wasm)$/;
const COMPRESSIBLE_STATIC_MIME_RE = /^(?:text\/(?:javascript|css|plain|xml)|application\/(?:x-)?javascript|application\/(?:ecmascript|json|xml)|image\/svg\+xml)(?:\s*;|$)/i;

/** @param {unknown} pathname */
export function isHmrPath(pathname) {
  return typeof pathname === 'string' && HMR_PATH_RE.test(pathname);
}

/** @param {unknown} pathname @param {{ rewriteCss?: boolean }} [opts] */
export function isStaticCacheablePath(pathname, { rewriteCss = false } = {}) {
  if (typeof pathname !== 'string' || !pathname) return false;
  if (HMR_PATH_RE.test(pathname)) return false;
  if (!STATIC_ASSET_EXT_RE.test(pathname)) return false;
  return !(rewriteCss && /\.css$/i.test(pathname));
}

/** @param {unknown} pathname */
export function isHashedImmutableStaticPath(pathname) {
  if (typeof pathname !== 'string' || !pathname || HMR_PATH_RE.test(pathname)) return false;
  return HASHED_HEX_ASSET_RE.test(pathname) || HASHED_VITE_ASSET_RE.test(pathname);
}

// 上游自己声明 `Vary: Cookie` / `*` 说明响应随登录态变化，不能按「内容哈希恒定」长缓存。
/** @param {unknown} existingVary */
function varyBlocksImmutable(existingVary) {
  const raw = Array.isArray(existingVary) ? existingVary.join(',') : String(existingVary ?? '');
  return raw.split(',').some(item => {
    const token = item.trim().toLowerCase();
    return token === '*' || token === 'cookie';
  });
}

export const IMMUTABLE_CACHE_CONTROL = 'private, max-age=31536000, immutable';

/** @param {unknown} pathname @param {unknown} upstreamVary */
export function staticCacheControlFor(pathname, upstreamVary) {
  return isHashedImmutableStaticPath(pathname) && !varyBlocksImmutable(upstreamVary)
    ? IMMUTABLE_CACHE_CONTROL
    : 'private, no-cache';
}

/** @param {unknown} existing @param {string[]} [required] */
export function mergeVaryHeader(existing, required = ['Accept-Encoding', 'Cookie']) {
  const raw = Array.isArray(existing) ? existing.join(',') : String(existing ?? '');
  const tokens = raw.split(',').map(item => item.trim()).filter(Boolean);
  if (tokens.includes('*')) return '*';
  const seen = new Set(tokens.map(item => item.toLowerCase()));
  for (const name of required) {
    if (!seen.has(name.toLowerCase())) {
      tokens.push(name);
      seen.add(name.toLowerCase());
    }
  }
  return tokens.join(', ');
}

/**
 * 按已写入的 Cache-Control 合并 Vary：长缓存哈希资源只依赖 Accept-Encoding（内容与 Cookie 无关）；其余保持 Accept-Encoding + Cookie。
 * @param {Record<string, any>} headers
 */
export function mergeResponseVary(headers) {
  const immutable = String(headers['cache-control'] ?? '') === IMMUTABLE_CACHE_CONTROL;
  return immutable ? mergeVaryHeader(headers.vary, ['Accept-Encoding']) : mergeVaryHeader(headers.vary);
}

/** @param {unknown} acceptEncoding */
export function acceptsGzip(acceptEncoding) {
  if (typeof acceptEncoding !== 'string' || !acceptEncoding.trim()) return false;
  for (const part of acceptEncoding.split(',')) {
    const [rawCoding, ...params] = part.trim().split(';');
    const coding = rawCoding.trim().toLowerCase();
    if (coding !== 'gzip' && coding !== 'x-gzip') continue;
    const qParam = params.find(p => p.trim().toLowerCase().startsWith('q='));
    if (qParam) {
      const q = Number(qParam.split('=')[1]);
      if (Number.isFinite(q) && q <= 0) return false;
    }
    return true;
  }
  return false;
}

/** @param {unknown} contentType */
export function isCompressibleStaticMime(contentType) {
  return typeof contentType === 'string' && COMPRESSIBLE_STATIC_MIME_RE.test(contentType.trim());
}

/** @param {unknown} etag @returns {string} */
export function appendGzipEtag(etag) {
  if (typeof etag !== 'string') return String(etag ?? '');
  const trimmed = etag.trim();
  const match = /^(W\/)?"([^"]*)"$/.exec(trimmed);
  if (!match) return etag;
  const [, weak = '', inner] = match;
  if (inner.endsWith('-gz')) return `${weak}"${inner}"`;
  return `${weak}"${inner}-gz"`;
}

/** @param {unknown} ifNoneMatchHeader */
export function normalizeUpstreamIfNoneMatch(ifNoneMatchHeader) {
  if (typeof ifNoneMatchHeader !== 'string' || !ifNoneMatchHeader.includes('-gz"')) {
    return ifNoneMatchHeader;
  }
  return ifNoneMatchHeader.replace(/((?:W\/)?"[^"]*)-gz"/g, '$1"');
}

/** @param {unknown} rawTag */
function normalizeEtagForCompare(rawTag) {
  const trimmed = String(rawTag ?? '').trim();
  const match = /^(?:W\/)?"([^"]*)"$/.exec(trimmed);
  if (!match) return null;
  return match[1];
}

/** @param {unknown} ifNoneMatchHeader @param {string | undefined} etag */
export function matchesIfNoneMatch(ifNoneMatchHeader, etag) {
  const raw = String(ifNoneMatchHeader ?? '').trim();
  if (!raw || !etag) return false;
  if (raw === '*') return true;
  const target = normalizeEtagForCompare(etag);
  if (target === null) return false;
  for (const part of raw.split(',')) {
    const candidate = normalizeEtagForCompare(part);
    if (candidate !== null && candidate === target) return true;
  }
  return false;
}

/** @param {Buffer | Uint8Array | string} buffer */
export function computeWeakEtag(buffer) {
  const digest = createHash('sha256').update(buffer).digest('hex').slice(0, 16);
  return `W/"${digest}"`;
}

/** @param {any} safeArea @param {boolean} [rewriteEnabled] */
export function formatSafeAreaKey(safeArea, rewriteEnabled = true) {
  if (!rewriteEnabled) return 'off';
  const area = safeArea ?? {};
  return `${Number(area.top) || 0},${Number(area.right) || 0},${Number(area.bottom) || 0},${Number(area.left) || 0}`;
}

/** @param {string} rewrittenCss @param {string} [safeAreaKey] */
export function buildSafeAreaCssEtag(rewrittenCss, safeAreaKey = '') {
  const digest = createHash('sha256')
    .update(`${String(safeAreaKey ?? '')}\0${rewrittenCss}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
  return `W/"${digest}-sa"`;
}

/** @param {any} service @param {string} upstreamPath @param {string} upstreamToken @param {string} safeAreaKey */
export function buildSafeAreaCssCacheKey(service, upstreamPath, upstreamToken, safeAreaKey) {
  const scope = service?.origin || service?.staticRoot || '';
  return `${service?.id ?? ''}\0${scope}\0${upstreamPath ?? ''}\0${upstreamToken ?? ''}\0${safeAreaKey ?? ''}`;
}

/**
 * 代理侧轻量安全区改写 CSS 内存 LRU 缓存（默认上限 64 项）。
 * @param {{ maxEntries?: number }} [opts]
 */
export function createSafeAreaCssCache({ maxEntries = MAX_SAFE_AREA_CSS_CACHE_ENTRIES } = {}) {
  const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : MAX_SAFE_AREA_CSS_CACHE_ENTRIES;
  const store = new Map();
  return {
    /** @param {string} key */
    get(key) {
      if (!key) return null;
      const entry = store.get(key);
      if (!entry) return null;
      store.delete(key);
      store.set(key, entry);
      return entry;
    },
    /** @param {string} key @param {any} value */
    set(key, value) {
      if (!key || !value) return;
      if (store.has(key)) store.delete(key);
      else if (store.size >= limit) {
        const oldest = store.keys().next().value;
        if (oldest !== undefined) store.delete(oldest);
      }
      store.set(key, value);
    },
    /** @param {string} key */
    delete(key) {
      if (!key) return false;
      return store.delete(key);
    },
    clear() {
      store.clear();
    },
    size() {
      return store.size;
    },
  };
}

const defaultSafeAreaCssCache = createSafeAreaCssCache();

/** @param {any} boardContext @param {any} runtime */
export function resolveSafeAreaCssCache(boardContext, runtime) {
  return boardContext?.cssCache ?? runtime?.cssCache ?? defaultSafeAreaCssCache;
}

/** @param {Record<string, any>} headers */
function applyGzipHeaders(headers) {
  delete headers['content-length'];
  delete headers['accept-ranges'];
  delete headers['content-md5'];
  delete headers.digest;
  headers['content-encoding'] = 'gzip';
  headers.vary = mergeResponseVary(headers);
  if (headers.etag) headers.etag = appendGzipEtag(headers.etag);
}

/**
 * 输出安全区改写后的 CSS 响应：支持 64 项 LRU、W/"<sha256前16位>-sa" ETag、304 短路与 >16KB 按需动态 gzip。
 * @param {Record<string, any>} params
 */
export async function sendSafeAreaCssResponse({
  request,
  response,
  status = 200,
  headers,
  rewrittenEntry = null,
  rawText = null,
  cacheKey = null,
  safeAreaKey = '',
  allowCache = true,
  cssCache = null,
  rewriteSafeAreaCss,
}) {
  const cache = cssCache ?? defaultSafeAreaCssCache;
  let entry = rewrittenEntry;
  if (!entry && allowCache && cacheKey) {
    entry = cache.get(cacheKey);
  }
  if (!entry) {
    const body = rewriteSafeAreaCss(rawText ?? '');
    const etag = buildSafeAreaCssEtag(body, safeAreaKey);
    entry = { body, etag };
    if (cacheKey) {
      if (allowCache) cache.set(cacheKey, entry);
      else cache.delete?.(cacheKey);
    }
  }

  for (const h of ['content-encoding', 'etag', 'last-modified', 'content-md5', 'digest', 'accept-ranges']) {
    delete headers[h];
  }
  headers['content-type'] = 'text/css; charset=utf-8';
  const bodyBuf = Buffer.from(entry.body, 'utf8');

  if (!allowCache || status !== 200) {
    headers['cache-control'] = 'no-store';
    headers['content-length'] = String(bodyBuf.length);
    response.writeHead(status, headers).end(request.method === 'HEAD' ? undefined : bodyBuf);
    return;
  }

  const willGzip = request.method !== 'HEAD' &&
    bodyBuf.length > MIN_DYNAMIC_GZIP_BYTES &&
    acceptsGzip(request.headers['accept-encoding']);
  const effectiveEtag = willGzip ? appendGzipEtag(entry.etag) : entry.etag;
  headers['cache-control'] = 'private, no-cache';
  headers.etag = effectiveEtag;
  headers.vary = mergeResponseVary(headers);

  if (matchesIfNoneMatch(request.headers['if-none-match'], effectiveEtag)) {
    delete headers['content-length'];
    response.writeHead(304, headers).end();
    return;
  }

  if (request.method === 'HEAD') {
    headers['content-length'] = String(bodyBuf.length);
    response.writeHead(200, headers).end();
    return;
  }

  if (willGzip) {
    const gz = await gzipAsync(bodyBuf);
    if (response.destroyed) return;
    delete headers['content-length'];
    delete headers['accept-ranges'];
    headers['content-encoding'] = 'gzip';
    response.writeHead(200, headers).end(gz);
    return;
  }

  headers['content-length'] = String(bodyBuf.length);
  response.writeHead(200, headers).end(bodyBuf);
}

/** @param {any} tapTrafficResponse @param {any} tapContext @param {Buffer} rawBuffer @param {Record<string, any>} originalHeaders */
function tapBufferedTraffic(tapTrafficResponse, tapContext, rawBuffer, originalHeaders) {
  if (!tapContext?.traffic || !tapTrafficResponse) return;
  const tapStream = Readable.from([rawBuffer]);
  tapTrafficResponse(tapStream, { ...tapContext, headers: originalHeaders });
  tapStream.resume();
}

/**
 * 流式/有界缓冲转发代理非改写响应：处理无 ETag 开发服弱 ETag 补全（<=4MB）与 >16KB 静态文本按需动态 gzip。
 * @param {Record<string, any>} params
 */
export async function streamProxyStaticResponse({
  request,
  response,
  result,
  status,
  headers,
  allowStaticCacheResponse,
  bypassStaticCache,
  tapTrafficResponse,
  tapContext,
}) {
  if (
    allowStaticCacheResponse &&
    status === 304 &&
    headers.etag &&
    typeof request.headers['if-none-match'] === 'string' &&
    request.headers['if-none-match'].includes('-gz"') &&
    matchesIfNoneMatch(request.headers['if-none-match'], appendGzipEtag(headers.etag))
  ) {
    headers.etag = appendGzipEtag(headers.etag);
  }

  const encoding = (headers['content-encoding'] ?? '').trim().toLowerCase();
  const isUncompressed = !encoding || encoding === 'identity';
  const contentType = headers['content-type'] ?? '';
  const declaredLength = headers['content-length'] !== undefined ? Number(headers['content-length']) : NaN;
  const canDynamicGzip = allowStaticCacheResponse &&
    !bypassStaticCache &&
    status === 200 &&
    request.method !== 'HEAD' &&
    isUncompressed &&
    acceptsGzip(request.headers['accept-encoding']) &&
    isCompressibleStaticMime(contentType);
  const needsSyntheticEtag = allowStaticCacheResponse &&
    !bypassStaticCache &&
    status === 200 &&
    request.method !== 'HEAD' &&
    !headers.etag &&
    !headers['last-modified'] &&
    (!Number.isFinite(declaredLength) || declaredLength <= MAX_SYNTHETIC_ETAG_BYTES);

  if (needsSyntheticEtag) {
    const tapHeaders = { ...headers };
    const chunks = [];
    let total = 0;
    const iterator = result[Symbol.asyncIterator]();
    while (true) {
      const next = await iterator.next();
      if (next.done) break;
      const chunk = next.value;
      total += chunk.length;
      if (total > MAX_SYNTHETIC_ETAG_BYTES) {
        const replay = Readable.from((async function* () {
          yield* chunks;
          yield chunk;
          while (true) {
            const rest = await iterator.next();
            if (rest.done) break;
            yield rest.value;
          }
        })());
        if (tapContext?.traffic) tapTrafficResponse(replay, { ...tapContext, headers: tapHeaders });
        if (canDynamicGzip) {
          applyGzipHeaders(headers);
          response.writeHead(status, headers);
          response.flushHeaders();
          await pipeline(replay, createGzip(), response);
        } else {
          response.writeHead(status, headers);
          response.flushHeaders();
          await pipeline(replay, response);
        }
        return;
      }
      chunks.push(chunk);
    }
    const rawBuffer = Buffer.concat(chunks);
    const baseEtag = computeWeakEtag(rawBuffer);
    const willGzip = canDynamicGzip && rawBuffer.length > MIN_DYNAMIC_GZIP_BYTES;
    const effectiveEtag = willGzip ? appendGzipEtag(baseEtag) : baseEtag;
    headers.etag = effectiveEtag;
    headers.vary = mergeResponseVary(headers);
    if (matchesIfNoneMatch(request.headers['if-none-match'], effectiveEtag)) {
      delete headers['content-length'];
      delete headers['content-encoding'];
      delete headers['accept-ranges'];
      response.writeHead(304, headers).end();
      return;
    }
    tapBufferedTraffic(tapTrafficResponse, tapContext, rawBuffer, tapHeaders);
    if (willGzip) {
      const gz = await gzipAsync(rawBuffer);
      if (response.destroyed) return;
      applyGzipHeaders(headers);
      response.writeHead(200, headers).end(gz);
      return;
    }
    headers['content-length'] = String(rawBuffer.length);
    response.writeHead(200, headers).end(rawBuffer);
    return;
  }

  if (canDynamicGzip) {
    const tapHeaders = { ...headers };
    if (Number.isFinite(declaredLength)) {
      if (declaredLength > MIN_DYNAMIC_GZIP_BYTES) {
        if (tapContext?.traffic) tapTrafficResponse(result, { ...tapContext, headers: tapHeaders });
        applyGzipHeaders(headers);
        response.writeHead(status, headers);
        response.flushHeaders();
        await pipeline(result, createGzip(), response);
        return;
      }
    } else {
      const chunks = [];
      let total = 0;
      const iterator = result[Symbol.asyncIterator]();
      while (true) {
        const next = await iterator.next();
        if (next.done) break;
        const chunk = next.value;
        total += chunk.length;
        if (total > MIN_DYNAMIC_GZIP_BYTES) {
          const replay = Readable.from((async function* () {
            yield* chunks;
            yield chunk;
            while (true) {
              const rest = await iterator.next();
              if (rest.done) break;
              yield rest.value;
            }
          })());
          if (tapContext?.traffic) tapTrafficResponse(replay, { ...tapContext, headers: tapHeaders });
          applyGzipHeaders(headers);
          response.writeHead(status, headers);
          response.flushHeaders();
          await pipeline(replay, createGzip(), response);
          return;
        }
        chunks.push(chunk);
      }
      const rawBuffer = Buffer.concat(chunks);
      tapBufferedTraffic(tapTrafficResponse, tapContext, rawBuffer, tapHeaders);
      headers['content-length'] = String(rawBuffer.length);
      response.writeHead(status, headers).end(rawBuffer);
      return;
    }
  }

  if (request.method !== 'HEAD' && status !== 204 && status !== 304 && tapContext?.traffic) {
    tapTrafficResponse(result, { ...tapContext, headers });
  }
  response.writeHead(status, headers);
  response.flushHeaders();
  await pipeline(result, response);
}

/** @param {string} pathname */
function decodeStaticSegments(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (!decoded.startsWith('/') || decoded.includes('\0') || decoded.includes('\\')) return null;
  const rawSegments = decoded.slice(1).split('/').filter(Boolean);
  for (const segment of rawSegments) {
    if (segment === '.' || segment === '..') return null;
    if (segment.startsWith('.') && segment !== '.well-known') return null;
  }
  return rawSegments;
}

/** @param {string} rootReal @param {string[]} segments */
async function resolveSafeFile(rootReal, segments) {
  const candidate = segments.length ? path.join(rootReal, ...segments) : path.join(rootReal, 'index.html');
  if (!within(rootReal, candidate)) return { kind: 'forbidden' };
  let stat;
  try {
    stat = await lstat(candidate);
  } catch (error) {
    if (/** @type {any} */ (error).code === 'ENOENT' || /** @type {any} */ (error).code === 'ENOTDIR') return { kind: 'missing' };
    throw error;
  }
  let target = candidate;
  if (stat.isDirectory()) {
    target = path.join(candidate, 'index.html');
    try {
      stat = await lstat(target);
    } catch (error) {
      if (/** @type {any} */ (error).code === 'ENOENT') return { kind: 'missing' };
      throw error;
    }
  }
  let resolved;
  try {
    resolved = await realpath(target);
  } catch (error) {
    if (/** @type {any} */ (error).code === 'ENOENT') return { kind: 'missing' };
    throw error;
  }
  if (!within(rootReal, resolved)) return { kind: 'forbidden' };
  const realStat = await lstat(resolved);
  if (!realStat.isFile()) return { kind: 'forbidden' };
  return { kind: 'file', filePath: resolved, stat: realStat };
}

/** @param {string} pathname @param {unknown} acceptHeader */
function shouldSpaFallback(pathname, acceptHeader) {
  const ext = path.extname(pathname).toLowerCase();
  if (!ext) return true;
  if (NON_FALLBACK_EXTS.has(ext)) return false;
  return /text\/html/i.test(String(acceptHeader ?? ''));
}

/**
 * 将管理员受控静态构建目录挂载为上游服务（支持 SPA fallback、路径穿越与符号链接越界拦截，以及桥脚本/安全区改写）。
 * @param {any} request
 * @param {any} response
 * @param {any} service
 * @param {any} runtime
 * @param {any} boardContext
 * @param {any} helpers
 */
export async function serveStaticUpstream(request, response, service, runtime, boardContext, helpers) {
  if (response.destroyed) return;
  if (!['GET', 'HEAD'].includes(request.method)) {
    response.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('静态上游仅支持 GET/HEAD');
    return;
  }
  const qIdx = request.url.indexOf('?');
  const rawPath = qIdx === -1 ? request.url : request.url.slice(0, qIdx);
  let target;
  /** @type {string | null} */
  let bridgeNonce = null;
  /** @type {Record<string, string> | null} */
  let builtinHeaders = null;
  if (typeof service.resolveFile === 'function') {
    const builtin = await resolveBuiltinStaticRequest(service, rawPath);
    if (!builtin.ok) { response.writeHead(builtin.status, builtin.headers).end(builtin.body); return; }
    target = builtin.target;
    bridgeNonce = builtin.bridgeNonce;
    builtinHeaders = builtin.headers;
  } else {
    const segments = decodeStaticSegments(rawPath);
    if (!segments) { response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('请求路径无效'); return; }
    let rootReal;
    try { rootReal = await realpath(service.staticRoot); } catch { response.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }).end('静态上游目录不可用'); return; }
    target = await resolveSafeFile(rootReal, segments);
    if (target.kind === 'missing' && service.spaFallback !== false && shouldSpaFallback(rawPath, request.headers.accept)) {
      target = await resolveSafeFile(rootReal, ['index.html']);
    }
    if (target.kind === 'forbidden') { response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('禁止访问越界路径'); return; }
    if (target.kind !== 'file') { response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('静态资源不存在'); return; }
  }

  const ext = path.extname(target.filePath ?? '').toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  /** @type {Record<string, any>} */
  const headers = {
    'content-type': contentType,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(service.originAgentCluster !== false ? { 'origin-agent-cluster': '?1' } : {}),
    ...(builtinHeaders ?? {}),
  };

  const isPc = Boolean(boardContext.isPc);
  const rewriteEnabled = service.safeAreaRewrite !== false && !isPc;
  const safeArea = boardContext.safeArea ?? { top: 0, right: 0, bottom: 0, left: 0 };
  const bypassStaticCache = Boolean(boardContext.bypassStaticCache);
  const fileEtag = target.stat ? `W/"${target.stat.size.toString(16)}-${Math.trunc(target.stat.mtimeMs).toString(16)}"` : '';

  if (ext === '.css' && rewriteEnabled) {
    const allowCssCache = helpers?.allowStaticCache !== false && !bypassStaticCache && !isHmrPath(rawPath);
    const safeAreaKey = formatSafeAreaKey(safeArea, rewriteEnabled);
    const cssCache = resolveSafeAreaCssCache(boardContext, runtime);
    const cacheKey = fileEtag ? buildSafeAreaCssCacheKey(service, rawPath, fileEtag, safeAreaKey) : null;
    const cached = allowCssCache && cacheKey ? cssCache.get(cacheKey) : null;
    const rawText = cached ? null : (await readFile(target.filePath ?? '')).toString('utf8');
    await sendSafeAreaCssResponse({
      request,
      response,
      status: 200,
      headers,
      rewrittenEntry: cached,
      rawText,
      cacheKey,
      safeAreaKey,
      allowCache: allowCssCache,
      cssCache,
      rewriteSafeAreaCss: helpers.rewriteSafeAreaCss,
    });
    return;
  }

  const canStaticCache = helpers?.allowStaticCache !== false &&
    !bypassStaticCache &&
    isStaticCacheablePath(target.filePath, { rewriteCss: rewriteEnabled }) &&
    ext !== '.html' && ext !== '.htm' &&
    !(ext === '.css' && rewriteEnabled);
  let willGzip = false;
  if (canStaticCache && target.stat) {
    willGzip = request.method !== 'HEAD' &&
      target.stat.size > MIN_DYNAMIC_GZIP_BYTES &&
      acceptsGzip(request.headers['accept-encoding']) &&
      isCompressibleStaticMime(contentType);
    const effectiveEtag = willGzip ? appendGzipEtag(fileEtag) : fileEtag;
    if (!builtinHeaders?.['cache-control']) headers['cache-control'] = staticCacheControlFor(rawPath, headers.vary);
    headers.etag = effectiveEtag;
    headers['last-modified'] = target.stat.mtime.toUTCString();
    headers.vary = mergeResponseVary(headers);
    if (matchesIfNoneMatch(request.headers['if-none-match'], effectiveEtag)) {
      response.writeHead(304, headers).end();
      return;
    }
  }

  const rawBuffer = await readFile(target.filePath ?? '');

  if (request.method === 'HEAD') {
    headers['content-length'] = String(rawBuffer.length);
    response.writeHead(200, headers).end();
    return;
  }

  if (ext === '.html' || ext === '.htm') {
    helpers.resetMockHitsOnHtmlNavigation?.(request, 200, true, true, boardContext);
    const text = rawBuffer.toString('utf8');
    const rewritten = rewriteEnabled ? helpers.rewriteSafeAreaHtml(text) : text;
    const themeParam = service.themeVia === 'query' && service.themeParam ? service.themeParam : '';
    const frame = boardContext.canBind && request.headers['sec-fetch-dest'] === 'iframe' ? boardContext.frames.issue(service.proxyOrigin, { pageViewportFit: detectViewportFitFromHtml(rewritten) }) : null;
    const body = helpers.injectBridge(rewritten, headers['content-security-policy'] ?? null, runtime.canvasOrigin, false, {
      safeArea,
      safeAreaMode: boardContext.context?.safeAreaMode,
      safeAreaAdapt: boardContext.context?.safeAreaAdapt,
      serviceSafeAreaMode: service.safeAreaMode,
      container: helpers.containerPayload ? helpers.containerPayload(service, boardContext.context, isPc, boardContext.device) : null,
      isPc,
      rewriteEnabled,
      themeParam,
      frame, ...(bridgeNonce ? { scriptNonce: bridgeNonce } : {}),
      phishingMode: boardContext.phishingMode ?? null,
      surfaceKind: boardContext.surfaceKind ?? null,
      capsuleSafeArea: boardContext.capsuleSafeArea ?? null,
    });
    boardContext.applyStorageIsolation?.(headers);
    if (typeof body !== 'string') {
      response.writeHead(200, headers);
      await helpers.finishFrame(response, service, boardContext, frame.nonce, body);
    } else {
      headers['content-length'] = String(Buffer.byteLength(body));
      response.writeHead(200, headers).end(body);
    }
    return;
  }

  if (willGzip && rawBuffer.length > MIN_DYNAMIC_GZIP_BYTES) {
    const gz = await gzipAsync(rawBuffer);
    if (response.destroyed) return;
    applyGzipHeaders(headers);
    response.writeHead(200, headers).end(gz);
    return;
  }

  headers['content-length'] = String(rawBuffer.length);
  response.writeHead(200, headers).end(rawBuffer);
}
