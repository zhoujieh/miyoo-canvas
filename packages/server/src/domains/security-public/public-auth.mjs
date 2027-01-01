// @ts-check
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { safeEqualText } from '../kernel/runtime-utils.mjs';
import { assertValidPublicSessionSecret } from './cloud-config.mjs';
import { capabilitiesFor, checkPublicProjectRoute, checkPublicRootRoute } from './public-review-guard.mjs';
import { extractClientIp } from './rate-limit.mjs';

export const SESSION_COOKIE_NAME = 'miyoo_review_session';
export const REVIEWER_COOKIE_NAME = 'miyoo_reviewer_id';
const INTERNAL_MIYOO_COOKIE_RE = /^(?:__(?:host|secure)-)?miyoo_/i;
const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_VERSION = 2;
const SESSION_ID_RE = /^[a-f0-9]{32}$/;
const ANON_SECRET_RE = /^[a-f0-9]{32}$/;
const MAX_REVOKED_SESSIONS = 4096;

const revokedVisitorSessions = new Map();

/** @param {string} [slug] */
export function sessionCookieNameFor(slug) {
  return slug ? `${SESSION_COOKIE_NAME}_${slug}` : SESSION_COOKIE_NAME;
}

/** @param {string} [slug] */
export function reviewerCookieNameFor(slug) {
  return slug ? `${REVIEWER_COOKIE_NAME}_${slug}` : REVIEWER_COOKIE_NAME;
}

/** @param {any} name */
export function isInternalMiyooCookieName(name) {
  if (typeof name !== 'string' || !name) return false;
  return INTERNAL_MIYOO_COOKIE_RE.test(name.trim());
}

/**
 * 转发上游前严格剥离所有 MiYoo 评审内部 Cookie（miyoo_review_session* / miyoo_reviewer_id*），防止凭据透传给业务后端。
 * @param {any} cookieHeader
 */
export function stripInternalMiyooCookies(cookieHeader) {
  if (typeof cookieHeader !== 'string' || !cookieHeader) return null;
  const kept = [];
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    const name = (eq >= 0 ? trimmed.slice(0, eq) : trimmed).trim();
    if (isInternalMiyooCookieName(name)) continue;
    kept.push(trimmed);
  }
  return kept.length ? kept.join('; ') : null;
}

/** @param {any} headers */
export function stripInternalCookiesFromHeaders(headers) {
  if (typeof headers?.cookie !== 'string') return;
  const cleaned = stripInternalMiyooCookies(headers.cookie);
  if (cleaned) headers.cookie = cleaned;
  else delete headers.cookie;
}

/**
 * 过滤上游响应中试图覆盖 MiYoo 评审内部 Cookie 的 Set-Cookie 头。
 * @param {any[]} cookies
 */
export function filterUpstreamSetCookies(cookies) {
  return cookies.filter(cookie => {
    if (typeof cookie !== 'string') return false;
    const nameValue = cookie.split(';', 1)[0];
    const eq = nameValue.indexOf('=');
    const name = (eq >= 0 ? nameValue.slice(0, eq) : nameValue).trim();
    return !isInternalMiyooCookieName(name);
  });
}

/** @param {string} token */
function tokenFingerprint(token) {
  return createHash('sha256').update(token, 'utf8').digest('hex').slice(0, 12);
}

/** @param {string} slug @param {any} projectConfig @param {any} globalSecret */
function signingKeyFor(slug, projectConfig, globalSecret) {
  const secret = assertValidPublicSessionSecret(globalSecret);
  const material = [slug, projectConfig?.viewToken ?? '', projectConfig?.reviewToken ?? ''].join('\0');
  return createHmac('sha256', secret).update(material, 'utf8').digest();
}

/** @param {Buffer} key @param {string} slug @param {string} anonSecret */
function deriveViewerAuthorId(key, slug, anonSecret) {
  const digest = createHmac('sha256', key)
    .update(`reviewer:${slug}:${anonSecret}`, 'utf8')
    .digest('hex')
    .slice(0, 12);
  return `anon-${digest}`;
}

