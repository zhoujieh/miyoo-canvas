// @ts-check
/**
 * App 容器模拟参数（`container.query` / `fullscreen.param` / `presentation.param` / `storage`）
 * 的同源 Cookie 与 localStorage 隔离纯逻辑，防止主画布 App 画板写入的 `client_type`/`version`
 * 反向污染同源 H5 / 平板 / PC 浏览器视图（如触发后端将纯 H5 误判成低版本 iOS App 强拦截）。
 */

/**
 * @typedef {{
 *   container?: {
 *     kind?: string,
 *     query?: Record<string, unknown>,
 *     fullscreen?: { param?: string },
 *     presentation?: { param?: string },
 *     storage?: Record<string, unknown>,
 *   },
 *   cookieDomain?: string | null,
 *   secureCookie?: boolean,
 * }} ContainerServiceLike
 * @typedef {{ url?: string, headers?: Record<string, string | string[] | undefined> }} RequestLike
 */

/**
 * 提取 App 容器服务声明的查询参数名（如 `client_type` / `version` / `navigatorType`），
 * 仅用于隔离容器模拟参数，绝不包含登录态 Cookie。
 * @param {ContainerServiceLike | null | undefined} service
 * @returns {string[]}
 */
export function appContainerQueryParamNames(service) {
  const config = service?.container;
  if (!config || typeof config !== 'object' || Array.isArray(config) || config.kind !== 'app') return [];
  /** @type {Set<string>} */
  const keys = new Set();
  if (config.query && typeof config.query === 'object' && !Array.isArray(config.query)) {
    for (const key of Object.keys(config.query)) if (key) keys.add(key);
  }
  if (typeof config.fullscreen?.param === 'string' && config.fullscreen.param) keys.add(config.fullscreen.param);
  if (typeof config.presentation?.param === 'string' && config.presentation.param) keys.add(config.presentation.param);
  return [...keys];
}

/**
 * 提取 App 容器服务声明的查询参数与本地存储键，供桥脚本隔离 App 画板与同源 H5/平板/PC 浏览器视图。
 * @param {ContainerServiceLike | null | undefined} service
 * @returns {string[]}
 */
export function appContainerStorageIsolationKeys(service) {
  const config = service?.container;
  if (!config || typeof config !== 'object' || Array.isArray(config) || config.kind !== 'app') return [];
  /** @type {Set<string>} */
  const keys = new Set(appContainerQueryParamNames(service));
  if (config.storage && typeof config.storage === 'object' && !Array.isArray(config.storage)) {
    for (const key of Object.keys(config.storage)) if (key) keys.add(key);
  }
  return [...keys];
}

/** @param {string | undefined | null} rawUrl @param {Set<string>} paramNames */
function urlHasAnyQueryParam(rawUrl, paramNames) {
  if (typeof rawUrl !== 'string' || !rawUrl || !paramNames.size) return false;
  const parsed = URL.parse(rawUrl, 'http://placeholder.invalid');
  if (!parsed) return false;
  for (const name of paramNames) {
    if (parsed.searchParams.has(name)) return true;
  }
  return false;
}

/** @param {RequestLike | null | undefined} request @param {Set<string>} paramNames */
function isAppContainerRequest(request, paramNames) {
  const referer = typeof request?.headers?.referer === 'string' ? request.headers.referer : null;
  return urlHasAnyQueryParam(request?.url, paramNames)
    || urlHasAnyQueryParam(referer, paramNames);
}

/**
 * 对非 App 浏览器请求（URL 与 Referer 均未携带容器模拟参数，如多端体验 H5/平板/PC），
 * 从发往上游的 Cookie 头中剥离 App 容器模拟参数键（如残留的 `client_type=ios`）。
 * @param {Record<string, unknown>} headers
 * @param {RequestLike | null | undefined} request
 * @param {ContainerServiceLike | null | undefined} service
 * @returns {string[]}
 */
export function stripContainerCookiesForNonAppRequest(headers, request, service) {
  const names = appContainerQueryParamNames(service);
  if (!names.length || typeof headers?.cookie !== 'string' || !headers.cookie) return [];
  const nameSet = new Set(names);
  if (isAppContainerRequest(request, nameSet)) return [];
  /** @type {string[]} */
  const kept = [];
  /** @type {Set<string>} */
  const stripped = new Set();
  for (const part of headers.cookie.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    const key = (eq >= 0 ? trimmed.slice(0, eq) : trimmed).trim();
    if (nameSet.has(key)) stripped.add(key);
    else kept.push(trimmed);
  }
  if (!stripped.size) return [];
  if (kept.length) headers.cookie = kept.join('; ');
  else delete headers.cookie;
  return [...stripped];
}

/**
 * 响应侧阻止上游通过 Set-Cookie 把 App 容器模拟参数持久化进共享 Cookie 罐，
 * 并在非 App 请求携带残留容器 Cookie 时下发 Max-Age=0 过期头彻底清掉旧残留（含 HttpOnly）。
 * @param {Record<string, unknown>} headers
 * @param {RequestLike | null | undefined} request
 * @param {ContainerServiceLike | null | undefined} service
 */
export function applyContainerResponseCookieIsolation(headers, request, service) {
  const names = appContainerQueryParamNames(service);
  if (!names.length || !headers) return;
  const nameSet = new Set(names);
  /** @type {string[]} */
  const existing = Array.isArray(headers['set-cookie'])
    ? headers['set-cookie']
    : (typeof headers['set-cookie'] === 'string' ? [headers['set-cookie']] : []);
  const filtered = existing.filter(cookie => {
    if (typeof cookie !== 'string') return false;
    const eq = cookie.indexOf('=');
    const key = (eq >= 0 ? cookie.slice(0, eq) : cookie).trim();
    return !nameSet.has(key);
  });
  const reqCookie = typeof request?.headers?.cookie === 'string' ? request.headers.cookie : '';
  const staleNames = reqCookie && !isAppContainerRequest(request, nameSet)
    ? [...new Set(
      reqCookie.split(';')
        .map(part => part.trim().split('=', 1)[0].trim())
        .filter(key => nameSet.has(key)),
    )]
    : [];
  const securePart = service?.secureCookie ? '; Secure' : '';
  for (const key of staleNames) {
    filtered.push(`${key}=; Max-Age=0; Path=/${securePart}`);
    if (service?.cookieDomain) {
      filtered.push(`${key}=; Max-Age=0; Path=/; Domain=${service.cookieDomain}${securePart}`);
    }
  }
  if (filtered.length) headers['set-cookie'] = filtered;
  else delete headers['set-cookie'];
}

/** @param {Iterable<string> | null | undefined} excludedNames */
export function toExcludedCookieNameSet(excludedNames) {
  if (!excludedNames) return null;
  const set = excludedNames instanceof Set ? excludedNames : new Set(excludedNames);
  return set.size ? set : null;
}

/** @param {string} rawSetCookie */
export function extractCookieNameFromHeader(rawSetCookie) {
  if (typeof rawSetCookie !== 'string') return '';
  const first = rawSetCookie.split(';', 1)[0];
  const eq = first.indexOf('=');
  return (eq >= 0 ? first.slice(0, eq) : first).trim();
}

/** @param {string[]} setCookies @param {Iterable<string> | null | undefined} excludedNames */
export function filterSetCookiesByExcludedNames(setCookies, excludedNames) {
  const excluded = toExcludedCookieNameSet(excludedNames);
  if (!excluded) return setCookies;
  return setCookies.filter(cookie => !excluded.has(extractCookieNameFromHeader(cookie)));
}
