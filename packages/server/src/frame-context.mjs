// @ts-check
import { randomBytes, randomUUID } from 'node:crypto';
import { validServiceId } from '@miyoo/schema/board-subdomain';
import { devicePresets } from '@miyoo/schema/layout';

// 每个代理 HTML 只登记一次握手，不保留文档或业务数据。宿主确认和浏览器预加载桥脚本可能以任意顺序到达。
export const DEFAULT_FRAME_CONTEXT_TIMEOUT = 9000;
export const DEFAULT_FRAME_CONTEXT_LIFETIME = 20000;

const MAX_FRAME_OVERRIDE_HEADER_BYTES = 512;
const ALLOWED_FRAME_OVERRIDE_KEYS = new Set(['devicePreset', 'host', 'orientation', 'safeAreaMode', 'serviceId']);
const ALLOWED_FRAME_HOSTS = new Set(['browser', 'app-ios', 'app-android', 'app-harmony', 'miniapp', 'pc']);
const ALLOWED_PUBLIC_FRAME_HOSTS = new Set(['browser', 'miniapp', 'pc']);
const ALLOWED_FRAME_ORIENTATIONS = new Set(['portrait', 'landscape']);
const ALLOWED_FRAME_SAFE_AREA_MODES = new Set(['auto', 'inset', 'cover']);
const DEVICE_PRESET_KEY_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const KNOWN_DEVICE_PRESET_KEYS = new Set(Object.keys(devicePresets));

/**
 * 严格白名单解析并校验 `X-Miyoo-Frame-Override` 请求头，拒收未知字段与非法枚举值。
 * 公网评审模式进一步收窄 `host` 仅允许 `browser | miniapp | pc`。
 * @param {unknown} rawHeader
 * @param {{ isPublicReview?: boolean }} [options]
 * @returns {{ ok: true, value: Record<string, string> | null } | { ok: false }}
 */
export function parseFrameOverrideHeader(rawHeader, { isPublicReview = false } = {}) {
  if (rawHeader === undefined || rawHeader === null || rawHeader === '') {
    return { ok: true, value: null };
  }
  if (typeof rawHeader !== 'string') return { ok: false };
  const trimmed = rawHeader.trim();
  if (!trimmed) return { ok: true, value: null };
  if (trimmed.length > MAX_FRAME_OVERRIDE_HEADER_BYTES) return { ok: false };
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false };
  const allowedHosts = isPublicReview ? ALLOWED_PUBLIC_FRAME_HOSTS : ALLOWED_FRAME_HOSTS;
  /** @type {Record<string, string>} */
  const out = {};
  for (const [key, val] of Object.entries(parsed)) {
    if (!ALLOWED_FRAME_OVERRIDE_KEYS.has(key)) return { ok: false };
    if (val === undefined || val === null || val === '') continue;
    if (typeof val !== 'string') return { ok: false };
    const clean = val.trim();
    if (!clean) continue;
    if (key === 'devicePreset') {
      if (!KNOWN_DEVICE_PRESET_KEYS.has(clean) && !DEVICE_PRESET_KEY_RE.test(clean)) return { ok: false };
      out.devicePreset = clean;
    } else if (key === 'host') {
      if (!allowedHosts.has(clean)) return { ok: false };
      out.host = clean;
    } else if (key === 'orientation') {
      if (!ALLOWED_FRAME_ORIENTATIONS.has(clean)) return { ok: false };
      out.orientation = clean;
    } else if (key === 'safeAreaMode') {
      if (!ALLOWED_FRAME_SAFE_AREA_MODES.has(clean)) return { ok: false };
      out.safeAreaMode = clean;
    } else if (key === 'serviceId') {
      if (!validServiceId(clean)) return { ok: false };
      out.serviceId = clean;
    }
  }
  return { ok: true, value: Object.keys(out).length > 0 ? out : null };
}

/**
 * @typedef {{
 *   boardId: string | null,
 *   override: Record<string, string> | null,
 * }} FrameContextResolution
 */

/**
 * @typedef {{
 *   nonce: string,
 *   release: string,
 *   origin: string,
 *   pageViewportFit: 'cover' | 'contain' | 'auto',
 *   promise: Promise<FrameContextResolution>,
 *   resolve: (value: FrameContextResolution) => void,
 *   claimed: boolean,
 *   bound: boolean,
 *   timer?: NodeJS.Timeout,
 * }} FrameContextEntry
 */

/** @param {unknown} value @returns {'cover' | 'contain' | 'auto'} */
function normalizeViewportFit(value) {
  return value === 'cover' || value === 'contain' || value === 'auto' ? value : 'auto';
}

/**
 * @param {import('node:http').IncomingMessage['headers']} headers
 * @param {{ isPublicReview?: boolean, allowedServiceIds?: Set<string> | null }} [options]
 * @returns {{ status?: number, boardId?: string | null, override?: Record<string, string> | null }}
 */
