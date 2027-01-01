// @ts-check
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isCanvasServerPid, localRequest, pidAlive, portFromOrigin, readServerLock, samePath } from '@miyoo/server/control';
import { resolveProjectLocation } from '@miyoo/server/project-location';
import { resolvePreviewAuthHeaders } from './project-routing.mjs';
import { logMcpStderr } from './stderr-log.mjs';
import { resolveBoundSlugWithStatus } from './tools/common.mjs';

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
const READ_ONLY_FASTPATH_ACTIONS = new Set([
  'get_state',
  'get_component_library',
  'get_requirement_board',
  'get_changes',
]);
const OFFLINE_CACHE_TTL_MS = 1000;
const DEFAULT_BUSY_RETRY_DELAY_MS = 200;
/** @type {Map<string, number>} */
const offlineOriginUntil = new Map();

/**
 * @typedef {{
 *   origin?: URL | null,
 *   project?: string,
 *   profile?: string,
 *   miyooHomeDir?: string,
 *   registeredAgentId?: string | null,
 *   getLeaseToken?: (() => string | null) | null,
 *   ensureRegistered?: ((force?: boolean) => Promise<boolean>) | null,
 *   fastpathTimeoutMs?: number,
 *   fastpathBusyRetryDelayMs?: number,
 *   isCanvasServerPid?: ((pid: number) => Promise<boolean> | boolean) | null,
 * }} FastpathContext
 */

/**
 * @typedef {{
 *   ctx: FastpathContext | null | undefined,
 *   method?: string,
 *   subpath: string,
 *   body?: unknown,
 *   timeoutMs?: number,
 *   rethrowNotFound?: boolean,
 *   errorLabel?: string,
 *   forbidOfflineWhenAlive?: boolean,
 * }} FastpathRequestOptions
 */

/**
 * @param {{ status?: number, json?: Record<string, unknown> | null }} res
 * @param {string} fallbackPrefix
 */
function buildHttpStatusError(res, fallbackPrefix) {
  const json = res.json ?? null;
  const msg = typeof json?.message === 'string' ? json.message : `${fallbackPrefix} HTTP ${res.status}`;
  const err = /** @type {Error & { code?: unknown, status?: number, batchId?: unknown, payloadHash?: unknown, items?: unknown }} */ (
    new Error(msg)
  );
  err.code = json?.code ?? 'FASTPATH_ERROR';
  err.status = res.status;
  if (json?.batchId !== undefined) err.batchId = json.batchId;
  if (json?.payloadHash !== undefined) err.payloadHash = json.payloadHash;
  if (json?.items !== undefined) err.items = json.items;
  return err;
}

/**
 * 检查目标端口 `server.<port>.lock` 中画布服务 PID 是否真实存活。
 * @param {FastpathContext | null | undefined} ctx
 * @returns {Promise<{ alive: boolean, port: number, pid: number | null, projectMatched: boolean }>}
 */
async function inspectAliveServerLock(ctx) {
  const originHref = ctx?.origin?.href ?? (typeof ctx?.origin === 'string' ? ctx.origin : '');
  const port = portFromOrigin(originHref, 0);
  if (!Number.isInteger(port) || port <= 0) {
    return { alive: false, port: 0, pid: null, projectMatched: false };
  }
  const lock = await readServerLock(port, ctx?.miyooHomeDir);
  if (!lock || typeof lock.pid !== 'number' || !pidAlive(lock.pid)) {
    return { alive: false, port, pid: null, projectMatched: false };
  }
  if (typeof lock.port === 'number' && lock.port !== port) {
    return { alive: false, port, pid: null, projectMatched: false };
  }
  const checkCanvasPid = typeof ctx?.isCanvasServerPid === 'function' ? ctx.isCanvasServerPid : isCanvasServerPid;
  if (!(await checkCanvasPid(lock.pid))) {
    return { alive: false, port, pid: null, projectMatched: false };
  }
  let projectMatched = false;
  const projectPath = ctx?.project;
  if (typeof lock.projectDir === 'string' && lock.projectDir && typeof projectPath === 'string' && projectPath) {
    const loc = await resolveProjectLocation(projectPath).catch(() => ({ root: path.resolve(projectPath) }));
    projectMatched = await samePath(lock.projectDir, loc.root).catch((/** @type {unknown} */ err) => {
      logMcpStderr('校验服务锁项目路径失败', err);
      return false;
    });
  }
  return { alive: true, port, pid: typeof lock.pid === 'number' ? lock.pid : null, projectMatched };
}

/**
 * @param {{ port: number, pid: number | null }} lockInfo
 * @param {string} detail
 */
