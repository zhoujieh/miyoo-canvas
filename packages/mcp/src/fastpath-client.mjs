// @ts-check
import path from 'node:path';
import { localRequest } from '@miyoo/server/control';
import { resolveProjectLocation } from '@miyoo/server/project-location';
import { resolvePreviewAuthHeaders } from './project-routing.mjs';
import { logMcpStderr } from './stderr-log.mjs';
import { resolveBoundSlug } from './tools/common.mjs';

const BUSINESS_403_CODES = new Set([
  'PUBLIC_FORBIDDEN',
  'PUBLIC_ROUTE_FORBIDDEN',
  'AGENT_MISMATCH',
  'AGENT_UNBOUND',
  'PROJECT_MISMATCH',
  'VERIFY_USER_ONLY',
  'STATUS_FORBIDDEN',
  'SECURITY_BOUNDARY',
]);
const BUSINESS_404_CODES = new Set(['NOT_FOUND', 'BATCH_NOT_FOUND']);
const OFFLINE_CACHE_TTL_MS = 1000;
/** @type {Map<string, number>} */
const offlineOriginUntil = new Map();

/**
 * @param {any} res
 * @param {string} fallbackPrefix
 */
function buildHttpStatusError(res, fallbackPrefix) {
  const err = /** @type {Error & Record<string, any>} */ (
    new Error(res.json?.message ?? `${fallbackPrefix} HTTP ${res.status}`)
  );
  err.code = res.json?.code ?? 'FASTPATH_ERROR';
  err.status = res.status;
  if (res.json?.batchId !== undefined) err.batchId = res.json.batchId;
  if (res.json?.payloadHash !== undefined) err.payloadHash = res.json.payloadHash;
  if (res.json?.items !== undefined) err.items = res.json.items;
  return err;
}

/**
 * 统一在线服务端 HTTP 请求通道：
 * - 按数值 HTTP 4xx 状态码精确重抛业务错误，绝不通过中文文案正则猜测错误；
 * - 遇到 403 且存在已注册 Agent 时，自动执行单次 ensureRegistered(true) 续租重试；
 * - 服务端离线、不可达或旧版未实现路由（404/405 且非显式业务 404）返回 `{ hit: false, reason }` 供回退磁盘
 * @param {{ ctx: Record<string, any> | null | undefined, method?: string, subpath: string, body?: unknown, timeoutMs?: number, rethrowNotFound?: boolean, errorLabel?: string }} options
 * @param {boolean} [retried]
 * @returns {Promise<{ hit: true, data: any } | { hit: false, reason: string }>}
 */
export async function callServerHttpFastpath(options, retried = false) {
  const {
    ctx,
    method = 'POST',
    subpath,
    body = undefined,
    timeoutMs = 8000,
    rethrowNotFound = false,
    errorLabel = '服务端接口返回',
  } = options;
  if (!ctx?.origin || !ctx?.project) {
    return { hit: false, reason: 'offline' };
  }
  try {
    if (ctx.registeredAgentId && !ctx.getLeaseToken?.() && ctx.ensureRegistered) {
      await ctx.ensureRegistered().catch((/** @type {unknown} */ err) => {
        logMcpStderr('fastpath 注册续期失败', err);
        return false;
      });
    }
    const originKey = ctx.origin.origin ?? ctx.origin.href;
    const projectCacheKey = `${originKey}\0${ctx.project}`;
    const now = Date.now();
    if ((offlineOriginUntil.get(originKey) ?? 0) > now || (offlineOriginUntil.get(projectCacheKey) ?? 0) > now) {
      return { hit: false, reason: 'offline' };
    }
    const slug = await resolveBoundSlug({
      project: ctx.project,
      origin: ctx.origin,
      profile: ctx.profile,
      miyooHomeDir: ctx.miyooHomeDir,
      requireReachable: true,
    });
    if (!slug) {
      offlineOriginUntil.set(projectCacheKey, Date.now() + OFFLINE_CACHE_TTL_MS);
      return { hit: false, reason: 'offline' };
    }
    offlineOriginUntil.delete(projectCacheKey);
    const authHeaders = await resolvePreviewAuthHeaders({
      origin: ctx.origin,
      miyooHomeDir: ctx.miyooHomeDir,
      leaseToken: ctx.getLeaseToken?.() ?? null,
      baseHeaders: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    });
    const res = await /** @type {any} */ (localRequest)(ctx.origin.href, '/' + encodeURIComponent(slug) + subpath, {
      method,
      ...(authHeaders ? { headers: authHeaders } : {}),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      timeoutMs,
    });
    if (!res) {
      offlineOriginUntil.set(originKey, Date.now() + OFFLINE_CACHE_TTL_MS);
      return { hit: false, reason: 'offline' };
    }
    offlineOriginUntil.delete(originKey);
    if (res.status === 405) return { hit: false, reason: 'unsupported' };
    if (res.status === 404) {
      if (rethrowNotFound || (typeof res.json?.code === 'string' && BUSINESS_404_CODES.has(res.json.code))) {
        throw buildHttpStatusError(res, errorLabel);
      }
      return { hit: false, reason: 'unsupported' };
    }
    if (res.status === 403) {
      const errCode = typeof res.json?.code === 'string' ? res.json.code : '';
      if (!retried && !BUSINESS_403_CODES.has(errCode) && ctx.registeredAgentId && ctx.ensureRegistered) {
        const refreshed = await ctx.ensureRegistered(true).catch((/** @type {unknown} */ err) => {
          logMcpStderr('fastpath 强制重注册失败', err);
          return false;
        });
        if (refreshed) return callServerHttpFastpath(options, true);
      }
      if (BUSINESS_403_CODES.has(errCode)) {
        throw buildHttpStatusError(res, errorLabel);
      }
      return { hit: false, reason: 'forbidden' };
    }
    if (res.status >= 200 && res.status < 300) {
      return { hit: true, data: res.json };
    }
    if (res.status >= 400 && res.status < 500) {
      throw buildHttpStatusError(res, errorLabel);
    }
    return { hit: false, reason: 'server_error' };
  } catch (error) {
    const status = /** @type {{ status?: unknown } | null} */ (error && typeof error === 'object' ? error : null)?.status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      throw error;
    }
    return { hit: false, reason: 'offline' };
  }
}

/**
 * 调用在线服务端 `POST /<slug>/api/mcp-fastpath` 内存直通通道
 * @param {Record<string, any>} payload
 * @param {Record<string, any> | null | undefined} ctx
 * @param {boolean} [retried]
 * @returns {Promise<{ hit: true, data: any } | { hit: false, reason: string }>}
 */
export async function callMcpFastpath(payload, ctx, retried = false) {
  let body = payload;
  if (payload && typeof payload === 'object' && payload.projectDir === undefined && ctx?.project) {
    const location = await /** @type {any} */ (resolveProjectLocation)(ctx.project)
      .catch(() => ({ root: path.resolve(ctx.project) }));
    body = { ...payload, projectDir: location.root };
  }
  return callServerHttpFastpath({
    ctx,
    method: 'POST',
    subpath: '/api/mcp-fastpath',
    body,
    errorLabel: 'MCP 直通返回',
  }, retried);
}
