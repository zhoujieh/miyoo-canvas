// @ts-check
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

export const IMMUTABLE_UI_CACHE_CONTROL = 'public, max-age=31536000, immutable';
export const REVALIDATE_UI_CACHE_CONTROL = 'no-cache';
export const MIN_UI_COMPRESS_BYTES = 1024;
const MAX_UI_CACHE_ENTRIES = 256;

const NON_IMMUTABLE_UI_ENTRIES = new Set([
  'workspace.js',
  'workspace.css',
  'lucide-icons-chunk.js',
  'voice-stt-worker.js',
]);

const COMPRESSIBLE_UI_EXTS = new Set(['.js', '.css', '.svg']);

// esbuild splitting chunk / asset 文件名采用 8 位大写字母数字哈希（chunk-[A-Z0-9]{8}.js 或 [name]-[A-Z0-9]{8}.ext）
const ESBUILD_HASHED_UI_FILE_RE = /^[\w.-]+-[A-Z0-9]{8}\.(?:js|css|svg|png|woff2?|ttf)$/;
const HEX_HASHED_UI_FILE_RE = /^[\w.-]+-(?=[0-9a-f]{8,}\.)(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\.(?:js|css|svg|png|woff2?|ttf)$/;

/**
 * 判断 `/ui/<filename>` 是否为带内容哈希的不可变产物（入口文件恒返回 false，确保 runtime:sync 换版后不命中旧缓存）
 * @param {string} filename
 * @returns {boolean}
 */
export function isImmutableUiFilename(filename) {
  if (!filename || NON_IMMUTABLE_UI_ENTRIES.has(filename)) return false;
  return ESBUILD_HASHED_UI_FILE_RE.test(filename) || HEX_HASHED_UI_FILE_RE.test(filename);
}

/**
 * @param {string} ext
 * @returns {boolean}
 */
export function isCompressibleUiExt(ext) {
  return COMPRESSIBLE_UI_EXTS.has(ext.toLowerCase());
}

/**
 * 解析客户端 Accept-Encoding，优先 br，其次 gzip；显式 q=0 视为拒绝
 * @param {string | string[] | undefined} rawHeader
 * @returns {'br' | 'gzip' | null}
 */
export function selectUiEncoding(rawHeader) {
  const value = Array.isArray(rawHeader) ? rawHeader.join(',') : String(rawHeader ?? '');
  if (!value) return null;
  let brQ = 0;
  let gzipQ = 0;
  for (const part of value.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [rawToken, ...params] = trimmed.split(';');
    const token = rawToken.trim().toLowerCase();
    if (token !== 'br' && token !== 'gzip') continue;
    let q = 1;
    for (const param of params) {
      const [k, v] = param.split('=');
      if (k && k.trim().toLowerCase() === 'q' && v !== undefined) {
        const parsed = Number.parseFloat(v.trim());
        q = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    if (token === 'br' && q > brQ) brQ = q;
    if (token === 'gzip' && q > gzipQ) gzipQ = q;
  }
  if (brQ > 0) return 'br';
  if (gzipQ > 0) return 'gzip';
  return null;
}

/** @param {string} tag */
function stripWeakPrefix(tag) {
  const trimmed = tag.trim();
  return trimmed.startsWith('W/') || trimmed.startsWith('w/') ? trimmed.slice(2).trim() : trimmed;
}

/**
 * 校验 If-None-Match 是否命中当前 ETag（支持多值、通配符 * 与反代改写的弱 ETag）
 * @param {string | string[] | undefined} rawHeader
 * @param {string} currentEtag
 * @returns {boolean}
 */
export function ifNoneMatchMatches(rawHeader, currentEtag) {
  const value = Array.isArray(rawHeader) ? rawHeader.join(',') : String(rawHeader ?? '');
  if (!value.trim()) return false;
  const normalizedTarget = stripWeakPrefix(currentEtag);
  for (const token of value.split(',')) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    if (trimmed === '*') return true;
    if (stripWeakPrefix(trimmed) === normalizedTarget) return true;
  }
  return false;
}

/**
 * @typedef {{
 *   mtimeMs: number,
 *   size: number,
 *   raw: Buffer,
 *   baseEtag: string,
 *   br: Buffer | null | undefined,
 *   gzip: Buffer | null | undefined,
 * }} UiCacheEntry
 */

/**
 * @typedef {{
 *   request: import('node:http').IncomingMessage,
 *   response: import('node:http').ServerResponse,
 *   filePath: string,
 *   filename: string,
 *   mimeType: string,
 *   csp: string,
 *   send: (response: import('node:http').ServerResponse, status: number, body: string | Buffer, headers?: Record<string, string>) => unknown,
 * }} ServeUiAssetParams
 */

/**
 * 创建 `/ui/*` 进程级静态资源内存缓存（含强 ETag、304 与 br/gzip 压缩缓存）
 */
export function createUiStaticCache() {
  /** @type {Map<string, UiCacheEntry>} */
  const cache = new Map();

  /** @param {string} filePath @returns {Promise<UiCacheEntry>} */
  async function loadEntry(filePath) {
    const fileStat = await stat(filePath);
    const cached = cache.get(filePath);
    if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
      return cached;
    }
    const raw = await readFile(filePath);
    const baseEtag = createHash('sha256').update(raw).digest('hex').slice(0, 24);
    /** @type {UiCacheEntry} */
    const next = {
      mtimeMs: fileStat.mtimeMs,
      size: fileStat.size,
      raw,
      baseEtag,
      br: undefined,
      gzip: undefined,
    };
    if (cache.size >= MAX_UI_CACHE_ENTRIES && !cache.has(filePath)) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(filePath, next);
    return next;
  }

  /**
   * @param {UiCacheEntry} entry
   * @param {'br' | 'gzip'} encoding
   * @returns {Promise<Buffer | null>}
   */
  async function getCompressed(entry, encoding) {
    if (encoding === 'br') {
      if (entry.br === undefined) {
        const compressed = await brotliCompressAsync(entry.raw, {
          params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
        });
        entry.br = compressed.length < entry.raw.length ? compressed : null;
      }
      return entry.br;
    }
    if (entry.gzip === undefined) {
      const compressed = await gzipAsync(entry.raw, { level: 6 });
      entry.gzip = compressed.length < entry.raw.length ? compressed : null;
    }
    return entry.gzip;
  }

  /** @param {ServeUiAssetParams} params */
  async function serveUiAsset({ request, response, filePath, filename, mimeType, csp, send }) {
    const entry = await loadEntry(filePath);
    const immutable = isImmutableUiFilename(filename);
    const compressible = isCompressibleUiExt(path.extname(filename)) && entry.raw.length > MIN_UI_COMPRESS_BYTES;
    const preferred = compressible ? selectUiEncoding(request.headers['accept-encoding']) : null;

    /** @type {'br' | 'gzip' | null} */
    let activeEncoding = null;
    let payload = entry.raw;
    if (preferred) {
      const compressed = await getCompressed(entry, preferred);
      if (compressed) {
        activeEncoding = preferred;
        payload = compressed;
      }
    }

    const etag = activeEncoding ? `"${entry.baseEtag}-${activeEncoding}"` : `"${entry.baseEtag}"`;
    /** @type {Record<string, string>} */
    const headers = {
      'Cache-Control': immutable ? IMMUTABLE_UI_CACHE_CONTROL : REVALIDATE_UI_CACHE_CONTROL,
      ETag: etag,
      'Content-Security-Policy': csp,
    };
    if (compressible) {
      headers.Vary = 'Accept-Encoding';
    }

    if (ifNoneMatchMatches(request.headers['if-none-match'], etag)) {
      return send(response, 304, Buffer.alloc(0), headers);
    }

    headers['Content-Type'] = mimeType;
    if (activeEncoding) {
      headers['Content-Encoding'] = activeEncoding;
    }
    return send(response, 200, payload, headers);
  }

  return {
    serveUiAsset,
    clear: () => cache.clear(),
    size: () => cache.size,
  };
}
