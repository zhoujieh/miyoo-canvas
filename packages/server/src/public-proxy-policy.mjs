import { CORE_KNOWN_TOKEN_RE, CORE_URL_USERINFO_RE } from '@miyoo/schema/redaction';
import { allowsUpstreamWrite, normalizeWritePolicyPath } from './cloud-config.mjs';
import { filterUpstreamSetCookies, isInternalMiyooCookieName, verifyProxySubdomainAccess } from './public-auth.mjs';
import { extractClientIp } from './rate-limit.mjs';

export const DEFAULT_SCENARIO_DENY_WRITE_PATHS = Object.freeze([
  '*/login*',
  '*/signin*',
  '*/logout*',
  '*/signout*',
  '*/password*',
  '*/passwd*',
  '*/account/delete*',
  '*/user/delete*',
  '*/unbind*',
]);

const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const SENSITIVE_KEY_RE = /^(?:cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-auth-token|x-access-token|x-session-id|x-session-key|x-csrf-token|x-xsrf-token|viewtoken|reviewtoken|synctoken|sessionsecret|password|passwd|secret|token|apikey|accesskey|secretkey|privatekey)$/i;
const SENSITIVE_HEADER_TEXT_RE = /\b(cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-auth-token|x-access-token|x-session-id|x-session-key)\s*[:=]\s*[^\r\n;,]+/gi;
const BEARER_OR_BASIC_RE = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const KNOWN_TOKEN_RE = new RegExp(CORE_KNOWN_TOKEN_RE.source, 'g');
const URL_USERINFO_RE = new RegExp(CORE_URL_USERINFO_RE.source.replace('https?:\\/\\/', '(https?:\\/\\/)'), 'gi');

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileDenyPattern(pattern) {
  const collapsed = pattern.toLowerCase().replace(/\*+/g, '*');
  if (collapsed.startsWith('*/')) {
    const rest = collapsed.slice(2).split('*').map(escapeRegex).join('.*');
    return new RegExp(`^\\/(?:.*\\/)?${rest}$`, 'i');
  }
  const normalized = collapsed.length > 1 && collapsed.endsWith('/') ? collapsed.slice(0, -1) : collapsed;
  const body = normalized.split('*').map(escapeRegex).join('.*');
  return new RegExp(`^${body}$`, 'i');
}

/**
 * 归一化路径并剥离矩阵参数（如 `/api/logout;v=1` -> `/api/logout`）；遇到穿越或非法编码返回 null（fail-closed）。
 */
export function normalizeDenyCheckPath(rawPath) {
  const decoded = normalizeWritePolicyPath(rawPath);
  if (!decoded) return null;
  const rawSegments = decoded.split('/').slice(1);
  const segments = rawSegments.map(seg => seg.split(';', 1)[0]);
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (segment === '.' || segment === '..') return null;
    if (segment === '' && rawSegments[i].includes(';')) return null;
  }
  let clean = '/' + segments.join('/');
  if (clean.length > 1 && clean.endsWith('/')) clean = clean.slice(0, -1);
  if (clean.includes('//')) return null;
  return clean.toLowerCase();
}

/**
 * 判断写请求路径是否命中 denyWritePaths（路径变形/穿越编码 fail-closed 一律判定命中）。
 */
export function isDeniedWritePath(pathname, patterns) {
  if (!Array.isArray(patterns) || !patterns.length) return false;
  const normalized = normalizeDenyCheckPath(pathname);
  if (!normalized) return true;
  for (const pattern of patterns) {
    if (typeof pattern !== 'string' || !pattern) continue;
    if (compileDenyPattern(pattern).test(normalized)) return true;
  }
  return false;
}

/**
 * 判断当前公网代理请求是否处于场景号隔离模式（scenario-only 或存在有效场景身份）。
 */
export function isScenarioOnlyContext({ isPublicReview = false, service = null, effectiveIdentityId = null } = {}) {
  if (!isPublicReview) return false;
  return service?.credentialMode === 'scenario-only' || Boolean(effectiveIdentityId);
}

/**
 * 解析注入 bridge 的防钓鱼提示模式；本机默认模式返回 null（100% 不展示任何提示）。
 */
