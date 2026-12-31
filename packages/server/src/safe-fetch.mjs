// @ts-check
import http from 'node:http';
import https from 'node:https';
import { lookup as dnsLookup } from 'node:dns';
import { isIP } from 'node:net';
import { Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { liveSource } from '@miyoo/schema/live-budget';

/**
 * 画布外链抓取的共享安全内核（#210）：URL 解析与 SSRF 防护、固定 DNS、逐跳抓取与重定向复验、
 * 解压限流、并发信号量、同源 + 页面令牌鉴权。snapshot-image 与 snapshot-asset 两个端点共用，
 * 行为差异只通过「抓取档案」（accept / maxBytes / classify / finalize）与允许的请求体字段表达。
 */

export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_REDIRECTS = 3;
export const DEFAULT_MAX_QUEUE = 24;

const DECOMPRESS_CHUNK_SIZE = 16 * 1024;
const SUPPORTED_ENCODINGS = new Set(['', 'identity', 'gzip', 'x-gzip', 'deflate', 'br']);
export const DEFAULT_ALLOWED_PORTS = new Set([80, 443]);
const MAX_REQUEST_BODY_BYTES = 8 * 1024;
const MAX_URL_LENGTH = 2048;
const UNSAFE_URL_CHARS = /[\s\x00-\x1f\x7f\\]/;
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

export class SnapshotFetchError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   * @param {Record<string, any>} [headers]
   * @param {{ retryable?: boolean, upstreamStatus?: number | null }} [options]
   */
  constructor(status, message, headers, { retryable = false, upstreamStatus = null } = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
    this.retryable = retryable;
    this.upstreamStatus = upstreamStatus;
  }
}

/** @param {string} ip */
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

/** @param {string} raw @returns {number[] | null} */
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

/** @param {string} ip */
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
 * @param {unknown} rawIp
 * @returns {boolean}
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

/** @param {string} hostname */
function isBlockedHostname(hostname) {
  const normalized = hostname.toLowerCase().replace(/\.+$/, '');
  if (!normalized) return true;
  if (BLOCKED_HOSTNAMES.has(normalized)) return true;
  return BLOCKED_HOST_SUFFIXES.some(suffix => normalized.endsWith(suffix));
}

/** @param {string} raw */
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
 * Strictly parse and validate an external http(s) URL (without performing DNS).
 * @param {unknown} raw
 * @param {{ allowedPorts?: Set<number> }} [options]
 */
export function parseExternalUrl(raw, { allowedPorts = DEFAULT_ALLOWED_PORTS } = {}) {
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

/** @param {string} hostname @returns {Promise<Array<{ address: string, family: number }>>} */
function defaultLookupAll(hostname) {
  return new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error) reject(error);
      else resolve(addresses ?? []);
    });
  });
}

/**
 * @param {{ hostname: string, ipKind: number }} target
 * @param {(hostname: string) => Promise<Array<{ address: string, family: number }>>} [lookupAll]
 * @param {string} [noun]
 */
export async function resolvePinnedAddresses(target, lookupAll = defaultLookupAll, noun = '外链图片') {
  if (target.ipKind) {
    if (isBlockedIp(target.hostname)) throw new SnapshotFetchError(403, '禁止访问内网或受限地址');
    return [{ address: target.hostname, family: target.ipKind }];
  }
  let records;
  try {
    records = await lookupAll(target.hostname);
  } catch {
    throw new SnapshotFetchError(502, `${noun}域名解析失败`);
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new SnapshotFetchError(502, `${noun}域名未解析到有效地址`);
  }
  const validated = [];
  const seen = new Set();
  for (const record of records) {
    if (!record || typeof record.address !== 'string' || isBlockedIp(record.address)) {
      throw new SnapshotFetchError(403, '禁止访问内网或受限地址');
    }
    if (!seen.has(record.address)) {
      seen.add(record.address);
      validated.push({ address: record.address, family: record.family === 6 ? 6 : 4 });
    }
  }
  return validated;
}

