// @ts-check
/**
 * Figma 官方 REST API 客户端（零第三方依赖）：
 * - 强制仅请求 `https://api.figma.com/v1/*`（禁止自定义 Base URL 防 SSRF）；
 * - `getFileSummary` 使用 `?depth=2` 秒拉 Page/Section/Frame 骨架；
 * - `getNodes` 自动按每批 ≤ 20 个 ID 分片；`getImageUrls` 按每批 ≤ 80 个 ID 合并；
 * - 429 Too Many Requests 按 `Retry-After` 指数退避重试最多 3 次（超过 60s 快速失败）；
 * - 二进制图片下载委托 `safe-fetch.mjs` 执行无凭据 HTTPS 逐跳 DNS Pinning 防 SSRF、单图 ≤ 10 MiB、20s 超时。
 */

import {
  createExternalFetchProxy,
  DEFAULT_ALLOWED_PORTS,
  DEFAULT_MAX_REDIRECTS,
  parseExternalUrl,
  SnapshotFetchError,
} from '../../proxy-snapshot/safe-fetch.mjs';

export const FIGMA_API_ORIGIN = 'https://api.figma.com';
export const FIGMA_API_BASE = `${FIGMA_API_ORIGIN}/v1`;
export const MAX_NODES_PER_BATCH = 20;
export const MAX_IMAGES_PER_BATCH = 80;
export const MAX_IMAGE_DOWNLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_FIGMA_ASSET_URL_LENGTH = 8192;
export const IMAGE_DOWNLOAD_TIMEOUT_MS = 20_000;
export const DEFAULT_API_TIMEOUT_MS = 25_000;
export const MAX_RETRY_AFTER_SECONDS = 60;
export const MAX_RATE_LIMIT_RETRIES = 3;

const FILE_KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;
const FRAME_LIKE_TYPES = new Set(['FRAME', 'COMPONENT', 'COMPONENT_SET']);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const HTTPS_ONLY_PORTS = new Set([443]);

export class FigmaApiError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   * @param {{ retryAfterSeconds?: number | null }} [extra]
   */
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = 'FigmaApiError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = extra.retryAfterSeconds ?? null;
  }
}

/**
 * 校验并归一化 `fileKey`，防止路径注入。
 * @param {unknown} fileKey
 * @returns {string}
 */
export function assertValidFileKey(fileKey) {
  if (typeof fileKey !== 'string' || !FILE_KEY_RE.test(fileKey.trim())) {
    throw new FigmaApiError(400, 'FIGMA_INVALID_FILE_KEY', '无效的 Figma 文件标识（fileKey）');
  }
  return fileKey.trim();
}

/**
 * 解析 HTTP `Retry-After` 响应头，返回等待秒数（非数字/无效返回 `null`）。
 * @param {string | null | undefined} headerValue
 * @returns {number | null}
 */
export function parseRetryAfterSeconds(headerValue) {
  if (typeof headerValue !== 'string' || !headerValue.trim()) return null;
  const trimmed = headerValue.trim();
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && numeric >= 0) return Math.ceil(numeric);
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000));
  return null;
}

/**
 * 将数组去重并按指定大小分片。
 * @param {string[]} items
 * @param {number} batchSize
 * @returns {string[][]}
 */
function chunkUnique(items, batchSize) {
  const unique = Array.from(new Set(items.filter(id => typeof id === 'string' && id.trim())));
  /** @type {string[][]} */
  const batches = [];
  for (let i = 0; i < unique.length; i += batchSize) {
    batches.push(unique.slice(i, i + batchSize));
  }
  return batches;
}

/**
 * 统计单个 Page（CANVAS）下的 Frame 与 Section 数量（含 Section 内的顶层 Frame）。
 * @param {any} pageNode
 */
