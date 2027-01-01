// @ts-check
import {
  hasCookieNamed,
  isInternalMiyooCookieName,
  isLoginEligibleService,
  isValidLoggedInCookieName,
  isVisitorAuthCapableService,
} from '@miyoo/schema/service-login';
import { boardNeedsIsolatedSubdomain } from '@miyoo/schema/board-subdomain';
import { isProxiedServiceSource } from '@miyoo/schema/surface-model';
import { normalizeCredentialCookies, parseCookieString } from '../security-public/identities.mjs';

export const AUTH_STATE_PATH = '/__miyoo/auth-state';
export { isVisitorAuthCapableService };

const DEFAULT_RELOAD_EPOCH_TTL_MS = 5_000;
const DEFAULT_MAX_RELOAD_EPOCHS = 256;
const NON_AUTH_NOISE_COOKIE_RE = /^(?:_ga(?:_.*)?|_gid|_gat(?:_.*)?|_gcl_.*|_fbp|_fbc|_hj.*|_ym_.*|__utm[a-z]|ajs_.*|intercom-.*|mp_.*|(?:__host-|__secure-)?(?:csrf|xsrf|x-csrf|x-xsrf|csrftoken|csrf_token|xsrf-token)(?:[_-].*)?)$/i;

/** @param {unknown} name */
export function isNonAuthNoiseCookieName(name) {
  return typeof name === 'string' && NON_AUTH_NOISE_COOKIE_RE.test(name);
}

/**
 * 组装暴露给前端 runtime.services 的最小安全登录配置：
 * - 仅透出 loginPath 与 hasLoggedInCookieCheck 布尔标志，绝不暴露 Cookie 名或凭据配置；
 * - 仅配 loggedInCookie 未配 loginPath 的访客可登录服务返回 { hasLoggedInCookieCheck: true }（公网由 public-review-guard 继续按 loginPath 收口）；
 * - scenario-only、static、defaultIdentity 或未开启代理的服务强制返回 {}。
 * @param {any} service
 */
export function buildServiceLoginSummary(service) {
  const hasCookieCheck = isValidLoggedInCookieName(service?.loggedInCookie);
  if (isLoginEligibleService(service)) {
    return {
      loginPath: service.loginPath,
      hasLoggedInCookieCheck: hasCookieCheck,
    };
  }
  if (isVisitorAuthCapableService(service) && hasCookieCheck) {
    return { hasLoggedInCookieCheck: true };
  }
  return {};
}

/**
 * 为已鉴权的项目 HTML 壳构建 connect-src 白名单：
 * - 公网评审模式（及默认缺省 fail-closed）：仅精确放行同时满足 isLoginEligibleService、hasLoggedInCookieCheck 与合法 proxyOrigin 的来源；
 * - 本机模式（isPublicReview === false）：预先放行所有具备访客登录能力（isVisitorAuthCapableService || visitorAuthCapable === true）且有合法 proxyOrigin 的来源，
 *   确保热补配 loginPath + loggedInCookie 后无需刷新顶层 HTML 即可完成 /__miyoo/auth-state 探测；
 * 去重且严禁通配符；无符合服务时返回 null（保持 default-src 'self'，不额外放宽）。
 * @param {any} routing
 * @param {{ isPublicReview?: boolean }} [options]
 * @returns {string | null}
 */
export function buildAuthStateConnectSrc(routing, { isPublicReview = true } = {}) {
  const services = routing?.summary?.services;
  if (!Array.isArray(services) || !services.length) return null;
  /** @type {Set<string>} */
  const origins = new Set();
  for (const service of services) {
    if (!service?.proxyOrigin) continue;
    const allowed = isPublicReview
      ? (isLoginEligibleService(service) && service.hasLoggedInCookieCheck)
      : (typeof service.visitorAuthCapable === 'boolean'
        ? service.visitorAuthCapable
        : isVisitorAuthCapableService(service));
    if (!allowed) continue;
    try {
      const parsed = new URL(service.proxyOrigin);
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin.includes('*')) continue;
      origins.add(parsed.origin);
    } catch {
      // 非法 proxyOrigin 不进入 CSP 白名单。
    }
  }
  return origins.size ? `'self' ${[...origins].join(' ')}` : null;
}

/**
 * @param {unknown} raw
 * @param {() => number} currentNow
 */