/** @param {number} maxConcurrent @param {number} maxQueue @param {string} [noun] */
export function createSemaphore(maxConcurrent, maxQueue, noun = '外链图片') {
  let active = 0;
  /** @type {Array<{ resolve: (v?: any) => void, reject: (err: any) => void, signal?: AbortSignal | null, onAbort: (() => void) | null }>} */
  const queue = [];

  /** @param {AbortSignal | null | undefined} [signal] */
  function acquire(signal) {
    if (signal?.aborted) return Promise.reject(new SnapshotFetchError(499, '请求已取消'));
    if (active < maxConcurrent) {
      active += 1;
      return Promise.resolve();
    }
    if (queue.length >= maxQueue) {
      return Promise.reject(new SnapshotFetchError(429, `${noun}请求并发已达上限`));
    }
    return new Promise((resolve, reject) => {
      /** @type {{ resolve: (v?: any) => void, reject: (err: any) => void, signal?: AbortSignal | null, onAbort: (() => void) | null }} */
      const entry = { resolve, reject, signal, onAbort: null };
      if (signal) {
        entry.onAbort = () => {
          const idx = queue.indexOf(entry);
          if (idx >= 0) queue.splice(idx, 1);
          reject(new SnapshotFetchError(499, '请求已取消'));
        };
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      queue.push(entry);
    });
  }

  function release() {
    while (queue.length > 0) {
      const next = /** @type {{ resolve: (v?: any) => void, reject: (err: any) => void, signal?: AbortSignal | null, onAbort: (() => void) | null }} */ (queue.shift());
      if (next.onAbort) next.signal?.removeEventListener('abort', next.onAbort);
      next.resolve();
      return;
    }
    active = Math.max(0, active - 1);
  }

  return { acquire, release };
}

/** @param {unknown} referer @param {string} origin @param {string | undefined} slug */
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

/** @param {any} request @param {{ allowedKeys?: Set<string>, validate?: ((body: any) => void) | null }} [opts] */
export async function readStrictJsonBody(request, { allowedKeys = new Set(), validate } = {}) {
  const mediaType = String(request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/json') {
    throw new SnapshotFetchError(415, '请求 Content-Type 必须为 application/json');
  }
  const declared = Number(request.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BODY_BYTES) {
    throw new SnapshotFetchError(413, '请求体过大', { Connection: 'close' });
  }
  const chunks = [];
  let total = 0;
  const iterable = typeof request.iterator === 'function' ? request.iterator({ destroyOnReturn: false }) : request;
  for await (const chunk of iterable) {
    total += chunk.length;
    if (total > MAX_REQUEST_BODY_BYTES) {
      throw new SnapshotFetchError(413, '请求体过大', { Connection: 'close' });
    }
    chunks.push(chunk);
  }
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total)));
  } catch {
    throw new SnapshotFetchError(400, '请求体不是有效的 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SnapshotFetchError(422, '请求体必须是 JSON 对象');
  }
  for (const key of Object.keys(parsed)) {
    if (!allowedKeys.has(key)) throw new SnapshotFetchError(422, '请求体包含不支持的字段');
  }
  if (typeof parsed.boardId !== 'string' || !parsed.boardId || parsed.boardId.length > 128) {
    throw new SnapshotFetchError(422, '缺少有效的 boardId');
  }
  if (typeof parsed.url !== 'string' || !parsed.url) {
    throw new SnapshotFetchError(422, '缺少有效的 url');
  }
  validate?.(parsed);
  return parsed;
}

/**
 * @param {any} request
 * @param {string} origin
 * @param {{ slug?: string, verifyPageToken?: any, noun?: string }} opts
 */
