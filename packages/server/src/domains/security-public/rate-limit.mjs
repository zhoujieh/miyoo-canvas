// @ts-check
const LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const MAX_BUCKETS = 4096;

const DEFAULT_LIMITS = {
  auth: { max: 20, windowMs: 60_000 },
  adminAuth: { max: 10, windowMs: 60_000 },
  annotations: { max: 30, windowMs: 60_000 },
  media: { max: 10, windowMs: 60_000 },
  voice: { max: 6, windowMs: 60_000 },
  'snapshot-image': { max: 180, windowMs: 60_000 },
  'snapshot-asset': { max: 240, windowMs: 60_000 },
  sync: { max: 30, windowMs: 60_000 },
  proxyWrite: { max: 120, windowMs: 60_000 },
  proxyTotal: { max: 600, windowMs: 60_000 },
  sseConcurrent: 8,
  wsConcurrent: 20,
};

/**
 * 提取请求客户端 IP。仅当直连来源为本机反向代理且启用 trustProxy 时读取最右端 X-Forwarded-For，防客户端伪造最左端。
 * @param {any} request
 * @param {{ trustProxy?: boolean }} [options]
 * @returns {string}
 */
export function extractClientIp(request, { trustProxy = false } = {}) {
  const remote = request?.socket?.remoteAddress || 'unknown';
  if (trustProxy && LOOPBACK_IPS.has(remote)) {
    const xff = request.headers?.['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      const parts = xff.split(',').map(part => part.trim()).filter(Boolean);
      if (parts.length) return parts.at(-1) ?? remote;
    }
    const realIp = request.headers?.['x-real-ip'];
    if (typeof realIp === 'string' && realIp.trim()) return realIp.trim();
  }
  return remote;
}

/**
 * 有界内存单 IP 速率限制与 SSE/WebSocket 并发连接限制器（零外部依赖）。
 * @param {Record<string, any>} [overrides]
 */
export function createRateLimiter(overrides = {}) {
  /** @type {Record<string, any>} */
  const limits = {
    auth: { ...DEFAULT_LIMITS.auth, ...(overrides.auth ?? {}) },
    adminAuth: { ...DEFAULT_LIMITS.adminAuth, ...(overrides.adminAuth ?? {}) },
    annotations: { ...DEFAULT_LIMITS.annotations, ...(overrides.annotations ?? {}) },
    media: { ...DEFAULT_LIMITS.media, ...(overrides.media ?? {}) },
    voice: { ...DEFAULT_LIMITS.voice, ...(overrides.voice ?? {}) },
    'snapshot-image': { ...DEFAULT_LIMITS['snapshot-image'], ...(overrides['snapshot-image'] ?? {}) },
    'snapshot-asset': { ...DEFAULT_LIMITS['snapshot-asset'], ...(overrides['snapshot-asset'] ?? {}) },
    sync: { ...DEFAULT_LIMITS.sync, ...(overrides.sync ?? {}) },
    proxyWrite: { ...DEFAULT_LIMITS.proxyWrite, ...(overrides.proxyWrite ?? {}) },
    proxyTotal: { ...DEFAULT_LIMITS.proxyTotal, ...(overrides.proxyTotal ?? {}) },
    sseConcurrent: Number.isInteger(overrides.sseConcurrent) && overrides.sseConcurrent > 0
      ? overrides.sseConcurrent
      : DEFAULT_LIMITS.sseConcurrent,
    wsConcurrent: Number.isInteger(overrides.wsConcurrent) && overrides.wsConcurrent > 0
      ? overrides.wsConcurrent
      : DEFAULT_LIMITS.wsConcurrent,
  };

  /** @type {Map<string, { count: number, resetAt: number }>} */
  const windows = new Map();
  /** @type {Map<string, number>} */
  const sseByIp = new Map();
  /** @type {Map<string, number>} */
  const wsByIp = new Map();

  /** @param {number} now */
  function sweepExpired(now) {
    if (windows.size < MAX_BUCKETS) return;
    for (const [key, entry] of windows) {
      if (entry.resetAt <= now) windows.delete(key);
    }
    while (windows.size >= MAX_BUCKETS) {
      const oldest = windows.keys().next().value;
      if (oldest === undefined) break;
      windows.delete(oldest);
    }
  }

  /**
   * @param {string} bucket
   * @param {string} ip
   * @param {number} [now]
   * @returns {{ allowed: true, remaining?: number } | { allowed: false, retryAfterSec: number }}
   */
  function check(bucket, ip, now = Date.now()) {
    const rule = limits[bucket];
    if (!rule) return { allowed: true };
    const key = `${bucket}:${ip || 'unknown'}`;
    let entry = windows.get(key);
    if (!entry || entry.resetAt <= now) {
      sweepExpired(now);
      entry = { count: 0, resetAt: now + rule.windowMs };
    }
    if (entry.count >= rule.max) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      return { allowed: false, retryAfterSec };
    }
    entry.count += 1;
    windows.delete(key);
    windows.set(key, entry);
    return { allowed: true, remaining: rule.max - entry.count };
  }

  /**
   * @param {Map<string, number>} counterMap
   * @param {number} maxConcurrent
   * @param {string} ip
   * @returns {{ allowed: true, release: () => void } | { allowed: false }}
   */
  function acquireConcurrent(counterMap, maxConcurrent, ip) {
    const key = ip || 'unknown';
    const current = counterMap.get(key) ?? 0;
    if (current >= maxConcurrent) {
      return { allowed: false };
    }
    counterMap.set(key, current + 1);
    let released = false;
    return {
      allowed: true,
      release() {
        if (released) return;
        released = true;
        const next = (counterMap.get(key) ?? 1) - 1;
        if (next <= 0) counterMap.delete(key);
        else counterMap.set(key, next);
      },
    };
  }

  /** @param {string} ip */
  function acquireSse(ip) {
    return acquireConcurrent(sseByIp, limits.sseConcurrent, ip);
  }

  /** @param {string} ip */
  function acquireWs(ip) {
    return acquireConcurrent(wsByIp, limits.wsConcurrent, ip);
  }

  return { check, acquireSse, acquireWs };
}
