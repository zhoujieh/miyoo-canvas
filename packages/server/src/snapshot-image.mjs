import { randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { lookup as dnsLookup } from 'node:dns';
import { isIP } from 'node:net';
import { Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { liveSource } from '../../canvas/src/board/live-budget.mjs';

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DECOMPRESS_CHUNK_SIZE = 16 * 1024;
const SUPPORTED_ENCODINGS = new Set(['', 'identity', 'gzip', 'x-gzip', 'deflate', 'br']);
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_REDIRECTS = 3;
const DEFAULT_MAX_CONCURRENT = 6;
const DEFAULT_MAX_QUEUE = 24;
const DEFAULT_ALLOWED_PORTS = new Set([80, 443]);
const MAX_REQUEST_BODY_BYTES = 8 * 1024;
const MAX_URL_LENGTH = 2048;
const UNSAFE_URL_CHARS = /[\s\x00-\x1f\x7f\\]/;
const ALLOWED_BODY_KEYS = new Set(['boardId', 'url']);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
]);
const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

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

class SnapshotImageError extends Error {
  constructor(status, message, headers, { retryable = false } = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
    this.retryable = retryable;
  }
}

const DEFAULT_PAGE_TOKEN_LIMIT = 512;

function defaultCompareToken(provided, candidate) {
  const a = Buffer.from(provided);
  const b = Buffer.from(candidate);
  return a.length === b.length && timingSafeEqual(a, b);
}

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

function isBlockedIpv4(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return true;
  const octets = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return true;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return true;
    octets.push(value);
  }
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / cloud metadata)
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 6to4 relay
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // multicast (224/4) & reserved/broadcast (240/4)
  return false;
}

export function parseIpv6Groups(raw) {
  let ip = raw.toLowerCase();
  if (ip.includes('%')) return null;
  if (ip.includes('.')) {
    const lastColon = ip.lastIndexOf(':');
    if (lastColon < 0) return null;
    const v4 = ip.slice(lastColon + 1);
    const parts = v4.split('.');
    if (parts.length !== 4 || parts.some(p => !/^(?:0|[1-9]\d{0,2})$/.test(p) || Number(p) > 255)) return null;
    const [a, b, c, d] = parts.map(Number);
    const hi = ((a << 8) | b).toString(16);
    const lo = ((c << 8) | d).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;
  const tokens = halves.length === 2 ? [...left, ...Array(missing).fill('0'), ...right] : left;
  if (tokens.length !== 8) return null;
  const groups = [];
  for (const token of tokens) {
    if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
    groups.push(parseInt(token, 16));
  }
  return groups;
}

function isBlockedIpv6(ip) {
  const g = parseIpv6Groups(ip);
  if (!g) return true;
  // IPv4-mapped (::ffff:0:0/96) and IPv4-translated (::ffff:0:0:0/96): block unconditionally
  // to prevent parser confusion (dns.lookup uses IPv4 directly for public A records).
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) return true;
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) return true;
  // Only allow Global Unicast (2000::/3), rejecting special-purpose sub-ranges.
  if ((g[0] & 0xe000) !== 0x2000) return true;
  if (g[0] === 0x2001 && g[1] === 0x0000) return true; // Teredo
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // Documentation
  if (g[0] === 0x2001 && (g[1] === 0x0002 || (g[1] & 0xfff0) === 0x0010 || (g[1] & 0xfff0) === 0x0020)) return true; // BMWG / ORCHID
  if (g[0] === 0x2002) return true; // 6to4
  return false;
}

/**
 * Returns true if the given IPv4/IPv6 literal is non-global, reserved, or unparseable.
 */
export function isBlockedIp(rawIp) {
  if (typeof rawIp !== 'string' || !rawIp) return true;
  const trimmed = rawIp.trim();
  if (!trimmed || trimmed.includes('%')) return true;
  const unbracketed = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  const kind = isIP(unbracketed);
  if (kind === 4) return isBlockedIpv4(unbracketed);
  if (kind === 6) return isBlockedIpv6(unbracketed);
  return true;
}

function isBlockedHostname(hostname) {
  const normalized = hostname.toLowerCase().replace(/\.+$/, '');
  if (!normalized) return true;
  if (BLOCKED_HOSTNAMES.has(normalized)) return true;
  return BLOCKED_HOST_SUFFIXES.some(suffix => normalized.endsWith(suffix));
}

