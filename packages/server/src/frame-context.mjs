import { randomBytes, randomUUID } from 'node:crypto';

// 每个代理 HTML 只登记一次握手，不保留文档或业务数据。宿主确认和浏览器预加载桥脚本可能以任意顺序到达。
export const DEFAULT_FRAME_CONTEXT_TIMEOUT = 9000;
export const DEFAULT_FRAME_CONTEXT_LIFETIME = 20000;

export function createFrameContexts({
  timeout = DEFAULT_FRAME_CONTEXT_TIMEOUT,
  lifetime = DEFAULT_FRAME_CONTEXT_LIFETIME,
  limit = 512,
} = {}) {
  const pending = new Map();
  const releases = new Map();
  let timeoutDegradations = 0;
  let lastTimeoutAt = null;

  function discard(entry) {
    clearTimeout(entry.timer);
    pending.delete(entry.nonce);
    releases.delete(entry.release);
    entry.resolve(null);
  }

  function issue(origin) {
    if (pending.size >= limit) return null;
    const nonce = randomUUID();
    // 沿用宿主的 36 字符通道。放行凭据只含十六进制字符，与带连字符的身份 UUID 不重叠。
    const release = randomBytes(18).toString('hex');
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    const entry = { nonce, release, origin, promise, resolve, claimed: false, bound: false };
    entry.timer = setTimeout(() => discard(entry), lifetime).unref();
    pending.set(nonce, entry);
    releases.set(release, entry);
    return { nonce, release };
  }

  function bind(request, canvasOrigin) {
    if (request.method !== 'POST') return 405;
    const headers = request.headers;
    if (headers.origin !== canvasOrigin || headers['sec-fetch-site'] !== 'same-origin') return 403;
    const key = headers['x-miyoo-frame'];
    const release = releases.get(key);
    const entry = release ?? pending.get(key);
    if (!entry || entry.bound || entry.origin !== headers['x-miyoo-origin']) return 404;
    // 子页经父桥、宿主转发，只能结束自己的等待，绝不使用宿主附带的父画板 ID。
    if (release) {
      discard(entry);
      return 204;
    }
    let boardId;
    try { boardId = decodeURIComponent(headers['x-miyoo-board'] ?? ''); } catch { return 400; }
    entry.bound = true;
    entry.resolve(boardId || null);
    return 204;
  }

  async function take(nonce, origin, response) {
    const entry = pending.get(nonce);
    if (!entry || entry.origin !== origin || entry.claimed || response.destroyed) return null;
    entry.claimed = true;
    const cancel = () => discard(entry);
    const onTimeout = () => {
      if (!entry.bound) {
        timeoutDegradations += 1;
        lastTimeoutAt = Date.now();
      }
      discard(entry);
    };
    response.once('close', cancel);
    clearTimeout(entry.timer);
    entry.timer = setTimeout(onTimeout, timeout).unref();
    try {
      return await entry.promise;
    } finally {
      response.off('close', cancel);
      discard(entry);
    }
  }

  return {
    issue, bind, take,
    stats() {
      return { pending: pending.size, timeoutDegradations, lastTimeoutAt };
    },
    close() { for (const entry of pending.values()) discard(entry); },
  };
}