export function assertAuthorized(request, origin, { slug, verifyPageToken, noun = '外链图片' }) {
  if (request.method !== 'POST') {
    throw new SnapshotFetchError(405, '请求方法不受支持', { Allow: 'POST' });
  }
  const originUrl = new URL(origin);
  const expectedHost = originUrl.host;
  if (request.headers.host) {
    const incomingUrl = URL.parse(`${originUrl.protocol}//${request.headers.host}`);
    if (!incomingUrl || incomingUrl.host !== expectedHost) {
      throw new SnapshotFetchError(421, 'Host 不匹配');
    }
  }
  if (request.headers.origin !== origin) {
    throw new SnapshotFetchError(403, 'Origin 不匹配');
  }
  const fetchSite = request.headers['sec-fetch-site'];
  if (fetchSite !== undefined && fetchSite !== 'same-origin') {
    throw new SnapshotFetchError(403, `禁止跨站访问${noun}代理`);
  }
  if (!isValidSameOriginReferer(request.headers.referer, origin, slug)) {
    throw new SnapshotFetchError(403, 'Referer 来源不匹配');
  }
  if (
    request.headers['x-miyoo-agent'] !== undefined ||
    request.headers['x-miyoo-mcp'] !== undefined ||
    request.headers['x-miyoo-agent-token'] !== undefined
  ) {
    throw new SnapshotFetchError(403, `Agent 请求头无权访问${noun}代理`);
  }
  const pageToken = request.headers['x-miyoo-page-token'];
  if (typeof pageToken !== 'string' || !pageToken || typeof verifyPageToken !== 'function' || !verifyPageToken(pageToken)) {
    throw new SnapshotFetchError(403, '可信画布页面令牌缺失或无效');
  }
}

/** @param {string} boardId @param {() => Promise<any>} load */
export async function assertBoardInProject(boardId, load) {
  const { canvas, view, routing } = await load();
  const board = (view ?? canvas)?.scenes?.find(/** @param {any} item */ item => item.id === boardId);
  if (!board || (board.source?.kind !== 'url' && board.source?.kind !== 'miniapp')) {
    throw new SnapshotFetchError(404, '未找到对应的画板');
  }
  const services = new Map(routing.summary.services.map(/** @param {any} service */ service => [service.id, service]));
  const previews = routing.summary.previews ?? routing.previews ?? [];
  const source = liveSource(board, services, previews);
  if (!source || source.offline || !source.bridgeOrigin) {
    throw new SnapshotFetchError(404, '画板未启用代理上下文');
  }
}

/** @param {string} encoding */
function createBodyDecoder(encoding) {
  const options = { chunkSize: DECOMPRESS_CHUNK_SIZE };
  if (encoding === 'gzip' || encoding === 'x-gzip') return createGunzip(options);
  if (encoding === 'deflate') return createInflate(options);
  if (encoding === 'br') return createBrotliDecompress(options);
  return null;
}

/** @param {Record<string, any>} params @returns {Promise<any>} */
function fetchHop({ target, pinned, signal, maxBytes, createConnection, accept, classify, finalize, noun }) {
  return new Promise((resolve, reject) => {
    const transport = target.url.protocol === 'https:' ? https : http;
    /** @param {string} _hostname @param {any} options @param {any} cb */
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
        Accept: accept,
        'Accept-Encoding': 'identity',
        'User-Agent': 'MiYoo-Canvas-Snapshot/1.0',
      },
    });

    let settled = false;
    let responseReceived = false;
    /** @type {any[]} */
    const activeStreams = [];
    /** @param {any} error */
    const fail = error => {
      if (settled) return;
      settled = true;
      for (const stream of activeStreams) stream.destroy();
      req.destroy();
      reject(error);
    };
    const onAbort = () => {
      const timedOut = signal?.reason === 'timeout';
      fail(new SnapshotFetchError(timedOut ? 504 : 499, timedOut ? `${noun}请求超时` : '请求已取消'));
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
      fail(new SnapshotFetchError(502, `${noun}请求失败`, undefined, { retryable: !responseReceived }));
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
        fail(new SnapshotFetchError(502, `${noun}返回异常状态`, undefined, { upstreamStatus: status }));
        res.resume();
        res.destroy();
        return;
      }
      const encoding = String(res.headers['content-encoding'] ?? '').trim().toLowerCase();
      if (!SUPPORTED_ENCODINGS.has(encoding)) {
        cleanup();
        fail(new SnapshotFetchError(502, `不支持的压缩编码${noun}响应`));
        res.resume();
        res.destroy();
        return;
      }
      const rawMime = String(res.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      let descriptor;
      try {
        descriptor = classify(rawMime);
      } catch (error) {
        cleanup();
        fail(error);
        res.resume();
        res.destroy();
        return;
      }
      const declared = Number(res.headers['content-length']);
      if (Number.isFinite(declared) && declared > maxBytes) {
        cleanup();
        fail(new SnapshotFetchError(413, `${noun}超过大小限制`));
        res.resume();
        res.destroy();
        return;
      }
      const decoder = createBodyDecoder(encoding);
      /** @type {import('node:stream').Readable} */
      let outputStream = res;
      res.on('error', () => {
        cleanup();
        fail(new SnapshotFetchError(502, `读取${noun}失败`));
      });
      if (decoder) {
        let compressedTotal = 0;
        const compressedLimiter = new Transform({
          transform(chunk, _enc, callback) {
            compressedTotal += chunk.length;
            if (compressedTotal > maxBytes) {
              callback(new SnapshotFetchError(413, `${noun}超过大小限制`));
              return;
            }
            callback(null, chunk);
          },
        });
        activeStreams.push(compressedLimiter, decoder);
        compressedLimiter.on('error', err => {
          cleanup();
          fail(err instanceof SnapshotFetchError ? err : new SnapshotFetchError(502, `读取${noun}失败`));
        });
        decoder.on('error', () => {
          cleanup();
          fail(new SnapshotFetchError(502, `${noun}解压失败`));
        });
        res.pipe(compressedLimiter).pipe(decoder);
        outputStream = decoder;
      }
      /** @type {Buffer[]} */
      const chunks = [];
      let total = 0;
      outputStream.on('data', /** @param {Buffer} chunk */ chunk => {
        if (settled) return;
        total += chunk.length;
        if (total > maxBytes) {
          cleanup();
          fail(new SnapshotFetchError(413, `${noun}超过大小限制`));
          return;
        }
        chunks.push(chunk);
      });
      outputStream.on('end', () => {
        cleanup();
        if (settled) return;
        const body = Buffer.concat(chunks, total);
        let mime;
        try {
          mime = finalize(body, descriptor);
        } catch (error) {
          fail(error);
          return;
        }
        settled = true;
        resolve({ kind: 'resource', mime, body });
      });
    });

    req.end();
  });
}

