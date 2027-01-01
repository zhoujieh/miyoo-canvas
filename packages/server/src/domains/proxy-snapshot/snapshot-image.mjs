// @ts-check
import { randomBytes } from 'node:crypto';
import { safeEqualText } from '../kernel/runtime-utils.mjs';
import {
  DEFAULT_MAX_BYTES,
  SnapshotFetchError,
  createExternalFetchProxy,
  isBlockedIp,
  parseExternalUrl,
  parseIpv6Groups,
  resolvePinnedAddresses,
} from './safe-fetch.mjs';

// 安全抓取内核已抽到 safe-fetch.mjs；这里保留历史导出，供 cloud-config / voice-* 与既有测试沿用。
export { isBlockedIp, parseIpv6Groups, resolvePinnedAddresses };
export const parseExternalImageUrl = parseExternalUrl;

const DEFAULT_MAX_CONCURRENT = 6;
const ALLOWED_BODY_KEYS = new Set(['boardId', 'url']);
const IMAGE_ACCEPT = 'image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.1';

const ALLOWED_IMAGE_MIMES = new Map([
  ['image/png', 'image/png'],
  ['image/jpeg', 'image/jpeg'],
  ['image/jpg', 'image/jpeg'],
  ['image/gif', 'image/gif'],
  ['image/webp', 'image/webp'],
  ['image/avif', 'image/avif'],
  ['image/bmp', 'image/bmp'],
  ['image/x-icon', 'image/x-icon'],
  ['image/vnd.microsoft.icon', 'image/vnd.microsoft.icon'],
]);

const DEFAULT_PAGE_TOKEN_LIMIT = 512;

const defaultCompareToken = safeEqualText;

/**
 * Determine whether an incoming project root request should be issued a fresh page token.
 * Blocks non-document / non-navigate / cross-site subresource floods from exhausting active tokens.
 * 本地模式严格要求 `Sec-Fetch-Dest: document`（或同源 `X-Miyoo-Token-Refresh: 1`），拒绝裸进程套取 PageToken；
 * 公网评审模式保持既有行为不变（已由公网会话口令守门）。
 * @param {any} request
 * @param {{ isPublicReview?: boolean }} [options]
 * @returns {boolean}
 */
export function shouldIssuePageToken(request, { isPublicReview = false } = {}) {
  if (!request || (request.method !== 'GET' && request.method !== 'HEAD')) return false;
  const headers = request.headers ?? {};
  const fetchSite = String(headers['sec-fetch-site'] ?? '').trim().toLowerCase();
  const fetchDest = String(headers['sec-fetch-dest'] ?? '').trim().toLowerCase();
  const fetchMode = String(headers['sec-fetch-mode'] ?? '').trim().toLowerCase();
  const fetchUser = String(headers['sec-fetch-user'] ?? '').trim();
  const tokenRefresh = String(headers['x-miyoo-token-refresh'] ?? '').trim() === '1';
  if (tokenRefresh) {
    if (isPublicReview) {
      if (fetchSite === 'cross-site' || (fetchSite && fetchSite !== 'same-origin')) return false;
    } else if (fetchSite !== 'same-origin') {
      return false;
    }
    const referer = typeof headers.referer === 'string' ? headers.referer.trim() : '';
    if (referer) {
      const reqHost = typeof headers.host === 'string' ? headers.host.trim().toLowerCase() : '';
      if (!reqHost) return false;
      try {
        if (new URL(referer).host.toLowerCase() !== reqHost) return false;
      } catch {
        return false;
      }
    }
    const allowedDest = !fetchDest || fetchDest === 'empty' || fetchDest === 'document';
    const allowedMode = !fetchMode || fetchMode === 'cors' || fetchMode === 'same-origin' || fetchMode === 'navigate';
    return allowedDest && allowedMode;
  }
  if (isPublicReview) {
    if (fetchDest && fetchDest !== 'document') return false;
    if ((fetchSite || fetchDest) && fetchMode && fetchMode !== 'navigate') return false;
    if (fetchSite === 'cross-site') {
      return fetchDest === 'document' && fetchMode === 'navigate' && fetchUser === '?1';
    }
    return true;
  }
  // 本地模式：若完全未携带任何 Sec-Fetch-* 头（兼容旧 Safari <16.4 / 内嵌 WebView 导航），
  // 仅在 Accept 明确包含 text/html 且无跨站 Origin 时放行；一旦携带 Sec-Fetch-* 则严格要求 document 导航。
  const hasAnySecFetch = Boolean(fetchSite || fetchDest || fetchMode || fetchUser);
  if (!hasAnySecFetch) {
    if (headers.origin !== undefined) return false;
    const accept = String(headers.accept ?? '');
    return /\btext\/html\b/i.test(accept);
  }
  if (fetchDest !== 'document') return false;
  if (fetchMode && fetchMode !== 'navigate') return false;
  if (fetchSite === 'cross-site') {
    return fetchMode === 'navigate' && fetchUser === '?1';
  }
  return true;
}

