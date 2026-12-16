import { randomBytes } from 'node:crypto';
import net from 'node:net';

const maxPreviews = 64;
const maxBytes = 16 * 1024;
const defaultTtlMs = 60_000;
const minTtlMs = 5_000;
const maxTtlMs = 300_000;
const fields = ['previewId', 'serviceId', 'origin', 'agentName', 'label', 'ttlMs'];
const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);
const chars = (value, min, max) => typeof value === 'string' && [...value].length >= min && [...value].length <= max;

export const validPreviewId = value =>
  typeof value === 'string' &&
  value.length >= 2 &&
  value.length <= 30 &&
  !value.includes('--') &&
  /^(?!xn-)[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);

export function loopbackOrigin(value) {
  if (typeof value !== 'string') return null;
  const url = URL.parse(value);
  return url && ['http:', 'https:'].includes(url.protocol) && url.origin === value && loopbackHosts.has(url.hostname)
    ? url : null;
}

class PreviewError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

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

function generatePreviewId(existing) {
  for (let attempt = 0; attempt < 32; attempt++) {
    const candidate = 'p-' + randomBytes(4).toString('hex');
    if (validPreviewId(candidate) && !existing.has(candidate)) return candidate;
  }
  throw new PreviewError(500, '无法生成唯一预览 ID');
}

function validate(input, context, existing, limits) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !fields.includes(key))) {
    throw new PreviewError(400, '预览登记字段无效');
  }
  const { previewId: rawId, serviceId, origin, agentName, label, ttlMs = defaultTtlMs } = input;
  const host = context?.host;
  const summary = context?.routing?.summary;
  const projectSlug = summary?.slug;
  const service = typeof serviceId === 'string'
    ? summary?.services?.find(item => item.id === serviceId)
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

export function createPreviewHub(broadcast = () => {}, options = {}) {
  const limits = {
    minTtlMs: options.minTtlMs ?? minTtlMs,
    maxTtlMs: options.maxTtlMs ?? maxTtlMs,
  };
  const pruneIntervalMs = options.pruneIntervalMs ?? 1000;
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
    get(id) {
      const entry = previews.get(id);
      if (!entry || entry.expiresAt <= Date.now()) return undefined;
      const { ttlMs: _ttlMs, ...pub } = entry;
      return { ...pub };
    },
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

async function readBody(request) {
  if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(request.headers['content-type'] ?? '')) {
    throw new PreviewError(415, '请求体必须是 application/json');
  }
  const tooLarge = () => new PreviewError(413, '预览请求体超过 16 KiB');
  if (Number(request.headers['content-length']) > maxBytes) throw tooLarge();
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maxBytes) throw tooLarge();
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new PreviewError(400, '请求体不是有效的 UTF-8 JSON');
  }
}

export async function handlePreviews(hub, request, pathname, { origin, host, load }) {
  const collection = pathname === '/api/previews';
  const allow = collection ? 'GET, POST' : 'DELETE';
  try {
    if (collection && request.method === 'GET') return { status: 200, body: hub.snapshot() };
    if (!allow.split(', ').includes(request.method)) {
      return { status: 405, body: { message: '请求方法不受支持' }, headers: { Allow: allow } };
    }
    if (request.headers.origin !== undefined && request.headers.origin !== origin) {
      throw new PreviewError(403, 'Origin 不匹配');
    }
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