/**
 * 创建外链抓取代理（鉴权 → 严格请求体 → 画板校验 → URL 校验 → 并发信号量 → 逐跳抓取）。
 * `selectProfile(body)` 按请求体选抓取档案 `{ kind, accept, maxBytes, classify(rawMime) → descriptor, finalize(bytes, descriptor) → mime }`，
 * classify / finalize 校验失败应抛 SnapshotFetchError(415)。`cache` 为可选的 `createExternalFetchCache()`，仅本地模式传入。
 * @param {Record<string, any>} [options]
 */
export function createExternalFetchProxy({
  noun,
  allowedKeys,
  validateBody,
  selectProfile,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRedirects = DEFAULT_MAX_REDIRECTS,
  maxConcurrent,
  maxQueue = DEFAULT_MAX_QUEUE,
  allowedPorts = DEFAULT_ALLOWED_PORTS,
  lookup = defaultLookupAll,
  createConnection,
  cache = null,
} = {}) {
  const semaphore = createSemaphore(maxConcurrent, maxQueue, noun);

  /**
   * @param {string} rawUrl
   * @param {AbortSignal | undefined} signal
   * @param {any} profile
   */
  async function fetchResource(rawUrl, signal, profile) {
    let current = parseExternalUrl(rawUrl, { allowedPorts });
    if (!current) throw new SnapshotFetchError(403, `${noun}地址不受支持或被拒绝`);
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const pinnedList = await resolvePinnedAddresses(current, lookup, noun);
      if (signal?.aborted) {
        const timedOut = signal.reason === 'timeout';
        throw new SnapshotFetchError(timedOut ? 504 : 499, timedOut ? `${noun}请求超时` : '请求已取消');
      }
      /** @type {any} */
      let outcome;
      let lastError;
      for (const pinned of pinnedList) {
        try {
          outcome = await fetchHop({ target: current, pinned, signal, createConnection, noun, ...profile });
          lastError = null;
          break;
        } catch (error) {
          lastError = error;
          if (!(error instanceof SnapshotFetchError) || !error.retryable || signal?.aborted) throw error;
        }
      }
      if (lastError) throw lastError;
      if (outcome.kind === 'resource') return outcome;
      if (hop === maxRedirects) throw new SnapshotFetchError(502, `${noun}重定向次数过多`);
      if (!outcome.location) throw new SnapshotFetchError(502, `${noun}重定向缺少目标地址`);
      let resolvedNext;
      try {
        resolvedNext = new URL(outcome.location, current.url);
      } catch {
        throw new SnapshotFetchError(403, `${noun}重定向地址无效`);
      }
      if (current.url.protocol === 'https:' && resolvedNext.protocol === 'http:') {
        throw new SnapshotFetchError(403, '禁止从 HTTPS 降级重定向到 HTTP');
      }
      const next = parseExternalUrl(resolvedNext.href, { allowedPorts });
      if (!next) throw new SnapshotFetchError(403, `${noun}重定向目标被拒绝`);
      current = next;
    }
    throw new SnapshotFetchError(502, `${noun}重定向次数过多`);
  }

  /**
   * @param {any} request
   * @param {string} origin
   * @param {() => Promise<any>} load
   * @param {{ slug?: string, verifyPageToken?: any, response?: any }} [opts]
   */
  async function handle(request, origin, load, { slug, verifyPageToken, response } = {}) {
    try {
      assertAuthorized(request, origin, { slug, verifyPageToken, noun });
      const body = await readStrictJsonBody(request, { allowedKeys, validate: validateBody });
      await assertBoardInProject(body.boardId, load);
      const target = parseExternalUrl(body.url, { allowedPorts });
      if (!target) throw new SnapshotFetchError(403, `${noun}地址不受支持或被拒绝`);
      const profile = selectProfile(body);

      const run = async () => {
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
          return await fetchResource(body.url, controller.signal, profile);
        } finally {
          clearTimeout(timer);
          request.off?.('aborted', onClose);
          request.off?.('close', onRequestClose);
          response?.off?.('close', onResponseClose);
          if (acquired) semaphore.release();
        }
      };

      const cacheKey = `${profile.kind}\n${target.url.origin}${target.url.pathname}${target.url.search}`;
      const { mime, body: bytes } = cache ? await cache.getOrFetch(cacheKey, run) : await run();
      return {
        status: 200,
        body: bytes,
        headers: {
          'Content-Type': mime,
          'Content-Length': String(bytes.length),
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'Content-Security-Policy': "default-src 'none'; sandbox",
        },
      };
    } catch (error) {
      if (error instanceof SnapshotFetchError) {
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
        body: JSON.stringify({ message: `${noun}获取失败` }),
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      };
    }
  }

  return { handle, fetchResource };
}

