const LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const MAX_BUCKETS = 4096;

const DEFAULT_LIMITS = {
  auth: { max: 20, windowMs: 60_000 },
  annotations: { max: 30, windowMs: 60_000 },
  media: { max: 10, windowMs: 60_000 },
  'snapshot-image': { max: 60, windowMs: 60_000 },
  sync: { max: 30, windowMs: 60_000 },
  sseConcurrent: 8,
};

/**
 * 提取请求客户端 IP。仅当直连来源为本机反向代理且启用 trustProxy 时读取最右端 X-Forwarded-For，防客户端伪造最左端。
 */
export function extractClientIp(request, { trustProxy = false } = {}) {
  const remote = request?.socket?.remoteAddress || 'unknown';
  if (trustProxy && LOOPBACK_IPS.has(remote)) {
    const xff = request.headers?.['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      const parts = xff.split(',').map(part => part.trim()).filter(Boolean);
      if (parts.length) return parts.at(-1);
    }
    const realIp = request.headers?.['x-real-ip'];
    if (typeof realIp === 'string' && realIp.trim()) return realIp.trim();
  }
  return remote;
}

/**
 * 有界内存单 IP 速率限制与 SSE 并发连接限制器（零外部依赖）。
 */
export function createRateLimiter(overrides = {}) {
  const limits = {
    auth: { ...DEFAULT_LIMITS.auth, ...(overrides.auth ?? {}) },
    annotations: { ...DEFAULT_LIMITS.annotations, ...(overrides.annotations ?? {}) },
    media: { ...DEFAULT_LIMITS.media, ...(overrides.media ?? {}) },
    'snapshot-image': { ...DEFAULT_LIMITS['snapshot-image'], ...(overrides['snapshot-image'] ?? {}) },
    sync: { ...DEFAULT_LIMITS.sync, ...(overrides.sync ?? {}) },
    sseConcurrent: Number.isInteger(overrides.sseConcurrent) && overrides.sseConcurrent > 0
      ? overrides.sseConcurrent
      : DEFAULT_LIMITS.sseConcurrent,
  };

  const windows = new Map();
  const sseByIp = new Map();

  function sweepExpired(now) {
    if (windows.size < MAX_BUCKETS) return;
    for (const [key, entry] of windows) {
      if (entry.resetAt <= now) windows.delete(key);
    }
    while (windows.size >= MAX_BUCKETS) {
      windows.delete(windows.keys().next().value);
    }
  }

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

  function acquireSse(ip) {
    const key = ip || 'unknown';
    const current = sseByIp.get(key) ?? 0;
    if (current >= limits.sseConcurrent) {
      return { allowed: false };
    }
    sseByIp.set(key, current + 1);
    let released = false;
    return {
      allowed: true,
      release() {
        if (released) return;
        released = true;
        const next = (sseByIp.get(key) ?? 1) - 1;
        if (next <= 0) sseByIp.delete(key);
        else sseByIp.set(key, next);
      },
    };
  }

  return { check, acquireSse };
}