function extractRawAuthorityHost(raw) {
  const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(raw);
  if (!match) return null;
  const authority = match[1];
  if (!authority || authority.includes('@')) return null;
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']');
    if (close < 0) return null;
    return authority.slice(0, close + 1);
  }
  const colon = authority.lastIndexOf(':');
  return colon >= 0 ? authority.slice(0, colon) : authority;
}

/**
 * Strictly parse and validate an external image URL (without performing DNS).
 */
export function parseExternalImageUrl(raw, { allowedPorts = DEFAULT_ALLOWED_PORTS } = {}) {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_URL_LENGTH || UNSAFE_URL_CHARS.test(raw)) {
    return null;
  }
  const rawHost = extractRawAuthorityHost(raw);
  if (!rawHost || rawHost.includes('%')) return null;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
  if (!Number.isInteger(port) || !allowedPorts.has(port)) return null;
  const unbracketed = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname;
  if (!unbracketed || unbracketed.includes('%')) return null;
  const ipKind = isIP(unbracketed);
  if (ipKind === 4 && rawHost.toLowerCase() !== unbracketed) return null;
  if (ipKind) {
    if (isBlockedIp(unbracketed)) return null;
  } else if (isBlockedHostname(unbracketed)) {
    return null;
  }
  return { url: parsed, hostname: unbracketed, port, ipKind };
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

function defaultLookupAll(hostname) {
  return new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error) reject(error);
      else resolve(addresses ?? []);
    });
  });
}

export async function resolvePinnedAddresses(target, lookupAll = defaultLookupAll) {
  if (target.ipKind) {
    if (isBlockedIp(target.hostname)) throw new SnapshotImageError(403, '禁止访问内网或受限地址');
    return [{ address: target.hostname, family: target.ipKind }];
  }
  let records;
  try {
    records = await lookupAll(target.hostname);
  } catch {
    throw new SnapshotImageError(502, '外链图片域名解析失败');
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new SnapshotImageError(502, '外链图片域名未解析到有效地址');
  }
  const validated = [];
  const seen = new Set();
  for (const record of records) {
    if (!record || typeof record.address !== 'string' || isBlockedIp(record.address)) {
      throw new SnapshotImageError(403, '禁止访问内网或受限地址');
    }
    if (!seen.has(record.address)) {
      seen.add(record.address);
      validated.push({ address: record.address, family: record.family === 6 ? 6 : 4 });
    }
  }
  return validated;
}

function createSemaphore(maxConcurrent, maxQueue) {
  let active = 0;
  const queue = [];

  function acquire(signal) {
    if (signal?.aborted) return Promise.reject(new SnapshotImageError(499, '请求已取消'));
    if (active < maxConcurrent) {
      active += 1;
      return Promise.resolve();
    }
    if (queue.length >= maxQueue) {
      return Promise.reject(new SnapshotImageError(429, '外链图片请求并发已达上限'));
    }
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal, onAbort: null };
      if (signal) {
        entry.onAbort = () => {
          const idx = queue.indexOf(entry);
          if (idx >= 0) queue.splice(idx, 1);
          reject(new SnapshotImageError(499, '请求已取消'));
        };
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      queue.push(entry);
    });
  }

  function release() {
    while (queue.length > 0) {
      const next = queue.shift();
      if (next.onAbort) next.signal?.removeEventListener('abort', next.onAbort);
      next.resolve();
      return;
    }
    active = Math.max(0, active - 1);
  }

  return { acquire, release };
}

function isValidSameOriginReferer(referer, origin, slug) {
  if (referer === undefined) return true;
  if (typeof referer !== 'string') return false;
  try {
    const parsed = new URL(referer);
    if (parsed.origin !== origin) return false;
    if (slug && !parsed.pathname.startsWith('/' + slug + '/')) return false;
    return true;
  } catch {
    return false;
  }
}

