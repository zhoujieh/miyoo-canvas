// @ts-check
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { authorizeLocalProtectedRequest } from './domains/security-public/local-trust-auth.mjs';
import { readJsonBody } from './runtime-utils.mjs';

const maxPreviews = 64;
const maxBytes = 16 * 1024;
const defaultTtlMs = 60_000;
const minTtlMs = 5_000;
const maxTtlMs = 300_000;
const fields = ['previewId', 'serviceId', 'origin', 'agentName', 'label', 'ttlMs'];
const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);
/**
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @returns {value is string}
 */
const chars = (value, min, max) => typeof value === 'string' && [...value].length >= min && [...value].length <= max;

/** @param {unknown} value @returns {value is string} */
export const validPreviewId = value =>
  typeof value === 'string' &&
  value.length >= 2 &&
  value.length <= 30 &&
  !value.includes('--') &&
  /^(?!xn-)[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);

/** @param {unknown} value @returns {URL | null} */
export function loopbackOrigin(value) {
  if (typeof value !== 'string') return null;
  const url = URL.parse(value);
  return url && ['http:', 'https:'].includes(url.protocol) && url.origin === value && loopbackHosts.has(url.hostname)
    ? url : null;
}

class PreviewError extends Error {
  /** @param {number} status @param {string} message */
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** @returns {Promise<number | null>} */
export async function probeFreePort() {
  return new Promise(resolve => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(null));
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = typeof address === 'object' && address ? address.port : null;
      srv.close(() => resolve(port));
    });
  });
}

/** @param {Map<string, any>} existing @returns {string} */
function generatePreviewId(existing) {
  for (let attempt = 0; attempt < 32; attempt++) {
    const candidate = 'p-' + randomBytes(4).toString('hex');
    if (validPreviewId(candidate) && !existing.has(candidate)) return candidate;
  }
  throw new PreviewError(500, '无法生成唯一预览 ID');
}

/**
 * @param {any} input
 * @param {any} context
 * @param {Map<string, any>} existing
 * @param {{ minTtlMs: number, maxTtlMs: number }} limits
 */
function validate(input, context, existing, limits) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !fields.includes(key))) {
    throw new PreviewError(400, '预览登记字段无效');
  }
  const { previewId: rawId, serviceId, origin, agentName, label, ttlMs = defaultTtlMs } = input;
  const host = context?.host;
  const summary = context?.routing?.summary;
  const projectSlug = summary?.slug;
  const service = typeof serviceId === 'string'
    ? summary?.services?.find(/** @param {any} item */ item => item.id === serviceId)
    : undefined;
  if (!host || !projectSlug || !service || service.proxy === false) {
    throw new PreviewError(400, 'serviceId 未匹配已启用的代理服务');
  }
  if (!loopbackOrigin(origin)) {
    throw new PreviewError(400, 'origin 必须是有效的回环 HTTP(S) 地址');
  }
  let previewId = rawId;
  if (previewId === undefined) {
    previewId = generatePreviewId(existing);
  } else if (!validPreviewId(previewId)) {
    throw new PreviewError(400, 'previewId 须为 2..30 位小写字母数字单连字符且不以 xn- 开头');
  }
  if (!Number.isInteger(ttlMs) || ttlMs < limits.minTtlMs || ttlMs > limits.maxTtlMs) {
    throw new PreviewError(400, `ttlMs 须为 ${limits.minTtlMs}..${limits.maxTtlMs} 的整数`);
  }
  if (agentName !== undefined && (!chars(agentName, 1, 40) || !agentName.trim())) {
    throw new PreviewError(400, 'agentName 无效');
  }
  if (label !== undefined && !chars(label, 0, 80)) {
    throw new PreviewError(400, 'label 无效');
  }
  const proxyOrigin = `http://${previewId}.${serviceId}.${projectSlug}.${host}`;
  return {
    previewId,
    serviceId,
    origin,
    ...(agentName !== undefined && { agentName: agentName.trim() }),
    ...(label !== undefined && { label }),
    proxyOrigin,
    ttlMs,
  };
}

/**
 * @param {(snapshot: { previews: any[] }) => void} [broadcast]
 * @param {{ minTtlMs?: number, maxTtlMs?: number, pruneIntervalMs?: number }} [options]
 */