function parseBoundBoardAndOverride(headers, options = {}) {
  let boardId;
  const rawBoard = typeof headers['x-miyoo-board'] === 'string' ? headers['x-miyoo-board'] : '';
  try { boardId = decodeURIComponent(rawBoard); } catch { return { status: 400 }; }
  const isPublicReview = Boolean(options?.isPublicReview);
  const parsedOverride = parseFrameOverrideHeader(headers['x-miyoo-frame-override'], { isPublicReview });
  if (!parsedOverride.ok) return { status: 400 };
  if (
    isPublicReview
    && parsedOverride.value?.serviceId
    && options?.allowedServiceIds instanceof Set
    && !options.allowedServiceIds.has(parsedOverride.value.serviceId)
  ) {
    return { status: 403 };
  }
  return { boardId: boardId || null, override: parsedOverride.value };
}

/**
 * @param {{ timeout?: number, lifetime?: number, limit?: number }} [options]
 */
export function createFrameContexts({
  timeout = DEFAULT_FRAME_CONTEXT_TIMEOUT,
  lifetime = DEFAULT_FRAME_CONTEXT_LIFETIME,
  limit = 512,
} = {}) {
  /** @type {Map<string, FrameContextEntry>} */
  const pending = new Map();
  /** @type {Map<string, FrameContextEntry>} */
  const releases = new Map();
  let timeoutDegradations = 0;
  /** @type {number | null} */
  let lastTimeoutAt = null;

  /** @param {FrameContextEntry} entry */
  function discard(entry) {
    clearTimeout(entry.timer);
    pending.delete(entry.nonce);
    releases.delete(entry.release);
    entry.resolve({ boardId: null, override: null });
  }

  /**
   * @param {string} origin
   * @param {{ pageViewportFit?: unknown }} [meta]
   */
  function issue(origin, meta = undefined) {
    if (pending.size >= limit) return null;
    const nonce = randomUUID();
    // 沿用宿主的 36 字符通道。放行凭据只含十六进制字符，与带连字符的身份 UUID 不重叠。
    const release = randomBytes(18).toString('hex');
    /** @type {(value: FrameContextResolution) => void} */
    let resolve = () => {};
    /** @type {Promise<FrameContextResolution>} */
    const promise = new Promise(done => { resolve = done; });
    /** @type {FrameContextEntry} */
    const entry = {
      nonce,
      release,
      origin,
      pageViewportFit: normalizeViewportFit(meta?.pageViewportFit),
      promise,
      resolve,
      claimed: false,
      bound: false,
    };
    entry.timer = setTimeout(() => discard(entry), lifetime).unref();
    pending.set(nonce, entry);
    releases.set(release, entry);
    return { nonce, release };
  }

  /** @param {string} nonce @param {string} origin @returns {'cover' | 'contain' | 'auto'} */
  function peekViewportFit(nonce, origin) {
    const entry = pending.get(nonce);
    if (!entry || entry.origin !== origin) return 'auto';
    return entry.pageViewportFit;
  }

  /**
   * @param {import('node:http').IncomingMessage} request
   * @param {string} canvasOrigin
   * @param {{ isPublicReview?: boolean, allowedServiceIds?: Set<string> | null }} [options]
   */
  function bind(request, canvasOrigin, options = {}) {
    if (request.method !== 'POST') return 405;
    const headers = request.headers;
    if (headers.origin !== canvasOrigin || headers['sec-fetch-site'] !== 'same-origin') return 403;
    const key = typeof headers['x-miyoo-frame'] === 'string' ? headers['x-miyoo-frame'] : '';
    const release = releases.get(key);
    const entry = release ?? pending.get(key);
    if (!entry || entry.bound || entry.origin !== headers['x-miyoo-origin']) return 404;
    // 子页经父桥、宿主转发，只能结束自己的等待，绝不使用宿主附带的父画板 ID。
    if (release) {
      discard(entry);
      return 204;
    }
    const resolved = parseBoundBoardAndOverride(headers, options);
    if (resolved.status) return resolved.status;
    entry.bound = true;
    entry.resolve({ boardId: resolved.boardId ?? null, override: resolved.override ?? null });
    return 204;
  }

  /**
   * @param {string} nonce
   * @param {string} origin
   * @param {import('node:http').ServerResponse} response
   * @returns {Promise<FrameContextResolution>}
   */
  async function takeWithMeta(nonce, origin, response) {
    const entry = pending.get(nonce);
    if (!entry || entry.origin !== origin || entry.claimed || response.destroyed) {
      return { boardId: null, override: null };
    }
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

  /**
   * @param {string} nonce
   * @param {string} origin
   * @param {import('node:http').ServerResponse} response
   */
  async function take(nonce, origin, response) {
    const res = await takeWithMeta(nonce, origin, response);
    return res.boardId;
  }

  return {
    issue, bind, take, takeWithMeta, peekViewportFit,
    stats() {
      return { pending: pending.size, timeoutDegradations, lastTimeoutAt };
    },
    close() { for (const entry of pending.values()) discard(entry); },
  };
}