function summarizePageNode(pageNode) {
  const children = Array.isArray(pageNode?.children) ? pageNode.children : [];
  let frameCount = 0;
  let sectionCount = 0;
  /** @type {Array<{ id: string, name: string, type: string }>} */
  const topNodes = [];

  for (const child of children) {
    if (!child || child.visible === false) continue;
    if (child.type === 'SECTION') {
      sectionCount += 1;
      topNodes.push({ id: String(child.id), name: String(child.name ?? ''), type: 'SECTION' });
      const nested = Array.isArray(child.children) ? child.children : [];
      for (const item of nested) {
        if (item && item.visible !== false && FRAME_LIKE_TYPES.has(item.type)) frameCount += 1;
      }
    } else if (FRAME_LIKE_TYPES.has(child.type)) {
      frameCount += 1;
      topNodes.push({ id: String(child.id), name: String(child.name ?? ''), type: String(child.type) });
    }
  }

  return {
    id: String(pageNode?.id ?? ''),
    name: String(pageNode?.name ?? 'Untitled Page'),
    frameCount,
    sectionCount,
    topNodes,
  };
}

/**
 * 使用 `safe-fetch.mjs` 的 `parseExternalUrl` 统一校验下载 URL 为公开 HTTPS 地址，防 SSRF。
 * @param {string} rawUrl
 * @param {{ allowedPorts?: Set<number>, isRedirect?: boolean }} [options]
 * @returns {URL}
 */
function assertSafeHttpsAssetUrl(rawUrl, { allowedPorts = HTTPS_ONLY_PORTS, isRedirect = false } = {}) {
  let rawParsed;
  try {
    rawParsed = new URL(rawUrl);
  } catch {
    throw new FigmaApiError(400, isRedirect ? 'FIGMA_UNSAFE_ASSET_HOST' : 'FIGMA_INVALID_ASSET_URL', '无效的 Figma 图片资源 URL');
  }
  const checkedWithBothPorts = parseExternalUrl(rawUrl, {
    allowedPorts: new Set([...DEFAULT_ALLOWED_PORTS, ...allowedPorts]),
    maxUrlLength: MAX_FIGMA_ASSET_URL_LENGTH,
  });
  if (!checkedWithBothPorts) {
    throw new FigmaApiError(400, 'FIGMA_UNSAFE_ASSET_HOST', '禁止从受限内网地址下载图片资源');
  }
  if (rawParsed.protocol !== 'https:') {
    throw new FigmaApiError(
      400,
      isRedirect ? 'FIGMA_UNSAFE_ASSET_HOST' : 'FIGMA_UNSAFE_ASSET_PROTOCOL',
      'Figma 资源下载仅允许 HTTPS 协议',
    );
  }
  const checkedStrict = parseExternalUrl(rawUrl, { allowedPorts, maxUrlLength: MAX_FIGMA_ASSET_URL_LENGTH });
  if (!checkedStrict) {
    throw new FigmaApiError(400, 'FIGMA_UNSAFE_ASSET_HOST', '禁止从受限端口或内网地址下载图片资源');
  }
  return checkedStrict.url;
}