export function createPreviewHub(broadcast = () => {}, options = {}) {
  const limits = {
    minTtlMs: options.minTtlMs ?? minTtlMs,
    maxTtlMs: options.maxTtlMs ?? maxTtlMs,
  };
  const pruneIntervalMs = options.pruneIntervalMs ?? 1000;
  /** @type {Map<string, any>} */
  const previews = new Map();

  function prune(now = Date.now()) {
    let changed = false;
    for (const [id, entry] of previews) {
      if (entry.expiresAt <= now) changed = previews.delete(id) || changed;
    }
    return changed;
  }

  const active = () => {
    const now = Date.now();
    return [...previews.values()]
      .filter(entry => entry.expiresAt > now)
      .map(({ ttlMs: _ttlMs, ...entry }) => ({ ...entry }));
  };

  const snapshot = () => ({ previews: active() });

  const timer = setInterval(() => {
    if (prune(Date.now())) broadcast(snapshot());
  }, pruneIntervalMs).unref();

  return {
    active,
    snapshot,
    /** @param {string} id */
    get(id) {
      const entry = previews.get(id);
      if (!entry || entry.expiresAt <= Date.now()) return undefined;
      const { ttlMs: _ttlMs, ...pub } = entry;
      return { ...pub };
    },
    /** @param {any} input @param {any} context */
    upsert(input, context) {
      const now = Date.now();
      prune(now);
      const { ttlMs, ...rest } = validate(input, context, previews, limits);
      if (!previews.has(rest.previewId) && previews.size >= maxPreviews) {
        throw new PreviewError(429, '活跃预览数量已达上限');
      }
      const record = { ...rest, ttlMs, expiresAt: now + ttlMs };
      previews.set(record.previewId, record);
      broadcast(snapshot());
      const { ttlMs: _ttlMs, ...pub } = record;
      return pub;
    },
    /** @param {string} id */
    remove(id) {
      if (!validPreviewId(id)) throw new PreviewError(400, 'previewId 格式无效');
      const existed = previews.delete(id);
      if (existed) broadcast(snapshot());
      return existed;
    },
    close() {
      clearInterval(timer);
      previews.clear();
    },
  };
}

/** @param {any} request */
function readBody(request) {
  return readJsonBody(request, {
    maxBytes,
    requireJsonContentType: true,
    tooLargeMessage: '预览请求体超过 16 KiB',
    invalidJsonStatus: 400,
    onError: (status, message) => new PreviewError(status, message),
  });
}

/**
 * @param {any} hub
 * @param {any} request
 * @param {string} pathname
 * @param {{ origin: string, host: string, load: () => Promise<any>, verifyPageToken?: ((token: string) => boolean) | null, verifyControlToken?: ((token: string) => boolean) | null, verifyAgentToken?: ((token: string) => unknown) | null, requirePageToken?: boolean }} options
 */
export async function handlePreviews(hub, request, pathname, {
  origin, host, load, verifyPageToken = null, verifyControlToken = null, verifyAgentToken = null, requirePageToken = true,
}) {
  const collection = pathname === '/api/previews';
  const allow = collection ? 'GET, POST' : 'DELETE';
  try {
    if (collection && request.method === 'GET') return { status: 200, body: hub.snapshot() };
    if (!allow.split(', ').includes(request.method)) {
      return { status: 405, body: { message: '请求方法不受支持' }, headers: { Allow: allow } };
    }
    const auth = authorizeLocalProtectedRequest(request, origin, {
      verifyControlToken, verifyAgentToken, verifyPageToken, requirePageToken,
    });
    if (!auth.ok) return { status: auth.status, body: auth.body };
    if (collection) {
      const body = await readBody(request);
      const { routing } = await load();
      const preview = hub.upsert(body, { host, routing });
      const suggestedPort = await probeFreePort();
      return { status: 200, body: { ok: true, preview, suggestedPort } };
    }
    const id = pathname.slice('/api/previews/'.length);
    if (!id || id.includes('/')) throw new PreviewError(400, 'previewId 格式无效');
    const removed = hub.remove(id);
    return { status: 200, body: { ok: true, removed } };
  } catch (error) {
    if (!(error instanceof PreviewError)) throw error;
    return {
      status: error.status,
      body: { message: error.message },
      headers: error.status === 413 ? { Connection: 'close' } : undefined,
    };
  }
}