function parseSetCookieEntry(raw, currentNow) {
  if (typeof raw !== 'string') return null;
  const parts = raw.split(';');
  const first = parts[0]?.trim();
  if (!first) return null;
  const eq = first.indexOf('=');
  if (eq <= 0) return null;
  const name = first.slice(0, eq).trim();
  const value = first.slice(eq + 1).trim();
  if (!name || isInternalMiyooCookieName(name)) return null;
  let expired = false;
  for (let i = 1; i < parts.length; i++) {
    const attr = parts[i].trim();
    const attrEq = attr.indexOf('=');
    const attrKey = (attrEq >= 0 ? attr.slice(0, attrEq) : attr).trim().toLowerCase();
    const attrVal = attrEq >= 0 ? attr.slice(attrEq + 1).trim() : '';
    if (attrKey === 'max-age') {
      const seconds = Number(attrVal);
      if (Number.isFinite(seconds) && seconds <= 0) expired = true;
    } else if (attrKey === 'expires') {
      const ts = Date.parse(attrVal);
      if (Number.isFinite(ts) && ts <= currentNow()) expired = true;
    }
  }
  return { name, value, expired };
}

/**
 * 判断代理上游返回的 Set-Cookie 是否真正构成身份态变化：
 * - 过滤 _ga / CSRF 等非身份追踪 Cookie 与同值续期；
 * - 若服务声明了 loggedInCookie 或当前画板存在受管身份 Cookie，则仅当对应 Cookie 的值或存活态发生真实变更时返回 true。
 * @param {{ setCookies?: any, requestCookieHeader?: string, service?: any, managedCookieNames?: Set<string> | string[] | null, observedChanged?: boolean | null, now?: () => number }} params
 * @returns {boolean}
 */
export function shouldNotifyAuthChanged({
  setCookies,
  requestCookieHeader = '',
  service = null,
  managedCookieNames = null,
  observedChanged = null,
  now = Date.now,
}) {
  const list = Array.isArray(setCookies) ? setCookies : (setCookies ? [setCookies] : []);
  if (!list.length) return false;
  const currentNow = typeof now === 'function' ? now : Date.now;
  const parsed = list.map(raw => parseSetCookieEntry(raw, currentNow)).filter(entry => entry !== null);
  if (!parsed.length) return false;

  const loggedInCookie = isValidLoggedInCookieName(service?.loggedInCookie) ? service.loggedInCookie : null;
  const managedSet = managedCookieNames instanceof Set
    ? managedCookieNames
    : (Array.isArray(managedCookieNames) ? new Set(managedCookieNames) : null);

  const relevant = (loggedInCookie || (managedSet && managedSet.size > 0))
    ? parsed.filter(entry => entry.name === loggedInCookie || Boolean(managedSet?.has(entry.name)))
    : parsed.filter(entry => !isNonAuthNoiseCookieName(entry.name));

  if (!relevant.length) return false;
  if (observedChanged === false) return false;

  const priorMap = parseCookieString(typeof requestCookieHeader === 'string' ? requestCookieHeader : '');
  return relevant.some(entry => (
    entry.expired
      ? priorMap.has(entry.name)
      : (!priorMap.has(entry.name) || priorMap.get(entry.name) !== entry.value)
  ));
}

/**
 * @param {any} boardContext
 * @param {any} runtime
 * @returns {Set<string> | null}
 */
export function collectManagedCookieNames(boardContext, runtime) {
  /** @type {Set<string>} */
  const names = new Set();
  if (typeof boardContext?.identitySession?.cookieHeader === 'string') {
    for (const name of parseCookieString(boardContext.identitySession.cookieHeader).keys()) {
      names.add(name);
    }
  }
  const identityId = boardContext?.effectiveIdentityId;
  const cred = identityId && runtime?.profileIdentities && Object.hasOwn(runtime.profileIdentities, identityId)
    ? runtime.profileIdentities[identityId]
    : null;
  if (cred?.cookies) {
    for (const name of normalizeCredentialCookies(cred.cookies).keys()) {
      names.add(name);
    }
  }
  return names.size ? names : null;
}

/**
 * @param {any} service
 * @param {any} boardContext
 * @returns {string | null}
 */
export function resolveIsolatedBoardId(service, boardContext) {
  const boardId = typeof boardContext?.boardId === 'string' && boardContext.boardId ? boardContext.boardId : null;
  if (!boardId) return null;
  const isIsolated = Boolean(
    boardContext.isIsolatedBoardSubdomain ||
    boardContext.effectiveIdentityId ||
    boardContext.identitySession ||
    /^https?:\/\/b--/i.test(String(service?.proxyOrigin ?? '')),
  );
  return isIsolated ? boardId : null;
}

/**
 * 代理收到 Set-Cookie 后按收窄规则通知快照失效；b-- 隔离画板仅定向失效自身。
 * @param {{ request?: any, responseHeaders?: Record<string, any>, service?: any, runtime?: any, boardContext?: any, observedChanged?: boolean | null }} params
 * @returns {boolean}
 */