/**
 * 服务端派生按访客隔离的 Cookie Jar 桶键（24 位 hex），严禁使用公开可见的 x-reviewer-id。
 * @param {any} signingKey @param {any} slug @param {any} tokenFp @param {any} sid
 */
export function deriveVisitorKey(signingKey, slug, tokenFp, sid) {
  if (
    !signingKey
    || typeof slug !== 'string' || !slug
    || typeof tokenFp !== 'string' || !tokenFp
    || typeof sid !== 'string' || !sid
  ) {
    return null;
  }
  return createHmac('sha256', signingKey)
    .update(`jar:${slug}:${tokenFp}:${sid}`, 'utf8')
    .digest('hex')
    .slice(0, 24);
}

/** @param {any} visitorKey @param {any} exp @param {number} [now] */
function revokeVisitorSession(visitorKey, exp, now = Date.now()) {
  if (typeof visitorKey !== 'string' || !visitorKey) return;
  const deadline = typeof exp === 'number' && Number.isFinite(exp) ? exp : now + DEFAULT_SESSION_TTL_MS;
  if (deadline <= now) return;
  if (revokedVisitorSessions.size >= MAX_REVOKED_SESSIONS) {
    for (const [k, v] of revokedVisitorSessions) {
      if (v <= now) revokedVisitorSessions.delete(k);
    }
    while (revokedVisitorSessions.size >= MAX_REVOKED_SESSIONS) {
      revokedVisitorSessions.delete(revokedVisitorSessions.keys().next().value);
    }
  }
  revokedVisitorSessions.delete(visitorKey);
  revokedVisitorSessions.set(visitorKey, deadline);
}

/** @param {any} visitorKey @param {number} [now] */
function isVisitorSessionRevoked(visitorKey, now = Date.now()) {
  if (!visitorKey) return false;
  const exp = revokedVisitorSessions.get(visitorKey);
  if (exp === undefined) return false;
  if (exp <= now) {
    revokedVisitorSessions.delete(visitorKey);
    return false;
  }
  return true;
}

/** @param {Buffer} key @param {any} payload */
function signPayload(key, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', key).update(body, 'utf8').digest('base64url');
  return `${body}.${sig}`;
}

