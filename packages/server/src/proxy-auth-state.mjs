import {
  hasCookieNamed,
  isLoginEligibleService,
  isValidLoggedInCookieName,
} from '@miyoo/schema/service-login';

export const AUTH_STATE_PATH = '/__miyoo/auth-state';

/**
 * 组装暴露给前端 runtime.services 的最小安全登录配置：
 * - 仅透出 loginPath 与 hasLoggedInCookieCheck 布尔标志，绝不暴露 Cookie 名或凭据配置；
 * - scenario-only 或未开启代理的服务强制不开放登录入口。
 */
export function buildServiceLoginSummary(service) {
  if (!isLoginEligibleService(service)) return {};
  return {
    loginPath: service.loginPath,
    hasLoggedInCookieCheck: isValidLoggedInCookieName(service.loggedInCookie),
  };
}

/**
 * 为已鉴权的项目 HTML 壳构建 connect-src 白名单：
 * 仅精确放行同时满足 isLoginEligibleService、hasLoggedInCookieCheck 与合法 proxyOrigin 的来源，
 * 去重且严禁通配符；无符合服务时返回 null（保持 default-src 'self'，不额外放宽）。
 */
export function buildAuthStateConnectSrc(routing) {
  const services = routing?.summary?.services;
  if (!Array.isArray(services) || !services.length) return null;
  const origins = new Set();
  for (const service of services) {
    if (!isLoginEligibleService(service) || !service.hasLoggedInCookieCheck || !service.proxyOrigin) continue;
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

  const eligible = isLoginEligibleService(service);
  const hasCookieConfig = eligible && isValidLoggedInCookieName(service.loggedInCookie);
  const hasLoginCookie = hasCookieConfig
    ? hasCookieNamed(request.headers.cookie, service.loggedInCookie)
    : null;

  return writeJson(response, 200, { ok: true, hasLoginCookie }, cors ?? {});
}