async function readStrictJsonBody(request) {
  const mediaType = String(request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/json') {
    throw new SnapshotImageError(415, '请求 Content-Type 必须为 application/json');
  }
  const declared = Number(request.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BODY_BYTES) {
    throw new SnapshotImageError(413, '请求体过大', { Connection: 'close' });
  }
  const chunks = [];
  let total = 0;
  const iterable = typeof request.iterator === 'function' ? request.iterator({ destroyOnReturn: false }) : request;
  for await (const chunk of iterable) {
    total += chunk.length;
    if (total > MAX_REQUEST_BODY_BYTES) {
      throw new SnapshotImageError(413, '请求体过大', { Connection: 'close' });
    }
    chunks.push(chunk);
  }
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total)));
  } catch {
    throw new SnapshotImageError(400, '请求体不是有效的 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SnapshotImageError(422, '请求体必须是 JSON 对象');
  }
  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_BODY_KEYS.has(key)) throw new SnapshotImageError(422, '请求体包含不支持的字段');
  }
  if (typeof parsed.boardId !== 'string' || !parsed.boardId || parsed.boardId.length > 128) {
    throw new SnapshotImageError(422, '缺少有效的 boardId');
  }
  if (typeof parsed.url !== 'string' || !parsed.url) {
    throw new SnapshotImageError(422, '缺少有效的 url');
  }
  return parsed;
}

function assertAuthorized(request, origin, { slug, verifyPageToken }) {
  if (request.method !== 'POST') {
    throw new SnapshotImageError(405, '请求方法不受支持', { Allow: 'POST' });
  }
  const originUrl = new URL(origin);
  const expectedHost = originUrl.host;
  if (request.headers.host) {
    const incomingUrl = URL.parse(`${originUrl.protocol}//${request.headers.host}`);
    if (!incomingUrl || incomingUrl.host !== expectedHost) {
      throw new SnapshotImageError(421, 'Host 不匹配');
    }
  }
  if (request.headers.origin !== origin) {
    throw new SnapshotImageError(403, 'Origin 不匹配');
  }
  const fetchSite = request.headers['sec-fetch-site'];
  if (fetchSite !== undefined && fetchSite !== 'same-origin') {
    throw new SnapshotImageError(403, '禁止跨站访问外链图片代理');
  }
  if (!isValidSameOriginReferer(request.headers.referer, origin, slug)) {
    throw new SnapshotImageError(403, 'Referer 来源不匹配');
  }
  if (
    request.headers['x-miyoo-agent'] !== undefined ||
    request.headers['x-miyoo-mcp'] !== undefined ||
    request.headers['x-miyoo-agent-token'] !== undefined
  ) {
    throw new SnapshotImageError(403, 'Agent 请求头无权访问外链图片代理');
  }
  const pageToken = request.headers['x-miyoo-page-token'];
  if (typeof pageToken !== 'string' || !pageToken || typeof verifyPageToken !== 'function' || !verifyPageToken(pageToken)) {
    throw new SnapshotImageError(403, '可信画布页面令牌缺失或无效');
  }
}

async function assertBoardInProject(boardId, load) {
  const { canvas, view, routing } = await load();
  const board = (view ?? canvas)?.scenes?.find(item => item.id === boardId);
  if (!board || board.source?.kind !== 'url') {
    throw new SnapshotImageError(404, '未找到对应的画板');
  }
  const services = new Map(routing.summary.services.map(service => [service.id, service]));
  const previews = routing.summary.previews ?? routing.previews ?? [];
  const source = liveSource(board, services, previews);
  if (!source || source.offline || !source.bridgeOrigin) {
    throw new SnapshotImageError(404, '画板未启用代理上下文');
  }
}

function createImageDecoder(encoding) {
  const options = { chunkSize: DECOMPRESS_CHUNK_SIZE };
  if (encoding === 'gzip' || encoding === 'x-gzip') return createGunzip(options);
  if (encoding === 'deflate') return createInflate(options);
  if (encoding === 'br') return createBrotliDecompress(options);
  return null;
}