/** @param {number} ms @param {AbortSignal | null} [signal] */
function defaultSleep(ms, signal = null) {
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error('Figma 请求已取消'), { name: 'AbortError', code: 'FIGMA_IMPORT_ABORTED' }));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(undefined);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('Figma 请求已取消'), { name: 'AbortError', code: 'FIGMA_IMPORT_ABORTED' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 执行带 429 `Retry-After` 指数退避重试的官方 Figma API GET 请求。
 * @param {{ token: string, fetchImpl: typeof globalThis.fetch, sleepImpl: (ms: number, signal?: AbortSignal | null) => Promise<void>, apiTimeoutMs: number, signal: AbortSignal | null, onRetry: ((info: { attempt: number, delayMs: number, status: number, path: string }) => void) | null }} transport
 * @param {string} apiPath
 * @returns {Promise<any>}
 */
async function figmaRequestJson(transport, apiPath) {
  if (typeof apiPath !== 'string' || !apiPath.startsWith('/')) {
    throw new FigmaApiError(400, 'FIGMA_INVALID_API_PATH', '非法的 Figma API 路径');
  }
  const target = new URL(`${FIGMA_API_BASE}${apiPath}`);
  if (target.origin !== FIGMA_API_ORIGIN) {
    throw new FigmaApiError(400, 'FIGMA_FORBIDDEN_ORIGIN', '禁止向非官方 Figma 域名发送凭证');
  }

  for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt += 1) {
    if (transport.signal?.aborted) {
      throw Object.assign(new Error('Figma 请求已取消'), { name: 'AbortError', code: 'FIGMA_IMPORT_ABORTED' });
    }
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort('timeout'), transport.apiTimeoutMs);
    const combinedSignal = transport.signal
      ? AbortSignal.any([transport.signal, timeoutController.signal])
      : timeoutController.signal;
    let res;
    try {
      res = await transport.fetchImpl(target.toString(), {
        method: 'GET',
        headers: { 'X-Figma-Token': transport.token, Accept: 'application/json' },
        redirect: 'error',
        signal: combinedSignal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (transport.signal?.aborted) {
        throw Object.assign(new Error('Figma 请求已取消'), { name: 'AbortError', code: 'FIGMA_IMPORT_ABORTED' });
      }
      if (timeoutController.signal.aborted || (err && typeof err === 'object' && 'name' in err && err.name === 'AbortError')) {
        throw new FigmaApiError(504, 'FIGMA_API_TIMEOUT', '请求 Figma API 超时，请稍后重试');
      }
      throw new FigmaApiError(502, 'FIGMA_NETWORK_ERROR', '连接 Figma API 失败，请检查网络环境');
    }
    clearTimeout(timer);

    if (res.status === 429) {
      const retryAfterSec = parseRetryAfterSeconds(res.headers?.get?.('retry-after'));
      if (retryAfterSec !== null && retryAfterSec > MAX_RETRY_AFTER_SECONDS) {
        throw new FigmaApiError(429, 'FIGMA_RATE_LIMITED_LONG', `触发 Figma 接口限流，请约 ${retryAfterSec} 秒后再重试`, { retryAfterSeconds: retryAfterSec });
      }
      if (attempt >= MAX_RATE_LIMIT_RETRIES) {
        throw new FigmaApiError(429, 'FIGMA_RATE_LIMITED', 'Figma API 请求过于频繁，多次退避重试仍受限，请稍后再试', { retryAfterSeconds: retryAfterSec });
      }
      const delayMs = retryAfterSec !== null ? Math.max(200, retryAfterSec * 1000) : 1500 * (2 ** attempt);
      if (transport.onRetry) transport.onRetry({ attempt: attempt + 1, delayMs, status: 429, path: apiPath });
      await transport.sleepImpl(delayMs, transport.signal);
      continue;
    }

    if (res.status === 401 || res.status === 403) {
      throw new FigmaApiError(res.status, 'FIGMA_AUTH_FAILED', 'Figma Token 无效或无权访问该设计稿');
    }
    if (res.status === 404) {
      throw new FigmaApiError(404, 'FIGMA_FILE_NOT_FOUND', '未找到目标 Figma 文件或节点，请确认链接与权限');
    }
    if (res.status >= 500 && res.status < 600 && attempt < 2) {
      const delayMs = 1000 * (2 ** attempt);
      if (transport.onRetry) transport.onRetry({ attempt: attempt + 1, delayMs, status: res.status, path: apiPath });
      await transport.sleepImpl(delayMs, transport.signal);
      continue;
    }
    if (!res.ok) {
      throw new FigmaApiError(res.status, 'FIGMA_API_ERROR', `Figma API 返回错误状态（HTTP ${res.status}）`);
    }
    return res.json();
  }
  throw new FigmaApiError(429, 'FIGMA_RATE_LIMITED', 'Figma API 重试次数已用尽');
}

/**
 * 读取注入 `fetchImpl` 响应体并执行字节上限约束。
 * @param {Response} res
 * @param {number} maxBytes
 * @param {AbortController} controller
 * @returns {Promise<{ buffer: Buffer, contentType: string }>}
 */
async function readBoundedFetchResponse(res, maxBytes, controller) {
  const contentLength = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new FigmaApiError(413, 'FIGMA_ASSET_TOO_LARGE', '单张切图超过 10 MiB 安全上限');
  }
  const contentType = String(res.headers?.get?.('content-type') ?? 'application/octet-stream');
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        controller.abort();
        throw new FigmaApiError(413, 'FIGMA_ASSET_TOO_LARGE', '单张切图超过 10 MiB 安全上限');
      }
      chunks.push(Buffer.from(value));
    }
    return { buffer: Buffer.concat(chunks, total), contentType };
  }
  const ab = await res.arrayBuffer();
  if (ab.byteLength > maxBytes) {
    throw new FigmaApiError(413, 'FIGMA_ASSET_TOO_LARGE', '单张切图超过 10 MiB 安全上限');
  }
  return { buffer: Buffer.from(ab), contentType };
}

