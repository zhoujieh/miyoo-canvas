/**
 * 服务级快捷登录配置校验与 URL 判定工具（纯 ESM，零 Node/DOM 依赖，前后端共享）。
 */
import {
  CORE_CREDENTIAL_KEY_TOKENS,
  CORE_JWT_RE,
  CORE_KNOWN_TOKEN_RE,
  CORE_SENSITIVE_KEY_EXACT,
  CORE_SENSITIVE_KEY_SUFFIX_RE,
  CORE_URL_USERINFO_RE,
} from './redaction.mjs';

export const INTERNAL_MIYOO_COOKIE_RE = /^(?:__(?:host|secure)-)?miyoo_/i;
export const SERVICE_ENV_VALUES = Object.freeze(['dev', 'test', 'staging', 'prod']);
const SERVICE_ENV_SET = new Set(SERVICE_ENV_VALUES);
const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const UNSAFE_LOGIN_PATH_CHARS_RE = /[\s\x00-\x1f\x7f\\]/;
const MAX_LOGIN_PATH_LENGTH = 512;
const MAX_COOKIE_NAME_LENGTH = 128;
const PLACEHOLDER_ORIGIN = 'http://placeholder.invalid';

const EXTRA_SENSITIVE_PARAM_TOKENS = ['secrets', 'tokens', 'auth', 'cookies', 'sid', 'account', 'username'];
const SENSITIVE_PARAM_TOKEN_SET = new Set([...CORE_CREDENTIAL_KEY_TOKENS, ...EXTRA_SENSITIVE_PARAM_TOKENS]);
const SENSITIVE_PARAM_EXACT_SET = new Set([...CORE_SENSITIVE_KEY_EXACT, ...EXTRA_SENSITIVE_PARAM_TOKENS]);
const SENSITIVE_PARAM_PAIRS_SET = new Set([
  'api_key', 'private_key', 'set_cookie', 'session_id',
  'user_name', 'login_id', 'access_key', 'secret_key',
  'client_key', 'auth_key', 'signing_key', 'encryption_key',
]);
const SENSITIVE_PARAM_SUBSTRING_RE =
  /(?:password|passwd|passphrase|secret|token|authorization|cookie|apikey|privatekey|credential|bearer|jwt)/;

export const SENSITIVE_LOGIN_VALUE_PATTERNS = Object.freeze([
  Object.freeze({ label: 'Authorization/Bearer 凭证', re: /(?:^|[\s;])(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/i }),
  Object.freeze({ label: 'JWT 令牌', re: CORE_JWT_RE }),
  Object.freeze({ label: 'Cookie/Authorization/API-Key 头', re: /(?:^|[\s;])(?:cookie|set-cookie|authorization|x-api-key|api-key)\s*[:=]/i }),
  Object.freeze({ label: '敏感访问令牌', re: CORE_KNOWN_TOKEN_RE }),
  Object.freeze({ label: 'URL 内嵌账密', re: CORE_URL_USERINFO_RE }),
]);

/**
 * 检查字符串是否命中敏感凭证值模式，命中返回说明标签，否则返回 null。
 * @param {unknown} value
 * @returns {string | null}
 */
export function findSensitiveLoginValueLabel(value) {
  if (typeof value !== 'string' || !value) return null;
  for (const rule of SENSITIVE_LOGIN_VALUE_PATTERNS) {
    if (rule.re.test(value)) return rule.label;
  }
  return null;
}

/**
 * 判定参数键名是否为敏感凭证键（覆盖 camelCase/PascalCase/snake_case/kebab-case 与连写小写，
 * 与 MCP common.mjs 及 schema/redaction.mjs 词根统一对齐）。
 * @param {unknown} key
 */
export function isSensitiveLoginParamKey(key) {
  if (typeof key !== 'string' || !key) return false;
  const tokens = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    if (SENSITIVE_PARAM_TOKEN_SET.has(tokens[i])) return true;
    if (i + 1 < tokens.length && SENSITIVE_PARAM_PAIRS_SET.has(`${tokens[i]}_${tokens[i + 1]}`)) return true;
  }
  const compact = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return SENSITIVE_PARAM_EXACT_SET.has(compact)
    || CORE_SENSITIVE_KEY_SUFFIX_RE.test(compact)
    || SENSITIVE_PARAM_SUBSTRING_RE.test(compact);
}

/** @param {string} rawKey */
function isSensitiveDecodedKey(rawKey) {
  let current = rawKey;
  for (let layer = 0; layer < 4; layer++) {
    if (isSensitiveLoginParamKey(current)) return true;
    if (!current.includes('%')) break;
    let next;
    try {
      next = decodeURIComponent(current);
    } catch {
      break;
    }
    if (next === current) break;
    current = next;
  }
  return false;
}

/**
 * 检查 URL/loginPath 的 query 与 hash 片段中是否携带敏感参数键（自动百分号解码，兼容双层编码与 SPA hash 路由）：
 * - search 参数（parsed.searchParams）；
 * - hash 路由 query（如 `#/login?auth=1`）；
 * - hash 键值对片段（如 `#access_token=x&state=1`）。
 * 路由路径本身（如 `#/password_login?from=canvas` 中的 `/password_login`）不会误判。
 * @param {unknown} value
 */
export function hasSensitiveLoginPathParam(value) {
  if (typeof value !== 'string' || !value) return false;
  const parsed = URL.parse(value, PLACEHOLDER_ORIGIN);
  if (!parsed) return false;
  for (const key of parsed.searchParams.keys()) {
    if (isSensitiveDecodedKey(key)) return true;
  }
  if (parsed.hash && parsed.hash.length > 1) {
    const rawHash = parsed.hash.slice(1);
    for (const segment of rawHash.split('#')) {
      if (!segment) continue;
      const qIdx = segment.indexOf('?');
      const paramStr = qIdx >= 0 ? segment.slice(qIdx + 1) : (segment.includes('=') ? segment : '');
      if (!paramStr) continue;
      for (const key of new URLSearchParams(paramStr).keys()) {
        if (isSensitiveDecodedKey(key)) return true;
      }
    }
  }
  return false;
}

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
 * 校验服务级 entryPath：必须是 `/` 开头的站内相对路径（可含 query/hash），
 * 严禁 `//`、反斜杠、控制字符、空白与敏感凭据参数/值。
 * @param {unknown} value
 */
export function isValidServiceEntryPath(value) {
  if (!isValidServiceLoginPath(value)) return false;
  if (hasSensitiveLoginPathParam(value)) return false;
  if (findSensitiveLoginValueLabel(value)) return false;
  return true;
}

/**
 * 校验服务环境枚举值（`dev | test | staging | prod`）。
 * @param {unknown} value
 */
export function isValidServiceEnv(value) {
  return typeof value === 'string' && SERVICE_ENV_SET.has(value);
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