export function resolvePublicPhishingMode({ isPublicReview = false, service = null, isScenarioOnly = false } = {}) {
  if (!isPublicReview) return null;
  if (isScenarioOnly) return 'scenario-only';
  if (service?.credentialMode === 'visitor-login') return 'visitor-login';
  return 'none';
}

/**
 * 公网 HTTP 代理写门控（置于 mock-engine 纯内存短路之后）：
 * 1) scenario-only 下无视角色拦截 denyWritePaths -> 403 SCENARIO_AUTH_PROTECTED；
 * 2) viewerWritePolicy 角色门控 -> 403 VIEWER_WRITE_BLOCKED；
 * 3) 服务级 writePolicy -> 403 UPSTREAM_WRITE_BLOCKED。
 */
export function checkPublicProxyWriteGate({
  service,
  pathname,
  role = null,
  isScenarioOnly = false,
} = {}) {
  if (!service) return null;
  const customDeny = Array.isArray(service.denyWritePaths) ? service.denyWritePaths : [];
  const denyList = isScenarioOnly
    ? [...DEFAULT_SCENARIO_DENY_WRITE_PATHS, ...customDeny]
    : customDeny;
  if (
    (denyList.length && isDeniedWritePath(pathname, denyList))
    || (pathname !== undefined && !normalizeWritePolicyPath(pathname))
  ) {
    return {
      status: 403,
      code: 'SCENARIO_AUTH_PROTECTED',
      message: '场景账号模式下禁止访问登出、改密或账密认证写接口',
    };
  }
  if (role === 'viewer') {
    const effectiveViewerPolicy = (service.viewerWritePolicy && service.viewerWritePolicy !== 'inherit')
      ? service.viewerWritePolicy
      : service.writePolicy;
    if (effectiveViewerPolicy === 'block') {
      return {
        status: 403,
        code: 'VIEWER_WRITE_BLOCKED',
        message: '当前只读查看角色禁止向远程上游发送写请求',
      };
    }
    if (
      effectiveViewerPolicy === 'allow-auth'
      && (!pathname || !allowsUpstreamWrite({ ...service, writePolicy: 'allow-auth' }, pathname))
    ) {
      return {
        status: 403,
        code: 'VIEWER_WRITE_BLOCKED',
        message: '当前只读查看角色禁止向远程上游发送写请求',
      };
    }
  }
  if (!allowsUpstreamWrite(service, pathname)) {
    return {
      status: 403,
      code: 'UPSTREAM_WRITE_BLOCKED',
      message: '公网评审模式禁止向远程上游发送写请求',
    };
  }
  return null;
}

/**
 * 供公网 WebSocket Upgrade 复用的写策略门控钩子，与 HTTP 写门控共享同一套判定逻辑。
 */
export function checkPublicProxyWsWriteGate({
  service,
  pathname,
  role = null,
  isScenarioOnly = false,
} = {}) {
  if (!service) return { allowed: false, status: 403, code: 'UPSTREAM_WRITE_BLOCKED' };
  const denied = checkPublicProxyWriteGate({ service, pathname, role, isScenarioOnly });
  if (denied) {
    return { allowed: false, status: denied.status, code: denied.code };
  }
  return { allowed: true };
}

function cookieNameFromSetCookie(raw) {
  if (typeof raw !== 'string') return '';
  const pair = raw.split(';', 1)[0];
  const eq = pair.indexOf('=');
  return (eq > 0 ? pair.slice(0, eq) : '').trim();
}

function ensureHostOnlyExposedCookie(raw, rewriteSetCookie) {
  let rewritten = rewriteSetCookie(raw, null, { secure: true });
  const attrs = rewritten.split(';').slice(1).map(p => p.split('=', 1)[0].trim().toLowerCase());
  if (!attrs.includes('path')) {
    const parts = rewritten.split(';');
    const secureIdx = parts.findIndex((p, idx) => idx > 0 && p.trim().toLowerCase() === 'secure');
    if (secureIdx > 0) parts.splice(secureIdx, 0, ' Path=/');
    else parts.push(' Path=/');
    rewritten = parts.join(';');
  }
  return rewritten;
}