function buildServerBusyError(lockInfo, detail) {
  const pidPart = lockInfo.pid ? `，PID ${lockInfo.pid}` : '';
  const err = /** @type {Error & { code?: string, status?: number }} */ (
    new Error(`画布服务（端口 ${lockInfo.port}${pidPart}）存活但${detail}，重试 1 次后仍未恢复；已禁止绕过在线服务直写画布文件，请稍后重试`)
  );
  err.code = 'SERVER_BUSY';
  err.status = 503;
  return err;
}

/**
 * 处理在线写请求遇到瞬时超时或 5xx：若服务锁 PID 存活则退避重试 1 次，仍失败则抛出 SERVER_BUSY 禁止旁路写盘。
 * @param {{
 *   options: FastpathRequestOptions,
 *   retried: boolean,
 *   busyRetried: boolean,
 *   detail: string,
 *   cacheKey: string | null,
 *   fallbackReason: string,
 * }} params
 * @returns {Promise<{ hit: true, data: any } | { hit: false, reason: string }>}
 */
async function handleTransientFastpathFailure({ options, retried, busyRetried, detail, cacheKey, fallbackReason }) {
  const { ctx, forbidOfflineWhenAlive = false } = options;
  if (forbidOfflineWhenAlive) {
    const lockInfo = await inspectAliveServerLock(ctx);
    if (lockInfo.alive) {
      if (!busyRetried) {
        const retryDelayMs = typeof ctx?.fastpathBusyRetryDelayMs === 'number' && Number.isFinite(ctx.fastpathBusyRetryDelayMs) && ctx.fastpathBusyRetryDelayMs >= 0
          ? ctx.fastpathBusyRetryDelayMs
          : DEFAULT_BUSY_RETRY_DELAY_MS;
        await delay(retryDelayMs);
        return callServerHttpFastpath(options, retried, true);
      }
      throw buildServerBusyError(lockInfo, detail);
    }
  }
  if (cacheKey) offlineOriginUntil.set(cacheKey, Date.now() + OFFLINE_CACHE_TTL_MS);
  return { hit: false, reason: fallbackReason };
}

/**
 * @param {FastpathContext} ctx
 * @param {string} originKey
 * @param {string} projectCacheKey
 * @param {boolean} forbidOfflineWhenAlive
 */
async function isCachedOffline(ctx, originKey, projectCacheKey, forbidOfflineWhenAlive) {
  const now = Date.now();
  const cached = (offlineOriginUntil.get(originKey) ?? 0) > now || (offlineOriginUntil.get(projectCacheKey) ?? 0) > now;
  if (!cached) return false;
  if (forbidOfflineWhenAlive && (await inspectAliveServerLock(ctx)).alive) {
    offlineOriginUntil.delete(originKey);
    offlineOriginUntil.delete(projectCacheKey);
    return false;
  }
  return true;
}

/**
 * 统一在线服务端 HTTP 请求通道：
 * - 按数值 HTTP 4xx 状态码精确重抛业务错误，绝不通过中文文案正则猜测错误；
 * - 遇到 403 且存在已注册 Agent 时，自动执行单次 ensureRegistered(true) 续租重试；
 * - 写操作启用 `forbidOfflineWhenAlive` 时，若目标端口锁 PID 存活且遇超时/5xx，退避重试 1 次仍失败直接抛 SERVER_BUSY 禁止旁路写盘；
 * - 服务端离线、项目未绑定或旧版未实现路由（404/405 且非显式业务 404）返回 `{ hit: false, reason }` 供回退磁盘
 * @param {FastpathRequestOptions} options
 * @param {boolean} [retried]
 * @param {boolean} [busyRetried]
 * @returns {Promise<{ hit: true, data: any } | { hit: false, reason: string }>}
 */
