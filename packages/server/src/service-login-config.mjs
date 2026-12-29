// @ts-check
import { realpath } from 'node:fs/promises';
import { read, StoreError, validateDocument } from '@miyoo/schema';
import { RESERVED_SERVICE_IDS, SERVICE_ID_PATTERN } from '@miyoo/schema/board-subdomain';
import {
  CORE_CREDENTIAL_KEY_TOKENS,
  CORE_JWT_RE,
  CORE_KNOWN_TOKEN_RE,
  CORE_SENSITIVE_KEY_EXACT,
  CORE_SENSITIVE_KEY_SUFFIX_RE,
  CORE_URL_USERINFO_RE,
} from '@miyoo/schema/redaction';
import {
  isValidLoggedInCookieName,
  isValidServiceLoginPath,
  isVisitorAuthCapableService,
} from '@miyoo/schema/service-login';
import { assertConnectProxyAuthorized, assertSafeProfileTarget, retryConflict } from './connect-proxy.mjs';
import { profileDirFor, projectIdFor } from './project-location.mjs';
import { buildServiceLoginSummary } from './proxy-auth-state.mjs';
import { isPlainObject } from './runtime-utils.mjs';
import { patch } from './schema-backup.mjs';

const SERVICE_LOGIN_CONFIG_ROUTE_RE = /^\/api\/services\/([^/]+)\/login-config$/;
const MAX_JSON_BODY_BYTES = 4 * 1024;
const ALLOWED_BODY_KEYS = new Set(['loginPath', 'loggedInCookie']);
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const SENSITIVE_VALUE_PATTERNS = [
  { label: 'Authorization/Bearer 凭证', re: /(?:^|[\s;])(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/i },
  { label: 'JWT 令牌', re: CORE_JWT_RE },
  { label: 'Cookie/Authorization/API-Key 头', re: /(?:^|[\s;])(?:cookie|set-cookie|authorization|x-api-key|api-key)\s*[:=]/i },
  { label: '敏感访问令牌', re: CORE_KNOWN_TOKEN_RE },
  { label: 'URL 内嵌账密', re: CORE_URL_USERINFO_RE },
];

class ServiceLoginConfigError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   */
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * @param {number} status
 * @param {string} code
 * @param {string} message
 * @returns {never}
 */
function reject(status, code, message) {
  throw new ServiceLoginConfigError(status, code, message);
}

const CREDENTIAL_KEY_TOKEN_SET = new Set(CORE_CREDENTIAL_KEY_TOKENS);
const SENSITIVE_KEY_EXACT_SET = new Set(CORE_SENSITIVE_KEY_EXACT);

/** @param {string} key */
function isSensitiveQueryKey(key) {
  const tokens = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  for (const token of tokens) {
    if (CREDENTIAL_KEY_TOKEN_SET.has(token)) return true;
  }
  const compact = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return SENSITIVE_KEY_EXACT_SET.has(compact) || CORE_SENSITIVE_KEY_SUFFIX_RE.test(compact);
}

/** @param {string} value */
function hasSensitiveUrlQueryParam(value) {
  const re = /[?&]([A-Za-z0-9_.-]{1,64})=/g;
  let match;
  while ((match = re.exec(value)) !== null) {
    if (isSensitiveQueryKey(match[1])) return true;
  }
  return false;
}

/** @param {string} value @param {string} field */
function assertNoSensitiveValue(value, field) {
  for (const rule of SENSITIVE_VALUE_PATTERNS) {
    if (rule.re.test(value)) {
      reject(422, 'SENSITIVE_VALUE_FORBIDDEN', `${field} 禁止包含敏感凭证（${rule.label}）`);
    }
  }
}

/** @param {Record<string, any>} payload */
function validateLoginConfigPayload(payload) {
  if (!isPlainObject(payload)) {
    reject(422, 'INVALID_BODY', '请求体必须是 JSON 对象');
  }
  for (const key of Object.keys(payload)) {
    if (PROTOTYPE_KEYS.has(key)) {
      reject(422, 'FORBIDDEN_KEY', `禁止使用原型链保留字段：${key}`);
    }
    if (!ALLOWED_BODY_KEYS.has(key)) {
      reject(422, 'UNKNOWN_KEY', `不支持的字段：${key}（仅允许 loginPath 与 loggedInCookie）`);
    }
  }
  const hasLoginPath = Object.hasOwn(payload, 'loginPath');
  const hasLoggedInCookie = Object.hasOwn(payload, 'loggedInCookie');
  if (!hasLoginPath && !hasLoggedInCookie) {
    reject(422, 'EMPTY_PAYLOAD', '请至少提供 loginPath 或 loggedInCookie');
  }
  /** @type {{ loginPath?: string | null, loggedInCookie?: string | null }} */
  const normalized = {};
  if (hasLoginPath) {
    const val = payload.loginPath;
    if (val === null) {
      normalized.loginPath = null;
    } else if (typeof val === 'string') {
      if (!isValidServiceLoginPath(val)) {
        reject(422, 'INVALID_LOGIN_PATH', 'loginPath 必须是 / 开头的站内相对路径（禁协议头、//、反斜杠与空白）');
      }
      assertNoSensitiveValue(val, 'loginPath');
      if (hasSensitiveUrlQueryParam(val)) {
        reject(422, 'SENSITIVE_QUERY_FORBIDDEN', 'loginPath 禁止携带敏感查询参数');
      }
      normalized.loginPath = val;
    } else {
      reject(422, 'INVALID_LOGIN_PATH', 'loginPath 必须是字符串或 null');
    }
  }
  if (hasLoggedInCookie) {
    const val = payload.loggedInCookie;
    if (val === null) {
      normalized.loggedInCookie = null;
    } else if (typeof val === 'string') {
      if (!isValidLoggedInCookieName(val)) {
        reject(422, 'INVALID_COOKIE_NAME', 'loggedInCookie 必须是合法 Cookie 名称，且禁用 miyoo_* 保留前缀');
      }
      assertNoSensitiveValue(val, 'loggedInCookie');
      normalized.loggedInCookie = val;
    } else {
      reject(422, 'INVALID_COOKIE_NAME', 'loggedInCookie 必须是字符串或 null');
    }
  }
  return normalized;
}

/** @param {import('node:http').IncomingMessage} request */
async function readStrictLoginConfigBody(request) {
  const rawContentType = String(request.headers['content-type'] ?? '');
  const mediaType = rawContentType.split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/json') {
    reject(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type 必须为 application/json');
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > MAX_JSON_BODY_BYTES) {
      reject(413, 'PAYLOAD_TOO_LARGE', '请求体超出 4 KiB 限制');
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    reject(400, 'INVALID_JSON', '请求体不是合法 JSON');
  }
  return validateLoginConfigPayload(parsed);
}

/** @param {string} subpath */
export function matchServiceLoginConfigRoute(subpath) {
  const match = SERVICE_LOGIN_CONFIG_ROUTE_RE.exec(subpath);
  return match ? match[1] : null;
}

/**
 * 本机安全保存服务登录配置：POST /<slug>/api/services/<serviceId>/login-config
 * - 公网评审模式与代理子域物理拒绝；
 * - 仅更新已有且满足 isVisitorAuthCapableService 的服务中的 loginPath / loggedInCookie；
 * - 响应体严格脱敏，绝不回传 loggedInCookie 原名或完整 service 对象。
 * @param {import('node:http').IncomingMessage} request
 * @param {{
 *   subpath: string,
 *   origin: string,
 *   meta: any,
 *   rt?: any,
 *   profileDir?: string | null,
 *   miyooHomeDir?: string,
 *   isPublicReview?: boolean,
 *   verifyPageToken?: ((token: string) => boolean) | null,
 *   loadRuntime?: (() => Promise<any>) | null,
 *   onMutated?: ((info: { doc: string, etag: string | null }) => void) | null,
 * }} options
 */
export async function handleServiceLoginConfigRequest(request, {
  subpath,
  origin,
  meta,
  rt,
  profileDir,
  miyooHomeDir,
  isPublicReview = false,
  verifyPageToken,
  loadRuntime,
  onMutated,
}) {
  const rawServiceId = matchServiceLoginConfigRoute(subpath);
  if (!rawServiceId) return null;

  if (isPublicReview) {
    return {
      status: 403,
      body: { ok: false, code: 'PUBLIC_ROUTE_FORBIDDEN', message: '公网评审模式禁止修改服务登录配置' },
    };
  }

  if (request.method !== 'POST') {
    return {
      status: 405,
      body: { ok: false, code: 'METHOD_NOT_ALLOWED', message: '请求方法不受支持' },
      headers: { Allow: 'POST' },
    };
  }

  try {
    assertConnectProxyAuthorized(request, origin, verifyPageToken);

    if (!SERVICE_ID_PATTERN.test(rawServiceId) || RESERVED_SERVICE_IDS.has(rawServiceId)) {
      reject(400, 'INVALID_SERVICE_ID', '服务 ID 格式非法或为保留字');
    }

    const patchFields = await readStrictLoginConfigBody(request);
    const projectReal = await realpath(meta.projectDir);
    const projectId = projectIdFor(projectReal);
    const targetProfileDir = profileDir ?? profileDirFor(projectId, miyooHomeDir);
    const { profileReal, profileFile, existed } = await assertSafeProfileTarget({ projectReal, targetProfileDir });
    if (!existed) {
      reject(404, 'PROFILE_MISSING', '未找到当前项目的本机 profile.json');
    }

    /** @type {any} */
    let updatedService = null;
    /** @type {string | null} */
    let profileEtag = null;

    await retryConflict(async () => {
      const existing = await read(profileFile);
      const currentProfile = existing.data;
      if (!currentProfile || currentProfile.id !== projectId) {
        reject(403, 'PROJECT_MISMATCH', '本机 profile.json 的项目 ID 与当前项目不一致');
      }
      const written = await patch(profileFile, async draft => {
        if (!Array.isArray(draft.services)) {
          reject(404, 'SERVICE_NOT_FOUND', `未找到服务 "${rawServiceId}"`);
        }
        const index = draft.services.findIndex((/** @type {any} */ item) => item?.id === rawServiceId);
        if (index < 0) {
          reject(404, 'SERVICE_NOT_FOUND', `未找到服务 "${rawServiceId}"`);
        }
        const currentService = draft.services[index];
        if (!isVisitorAuthCapableService(currentService)) {
          reject(409, 'SERVICE_NOT_LOGIN_CAPABLE', '该服务不支持访客快捷登录配置');
        }
        const nextService = { ...currentService };
        if (Object.hasOwn(patchFields, 'loginPath')) {
          if (patchFields.loginPath === null) delete nextService.loginPath;
          else nextService.loginPath = patchFields.loginPath;
        }
        if (Object.hasOwn(patchFields, 'loggedInCookie')) {
          if (patchFields.loggedInCookie === null) delete nextService.loggedInCookie;
          else nextService.loggedInCookie = patchFields.loggedInCookie;
        }
        draft.services[index] = nextService;
        const issues = validateDocument('profile', draft);
        if (issues.length) {
          reject(422, 'PROFILE_INVALID', issues.map(item => item.message).join('；'));
        }
        updatedService = nextService;
      }, { expectedEtag: existing.etag });
      profileEtag = written.etag;
    });

    if (meta.profileDir !== profileReal) {
      meta.profileDir = profileReal;
    }

    const notify = rt?.events?.stateEngine?.notifyMutation ?? rt?.events?.notifyMutation;
    if (typeof notify === 'function') {
      notify({ doc: 'profile', etag: profileEtag });
    }
    onMutated?.({ doc: 'profile', etag: profileEtag });
    if (loadRuntime) await loadRuntime();

    return {
      status: 200,
      body: {
        ok: true,
        serviceId: rawServiceId,
        ...buildServiceLoginSummary(updatedService),
      },
    };
  } catch (error) {
    if (error instanceof ServiceLoginConfigError) {
      return {
        status: error.status,
        body: { ok: false, code: error.code, message: error.message },
      };
    }
    if (error && typeof error === 'object' && 'status' in error && 'code' in error) {
      const err = /** @type {{ status: number, code: string, message?: string }} */ (error);
      return {
        status: err.status,
        body: { ok: false, code: err.code, message: err.message ?? '请求被拒绝' },
      };
    }
    if (error instanceof StoreError) {
      const status = error.code === 'ETAG_CONFLICT' ? 409 : error.code === 'FILE_MISSING' ? 404 : 422;
      return {
        status,
        body: { ok: false, code: error.code, message: error.message },
      };
    }
    const err = /** @type {{ status?: number, message?: string }} */ (error);
    return {
      status: err?.status ?? 500,
      body: {
        ok: false,
        code: 'SERVICE_LOGIN_CONFIG_FAILED',
        message: err?.message ?? '保存服务登录配置失败',
      },
    };
  }
}