/**
 * 公网代理响应 Set-Cookie Vault 过滤器：
 * - 始终剔除内部 miyoo_* Cookie；
 * - scenario-only 下默认全部拦截不发浏览器，仅放行命中 exposeCookieNames 白名单的 Cookie（剥离 Domain，强制 Host-only + Secure）；
 * - 非 scenario-only 下按常规 Host-only + Secure 改写下发。
 */
export function filterPublicProxyResponseSetCookies(rawSetCookies, { service, isScenarioOnly = false, rewriteSetCookie }) {
  const safe = filterUpstreamSetCookies(Array.isArray(rawSetCookies) ? rawSetCookies : [rawSetCookies]);
  if (!safe.length) return [];
  if (!isScenarioOnly) {
    return safe.map(cookie => rewriteSetCookie(cookie, service?.cookieDomain ?? null, { secure: Boolean(service?.secureCookie) }));
  }
  const exposed = new Set(Array.isArray(service?.exposeCookieNames) ? service.exposeCookieNames : []);
  if (!exposed.size) return [];
  const kept = [];
  for (const cookie of safe) {
    const name = cookieNameFromSetCookie(cookie);
    if (!name || isInternalMiyooCookieName(name) || !exposed.has(name)) continue;
    kept.push(ensureHostOnlyExposedCookie(cookie, rewriteSetCookie));
  }
  return kept;
}

/**
 * 公网代理子域 HTTP 入口守卫：先验签项目会话 Cookie，再按单 IP 施加 proxyTotal / proxyWrite 频控。
 */
export function authorizePublicProxyHttp({
  request,
  response,
  slug,
  projectConfig,
  globalSecret,
  rateLimiter,
  trustProxy = true,
  send,
  json,
}) {
  const session = verifyProxySubdomainAccess({
    request,
    response,
    slug,
    projectConfig,
    globalSecret,
    send,
  });
  if (!session) return null;
  if (rateLimiter) {
    const clientIp = extractClientIp(request, { trustProxy });
    const totalRate = rateLimiter.check('proxyTotal', clientIp);
    if (!totalRate.allowed) {
      json(response, 429, { ok: false, code: 'RATE_LIMITED', message: '代理请求过于频繁，请稍后再试' }, {
        'Retry-After': String(totalRate.retryAfterSec),
      });
      return null;
    }
    if (!SAFE_HTTP_METHODS.has(request.method)) {
      const writeRate = rateLimiter.check('proxyWrite', clientIp);
      if (!writeRate.allowed) {
        json(response, 429, { ok: false, code: 'RATE_LIMITED', message: '代理写请求过于频繁，请稍后再试' }, {
          'Retry-After': String(writeRate.retryAfterSec),
        });
        return null;
      }
    }
  }
  return session;
}

/**
 * 脱敏日志与错误对象/字符串中的 Cookie、Authorization、Bearer/Basic/JWT 及常见机密值。
 */
export function redactHeadersAndSecrets(input, secrets = []) {
  if (input === null || input === undefined) return input;
  if (input instanceof Error) {
    return redactHeadersAndSecrets(input.message, secrets);
  }
  if (typeof input === 'string') {
    let out = input
      .replace(SENSITIVE_HEADER_TEXT_RE, '$1: [REDACTED]')
      .replace(BEARER_OR_BASIC_RE, '$1 [REDACTED]')
      .replace(JWT_RE, '[REDACTED_JWT]')
      .replace(KNOWN_TOKEN_RE, '[REDACTED]')
      .replace(URL_USERINFO_RE, '$1[REDACTED]@');
    for (const secret of Array.isArray(secrets) ? secrets : []) {
      if (typeof secret === 'string' && secret.length >= 4) {
        out = out.split(secret).join('[REDACTED]');
      }
    }
    return out;
  }
  if (Array.isArray(input)) {
    return input.map(item => redactHeadersAndSecrets(item, secrets));
  }
  if (typeof input === 'object') {
    const out = {};
    for (const [key, value] of Object.entries(input)) {
      const compactKey = key.toLowerCase().replace(/[-_\s]+/g, '');
      if (SENSITIVE_KEY_RE.test(key) || SENSITIVE_KEY_RE.test(compactKey)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactHeadersAndSecrets(value, secrets);
      }
    }
    return out;
  }
  return input;
}
