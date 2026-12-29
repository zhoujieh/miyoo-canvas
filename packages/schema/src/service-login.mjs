/**
 * 服务级快捷登录配置校验与 URL 判定工具（纯 ESM，零 Node/DOM 依赖，前后端共享）。
 */

export const INTERNAL_MIYOO_COOKIE_RE = /^(?:__(?:host|secure)-)?miyoo_/i;
const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const UNSAFE_LOGIN_PATH_CHARS_RE = /[\s\x00-\x1f\x7f\\]/;
const MAX_LOGIN_PATH_LENGTH = 512;
const MAX_COOKIE_NAME_LENGTH = 128;
const PLACEHOLDER_ORIGIN = 'http://placeholder.invalid';

/** @param {unknown} name */
export function isInternalMiyooCookieName(name) {
  if (typeof name !== 'string' || !name) return false;
  return INTERNAL_MIYOO_COOKIE_RE.test(name.trim());
}

/**
 * 校验服务级 loginPath：必须是 `/` 开头的站内相对路径，
 * 严禁协议头、`//`、反斜杠、控制字符与空白（防开放重定向与钓鱼）。
 * @param {unknown} value
 */
export function isValidServiceLoginPath(value) {
  if (typeof value !== 'string' || !value.length || value.length > MAX_LOGIN_PATH_LENGTH) {
    return false;
  }
  if (!value.startsWith('/') || value.startsWith('//')) return false;
  if (UNSAFE_LOGIN_PATH_CHARS_RE.test(value)) return false;
  const parsed = URL.parse(PLACEHOLDER_ORIGIN + value);
  if (!parsed || parsed.origin !== PLACEHOLDER_ORIGIN) return false;
  if (parsed.username || parsed.password) return false;
  if (!parsed.pathname.startsWith('/') || parsed.pathname.startsWith('//')) return false;
  return true;
}

/**
 * 校验核心登录态 Cookie 名（RFC 6265 token 字符），严禁 miyoo_* / __host-miyoo_* / __secure-miyoo_* 保留前缀。
 * @param {unknown} value
 */
export function isValidLoggedInCookieName(value) {
  if (typeof value !== 'string' || !value.length || value.length > MAX_COOKIE_NAME_LENGTH) {
    return false;
  }
  if (!COOKIE_NAME_RE.test(value)) return false;
  return !INTERNAL_MIYOO_COOKIE_RE.test(value);
}

/**
 * 仅判定 Cookie 请求头中是否包含指定名称且非空的 Cookie；绝不返回任何 Cookie 值。
 * @param {unknown} cookieHeader
 * @param {unknown} cookieName
 */
export function hasCookieNamed(cookieHeader, cookieName) {
  if (typeof cookieHeader !== 'string' || !cookieHeader || !isValidLoggedInCookieName(cookieName)) {
    return false;
  }
  for (const segment of cookieHeader.split(';')) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    if (name !== cookieName) continue;
    const val = trimmed.slice(eq + 1).trim();
    if (val.length > 0) return true;
  }
  return false;
}

/**
 * 判定服务是否具备访客登录能力（不要求已配置 loginPath）：
 * 开启代理、非静态上游、非 scenario-only 且无 defaultIdentity。
 * @param {any} service
 */
export function isVisitorAuthCapableService(service) {
  if (!service || typeof service !== 'object') return false;
  if (service.proxy === false) return false;
  if (service.upstreamType === 'static') return false;
  if (service.credentialMode === 'scenario-only') return false;
  if (typeof service.defaultIdentity === 'string' && service.defaultIdentity.trim()) return false;
  return true;
}

/**
 * 判定服务是否具备快捷登录入口资格：具备访客登录能力且有合法 loginPath。
 * @param {any} service
 */
export function isLoginEligibleService(service) {
  return isVisitorAuthCapableService(service) && isValidServiceLoginPath(service.loginPath);
}

/**
 * 生成安全的同代理子域登录 URL；不合法或无资格服务返回 null。
 * @param {any} service
 */
export function resolveServiceLoginUrl(service) {
  if (!isLoginEligibleService(service) || typeof service.proxyOrigin !== 'string' || !service.proxyOrigin) {
    return null;
  }
  const base = URL.parse(service.proxyOrigin);
  if (!base || (base.protocol !== 'http:' && base.protocol !== 'https:') || base.origin !== service.proxyOrigin) {
    return null;
  }
  const target = URL.parse(service.loginPath, base.origin);
  if (!target || target.origin !== base.origin || target.username || target.password) {
    return null;
  }
  return target.href;
}

/** @param {unknown} hash */
function normalizeHashRoute(hash) {
  if (typeof hash !== 'string' || !hash.startsWith('#/')) return '';
  const qIdx = hash.indexOf('?');
  return qIdx === -1 ? hash : hash.slice(0, qIdx);
}

/**
 * 未配置 loggedInCookie 时，判断当前 URL 是否真正跳离初始 loginPath：
 * - pathname 变化（且非 /__miyoo/* 内部路径）视为完成；
 * - 初始为 SPA hash 路由（#/login）时，仅当 hash 路由路径真正变化（如 #/home）才视为完成；
 * - 同页 query 变化或同页普通 hash 抖动（如 #、#captcha、#tab）一律返回 false。
 * @param {unknown} initialLoginPath
 * @param {unknown} currentRoute
 */
export function hasNavigatedAwayFromLogin(initialLoginPath, currentRoute) {
  if (!isValidServiceLoginPath(initialLoginPath) || typeof currentRoute !== 'string' || !currentRoute) {
    return false;
  }
  const initial = URL.parse(/** @type {string} */ (initialLoginPath), PLACEHOLDER_ORIGIN);
  const current = URL.parse(currentRoute, PLACEHOLDER_ORIGIN);
  if (!initial || !current || current.origin !== PLACEHOLDER_ORIGIN) return false;
  if (current.pathname.startsWith('/__miyoo/')) return false;
  if (initial.pathname !== current.pathname) return true;
  const initialHashRoute = normalizeHashRoute(initial.hash);
  if (!initialHashRoute) return false;
  const currentHashRoute = normalizeHashRoute(current.hash);
  return Boolean(currentHashRoute && currentHashRoute !== initialHashRoute);
}