/**
 * 使用注入 `fetchImpl`（单测替身）执行逐跳手动重定向 + `safe-fetch.mjs` URL 校验下载。
 * @param {typeof globalThis.fetch} fetchImpl
 * @param {URL} initialUrl
 * @param {{ maxBytes: number, timeoutMs: number, maxRedirects: number, signal: AbortSignal | null, allowedPorts: Set<number> }} opts
 */
async function downloadViaInjectedFetch(fetchImpl, initialUrl, { maxBytes, timeoutMs, maxRedirects, signal, allowedPorts }) {
  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort('timeout'), timeoutMs);
  const combinedSignal = signal
    ? AbortSignal.any([signal, timeoutController.signal])
    : timeoutController.signal;

  try {
    let current = initialUrl;
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      if (signal?.aborted) {
        throw Object.assign(new Error('Figma 切图下载已取消'), { name: 'AbortError', code: 'FIGMA_IMPORT_ABORTED' });
      }
      const res = await fetchImpl(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: combinedSignal,
      });
      if (REDIRECT_STATUSES.has(res.status)) {
        if (hop === maxRedirects) {
          throw new FigmaApiError(502, 'FIGMA_ASSET_TOO_MANY_REDIRECTS', '下载 Figma 切图重定向次数过多');
        }
        const location = res.headers?.get?.('location') ?? '';
        if (!location) {
          throw new FigmaApiError(502, 'FIGMA_ASSET_DOWNLOAD_FAILED', '下载 Figma 切图重定向缺少目标地址');
        }
        let nextHref;
        try {
          nextHref = new URL(location, current).href;
        } catch {
          throw new FigmaApiError(400, 'FIGMA_UNSAFE_ASSET_HOST', '下载 Figma 切图重定向目标非法');
        }
        current = assertSafeHttpsAssetUrl(nextHref, { allowedPorts, isRedirect: true });
        continue;
      }
      if (!res.ok) {
        throw new FigmaApiError(res.status, 'FIGMA_ASSET_DOWNLOAD_FAILED', `下载切图失败（HTTP ${res.status}）`);
      }
      return await readBoundedFetchResponse(res, maxBytes, timeoutController);
    }
    throw new FigmaApiError(502, 'FIGMA_ASSET_TOO_MANY_REDIRECTS', '下载 Figma 切图重定向次数过多');
  } catch (err) {
    if (err instanceof FigmaApiError) throw err;
    if (signal?.aborted) {
      throw Object.assign(new Error('Figma 切图下载已取消'), { name: 'AbortError', code: 'FIGMA_IMPORT_ABORTED' });
    }
    if (timeoutController.signal.aborted || (err && typeof err === 'object' && 'name' in err && err.name === 'AbortError')) {
      throw new FigmaApiError(504, 'FIGMA_ASSET_TIMEOUT', '下载 Figma 切图超时');
    }
    throw new FigmaApiError(502, 'FIGMA_ASSET_NETWORK_ERROR', '下载 Figma 切图网络异常');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @typedef {(hostname: string) => Promise<Array<{ address: string, family: number }>>} SafeDnsLookup
 * @typedef {(...args: unknown[]) => unknown} SafeConnectionFactory
 */

/**
 * 流式安全下载切图二进制内容：
 * - 生产路径直接委托 `safe-fetch.mjs` 执行无凭据 HTTPS 逐跳 DNS Pinning 下载；
 * - 单测注入 `fetchImpl` 时同样复用 `safe-fetch.mjs` `parseExternalUrl` + 逐跳 `redirect: 'manual'` 校验。
 * @param {{ fetchImpl: typeof globalThis.fetch | null, lookup?: SafeDnsLookup, createConnection?: SafeConnectionFactory }} transport
 * @param {string} imageUrl
 * @param {{ maxBytes?: number, timeoutMs?: number, maxRedirects?: number, signal?: AbortSignal | null, allowedPorts?: Set<number> }} [options]
 * @returns {Promise<{ buffer: Buffer, contentType: string }>}
 */
async function figmaDownloadBinary(transport, imageUrl, options = {}) {
  const allowedPorts = options.allowedPorts ?? HTTPS_ONLY_PORTS;
  const parsedUrl = assertSafeHttpsAssetUrl(imageUrl, { allowedPorts });
  const maxBytes = options.maxBytes ?? MAX_IMAGE_DOWNLOAD_BYTES;
  const timeoutMs = options.timeoutMs ?? IMAGE_DOWNLOAD_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const signal = options.signal ?? null;

  if (transport.fetchImpl) {
    return await downloadViaInjectedFetch(transport.fetchImpl, parsedUrl, {
      maxBytes,
      timeoutMs,
      maxRedirects,
      signal,
      allowedPorts,
    });
  }

  const proxy = createExternalFetchProxy({
    noun: 'Figma 切图',
    maxConcurrent: 16,
    maxRedirects,
    allowedPorts,
    maxUrlLength: MAX_FIGMA_ASSET_URL_LENGTH,
    ...(transport.lookup ? { lookup: transport.lookup } : {}),
    ...(transport.createConnection ? { createConnection: transport.createConnection } : {}),
  });
  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort('timeout'), timeoutMs);
  timer.unref?.();
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal;

  try {
    const res = await proxy.fetchResource(parsedUrl.toString(), combinedSignal, {
      accept: '*/*',
      maxBytes,
      /** @param {string} rawMime */
      classify: rawMime => rawMime || 'application/octet-stream',
      /** @param {Buffer} _bytes @param {string} rawMime */
      finalize: (_bytes, rawMime) => rawMime,
    });
    return { buffer: res.body, contentType: res.mime };
  } catch (err) {
    if (err instanceof FigmaApiError) throw err;
    if (signal?.aborted) {
      throw Object.assign(new Error('Figma 切图下载已取消'), { name: 'AbortError', code: 'FIGMA_IMPORT_ABORTED' });
    }
    if (err instanceof SnapshotFetchError) {
      if (err.status === 403) throw new FigmaApiError(400, 'FIGMA_UNSAFE_ASSET_HOST', err.message);
      if (err.status === 413) throw new FigmaApiError(413, 'FIGMA_ASSET_TOO_LARGE', '单张切图超过 10 MiB 安全上限');
      if (err.status === 504) throw new FigmaApiError(504, 'FIGMA_ASSET_TIMEOUT', '下载 Figma 切图超时');
      if (err.status === 499) {
        throw Object.assign(new Error('Figma 切图下载已取消'), { name: 'AbortError', code: 'FIGMA_IMPORT_ABORTED' });
      }
      if (err.upstreamStatus) {
        throw new FigmaApiError(err.upstreamStatus, 'FIGMA_ASSET_DOWNLOAD_FAILED', `下载切图失败（HTTP ${err.upstreamStatus}）`);
      }
      throw new FigmaApiError(502, 'FIGMA_ASSET_NETWORK_ERROR', err.message);
    }
    throw new FigmaApiError(502, 'FIGMA_ASSET_NETWORK_ERROR', '下载 Figma 切图网络异常');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 创建绑定指定 Token 的 Figma REST 客户端。
 * @param {{ token: string, fetchImpl?: typeof globalThis.fetch, sleepImpl?: (ms: number, signal?: AbortSignal | null) => Promise<void>, apiTimeoutMs?: number, signal?: AbortSignal | null, lookup?: SafeDnsLookup, createConnection?: SafeConnectionFactory, onRetry?: (info: { attempt: number, delayMs: number, status: number, path: string }) => void }} config
 */
export function createFigmaRestClient(config) {
  const token = typeof config?.token === 'string' ? config.token.trim() : '';
  if (!token) throw new FigmaApiError(401, 'FIGMA_TOKEN_MISSING', '未配置 Figma Personal Access Token');

  const injectedFetch = typeof config?.fetchImpl === 'function' ? config.fetchImpl : null;
  const transport = {
    token,
    fetchImpl: injectedFetch ?? globalThis.fetch,
    injectedFetch,
    sleepImpl: config.sleepImpl ?? defaultSleep,
    apiTimeoutMs: config.apiTimeoutMs ?? DEFAULT_API_TIMEOUT_MS,
    signal: config.signal ?? null,
    lookup: config.lookup,
    createConnection: config.createConnection,
    onRetry: typeof config.onRetry === 'function' ? config.onRetry : null,
  };

  return {
    /** @param {string} rawFileKey */
    async getFileSummary(rawFileKey) {
      const fileKey = assertValidFileKey(rawFileKey);
      const data = await figmaRequestJson(transport, `/files/${encodeURIComponent(fileKey)}?depth=2`);
      const docChildren = Array.isArray(data?.document?.children) ? data.document.children : [];
      const pages = docChildren.filter((/** @type {any} */ node) => node && node.type === 'CANVAS').map(summarizePageNode);
      return {
        fileKey,
        fileName: typeof data?.name === 'string' && data.name.trim() ? data.name.trim() : fileKey,
        lastModified: typeof data?.lastModified === 'string' ? data.lastModified : null,
        version: typeof data?.version === 'string' ? data.version : null,
        pages,
      };
    },

    /** @param {string} rawFileKey @param {string[]} nodeIds @param {{ geometry?: 'paths' }} [options] */
    async getNodes(rawFileKey, nodeIds, options = {}) {
      const fileKey = assertValidFileKey(rawFileKey);
      const batches = chunkUnique(nodeIds, MAX_NODES_PER_BATCH);
      /** @type {Record<string, any>} */
      const mergedNodes = {};
      let fileName = fileKey;
      let lastModified = null;
      for (const batch of batches) {
        const params = new URLSearchParams({ ids: batch.join(',') });
        if (options.geometry === 'paths') params.set('geometry', 'paths');
        const data = await figmaRequestJson(transport, `/files/${encodeURIComponent(fileKey)}/nodes?${params.toString()}`);
        if (typeof data?.name === 'string' && data.name.trim()) fileName = data.name.trim();
        if (typeof data?.lastModified === 'string') lastModified = data.lastModified;
        if (data?.nodes && typeof data.nodes === 'object') Object.assign(mergedNodes, data.nodes);
      }
      return { fileKey, fileName, lastModified, nodes: mergedNodes };
    },

    /** @param {string} rawFileKey @param {string[]} ids @param {{ format: 'svg' | 'png', scale?: number }} options */
    async getImageUrls(rawFileKey, ids, options) {
      const fileKey = assertValidFileKey(rawFileKey);
      const format = options?.format === 'png' ? 'png' : 'svg';
      const scale = Number.isFinite(options?.scale) && (options?.scale ?? 0) > 0
        ? Math.min(4, Math.max(0.5, /** @type {number} */ (options.scale)))
        : 2;
      const batches = chunkUnique(ids, MAX_IMAGES_PER_BATCH);
      /** @type {Record<string, string>} */
      const urls = {};
      for (const batch of batches) {
        const params = new URLSearchParams({ ids: batch.join(','), format });
        if (format === 'svg') params.set('svg_outline_text', 'false');
        else params.set('scale', String(scale));
        const data = await figmaRequestJson(transport, `/images/${encodeURIComponent(fileKey)}?${params.toString()}`);
        const images = data?.images && typeof data.images === 'object' ? data.images : {};
        for (const [nodeId, url] of Object.entries(images)) {
          if (typeof url === 'string' && url.startsWith('https://')) urls[nodeId] = url;
        }
      }
      return urls;
    },

    /** @param {string} rawFileKey */
    async getImageFills(rawFileKey) {
      const fileKey = assertValidFileKey(rawFileKey);
      const data = await figmaRequestJson(transport, `/files/${encodeURIComponent(fileKey)}/images`);
      const rawMap = data?.meta?.images && typeof data.meta.images === 'object' ? data.meta.images : {};
      /** @type {Record<string, string>} */
      const result = {};
      for (const [ref, url] of Object.entries(rawMap)) {
        if (typeof url === 'string' && url.startsWith('https://')) result[ref] = url;
      }
      return result;
    },

    /** @param {string} imageUrl @param {{ maxBytes?: number, timeoutMs?: number, maxRedirects?: number, signal?: AbortSignal | null, allowedPorts?: Set<number> }} [options] */
    downloadBinary(imageUrl, options = {}) {
      return figmaDownloadBinary(
        {
          fetchImpl: transport.injectedFetch,
          lookup: transport.lookup,
          createConnection: transport.createConnection,
        },
        imageUrl,
        { ...options, signal: options.signal ?? transport.signal },
      );
    },
  };
}
