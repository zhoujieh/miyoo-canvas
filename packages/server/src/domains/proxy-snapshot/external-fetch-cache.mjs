// @ts-check
import { SnapshotFetchError } from './safe-fetch.mjs';

const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 256;
const DEFAULT_TTL_MS = 30 * 60_000;

/**
 * @typedef {{ mime: string, body: Buffer }} CachedFetchResult
 */

/**
 * 本地模式服务端内存缓存（#210）：snapshot-image 与 snapshot-asset 按「kind + URL」共用。
 * 外链抓取不带任何凭据，结果与访客无关；但公网评审模式仍不创建缓存（调用方传 null），避免跨访客共享。
 * 仅缓存 200 成功结果；同 key 在途请求合并；总字节 / 条数 / TTL 三重有界，淘汰最久未用项。
 * @param {{ maxBytes?: number, maxEntries?: number, ttlMs?: number, now?: () => number }} [options]
 */
export function createExternalFetchCache({
  maxBytes = DEFAULT_MAX_BYTES,
  maxEntries = DEFAULT_MAX_ENTRIES,
  ttlMs = DEFAULT_TTL_MS,
  now = Date.now,
} = {}) {
  /** @type {Map<string, { result: CachedFetchResult, time: number }>} */
  const entries = new Map();
  /** @type {Map<string, Promise<any>>} */
  const inflight = new Map();
  let bytes = 0;

  /** @param {string} key */
  function drop(key) {
    const entry = entries.get(key);
    if (!entry) return;
    bytes -= entry.result.body.length;
    entries.delete(key);
  }

  /** @param {string} key */
  function lookup(key) {
    const entry = entries.get(key);
    if (!entry) return null;
    if (now() - entry.time >= ttlMs) {
      drop(key);
      return null;
    }
    entries.delete(key);
    entries.set(key, entry);
    return entry.result;
  }

  /**
   * @param {string} key
   * @param {CachedFetchResult} result
   */
  function store(key, result) {
    const size = result.body.length;
    if (size > maxBytes) return;
    drop(key);
    entries.set(key, { result, time: now() });
    bytes += size;
    while (bytes > maxBytes || entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      drop(oldest);
    }
  }

  /**
   * @template {CachedFetchResult} T
   * @param {string} key
   * @param {() => Promise<T>} run
   * @param {boolean} [retriedCancelled]
   * @returns {Promise<T>}
   */
  async function getOrFetch(key, run, retriedCancelled = false) {
    const hit = lookup(key);
    if (hit) return /** @type {T} */ (hit);
    const pending = inflight.get(key);
    if (pending) {
      try {
        return await pending;
      } catch (error) {
        // 领头请求被它自己的客户端取消时，后来者不应连带失败，改为自己发起一次。
        if (!retriedCancelled && error instanceof SnapshotFetchError && error.status === 499) {
          return getOrFetch(key, run, true);
        }
        throw error;
      }
    }
    const promise = run().then(result => {
      store(key, { mime: result.mime, body: result.body });
      return result;
    }).finally(() => {
      if (inflight.get(key) === promise) inflight.delete(key);
    });
    inflight.set(key, promise);
    return promise;
  }

  return {
    getOrFetch,
    clear() {
      entries.clear();
      bytes = 0;
    },
    stats: () => ({ bytes, entries: entries.size, inflight: inflight.size }),
  };
}
