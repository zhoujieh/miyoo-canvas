import { randomUUID } from 'node:crypto';

// 每个代理 HTML 只登记一次握手，不保留文档或业务数据。宿主确认和浏览器预加载桥脚本可能以任意顺序到达。
export function createFrameContexts({ timeout = 1500, lifetime = 10000, limit = 512 } = {}) {
  const pending = new Map();

  function discard(entry) {
    clearTimeout(entry.timer);
    pending.delete(entry.nonce);
    entry.resolve(null);
  }

  function issue(origin) {
    if (pending.size >= limit) return null;
    const nonce = randomUUID();
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    const entry = { nonce, origin, promise, resolve, claimed: false, bound: false };
    entry.timer = setTimeout(() => discard(entry), lifetime).unref();
    pending.set(nonce, entry);
    return nonce;
  }

  function bind(request, canvasOrigin) {
    if (request.method !== 'POST') return 405;
    const headers = request.headers;
    if (headers.origin !== canvasOrigin || headers['sec-fetch-site'] !== 'same-origin') return 403;
    const entry = pending.get(headers['x-miyoo-frame']);
    if (!entry || entry.bound || entry.origin !== headers['x-miyoo-origin']) return 404;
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
    response.once('close', cancel);
    clearTimeout(entry.timer);
    entry.timer = setTimeout(cancel, timeout).unref();
    try {
      return await entry.promise;
    } finally {
      response.off('close', cancel);
      discard(entry);
    }
  }

  return {
    issue, bind, take,
    skip(nonce, origin) {
      const entry = pending.get(nonce);
      if (entry && !entry.bound && entry.origin === origin) discard(entry);
    },
    close() { for (const entry of pending.values()) discard(entry); },
  };
}