/** @param {Buffer} key @param {any} raw */
function verifySignedPayload(key, raw) {
  if (typeof raw !== 'string' || !raw) return null;
  const dot = raw.indexOf('.');
  if (dot <= 0 || raw.indexOf('.', dot + 1) !== -1) return null;
  const body = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expectedSig = createHmac('sha256', key).update(body, 'utf8').digest('base64url');
  if (!safeEqualText(sig, expectedSig)) return null;
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/** @param {any} projectConfig @param {any} candidate */
export function matchProjectToken(projectConfig, candidate) {
  if (!projectConfig || typeof candidate !== 'string' || !candidate) return null;
  if (projectConfig.reviewToken && safeEqualText(candidate, projectConfig.reviewToken)) {
    return { role: 'commenter', token: projectConfig.reviewToken };
  }
  if (projectConfig.viewToken && safeEqualText(candidate, projectConfig.viewToken)) {
    return { role: 'viewer', token: projectConfig.viewToken };
  }
  return null;
}

/**
 * 解析请求 Cookie 头中所有与 targetName 精确匹配的候选值（按出现顺序返回数组）。
 * 用于逐一验签防同名 Cookie Tossing（如代理子域恶意 JS 前置脏 Cookie 覆盖主站 HttpOnly 会话）。
 * @param {any} header @param {any} targetName
 */
export function parseCookieCandidates(header, targetName) {
  /** @type {string[]} */
  const candidates = [];
  const rawHeader = Array.isArray(header) ? header.join('; ') : header;
  if (typeof rawHeader !== 'string' || !rawHeader || typeof targetName !== 'string' || !targetName) {
    return candidates;
  }
  for (const part of rawHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (name !== targetName) continue;
    const val = part.slice(eq + 1).trim();
    if (val) candidates.push(val);
  }
  return candidates;
}

/** @param {string} name @param {string} value @param {{ cookieDomain?: string | null, secure?: boolean, ttlMs: number }} opts */
function buildCookieHeader(name, value, { cookieDomain = null, secure, ttlMs }) {
  const domainAttr = typeof cookieDomain === 'string' && cookieDomain.includes('.')
    ? [`Domain=.${cookieDomain.replace(/^\.+/, '')}`]
    : [];
  return [
    `${name}=${value}`,
    'Path=/',
    ...domainAttr,
    'HttpOnly',
    'SameSite=Lax',
    ...(secure ? ['Secure'] : []),
    `Max-Age=${Math.max(60, Math.floor(ttlMs / 1000))}`,
  ].join('; ');
}

/** @param {string} name @param {{ cookieDomain?: string | null, secure?: boolean }} opts */
function buildClearCookieHeader(name, { cookieDomain = null, secure = false }) {
  const domainAttr = typeof cookieDomain === 'string' && cookieDomain.includes('.')
    ? [`Domain=.${cookieDomain.replace(/^\.+/, '')}`]
    : [];
  return [
    `${name}=`,
    'Path=/',
    ...domainAttr,
    'HttpOnly',
    'SameSite=Lax',
    ...(secure ? ['Secure'] : []),
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ].join('; ');
}

/**
 * 构造主动登出的清除 Cookie 头（Max-Age=0 同时清除会话与匿名归属 Cookie）。
 * @param {{ slug: string, cookieDomain?: string | null, secure?: boolean }} opts
 */
export function buildLogoutCookieHeaders({ slug, cookieDomain = null, secure = false }) {
  return [
    buildClearCookieHeader(sessionCookieNameFor(slug), { cookieDomain, secure }),
    buildClearCookieHeader(reviewerCookieNameFor(slug), { cookieDomain, secure }),
  ];
}

/**
 * 签发项目级 v2 签名会话 Cookie（含 128-bit 随机 sid 与 visitorKey，以及 commenter 匿名归属签名 Cookie）。
 * 作用域限定在画布基域及单层代理子域（Domain=.<baseDomain>），重登/切角色自动轮换新 sid 防会话固定。
 * @param {{ slug: string, role: string, matchedToken: string, projectConfig: any, globalSecret?: string | null, cookieDomain?: string | null, secure?: boolean, existingAnonSecret?: string | null, ttlMs?: number }} opts
 */
export function issueSessionCookie({
  slug,
  role,
  matchedToken,
  projectConfig,
  globalSecret = null,
  cookieDomain = null,
  secure = false,
  existingAnonSecret = null,
  ttlMs = DEFAULT_SESSION_TTL_MS,
}) {
  const key = signingKeyFor(slug, projectConfig, globalSecret);
  const exp = Date.now() + ttlMs;
  const sid = randomBytes(16).toString('hex');
  const fp = tokenFingerprint(matchedToken);
  const anonSecret = role === 'commenter'
    ? (existingAnonSecret && ANON_SECRET_RE.test(existingAnonSecret) ? existingAnonSecret : randomBytes(16).toString('hex'))
    : null;
  const sessionValue = signPayload(key, {
    v: SESSION_VERSION,
    s: slug,
    r: role,
    f: fp,
    j: sid,
    exp,
  });
  const sessionCookie = buildCookieHeader(sessionCookieNameFor(slug), sessionValue, { cookieDomain, secure, ttlMs });
  const cookieHeaders = [sessionCookie];
  let viewerAuthorId = null;
  if (anonSecret) {
    const reviewerValue = signPayload(key, { v: 1, s: slug, a: anonSecret, exp });
    cookieHeaders.push(buildCookieHeader(reviewerCookieNameFor(slug), reviewerValue, { cookieDomain, secure, ttlMs }));
    viewerAuthorId = deriveViewerAuthorId(key, slug, anonSecret);
  }
  const visitorKey = deriveVisitorKey(key, slug, fp, sid);
  return {
    cookieHeader: sessionCookie,
    cookieHeaders,
    session: { slug, role, sid, visitorKey, exp, viewerAuthorId, anonSecret },
  };
}

/** @param {any} request @param {{ slug: string, projectConfig: any, globalSecret?: string | null }} opts */
function verifyExistingAnonSecret(request, { slug, projectConfig, globalSecret = null }) {
  if (!projectConfig) return null;
  const candidates = parseCookieCandidates(request?.headers?.cookie, reviewerCookieNameFor(slug));
  if (!candidates.length) return null;
  const key = signingKeyFor(slug, projectConfig, globalSecret);
  const now = Date.now();
  for (const raw of candidates) {
    const payload = verifySignedPayload(key, raw);
    if (!payload || payload.v !== 1 || payload.s !== slug) continue;
    if (typeof payload.exp !== 'number' || payload.exp <= now) continue;
    if (typeof payload.a === 'string' && ANON_SECRET_RE.test(payload.a)) {
      return payload.a;
    }
  }
  return null;
}

/**
 * 校验项目级 v2 签名会话 Cookie（及 commenter 的匿名归属签名 Cookie）。
 * 对同名 Cookie 全候选逐一验签并采信首个合法未过期且未登出的票据，免疫跨子域 Cookie Tossing；
 * 拒认无 j 的 v1 旧票据，口令轮换、过期、篡改或跨项目重放均立即失效。
 * @param {any} request
 * @param {{ slug: string, projectConfig: any, globalSecret?: string | null }} opts
 */
export function verifySessionCookie(request, { slug, projectConfig, globalSecret = null }) {
  if (!projectConfig) return null;
  const cookieHeader = request?.headers?.cookie;
  const sessionCandidates = parseCookieCandidates(cookieHeader, sessionCookieNameFor(slug));
  if (!sessionCandidates.length) return null;
  const key = signingKeyFor(slug, projectConfig, globalSecret);
  const now = Date.now();
  /** @type {string | null | undefined} */
  let cachedAnonSecret;
  const resolveAnonSecret = () => {
    if (cachedAnonSecret !== undefined) return cachedAnonSecret;
    cachedAnonSecret = null;
    for (const rawReviewer of parseCookieCandidates(cookieHeader, reviewerCookieNameFor(slug))) {
      const reviewerPayload = verifySignedPayload(key, rawReviewer);
      if (!reviewerPayload || reviewerPayload.v !== 1 || reviewerPayload.s !== slug) continue;
      if (typeof reviewerPayload.exp !== 'number' || reviewerPayload.exp <= now) continue;
      if (typeof reviewerPayload.a === 'string' && ANON_SECRET_RE.test(reviewerPayload.a)) {
        cachedAnonSecret = reviewerPayload.a;
        break;
      }
    }
    return cachedAnonSecret;
  };

  for (const raw of sessionCandidates) {
    const payload = verifySignedPayload(key, raw);
    if (!payload || payload.v !== SESSION_VERSION || payload.s !== slug) continue;
    if (typeof payload.exp !== 'number' || payload.exp <= now) continue;
    if (payload.r !== 'viewer' && payload.r !== 'commenter') continue;
    if (typeof payload.j !== 'string' || !SESSION_ID_RE.test(payload.j)) continue;

    const expectedToken = payload.r === 'commenter' ? projectConfig.reviewToken : projectConfig.viewToken;
    if (!expectedToken || payload.f !== tokenFingerprint(expectedToken)) continue;

    const visitorKey = deriveVisitorKey(key, slug, payload.f, payload.j);
    if (!visitorKey || isVisitorSessionRevoked(visitorKey, now)) continue;

    let viewerAuthorId = null;
    let anonSecret = null;
    if (payload.r === 'commenter') {
      anonSecret = resolveAnonSecret();
      if (!anonSecret) continue;
      viewerAuthorId = deriveViewerAuthorId(key, slug, anonSecret);
    }
    return {
      slug,
      role: payload.r,
      sid: payload.j,
      visitorKey,
      exp: payload.exp,
      viewerAuthorId,
      anonSecret,
    };
  }
  return null;
}

/**
 * 公网评审模式代理子域（p-- / b--）访问鉴权：必须持对应项目的有效评审会话 Cookie（至少 view 角色），否则一律拒绝。
 * @param {{ request: any, response: any, slug: string, projectConfig: any, globalSecret?: string | null, send: any }} opts
 */
export function verifyProxySubdomainAccess({
  request,
  response,
  slug,
  projectConfig,
  globalSecret = null,
  send,
}) {
  if (!projectConfig || (!projectConfig.viewToken && !projectConfig.reviewToken)) {
    send(response, 403, '该项目未启用公网评审访问口令');
    return null;
  }
  const session = verifySessionCookie(request, { slug, projectConfig, globalSecret });
  if (!session) {
    send(response, 401, '请先通过项目口令验证');
    return null;
  }
  return session;
}

/** @type {Record<number, string>} */
const UPGRADE_STATUS_TEXT = {
  401: 'Unauthorized',
  403: 'Forbidden',
  429: 'Too Many Requests',
};

/**
 * 拒绝代理 WebSocket Upgrade：写出标准 HTTP 错误状态并销毁 socket，防止半开悬挂连接。
 * @param {any} socket @param {number} status @param {string} [reason]
 */
export function rejectUpgradeSocket(socket, status, reason = UPGRADE_STATUS_TEXT[status] ?? 'Forbidden') {
  if (!socket || socket.destroyed) return;
  try {
    if (socket.writable) {
      socket.end(
        `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
        () => {
          if (!socket.destroyed) socket.destroy();
        },
      );
      const timer = setTimeout(() => {
        if (!socket.destroyed) socket.destroy();
      }, 1000).unref();
      socket.once?.('close', () => clearTimeout(timer));
      return;
    }
  } catch { /* socket 已进入关闭态时直接销毁 */ }
  socket.destroy();
}

/**
 * 公网评审模式代理子域（p-- / b--）WebSocket Upgrade 会话校验（与 HTTP 代理保持一致，至少 view 角色）。
 * @param {{ request: any, socket: any, slug: string, projectConfig: any, globalSecret?: string | null }} opts
 */
export function verifyProxyUpgradeSession({
  request,
  socket,
  slug,
  projectConfig,
  globalSecret = null,
}) {
  if (!projectConfig || (!projectConfig.viewToken && !projectConfig.reviewToken)) {
    rejectUpgradeSocket(socket, 403);
    return null;
  }
  const session = verifySessionCookie(request, { slug, projectConfig, globalSecret });
  if (!session) {
    rejectUpgradeSocket(socket, 401);
    return null;
  }
  return session;
}

/**
 * 公网评审模式代理子域 WebSocket Origin 校验与单 IP 并发连接限流。
 * 成功时返回幂等 release 函数并自动绑定 socket close/error 释放，防计数泄漏。
 * @param {{ request: any, socket: any, expectedOrigin?: string | null, rateLimiter: any, trustProxy?: boolean }} opts
 */
export function acquirePublicProxyUpgrade({
  request,
  socket,
  expectedOrigin = null,
  rateLimiter,
  trustProxy = true,
}) {
  if (!socket || socket.destroyed || socket.readableEnded || !socket.writable) {
    socket?.destroy();
    return null;
  }
  const fetchSite = request.headers['sec-fetch-site'];
  if (
    (expectedOrigin && request.headers.origin !== expectedOrigin)
    || (fetchSite !== undefined && fetchSite !== 'same-origin')
  ) {
    rejectUpgradeSocket(socket, 403);
    return null;
  }
  const clientIp = extractClientIp(request, { trustProxy });
  const acquired = rateLimiter.acquireWs(clientIp);
  if (!acquired.allowed) {
    rejectUpgradeSocket(socket, 429);
    return null;
  }
  socket.once('close', acquired.release);
  socket.once('error', acquired.release);
  return acquired.release;
}

/** @param {any} request */
function extractSyncTokenFromRequest(request) {
  const auth = request.headers.authorization;
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
    if (match) return match[1];
  }
  const headerToken = request.headers['x-miyoo-sync-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }
  return '';
}

/** @param {any} request */
async function readAuthTokenFromBody(request) {
  const contentType = String(request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  const chunks = [];
  let total = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    total += chunk.length;
    if (total > 8 * 1024) throw Object.assign(new Error('请求体过大'), { status: 413 });
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks, total).toString('utf8');
  if (contentType === 'application/json') {
    const parsed = JSON.parse(text);
    return typeof parsed?.token === 'string' ? parsed.token.trim() : '';
  }
  if (contentType === 'application/x-www-form-urlencoded') {
    return new URLSearchParams(text).get('token')?.trim() ?? '';
  }
  return null;
}

/**
 * @typedef {{ handled: true } | { handled: false, session: any, unauthenticatedShell?: boolean, releaseSse?: (() => void) | null }} PublicAuthResult
 */

/**
 * 公网评审模式项目级鉴权、口令换 Cookie、能力门控与速率限制统一入口。
 * @param {{ request: any, response: any, slug: string, title?: string, subpath: string, rawSearch: string, projectConfig: any, globalSecret?: string | null, cookieDomain?: string | null, syncToken?: string | null, origin: string, secure?: boolean, routeDecision: any, rateLimiter: any, trustProxy?: boolean, onLogout?: ((visitorKey: string, session: any) => any) | null, send: any, json: any }} opts
 * @returns {Promise<PublicAuthResult>}
 */
export async function handlePublicAuthRequest({
  request,
  response,
  slug,
  title = slug,
  subpath,
  rawSearch,
  projectConfig,
  globalSecret = null,
  cookieDomain = null,
  syncToken = null,
  origin,
  secure = false,
  routeDecision,
  rateLimiter,
  trustProxy = true,
  onLogout = null,
  send,
  json,
}) {
  const clientIp = extractClientIp(request, { trustProxy });

  if (routeDecision.auth === 'sync') {
    if (request.headers.origin !== undefined || request.headers['sec-fetch-site'] !== undefined) {
      json(response, 403, { ok: false, code: 'ORIGIN_FORBIDDEN', message: '禁止浏览器来源访问同步接口' });
      return { handled: true };
    }
    const rate = rateLimiter.check('sync', clientIp);
    if (!rate.allowed) {
      json(response, 429, { ok: false, code: 'RATE_LIMITED', message: '请求过于频繁，请稍后再试' }, {
        'Retry-After': String(rate.retryAfterSec),
      });
      return { handled: true };
    }
    const effectiveSyncToken = projectConfig?.syncToken || syncToken || null;
    if (!effectiveSyncToken) {
      json(response, 403, { ok: false, code: 'SYNC_DISABLED', message: '该项目未配置同步令牌 syncToken，禁止访问同步接口' });
      return { handled: true };
    }
    if (
      (projectConfig?.viewToken && safeEqualText(effectiveSyncToken, projectConfig.viewToken))
      || (projectConfig?.reviewToken && safeEqualText(effectiveSyncToken, projectConfig.reviewToken))
    ) {
      json(response, 403, { ok: false, code: 'SYNC_TOKEN_INVALID_CONFIG', message: 'syncToken 不得与访问口令相同' });
      return { handled: true };
    }
    const provided = extractSyncTokenFromRequest(request);
    if (!provided || !safeEqualText(provided, effectiveSyncToken)) {
      json(response, 401, { ok: false, code: 'INVALID_SYNC_TOKEN', message: '同步令牌缺失或无效' });
      return { handled: true };
    }
    return { handled: false, session: { slug, role: 'sync', viewerAuthorId: null, anonSecret: null } };
  }

  if (!projectConfig || (!projectConfig.viewToken && !projectConfig.reviewToken)) {
    json(response, 403, { ok: false, code: 'PROJECT_UNAVAILABLE', message: '该项目未启用公网评审访问口令' });
    return { handled: true };
  }

  const revokeCurrentSession = async () => {
    const session = verifySessionCookie(request, { slug, projectConfig, globalSecret });
    if (session?.visitorKey) {
      revokeVisitorSession(session.visitorKey, session.exp);
      await onLogout?.(session.visitorKey, session);
    }
  };

  if (routeDecision.auth === 'login') {
    const rate = rateLimiter.check('auth', clientIp);
    if (!rate.allowed) {
      json(response, 429, { ok: false, code: 'RATE_LIMITED', message: '请求过于频繁，请稍后再试' }, {
        'Retry-After': String(rate.retryAfterSec),
      });
      return { handled: true };
    }
    const fetchSite = request.headers['sec-fetch-site'];
    if (request.headers.origin !== origin || (fetchSite !== undefined && fetchSite !== 'same-origin')) {
      json(response, 403, { ok: false, code: 'ORIGIN_FORBIDDEN', message: '禁止跨站提交访问口令' });
      return { handled: true };
    }
    let token;
    try {
      token = await readAuthTokenFromBody(request);
    } catch (error) {
      if (/** @type {any} */ (error)?.status === 413) {
        json(response, 413, { ok: false, message: '请求体过大' }, { Connection: 'close' });
        return { handled: true };
      }
      json(response, 400, { ok: false, code: 'BAD_REQUEST', message: '请求体格式无效' });
      return { handled: true };
    }
    if (token === null) {
      json(response, 415, { ok: false, code: 'CONTENT_TYPE_UNSUPPORTED', message: '仅支持 application/json 或表单提交' });
      return { handled: true };
    }
    const matched = matchProjectToken(projectConfig, token);
    if (!matched) {
      json(response, 401, { ok: false, error: 'invalid_token', code: 'INVALID_TOKEN', message: '访问口令无效' });
      return { handled: true };
    }
    await revokeCurrentSession();
    const existingAnonSecret = verifyExistingAnonSecret(request, { slug, projectConfig, globalSecret });
    const issued = issueSessionCookie({
      slug,
      role: matched.role,
      matchedToken: matched.token,
      projectConfig,
      globalSecret,
      cookieDomain,
      secure,
      existingAnonSecret,
    });
    json(response, 200, {
      ok: true,
      role: issued.session.role,
      capabilities: capabilitiesFor({ isPublicReview: true, role: issued.session.role }),
      viewerAuthorId: issued.session.viewerAuthorId,
    }, { 'Set-Cookie': issued.cookieHeaders });
    return { handled: true };
  }

  if (routeDecision.auth === 'logout') {
    const rate = rateLimiter.check('auth', clientIp);
    if (!rate.allowed) {
      json(response, 429, { ok: false, code: 'RATE_LIMITED', message: '请求过于频繁，请稍后再试' }, {
        'Retry-After': String(rate.retryAfterSec),
      });
      return { handled: true };
    }
    const fetchSite = request.headers['sec-fetch-site'];
    if (request.headers.origin !== origin || (fetchSite !== undefined && fetchSite !== 'same-origin')) {
      json(response, 403, { ok: false, code: 'ORIGIN_FORBIDDEN', message: '禁止跨站执行登出操作' });
      return { handled: true };
    }
    await revokeCurrentSession();
    json(response, 200, { ok: true }, {
      'Set-Cookie': buildLogoutCookieHeaders({ slug, cookieDomain, secure }),
    });
    return { handled: true };
  }

  if (routeDecision.auth === 'page') {
    const params = new URLSearchParams(rawSearch);
    if (params.has('token')) {
      const rate = rateLimiter.check('auth', clientIp);
      if (!rate.allowed) {
        send(response, 429, '请求过于频繁，请稍后再试', { 'Retry-After': String(rate.retryAfterSec) });
        return { handled: true };
      }
      const queryToken = params.get('token') ?? '';
      const matched = matchProjectToken(projectConfig, queryToken);
      if (!matched) {
        send(response, 401, '访问口令无效');
        return { handled: true };
      }
      await revokeCurrentSession();
      const existingAnonSecret = verifyExistingAnonSecret(request, { slug, projectConfig, globalSecret });
      const issued = issueSessionCookie({
        slug,
        role: matched.role,
        matchedToken: matched.token,
        projectConfig,
        globalSecret,
        cookieDomain,
        secure,
        existingAnonSecret,
      });
      params.delete('token');
      const rest = params.toString();
      const location = `/${slug}/${rest ? '?' + rest : ''}`;
      response.writeHead(302, {
        Location: location,
        'Set-Cookie': issued.cookieHeaders,
        'Referrer-Policy': 'no-referrer',
      });
      response.end();
      return { handled: true };
    }

    const session = verifySessionCookie(request, { slug, projectConfig, globalSecret });
    // 未带有效会话访问 GET /<slug>/ 时放行返回前端 HTML 壳（不注入画布数据与代理来源），由前端调 /api/canvas 触发口令输入页。
    return { handled: false, session, unauthenticatedShell: !session };
  }

  const session = verifySessionCookie(request, { slug, projectConfig, globalSecret });
  if (!session) {
    const payload = subpath === '/api/canvas'
      ? { ok: false, error: 'auth_required', authRequired: true, slug, title }
      : { ok: false, error: 'auth_required', code: 'AUTH_REQUIRED', message: '请先通过项目口令验证' };
    json(response, 401, payload);
    return { handled: true };
  }
  if (routeDecision.auth === 'write' && session.role !== 'commenter') {
    json(response, 403, { ok: false, code: 'CAPABILITY_DENIED', message: '当前仅具只读查看权限，无权执行写操作' });
    return { handled: true };
  }
  if (routeDecision.rateKey === 'sse') {
    const acquired = rateLimiter.acquireSse(clientIp);
    if (!acquired.allowed) {
      json(response, 429, { ok: false, code: 'SSE_LIMIT_EXCEEDED', message: '实时连接数已达上限' });
      return { handled: true };
    }
    return { handled: false, session, releaseSse: acquired.release };
  }
  if (routeDecision.rateKey) {
    const rate = rateLimiter.check(routeDecision.rateKey, clientIp);
    if (!rate.allowed) {
      json(response, 429, { ok: false, code: 'RATE_LIMITED', message: '请求过于频繁，请稍后再试' }, {
        'Retry-After': String(rate.retryAfterSec),
      });
      return { handled: true };
    }
  }
  return { handled: false, session };
}

/**
 * 组合项目路由 Default-Deny 白名单与公网双口令鉴权/限流守卫。
 * @param {any} params
 * @returns {Promise<PublicAuthResult>}
 */
export async function enforcePublicProjectAccess(params) {
  const routeDecision = checkPublicProjectRoute(params.request.method, params.subpath);
  if (!routeDecision.allowed) {
    const headers = routeDecision.allow ? { Allow: routeDecision.allow } : undefined;
    if (params.subpath === '/api' || params.subpath.startsWith('/api/')) {
      params.json(params.response, routeDecision.status, { ok: false, code: 'PUBLIC_ROUTE_FORBIDDEN', message: '公网评审模式禁止访问该接口' }, headers);
    } else {
      params.send(params.response, routeDecision.status, routeDecision.status === 405 ? '请求方法不受支持' : '路径不存在', headers);
    }
    return { handled: true };
  }
  return handlePublicAuthRequest({ ...params, routeDecision });
}

/**
 * 公网评审模式根路径守卫：命中非白名单路径时直接写出 403/404/405 响应并返回 true。
 * @param {{ request: any, response: any, pathname: string, send: any, json: any }} opts
 */
export function enforcePublicRootAccess({ request, response, pathname, send, json }) {
  const rootCheck = checkPublicRootRoute(request.method, pathname);
  if (rootCheck.allowed) return false;
  const headers = rootCheck.allow ? { Allow: rootCheck.allow } : undefined;
  if (rootCheck.status === 403) {
    json(response, 403, { ok: false, code: 'PUBLIC_ROUTE_FORBIDDEN', message: '公网评审模式禁止访问该接口' }, headers);
  } else {
    send(response, rootCheck.status, rootCheck.status === 405 ? '请求方法不受支持' : '路径不存在', headers);
  }
  return true;
}
