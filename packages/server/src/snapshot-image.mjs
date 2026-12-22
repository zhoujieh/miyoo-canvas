import { randomBytes } from 'node:crypto';
import { safeEqualText } from './runtime-utils.mjs';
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
 */
export function shouldIssuePageToken(request) {
  if (!request || request.method !== 'GET') return false;
  const headers = request.headers ?? {};
  const fetchSite = String(headers['sec-fetch-site'] ?? '').trim().toLowerCase();
  const fetchDest = String(headers['sec-fetch-dest'] ?? '').trim().toLowerCase();
  const fetchMode = String(headers['sec-fetch-mode'] ?? '').trim().toLowerCase();
  // 浏览器发送 Fetch Metadata 时必然附带 Sec-Fetch-Site/Dest；Node undici fetch 仅发 sec-fetch-mode: cors。
  if (fetchDest && fetchDest !== 'document') return false;
  if ((fetchSite || fetchDest) && fetchMode && fetchMode !== 'navigate') return false;
  if (fetchSite === 'cross-site') {
    return fetchDest === 'document' && fetchMode === 'navigate' && String(headers['sec-fetch-user'] ?? '').trim() === '?1';
  }
  return true;
}

/**
 * LRU-bounded store for X-Miyoo-Page-Token values so active canvas tabs are refreshed on use
 * and cannot be trivially evicted by bursts of fresh page loads.
 */
export function createPageTokenStore({ limit = DEFAULT_PAGE_TOKEN_LIMIT, compare = defaultCompareToken } = {}) {
  const tokens = new Set();
  const issue = () => {
    const token = randomBytes(32).toString('hex');
    tokens.add(token);
    while (tokens.size > limit) {
      tokens.delete(tokens.values().next().value);
    }
    return token;
  };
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
 */
export function matchesImageSignature(bytes, mime) {
  if (!bytes || !bytes.length) return false;
  if (mime === 'image/png') {
    return bytes.length >= 8 &&
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  }
  if (mime === 'image/jpeg') {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mime === 'image/gif') {
    if (bytes.length < 6) return false;
    const header = bytes.subarray(0, 6).toString('ascii');
    return header === 'GIF87a' || header === 'GIF89a';
  }
  if (mime === 'image/webp') {
    return bytes.length >= 12 &&
      bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
      bytes.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  if (mime === 'image/avif') {
    if (bytes.length < 12 || bytes.subarray(4, 8).toString('ascii') !== 'ftyp') return false;
    const brand = bytes.subarray(8, 12).toString('ascii');
    return brand === 'avif' || brand === 'avis' || brand === 'mif1';
  }
  if (mime === 'image/bmp') {
    return bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d;
  }
  if (mime === 'image/x-icon' || mime === 'image/vnd.microsoft.icon') {
    return bytes.length >= 4 &&
      bytes[0] === 0x00 && bytes[1] === 0x00 && (bytes[2] === 0x01 || bytes[2] === 0x02) && bytes[3] === 0x00;
  }
  return false;
}

/**
 * Create a tightly bounded, SSRF-hardened, credential-free external image proxy for client snapshots.
 * `cache` 仅本地模式传入（公网不缓存，避免跨访客）。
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
    classify(rawMime) {
      const mime = ALLOWED_IMAGE_MIMES.get(rawMime);
      if (!mime) throw new SnapshotFetchError(415, '外链资源不是允许的图片类型');
      return mime;
    },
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
  return { handle: proxy.handle, fetchImage: (rawUrl, signal) => proxy.fetchResource(rawUrl, signal, profile) };
}