/**
 * LRU-bounded store for X-Miyoo-Page-Token values so active canvas tabs are refreshed on use
 * and cannot be trivially evicted by bursts of fresh page loads.
 */
export function createPageTokenStore({ limit = DEFAULT_PAGE_TOKEN_LIMIT, compare = defaultCompareToken } = {}) {
  /** @type {Set<string>} */
  const tokens = new Set();
  const issue = () => {
    const token = randomBytes(32).toString('hex');
    tokens.add(token);
    while (tokens.size > limit) {
      const oldest = tokens.values().next().value;
      if (oldest !== undefined) tokens.delete(oldest);
    }
    return token;
  };
  /** @param {unknown} provided */
  const verify = provided => {
    if (typeof provided !== 'string' || !/^[a-f0-9]{64}$/.test(provided)) return false;
    let matched = null;
    for (const candidate of tokens) {
      if (compare(provided, candidate)) matched = candidate;
    }
    if (!matched) return false;
    tokens.delete(matched);
    tokens.add(matched);
    return true;
  };
  return { tokens, issue, verify };
}

/**
 * Verify that raw bytes begin with the expected magic signature for a raster image MIME.
 * @param {Buffer | Uint8Array | null | undefined} bytes
 * @param {string} mime
 * @returns {boolean}
 */
export function matchesImageSignature(bytes, mime) {
  if (!bytes || !bytes.length) return false;
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (mime === 'image/png') {
    return buf.length >= 8 &&
      buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a;
  }
  if (mime === 'image/jpeg') {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mime === 'image/gif') {
    if (buf.length < 6) return false;
    const header = buf.subarray(0, 6).toString('ascii');
    return header === 'GIF87a' || header === 'GIF89a';
  }
  if (mime === 'image/webp') {
    return buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  if (mime === 'image/avif') {
    if (buf.length < 12 || buf.subarray(4, 8).toString('ascii') !== 'ftyp') return false;
    const brand = buf.subarray(8, 12).toString('ascii');
    return brand === 'avif' || brand === 'avis' || brand === 'mif1';
  }
  if (mime === 'image/bmp') {
    return buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d;
  }
  if (mime === 'image/x-icon' || mime === 'image/vnd.microsoft.icon') {
    return buf.length >= 4 &&
      buf[0] === 0x00 && buf[1] === 0x00 && (buf[2] === 0x01 || buf[2] === 0x02) && buf[3] === 0x00;
  }
  return false;
}

/**
 * Create a tightly bounded, SSRF-hardened, credential-free external image proxy for client snapshots.
 * `cache` 仅本地模式传入（公网不缓存，避免跨访客）。
 * @param {any} [options]
 */
export function createSnapshotImageProxy({
  maxBytes = DEFAULT_MAX_BYTES,
  maxConcurrent = DEFAULT_MAX_CONCURRENT,
  ...rest
} = {}) {
  const profile = {
    kind: 'image',
    accept: IMAGE_ACCEPT,
    maxBytes,
    /** @param {string} rawMime */
    classify(rawMime) {
      const mime = ALLOWED_IMAGE_MIMES.get(rawMime);
      if (!mime) throw new SnapshotFetchError(415, '外链资源不是允许的图片类型');
      return mime;
    },
    /** @param {Buffer} body @param {string} mime */
    finalize(body, mime) {
      if (!matchesImageSignature(body, mime)) throw new SnapshotFetchError(415, '外链图片内容与类型不匹配');
      return mime;
    },
  };
  const proxy = createExternalFetchProxy({
    ...rest,
    noun: '外链图片',
    maxConcurrent,
    allowedKeys: ALLOWED_BODY_KEYS,
    selectProfile: () => profile,
  });
  return {
    handle: proxy.handle,
    /** @param {string} rawUrl @param {AbortSignal} [signal] */
    fetchImage: (rawUrl, signal) => proxy.fetchResource(rawUrl, signal, profile),
  };
}