export async function callServerHttpFastpath(options, retried = false, busyRetried = false) {
  const {
    ctx,
    method = 'POST',
    subpath,
    body = undefined,
    timeoutMs,
    rethrowNotFound = false,
    errorLabel = '服务端接口返回',
    forbidOfflineWhenAlive = false,
  } = options;
  if (!ctx?.origin || !ctx?.project) {
    return { hit: false, reason: 'offline' };
  }
  const effectiveTimeoutMs = timeoutMs ?? ctx.fastpathTimeoutMs ?? 8000;
  try {
    if (ctx.registeredAgentId && !ctx.getLeaseToken?.() && ctx.ensureRegistered) {
      await ctx.ensureRegistered().catch((/** @type {unknown} */ err) => {
        logMcpStderr('fastpath 注册续期失败', err);
        return false;
      });
    }
    const originKey = ctx.origin.origin ?? ctx.origin.href;
    const projectCacheKey = `${originKey}\0${ctx.project}`;
    if (await isCachedOffline(ctx, originKey, projectCacheKey, forbidOfflineWhenAlive)) {
      return { hit: false, reason: 'offline' };
    }
    const slugProbe = await resolveBoundSlugWithStatus({
      project: ctx.project,
      origin: ctx.origin,
      timeoutMs: Math.min(1500, effectiveTimeoutMs),
    });
    if (slugProbe.status === 'unbound') {
      offlineOriginUntil.set(projectCacheKey, Date.now() + OFFLINE_CACHE_TTL_MS);
      return { hit: false, reason: 'unbound' };
    }
    if (slugProbe.status !== 'bound') {
      const detail = slugProbe.httpStatus >= 500 ? `返回 HTTP ${slugProbe.httpStatus}` : '请求超时或暂未响应';
      return handleTransientFastpathFailure({
        options, retried, busyRetried, detail, cacheKey: projectCacheKey, fallbackReason: 'offline',
      });
    }
    const slug = slugProbe.slug;
    offlineOriginUntil.delete(projectCacheKey);
    const authHeaders = await resolvePreviewAuthHeaders({
      origin: ctx.origin,
      miyooHomeDir: ctx.miyooHomeDir,
      leaseToken: ctx.getLeaseToken?.() ?? null,
      baseHeaders: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    });
    const res = await localRequest(ctx.origin.href, '/' + encodeURIComponent(slug) + subpath, {
      method,
      ...(authHeaders ? { headers: authHeaders } : {}),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      timeoutMs: effectiveTimeoutMs,
    });
    if (!res) {
      return handleTransientFastpathFailure({
        options, retried, busyRetried, detail: '请求超时或暂未响应', cacheKey: originKey, fallbackReason: 'offline',
      });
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
        if (refreshed) return callServerHttpFastpath(options, true, busyRetried);
      }
      if (BUSINESS_403_CODES.has(errCode)) {
        throw buildHttpStatusError(res, errorLabel);
      }
      if (forbidOfflineWhenAlive) {
        const lockInfo = await inspectAliveServerLock(ctx);
        if (lockInfo.alive) {
          const err = buildHttpStatusError(res, errorLabel);
          err.message = `画布服务（端口 ${lockInfo.port}）鉴权拒绝（HTTP 403）：${err.message}；已禁止绕过在线服务直写画布文件`;
          throw err;
        }
      }
      return { hit: false, reason: 'forbidden' };
    }
    const resStatus = typeof res.status === 'number' ? res.status : 0;
    if (resStatus >= 200 && resStatus < 300) {
      return { hit: true, data: res.json };
    }
    if (resStatus >= 400 && resStatus < 500) {
      throw buildHttpStatusError(res, errorLabel);
    }
    return handleTransientFastpathFailure({
      options, retried, busyRetried, detail: `返回 HTTP ${resStatus || 500}`, cacheKey: null, fallbackReason: 'server_error',
    });
  } catch (error) {
    const errObj = /** @type {{ status?: unknown, code?: unknown } | null} */ (error && typeof error === 'object' ? error : null);
    if (errObj?.code === 'SERVER_BUSY') throw error;
    if (typeof errObj?.status === 'number' && errObj.status >= 400 && errObj.status < 500) {
      throw error;
    }
    return { hit: false, reason: 'offline' };
  }
}

/**
 * 调用在线服务端 `POST /<slug>/api/mcp-fastpath` 内存直通通道
 * @param {Record<string, unknown>} payload
 * @param {FastpathContext | null | undefined} ctx
 * @param {boolean} [retried]
 * @returns {Promise<{ hit: true, data: any } | { hit: false, reason: string }>}
 */
export async function callMcpFastpath(payload, ctx, retried = false) {
  let body = payload;
  const projectPath = ctx?.project;
  if (payload && typeof payload === 'object' && payload.projectDir === undefined && typeof projectPath === 'string' && projectPath) {
    const location = await resolveProjectLocation(projectPath)
      .catch(() => ({ root: path.resolve(projectPath) }));
    body = { ...payload, projectDir: location.root };
  }
  const isWriteAction = !READ_ONLY_FASTPATH_ACTIONS.has(String(payload?.action ?? ''));
  return callServerHttpFastpath({
    ctx,
    method: 'POST',
    subpath: '/api/mcp-fastpath',
    body,
    errorLabel: 'MCP 直通返回',
    forbidOfflineWhenAlive: isWriteAction,
  }, retried);
}