/**
 * 复用 `safe-fetch.mjs` 内核执行无凭据外链二进制下载（DNS Pinning + 逐跳重定向复验 + 字节上限 + 超时/取消）。
 * @param {string} rawUrl
 * @param {{
 *   httpsOnly?: boolean,
 *   maxBytes?: number,
 *   timeoutMs?: number,
 *   maxRedirects?: number,
 *   accept?: string,
 *   noun?: string,
 *   signal?: AbortSignal | null,
 *   allowedPorts?: Set<number>,
 *   lookup?: (hostname: string) => Promise<Array<{ address: string, family: number }>>,
 *   createConnection?: any,
 * }} [options]
 * @returns {Promise<{ body: Buffer, mime: string }>}
 */
export async function fetchSafeExternalBinary(rawUrl, options = {}) {
  const {
    httpsOnly = true,
    maxBytes = DEFAULT_MAX_BYTES,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    accept = '*/*',
    noun = '外链资源',
    signal = null,
    allowedPorts = httpsOnly ? new Set([443]) : DEFAULT_ALLOWED_PORTS,
    lookup = defaultLookupAll,
    createConnection,
  } = options;

  const proxy = createExternalFetchProxy({
    noun,
    maxConcurrent: 16,
    maxRedirects,
    allowedPorts,
    lookup,
    createConnection,
  });

  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort('timeout'), timeoutMs);
  timer.unref?.();
  const combinedSignal = signal
    ? AbortSignal.any([signal, timeoutController.signal])
    : timeoutController.signal;

  try {
    return await proxy.fetchResource(rawUrl, combinedSignal, {
      accept,
      maxBytes,
      /** @param {string} rawMime */
      classify: rawMime => rawMime || 'application/octet-stream',
      /** @param {Buffer} _bytes @param {string} rawMime */
      finalize: (_bytes, rawMime) => rawMime,
    });
  } finally {
    clearTimeout(timer);
  }
}
