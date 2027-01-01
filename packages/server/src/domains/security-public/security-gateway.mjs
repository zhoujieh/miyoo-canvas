// @ts-check
import {
  CORE_CREDENTIAL_KEY_TOKENS,
  CORE_JWT_RE,
  CORE_KNOWN_TOKEN_RE,
  CORE_SENSITIVE_KEY_EXACT,
  CORE_SENSITIVE_KEY_SUFFIX_RE,
  CORE_URL_USERINFO_RE,
} from '@miyoo/schema/redaction';
import { isPlainObject as isObject } from '../kernel/runtime-utils.mjs';

export const TRUST_DOMAINS = Object.freeze({
  LOCAL_OWNER: 'local-owner',
  TRUSTED_AGENT: 'trusted-agent',
  PUBLIC_REVIEWER: 'public-reviewer',
});

const SENSITIVE_EXACT_SET = new Set([
  ...CORE_SENSITIVE_KEY_EXACT,
  'viewtoken',
  'reviewtoken',
  'synctoken',
  'sessionsecret',
]);
const COOKIE_HEADER_TEXT_RE = /\b(cookie|set-cookie)\s*[:=]\s*[^\r\n"']+/gi;
const SINGLE_TOKEN_HEADER_TEXT_RE = /\b(authorization|proxy-authorization|x-api-key|x-auth-token|x-access-token|x-session-id|x-session-key|x-miyoo-control-token|x-miyoo-agent-token|x-miyoo-page-token)\s*[:=]\s*(?:(?:bearer|basic)\s+)?[^\s,;'")\r\n]+/gi;
const BEARER_OR_BASIC_RE = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const GLOBAL_JWT_RE = new RegExp(CORE_JWT_RE.source, 'g');
const GLOBAL_KNOWN_TOKEN_RE = new RegExp(CORE_KNOWN_TOKEN_RE.source, 'g');
const GLOBAL_URL_USERINFO_RE = new RegExp(
  CORE_URL_USERINFO_RE.source.replace('https?:\\/\\/', '(https?:\\/\\/)'),
  'gi',
);
const QUERY_PARAM_SECRET_RE = new RegExp(
  `([?&](?:${CORE_CREDENTIAL_KEY_TOKENS.join('|')}|api_key|access_token|refresh_token|client_secret|auth_token)=)([^&#\\s"']+)`,
  'gi',
);
const HOST_ABSOLUTE_PATH_RE = /(?:\/(?:Users|home|srv|var|tmp|private|etc|opt|root|Volumes)\/[^\s"'`<>)]+|[A-Za-z]:\\[^\s"'`<>)]+)/g;

/**
 * @param {unknown} headerValue
 * @param {string | undefined | null} origin
 * @returns {boolean}
 */
export function isSameOriginUrl(headerValue, origin) {
  if (headerValue === undefined || headerValue === null || headerValue === '') return true;
  if (typeof headerValue !== 'string' || !origin) return false;
  try {
    return new URL(headerValue).origin === origin;
  } catch {
    return false;
  }
}

/**
 * @param {unknown} rawKey
 * @param {{ preserveKeys?: Set<string> | null }} [options]
 * @returns {boolean}
 */
export function isSensitiveFieldKey(rawKey, { preserveKeys = null } = {}) {
  if (typeof rawKey !== 'string' || !rawKey) return false;
  if (preserveKeys && preserveKeys.has(rawKey)) return false;
  const lower = rawKey.toLowerCase();
  if (preserveKeys && preserveKeys.has(lower)) return false;
  const compact = lower.replace(/[-_.\s]+/g, '');
  const withoutX = /^x[-_.]/.test(lower)
    ? lower.slice(2).replace(/[-_.\s]+/g, '')
    : (/^x[A-Z]/.test(rawKey) ? rawKey.slice(1).toLowerCase().replace(/[-_.\s]+/g, '') : compact);
  return (
    SENSITIVE_EXACT_SET.has(compact)
    || SENSITIVE_EXACT_SET.has(withoutX)
    || CORE_SENSITIVE_KEY_SUFFIX_RE.test(compact)
    || CORE_SENSITIVE_KEY_SUFFIX_RE.test(withoutX)
  );
}

/**
 * @param {any} text
 * @param {string[]} [knownDirs]
 * @returns {any}
 */
export function scrubHostPaths(text, knownDirs = []) {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
  for (const dir of knownDirs) {
    if (typeof dir === 'string' && dir.length > 1) {
      out = out.split(dir).join('<redacted>');
    }
  }
  return out.replace(HOST_ABSOLUTE_PATH_RE, '<redacted>');
}

/**
 * @param {string} text
 * @param {{ secrets?: string[], knownDirs?: string[], scrubPaths?: boolean }} [options]
 * @returns {string}
 */
function redactSecretString(text, { secrets = [], knownDirs = [], scrubPaths = false } = {}) {
  if (typeof text !== 'string' || !text) return text;
  let out = text
    .replace(GLOBAL_JWT_RE, '[REDACTED_JWT]')
    .replace(GLOBAL_KNOWN_TOKEN_RE, '[REDACTED]')
    .replace(COOKIE_HEADER_TEXT_RE, '$1: [REDACTED]')
    .replace(SINGLE_TOKEN_HEADER_TEXT_RE, '$1: [REDACTED]')
    .replace(BEARER_OR_BASIC_RE, '$1 [REDACTED]')
    .replace(GLOBAL_URL_USERINFO_RE, '$1[REDACTED]@')
    .replace(QUERY_PARAM_SECRET_RE, '$1[REDACTED]');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  if (scrubPaths) {
    out = scrubHostPaths(out, knownDirs);
  }
  return out;
}

/**
 * 基于 `@miyoo/schema/redaction` 词表的出站递归脱敏器：
 * - 递归清理对象敏感键、嵌套字符串中的 JWT / API Token / Bearer / URL 账密 / 敏感查询参数；
 * - 支持 `omitKeys`（物理剔除内部敏感字段，如原始 `sessionId` / 游标）与 `scrubPaths`（剥离宿主机绝对路径）。
 * @param {any} input
 * @param {{ secrets?: string[], knownDirs?: string[], scrubPaths?: boolean, omitKeys?: Iterable<string> | null, preserveKeys?: Iterable<string> | null, maxDepth?: number }} [options]
 * @returns {any}
 */
export function redactOutboundPayload(input, options = {}) {
  const {
    secrets = [],
    knownDirs = [],
    scrubPaths = false,
    omitKeys = null,
    preserveKeys = null,
    maxDepth = 32,
  } = options;
  const omitSet = omitKeys ? (omitKeys instanceof Set ? omitKeys : new Set(omitKeys)) : null;
  const preserveSet = preserveKeys ? (preserveKeys instanceof Set ? preserveKeys : new Set(preserveKeys)) : null;
  const seen = new WeakSet();

  /** @param {any} node @param {number} depth @returns {any} */
  function walk(node, depth) {
    if (node === null || node === undefined) return node;
    if (node instanceof Error) {
      return redactSecretString(node.message, { secrets, knownDirs, scrubPaths });
    }
    if (typeof node === 'string') {
      return redactSecretString(node, { secrets, knownDirs, scrubPaths });
    }
    if (typeof node !== 'object') return node;
    if (depth > maxDepth) return '[TRUNCATED]';
    if (seen.has(node)) return '[CIRCULAR]';
    if (!Array.isArray(node) && !isObject(node)) return node;

    seen.add(node);
    try {
      if (Array.isArray(node)) {
        return node.map(item => walk(item, depth + 1));
      }

      /** @type {Record<string, any>} */
      const out = {};
      for (const [key, val] of Object.entries(node)) {
        if (omitSet && omitSet.has(key)) continue;
        if (isSensitiveFieldKey(key, { preserveKeys: preserveSet })) {
          out[key] = val === null || val === undefined ? val : '[REDACTED]';
        } else {
          out[key] = walk(val, depth + 1);
        }
      }
      return out;
    } finally {
      seen.delete(node);
    }
  }

  return walk(input, 0);
}

/**
 * 解析当前请求的零信任域：
 * - `isPublicReview === true` 恒定锁定为 `'public-reviewer'`（绝不因伪造本地令牌提权）；
 * - 携带经核验的 `X-Miyoo-Control-Token` 判定为 `'local-owner'`（宿主机守护进程）；
 * - 携带经核验的 `X-Miyoo-Agent-Token` 判定为 `'trusted-agent'`；
 * - 其余本地同源请求按页面上下文判定为 `'local-owner'`。
 * @param {any} request
 * @param {{ isPublicReview?: boolean, verifyAgentToken?: ((token: string) => boolean) | null, verifyControlToken?: ((token: string) => boolean) | null }} [options]
 */
export function resolveTrustDomain(request, {
  isPublicReview = false,
  verifyAgentToken = null,
  verifyControlToken = null,
} = {}) {
  if (isPublicReview) {
    return { domain: TRUST_DOMAINS.PUBLIC_REVIEWER, via: 'public-review' };
  }
  const headers = request?.headers ?? {};
  const controlToken = headers['x-miyoo-control-token'];
  if (typeof controlToken === 'string' && controlToken && typeof verifyControlToken === 'function' && verifyControlToken(controlToken)) {
    return { domain: TRUST_DOMAINS.LOCAL_OWNER, via: 'control-token' };
  }
  const agentToken = headers['x-miyoo-agent-token'];
  if (typeof agentToken === 'string' && agentToken && typeof verifyAgentToken === 'function' && verifyAgentToken(agentToken)) {
    return { domain: TRUST_DOMAINS.TRUSTED_AGENT, via: 'agent-token' };
  }
  return { domain: TRUST_DOMAINS.LOCAL_OWNER, via: 'same-origin' };
}

/**
 * 统一校验同源 `Sec-Fetch-Site` / `Origin` / `Referer` 与 `X-Miyoo-Page-Token`。
 * 验证通过返回 `null`；失败返回标准 `{ status: 403, body: { code, message } }`。
 * @param {any} request
 * @param {string} origin
 * @param {{ allowFetchSiteNone?: boolean, requireOrigin?: boolean, verifyPageToken?: ((token: string) => boolean) | null, requirePageToken?: boolean, forbidAgentHeaders?: boolean, crossSiteMessage?: string }} [options]
 */
export function verifySameOriginAndPageToken(request, origin, {
  allowFetchSiteNone = true,
  requireOrigin = false,
  verifyPageToken = null,
  requirePageToken = false,
  forbidAgentHeaders = false,
  crossSiteMessage = '禁止跨站访问受保护接口',
} = {}) {
  const headers = request?.headers ?? {};
  const fetchSite = headers['sec-fetch-site'];
  if (
    fetchSite !== undefined
    && fetchSite !== 'same-origin'
    && !(allowFetchSiteNone && fetchSite === 'none')
  ) {
    return { status: 403, body: { code: 'CROSS_SITE_FORBIDDEN', message: crossSiteMessage } };
  }

  if (requireOrigin) {
    if (!headers.origin || headers.origin !== origin) {
      return { status: 403, body: { code: 'ORIGIN_FORBIDDEN', message: 'Origin 来源不匹配' } };
    }
  } else if (headers.origin !== undefined && headers.origin !== origin) {
    return { status: 403, body: { code: 'ORIGIN_FORBIDDEN', message: 'Origin 来源不匹配' } };
  }

  if (!isSameOriginUrl(headers.referer, origin)) {
    return { status: 403, body: { code: 'ORIGIN_FORBIDDEN', message: 'Referer 来源不匹配' } };
  }

  if (forbidAgentHeaders && (headers['x-miyoo-agent'] !== undefined || headers['x-miyoo-mcp'] !== undefined)) {
    return { status: 403, body: { code: 'AGENT_HEADER_FORBIDDEN', message: 'Agent 身份头无权调用该人工交互接口' } };
  }

  const hasBrowserSignals = fetchSite !== undefined || headers.origin !== undefined || headers.referer !== undefined;
  const rawPageToken = headers['x-miyoo-page-token'];
  if (requirePageToken || (typeof verifyPageToken === 'function' && (hasBrowserSignals || rawPageToken !== undefined))) {
    if (typeof rawPageToken !== 'string' || !rawPageToken || typeof verifyPageToken !== 'function' || !verifyPageToken(rawPageToken)) {
      return { status: 403, body: { code: 'PAGE_TOKEN_INVALID', message: '可信画布页面令牌缺失或无效' } };
    }
  }

  return null;
}

/**
 * 声明式零信任路由网关执行器：
 * 1. 先核验信任域白名单（如 `public-reviewer` 在本地归档/能力路由物理 403）；
 * 2. 校验 HTTP 方法白名单（405 + `Allow`）；
 * 3. 按信任域执行同源 `Origin/Referer/Sec-Fetch-Site` 与 `X-Miyoo-Page-Token` 核验；
 * 4. 执行业务 handler 并对出站 `body` 自动实施递归脱敏与内部敏感字段剥离。
 * @param {any} request
 * @param {Record<string, any> | null | undefined} policy
 * @param {Record<string, any> | null | undefined} context
 * @param {(info: { trustDomain: string, trustVia: string }) => Promise<any> | any} handler
 */
export async function enforceZeroTrustRoute(request, policy, context, handler) {
  const {
    allowedDomains = [TRUST_DOMAINS.LOCAL_OWNER],
    methods = ['GET'],
    allowFetchSiteNone = true,
    requireOrigin = false,
    requirePageToken = false,
    forbidAgentHeaders = false,
    publicForbiddenMessage = '公网评审模式禁止访问该本地接口',
    crossSiteMessage = '禁止跨站访问受保护接口',
    redactOutbound = true,
    omitOutboundKeys = null,
    preserveOutboundKeys = null,
    scrubPathsInPublic = true,
    scrubPathsAlways = false,
  } = policy ?? {};

  const {
    origin,
    isPublicReview = false,
    verifyPageToken = null,
    verifyAgentToken = null,
    verifyControlToken = null,
    knownDirs = [],
    secrets = [],
  } = context ?? {};

  const trust = resolveTrustDomain(request, {
    isPublicReview,
    verifyAgentToken,
    verifyControlToken,
  });

  if (!allowedDomains.includes(trust.domain)) {
    const isPublicBlock = trust.domain === TRUST_DOMAINS.PUBLIC_REVIEWER;
    return {
      status: 403,
      body: {
        code: isPublicBlock ? 'PUBLIC_FORBIDDEN' : 'TRUST_DOMAIN_FORBIDDEN',
        message: isPublicBlock ? publicForbiddenMessage : '当前信任域无权访问该接口',
      },
    };
  }

  if (Array.isArray(methods) && methods.length > 0 && !methods.includes(request.method)) {
    return {
      status: 405,
      headers: { Allow: methods.join(', ') },
      body: { message: '请求方法不受支持' },
    };
  }

  const headers = request?.headers ?? {};
  if (trust.via === 'agent-token' || trust.via === 'control-token') {
    if (headers.origin !== undefined && headers.origin !== origin) {
      return { status: 403, body: { code: 'ORIGIN_FORBIDDEN', message: 'Origin 来源不匹配' } };
    }
    const fetchSite = headers['sec-fetch-site'];
    if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      return { status: 403, body: { code: 'CROSS_SITE_FORBIDDEN', message: crossSiteMessage } };
    }
  } else {
    const originErr = verifySameOriginAndPageToken(request, origin, {
      allowFetchSiteNone,
      requireOrigin,
      verifyPageToken,
      requirePageToken,
      forbidAgentHeaders,
      crossSiteMessage,
    });
    if (originErr) return originErr;
  }

  const result = await handler({ trustDomain: trust.domain, trustVia: trust.via });
  if (!result || !redactOutbound || result.body === undefined || result.body === null) {
    return result;
  }

  const shouldScrubPaths = scrubPathsAlways || (scrubPathsInPublic && trust.domain === TRUST_DOMAINS.PUBLIC_REVIEWER);
  return {
    ...result,
    body: redactOutboundPayload(result.body, {
      secrets,
      knownDirs,
      scrubPaths: shouldScrubPaths,
      omitKeys: omitOutboundKeys,
      preserveKeys: preserveOutboundKeys,
    }),
  };
}

/**
 * @param {Record<string, any>} policy
 * @param {(info: { trustDomain: string, trustVia: string }) => Promise<any> | any} handler
 */
export function createZeroTrustRouteGuard(policy, handler) {
  return /** @param {any} request @param {Record<string, any>} context */ (request, context) => enforceZeroTrustRoute(request, policy, context, handler);
}