export function notifyProxyAuthChanged({ request, responseHeaders, service, runtime, boardContext, observedChanged = null }) {
  if (!responseHeaders?.['set-cookie']?.length || typeof boardContext?.onAuthChanged !== 'function') return false;
  const requestCookieHeader = boardContext.identitySession?.cookieHeader ?? request?.headers?.cookie ?? '';
  const managedCookieNames = collectManagedCookieNames(boardContext, runtime);
  if (!shouldNotifyAuthChanged({
    setCookies: responseHeaders['set-cookie'],
    requestCookieHeader,
    service,
    managedCookieNames,
    observedChanged,
  })) {
    return false;
  }
  const isolatedBoardId = resolveIsolatedBoardId(service, boardContext);
  boardContext.onAuthChanged(
    service.id,
    !isolatedBoardId && service.shareCookies !== false,
    isolatedBoardId ? { boardId: isolatedBoardId, isolatedBoardId } : undefined,
  );
  return true;
}

/**
 * 手动刷新画板 5 秒 reloadEpoch 缓存穿透窗口（按 boardId 记录并在 TTL 后自动过期清理）。
 */
export function createReloadEpochStore({
  ttlMs = DEFAULT_RELOAD_EPOCH_TTL_MS,
  maxEntries = DEFAULT_MAX_RELOAD_EPOCHS,
  now = Date.now,
} = {}) {
  const currentNow = typeof now === 'function' ? now : Date.now;
  /** @type {Map<string, { expiresAt: number, serviceId: string | null, isolated: boolean, timer: NodeJS.Timeout | null }>} */
  const entries = new Map();

  /** @param {string} boardId */
  function removeEntry(boardId) {
    const existing = entries.get(boardId);
    if (!existing) return;
    if (existing.timer) clearTimeout(existing.timer);
    entries.delete(boardId);
  }

  function prune(ts = currentNow()) {
    for (const [boardId, entry] of entries) {
      if (entry.expiresAt <= ts) removeEntry(boardId);
    }
  }

  /**
   * @param {string} boardId
   * @param {{ serviceId?: string | null, isolated?: boolean }} [meta]
   */
  function mark(boardId, { serviceId = null, isolated = false } = {}) {
    if (typeof boardId !== 'string' || !boardId) return 0;
    const ts = currentNow();
    prune(ts);
    removeEntry(boardId);
    while (entries.size >= maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      removeEntry(oldest);
    }
    const expiresAt = ts + ttlMs;
    const timer = setTimeout(() => {
      const cur = entries.get(boardId);
      if (cur && cur.expiresAt <= currentNow()) entries.delete(boardId);
    }, ttlMs);
    timer.unref?.();
    entries.set(boardId, { expiresAt, serviceId: serviceId || null, isolated: Boolean(isolated), timer });
    return expiresAt;
  }

  /**
   * @param {{ serviceId?: string | null, boardId?: string | null, resolvedBoardId?: string | null, requestUrl?: string, referer?: string, isIsolatedSubdomain?: boolean }} [params]
   */
  function isActive({
    serviceId = null,
    boardId = null,
    resolvedBoardId = null,
    requestUrl = '',
    referer = '',
    isIsolatedSubdomain = false,
  } = {}) {
    if (!entries.size) return false;
    const ts = currentNow();
    prune(ts);
    if (!entries.size) return false;
    /** @param {string | null | undefined} id */
    const isBoardLive = id => {
      const entry = id ? entries.get(id) : null;
      return Boolean(entry && entry.expiresAt > ts);
    };
    if (isIsolatedSubdomain) return isBoardLive(boardId);
    if (isBoardLive(boardId) || isBoardLive(resolvedBoardId)) return true;
    for (const raw of [requestUrl, referer]) {
      if (typeof raw !== 'string' || !raw.includes('__miyoo_board=')) continue;
      const parsed = URL.parse(raw, 'http://localhost');
      const paramId = parsed?.searchParams.get('__miyoo_board');
      if (isBoardLive(paramId)) return true;
    }
    if (serviceId) {
      for (const entry of entries.values()) {
        if (!entry.isolated && entry.serviceId === serviceId && entry.expiresAt > ts) return true;
      }
    }
    return false;
  }

  /**
   * @param {any} request
   * @param {any} response
   * @param {{ boardId: string, origin: string, isPublicReview?: boolean, verifyPageToken?: any, load: () => Promise<any>, send: any, json: any }} options
   */
  async function handleRoute(request, response, { boardId, origin, isPublicReview, verifyPageToken, load, send, json }) {
    if (isPublicReview) {
      return json(response, 403, { ok: false, code: 'PUBLIC_ROUTE_FORBIDDEN', message: '公网评审模式禁止访问该接口' });
    }
    if (request.method !== 'POST') return send(response, 405, '请求方法不受支持', { Allow: 'POST' });
    if (request.headers.origin !== origin) {
      return json(response, 403, { ok: false, message: '请求来源不匹配' });
    }
    const fetchSite = request.headers['sec-fetch-site'];
    if (fetchSite !== undefined && fetchSite !== 'same-origin') {
      return json(response, 403, { ok: false, message: '禁止跨站触发画板穿透刷新' });
    }
    if (typeof verifyPageToken !== 'function' || !verifyPageToken(request.headers['x-miyoo-page-token'])) {
      return json(response, 403, { ok: false, message: '可信画布页面令牌缺失或无效' });
    }
    if (typeof boardId !== 'string' || !boardId || boardId.length > 128) {
      return json(response, 400, { ok: false, message: '缺少有效的 boardId' });
    }
    const data = await load();
    const board = (data?.view ?? data?.canvas)?.scenes?.find(/** @param {any} item */ item => item.id === boardId);
    if (!board) return json(response, 404, { ok: false, message: '未找到对应的画板' });
    mark(boardId, {
      serviceId: isProxiedServiceSource(board?.source) ? board.source.service : null,
      isolated: boardNeedsIsolatedSubdomain(board),
    });
    return send(response, 204);
  }

  function clear() {
    for (const entry of entries.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    entries.clear();
  }

  function size() {
    prune();
    return entries.size;
  }

  return { mark, isActive, handleRoute, clear, size };
}

/**
 * @param {any} request
 * @param {any} runtime
 * @returns {Record<string, string> | null}
 */
function corsHeadersFor(request, runtime) {
  const origin = request.headers.origin;
  if (!origin || !runtime?.canvasOrigin) return null;
  if (origin !== runtime.canvasOrigin) return null;
  return {
    'Access-Control-Allow-Origin': runtime.canvasOrigin,
    'Access-Control-Allow-Credentials': 'true',
    Vary: 'Origin',
  };
}

/**
 * @param {any} response
 * @param {number} status
 * @param {any} body
 * @param {Record<string, any>} [extraHeaders]
 */
function writeJson(response, status, body, extraHeaders = {}) {
  if (response.destroyed || response.headersSent) return;
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  response.end(payload);
}

/**
 * 处理代理子域轻量登录态探测端点 GET /__miyoo/auth-state：
 * - 公网评审模式下必须已通过项目代理子域会话 Cookie 鉴权（defense-in-depth 二次核验）；
 * - 仅判定 Cookie 头是否包含 loggedInCookie，返回 { ok: true, hasLoginCookie: boolean | null }；
 * - 绝不返回任何 Cookie 值或 Cookie 名；
 * - CORS 仅精确放行画布主源 runtime.canvasOrigin 且 Allow-Credentials: true。
 * @param {any} request
 * @param {any} response
 * @param {any} service
 * @param {any} runtime
 * @param {Record<string, any>} [boardContext]
 */
export function handleAuthStateRequest(request, response, service, runtime, boardContext = {}) {
  if (response.destroyed) return;
  const origin = request.headers.origin;
  const fetchSite = typeof request.headers['sec-fetch-site'] === 'string'
    ? request.headers['sec-fetch-site'].toLowerCase()
    : '';
  const cors = corsHeadersFor(request, runtime);
  const isSameOrigin = Boolean(origin && service?.proxyOrigin && origin === service.proxyOrigin);

  if ((origin && !cors && !isSameOrigin) || (!origin && fetchSite === 'cross-site')) {
    return writeJson(response, 403, { ok: false, code: 'ORIGIN_FORBIDDEN', message: '禁止跨源探测登录态' });
  }

  if (request.method === 'OPTIONS') {
    if (!cors && !isSameOrigin) {
      return writeJson(response, 403, { ok: false, code: 'ORIGIN_FORBIDDEN', message: '禁止跨源预检' });
    }
    response.writeHead(204, {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      ...(cors ?? {}),
    });
    return response.end();
  }

  if (request.method !== 'GET') {
    return writeJson(
      response,
      405,
      { ok: false, code: 'METHOD_NOT_ALLOWED', message: '仅支持 GET 请求' },
      { Allow: 'GET, OPTIONS', ...(cors ?? {}) },
    );
  }

  if (boardContext?.isPublicReview && !boardContext?.publicSession) {
    return writeJson(
      response,
      401,
      { ok: false, code: 'AUTH_REQUIRED', message: '请先通过项目口令验证' },
      cors ?? {},
    );
  }

  const eligible = boardContext?.isPublicReview
    ? isLoginEligibleService(service)
    : isVisitorAuthCapableService(service);
  const hasCookieConfig = eligible && isValidLoggedInCookieName(service.loggedInCookie);
  const hasLoginCookie = hasCookieConfig
    ? hasCookieNamed(request.headers.cookie, service.loggedInCookie)
    : null;

  return writeJson(response, 200, { ok: true, hasLoginCookie }, cors ?? {});
}