function fetchHop({ target, pinned, signal, maxBytes, createConnection }) {
  return new Promise((resolve, reject) => {
    const transport = target.url.protocol === 'https:' ? https : http;
    const pinnedLookup = (_hostname, options, cb) => {
      const callback = typeof options === 'function' ? options : cb;
      if (options && typeof options === 'object' && options.all) {
        callback(null, [{ address: pinned.address, family: pinned.family }]);
      } else {
        callback(null, pinned.address, pinned.family);
      }
    };
    const req = transport.request({
      protocol: target.url.protocol,
      hostname: target.url.hostname,
      port: target.port,
      path: target.url.pathname + target.url.search,
      method: 'GET',
      agent: createConnection ? Object.assign(new transport.Agent({ keepAlive: false }), { createConnection }) : false,
      lookup: pinnedLookup,
      ...(target.url.protocol === 'https:' && {
        rejectUnauthorized: true,
        // RFC 6066 禁止在 TLS SNI servername 中填入 IP 字面量。
        ...(target.ipKind ? {} : { servername: target.hostname }),
      }),
      headers: {
        Host: target.url.host,
        Accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.1',
        'Accept-Encoding': 'identity',
        'User-Agent': 'MiYoo-Canvas-Snapshot/1.0',
      },
    });

    let settled = false;
    let responseReceived = false;
    const activeStreams = [];
    const fail = error => {
      if (settled) return;
      settled = true;
      for (const stream of activeStreams) stream.destroy();
      req.destroy();
      reject(error);
    };
    const onAbort = () => {
      const timedOut = signal?.reason === 'timeout';
      fail(new SnapshotImageError(timedOut ? 504 : 499, timedOut ? '外链图片请求超时' : '请求已取消'));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };

    req.on('error', () => {
      cleanup();
      fail(new SnapshotImageError(502, '外链图片请求失败', undefined, { retryable: !responseReceived }));
    });

    req.on('response', res => {
      responseReceived = true;
      activeStreams.push(res);
      const status = res.statusCode ?? 0;
      if (REDIRECT_STATUSES.has(status)) {
        const location = res.headers.location;
        cleanup();
        if (!settled) {
          settled = true;
          resolve({ kind: 'redirect', location: typeof location === 'string' ? location : '' });
        }
        res.resume();
        res.destroy();
        req.destroy();
        return;
      }
      if (status !== 200) {
        cleanup();
        fail(new SnapshotImageError(502, '外链图片返回异常状态'));
        res.resume();
        res.destroy();
        return;
      }
      const encoding = String(res.headers['content-encoding'] ?? '').trim().toLowerCase();
      if (!SUPPORTED_ENCODINGS.has(encoding)) {
        cleanup();
        fail(new SnapshotImageError(502, '不支持的压缩编码外链图片响应'));
        res.resume();
        res.destroy();
        return;
      }
      const rawMime = String(res.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      const mime = ALLOWED_IMAGE_MIMES.get(rawMime);
      if (!mime) {
        cleanup();
        fail(new SnapshotImageError(415, '外链资源不是允许的图片类型'));
        res.resume();
        res.destroy();
        return;
      }
      const declared = Number(res.headers['content-length']);
      if (Number.isFinite(declared) && declared > maxBytes) {
        cleanup();
        fail(new SnapshotImageError(413, '外链图片超过大小限制'));
        res.resume();
        res.destroy();
        return;
      }
      const decoder = createImageDecoder(encoding);
      let outputStream = res;
      res.on('error', () => {
        cleanup();
        fail(new SnapshotImageError(502, '读取外链图片失败'));
      });
      if (decoder) {
        let compressedTotal = 0;
        const compressedLimiter = new Transform({
          transform(chunk, _enc, callback) {
            compressedTotal += chunk.length;
            if (compressedTotal > maxBytes) {
              callback(new SnapshotImageError(413, '外链图片超过大小限制'));
              return;
            }
            callback(null, chunk);
          },
        });
        activeStreams.push(compressedLimiter, decoder);
        compressedLimiter.on('error', err => {
          cleanup();
          fail(err instanceof SnapshotImageError ? err : new SnapshotImageError(502, '读取外链图片失败'));
        });
        decoder.on('error', () => {
          cleanup();
          fail(new SnapshotImageError(502, '外链图片解压失败'));
        });
        res.pipe(compressedLimiter).pipe(decoder);
        outputStream = decoder;
      }
      const chunks = [];
      let total = 0;
      outputStream.on('data', chunk => {
        if (settled) return;
        total += chunk.length;
        if (total > maxBytes) {
          cleanup();
          fail(new SnapshotImageError(413, '外链图片超过大小限制'));
          return;
        }
        chunks.push(chunk);
      });
      outputStream.on('end', () => {
        cleanup();
        if (settled) return;
        const body = Buffer.concat(chunks, total);
        if (!matchesImageSignature(body, mime)) {
          fail(new SnapshotImageError(415, '外链图片内容与类型不匹配'));
          return;
        }
        settled = true;
        resolve({ kind: 'image', mime, body });
      });
    });

    req.end();
  });
}

/**
 * Create a tightly bounded, SSRF-hardened, credential-free external image proxy for client snapshots.
 */
export function createSnapshotImageProxy({
  maxBytes = DEFAULT_MAX_BYTES,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRedirects = DEFAULT_MAX_REDIRECTS,
  maxConcurrent = DEFAULT_MAX_CONCURRENT,
  maxQueue = DEFAULT_MAX_QUEUE,
  allowedPorts = DEFAULT_ALLOWED_PORTS,
  lookup = defaultLookupAll,
  createConnection,
} = {}) {
  const semaphore = createSemaphore(maxConcurrent, maxQueue);

  async function fetchImage(rawUrl, signal) {
    let current = parseExternalImageUrl(rawUrl, { allowedPorts });
    if (!current) throw new SnapshotImageError(403, '外链图片地址不受支持或被拒绝');
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const pinnedList = await resolvePinnedAddresses(current, lookup);
      if (signal?.aborted) {
        const timedOut = signal.reason === 'timeout';
        throw new SnapshotImageError(timedOut ? 504 : 499, timedOut ? '外链图片请求超时' : '请求已取消');
      }
      let outcome;
      let lastError;
      for (const pinned of pinnedList) {
        try {
          outcome = await fetchHop({ target: current, pinned, signal, maxBytes, createConnection });
          lastError = null;
          break;
        } catch (error) {
          lastError = error;
          if (!(error instanceof SnapshotImageError) || !error.retryable || signal?.aborted) throw error;
        }
      }
      if (lastError) throw lastError;
      if (outcome.kind === 'image') return outcome;
      if (hop === maxRedirects) throw new SnapshotImageError(502, '外链图片重定向次数过多');
      if (!outcome.location) throw new SnapshotImageError(502, '外链图片重定向缺少目标地址');
      let resolvedNext;
      try {
        resolvedNext = new URL(outcome.location, current.url);
      } catch {
        throw new SnapshotImageError(403, '外链图片重定向地址无效');
      }
      if (current.url.protocol === 'https:' && resolvedNext.protocol === 'http:') {
        throw new SnapshotImageError(403, '禁止从 HTTPS 降级重定向到 HTTP');
      }
      const next = parseExternalImageUrl(resolvedNext.href, { allowedPorts });
      if (!next) throw new SnapshotImageError(403, '外链图片重定向目标被拒绝');
      current = next;
    }
    throw new SnapshotImageError(502, '外链图片重定向次数过多');
  }

  async function handle(request, origin, load, { slug, verifyPageToken, response } = {}) {
    try {
      assertAuthorized(request, origin, { slug, verifyPageToken });
      const { boardId, url } = await readStrictJsonBody(request);
      await assertBoardInProject(boardId, load);
      if (!parseExternalImageUrl(url, { allowedPorts })) {
        throw new SnapshotImageError(403, '外链图片地址不受支持或被拒绝');
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort('timeout'), timeoutMs);
      timer.unref?.();
      const onClose = () => {
        if (!controller.signal.aborted) controller.abort('client-closed');
      };
      const onRequestClose = () => {
        if (request.aborted || request.complete === false) onClose();
      };
      const onResponseClose = () => {
        if (!response?.writableEnded) onClose();
      };
      if (request.aborted || (request.destroyed && request.complete === false) || response?.destroyed) {
        onClose();
      }
      request.once?.('aborted', onClose);
      request.once?.('close', onRequestClose);
      response?.once?.('close', onResponseClose);
      let acquired = false;
      try {
        await semaphore.acquire(controller.signal);
        acquired = true;
        const { mime, body } = await fetchImage(url, controller.signal);
        return {
          status: 200,
          body,
          headers: {
            'Content-Type': mime,
            'Content-Length': String(body.length),
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-store',
            'Cross-Origin-Resource-Policy': 'same-origin',
            'Content-Security-Policy': "default-src 'none'; sandbox",
          },
        };
      } finally {
        clearTimeout(timer);
        request.off?.('aborted', onClose);
        request.off?.('close', onRequestClose);
        response?.off?.('close', onResponseClose);
        if (acquired) semaphore.release();
      }
    } catch (error) {
      if (error instanceof SnapshotImageError) {
        return {
          status: error.status,
          body: JSON.stringify({ message: error.message }),
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            ...error.headers,
          },
        };
      }
      return {
        status: 502,
        body: JSON.stringify({ message: '外链图片获取失败' }),
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      };
    }
  }

  return { handle, fetchImage };
}
