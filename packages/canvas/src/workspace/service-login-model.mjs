// @ts-check
import { boardNeedsIsolatedSubdomain, effectiveBoardIdentityId } from '@miyoo/schema/board-subdomain';
import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import {
  hasNavigatedAwayFromLogin,
  isLoginEligibleService,
  resolveServiceLoginUrl,
} from '@miyoo/schema/service-login';

/** @param {any} source */
function hasBoardServiceRef(source) {
  return Boolean(source && (source.kind === 'url' || source.kind === 'miniapp')
    && typeof source.service === 'string' && source.service.length > 0 && source.url === undefined);
}

const GUIDE_STORAGE_PREFIX = 'miyoo-login-guide:';
const LOGGED_IN_STORAGE_PREFIX = 'miyoo-service-logged-in:';
const AUTH_STATE_PATH = '/__miyoo/auth-state';
const BOARD_NONCE_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const NESTED_NONCE_RE = /^[a-f0-9]{36}$/;

/**
 * 通过代理子域 CORS 端点轻量探测登录 Cookie 布尔状态（用于大画布概览态无就绪 iframe 时兜底）。
 * @param {any} service
 * @param {typeof fetch} [fetchImpl]
 */
export async function fetchServiceAuthState(service, fetchImpl = globalThis.fetch) {
  if (!service?.hasLoggedInCookieCheck || !service?.proxyOrigin || typeof fetchImpl !== 'function') {
    return { hasLoginCookie: null };
  }
  const url = `${String(service.proxyOrigin).replace(/\/+$/, '')}${AUTH_STATE_PATH}`;
  try {
    const response = await fetchImpl(url, { credentials: 'include' });
    if (!response?.ok) return { hasLoginCookie: null };
    const payload = await response.json();
    const hasLoginCookie = payload?.hasLoginCookie === true || payload?.hasLoginCookie === false
      ? payload.hasLoginCookie
      : null;
    return { hasLoginCookie };
  } catch {
    // 跨域/网络异常或服务未就绪时静默降级为未知态，不影响画布浏览。
    return { hasLoginCookie: null };
  }
}

/**
 * 校验并提取登录弹窗 iframe 发出的 frame-context 放行握手请求（board-request / nested-release）。
 * 仅在来源、通道与 nonce 格式均合法时返回放行信息，避免弹窗触发 3.5s 白屏超时。
 * @param {any} data
 * @param {string} origin
 * @param {string | null | undefined} expectedOrigin
 */
export function parseLoginFrameContextMessage(data, origin, expectedOrigin) {
  if (!data || !expectedOrigin || origin !== expectedOrigin) return null;
  const type = data.type;
  if (type !== BRIDGE_PAGE_TYPES.BOARD_REQUEST && type !== BRIDGE_PAGE_TYPES.NESTED_RELEASE) {
    return null;
  }
  const format = type === BRIDGE_PAGE_TYPES.NESTED_RELEASE ? NESTED_NONCE_RE : BOARD_NONCE_RE;
  if (typeof data.nonce !== 'string' || !format.test(data.nonce)) return null;
  return { nonce: data.nonce, origin, boardHeader: '' };
}

/**
 * 构建 sessionStorage 引导去重键（按 scope + serviceId 严格隔离）。
 * @param {string | null | undefined} scope
 * @param {string} serviceId
 */
export function loginGuideStorageKey(scope, serviceId) {
  return `${GUIDE_STORAGE_PREFIX}${scope ?? 'default'}:${serviceId}`;
}

/** @param {Storage | null | undefined} storage @param {string | null | undefined} scope @param {string} serviceId */
export function hasSeenLoginGuide(storage, scope, serviceId) {
  if (!storage || !serviceId) return false;
  try {
    return storage.getItem(loginGuideStorageKey(scope, serviceId)) === '1';
  } catch {
    return false;
  }
}

/** @param {Storage | null | undefined} storage @param {string | null | undefined} scope @param {string} serviceId */
export function markLoginGuideSeen(storage, scope, serviceId) {
  if (!storage || !serviceId) return;
  try {
    storage.setItem(loginGuideStorageKey(scope, serviceId), '1');
  } catch {
    // 会话存储不可用时静默跳过持久化，不影响当次交互。
  }
}

/**
 * 构建服务「曾登录」标记键（按 scope + serviceId 隔离），用于跨刷新检测上游登出/401 并清理残图。
 * @param {string | null | undefined} scope
 * @param {string} serviceId
 */
export function serviceLoggedInStorageKey(scope, serviceId) {
  return `${LOGGED_IN_STORAGE_PREFIX}${scope ?? 'default'}:${serviceId}`;
}

/** @param {Storage | null | undefined} storage @param {string | null | undefined} scope @param {string} serviceId */
export function hasRecordedServiceLogin(storage, scope, serviceId) {
  if (!storage || !serviceId) return false;
  try {
    return storage.getItem(serviceLoggedInStorageKey(scope, serviceId)) === '1';
  } catch {
    return false;
  }
}

/** @param {Storage | null | undefined} storage @param {string | null | undefined} scope @param {string} serviceId */
export function markServiceLoggedIn(storage, scope, serviceId) {
  if (!storage || !serviceId) return;
  try {
    storage.setItem(serviceLoggedInStorageKey(scope, serviceId), '1');
  } catch {
    // 存储不可用时静默跳过，保留内存态判定。
  }
}

/** @param {Storage | null | undefined} storage @param {string | null | undefined} scope @param {string} serviceId */
export function clearServiceLoggedIn(storage, scope, serviceId) {
  if (!storage || !serviceId) return;
  try {
    storage.removeItem(serviceLoggedInStorageKey(scope, serviceId));
  } catch {
    // 存储不可用时静默忽略。
  }
}

/**
 * 筛选所有可快捷登录的服务：开启代理、有 proxyOrigin、合法 loginPath 且非 scenario-only。
 * @param {any[] | null | undefined} runtimeServices
 */
export function getLoginableServices(runtimeServices) {
  if (!Array.isArray(runtimeServices)) return [];
  return runtimeServices.filter(service => (
    isLoginEligibleService(service) && Boolean(resolveServiceLoginUrl(service))
  ));
}

/** @param {any} service */
export function buildServiceLoginUrl(service) {
  return resolveServiceLoginUrl(service);
}

/**
 * 判断是否应触发聚光灯首次引导：
 * - 服务具备快捷登录资格；
 * - 本会话尚未引导过（scope + serviceId）；
 * - 当前访客尚未持有登录 Cookie（hasLoginCookie === false）或已捕获该服务 HTTP 401。
 * @param {{ service: any, authState: any, seen?: boolean }} params
 */
export function shouldTriggerLoginGuide({ service, authState, seen = false }) {
  if (seen || !isLoginEligibleService(service) || !resolveServiceLoginUrl(service)) {
    return false;
  }
  return authState?.hasLoginCookie === false || authState?.saw401 === true;
}

/**
 * 精准判定登录弹窗是否应自动关闭（防验证码拉图/滑块 POST、临时 Cookie 及残留旧 Cookie 误触发）：
 * - 配置了 loggedInCookie（hasLoggedInCookieCheck === true）：
 *   仅在观测到明确 false -> true 跃迁，或 hasLoginCookie === true 且弹窗路由已跳离 loginPath 时才自动关窗；
 * - 未配置 loggedInCookie：仅当 URL（pathname 或 hash 路由）真正跳离初始 loginPath。
 * @param {{
 *   service: any,
 *   initialLoginPath?: string | null,
 *   currentRoute?: string | null,
 *   hasLoginCookie?: boolean | null,
 *   previousHasLoginCookie?: boolean | null,
 * }} params
 */
export function shouldAutoCloseLogin({
  service,
  initialLoginPath,
  currentRoute,
  hasLoginCookie,
  previousHasLoginCookie = null,
}) {
  if (!service) return false;
  const loginPath = initialLoginPath ?? service.loginPath;
  if (service.hasLoggedInCookieCheck) {
    if (hasLoginCookie !== true) return false;
    if (previousHasLoginCookie === false) return true;
    return hasNavigatedAwayFromLogin(loginPath, currentRoute);
  }
  return hasNavigatedAwayFromLogin(loginPath, currentRoute);
}

/**
 * 判断画板是否属于可触发访客登录 401 引导及登录后刷新的目标画板（排除带 data.identity 的场景账号画板）。
 * @param {any} board
 * @param {string | null | undefined} [serviceId]
 */
export function isVisitorLoginBoard(board, serviceId) {
  if (!board?.id || !hasBoardServiceRef(board.source)) return false;
  if (serviceId && board.source.service !== serviceId) return false;
  return !effectiveBoardIdentityId(board);
}

/**
 * 收集属于目标 serviceId 的画板 ID：
 * - excludeIdentityBoards（默认 false）：排除带 data.identity 的场景账号画板；
 * - sharedCookieOnly（默认 false）：仅保留共享 p-- Cookie 的非 b-- 隔离子域画板（无 identity 且无 mock）。
 * @param {any} boards
 * @param {string | null | undefined} serviceId
 * @param {{ excludeIdentityBoards?: boolean, sharedCookieOnly?: boolean }} [options]
 */
export function collectServiceBoardIds(boards, serviceId, {
  excludeIdentityBoards = false,
  sharedCookieOnly = false,
} = {}) {
  if (!boards || !serviceId) return [];
  const entries = boards instanceof Map
    ? [...boards.values()]
    : (Array.isArray(boards) ? boards : []);
  /** @type {string[]} */
  const ids = [];
  const seen = new Set();
  for (const board of entries) {
    if (!board?.id || seen.has(board.id)) continue;
    if (!hasBoardServiceRef(board.source) || board.source.service !== serviceId) continue;
    if (excludeIdentityBoards && effectiveBoardIdentityId(board)) continue;
    if (sharedCookieOnly && boardNeedsIsolatedSubdomain(board)) continue;
    seen.add(board.id);
    ids.push(board.id);
  }
  return ids;
}

/** @type {WeakMap<object, Set<(boardId: string) => void>>} */
const authRequiredChannels = new WeakMap();

/** @param {object} bridges */
function getAuthChannel(bridges) {
  let listeners = authRequiredChannels.get(bridges);
  if (!listeners) {
    listeners = new Set();
    authRequiredChannels.set(bridges, listeners);
  }
  return listeners;
}

/** @param {object | null | undefined} bridges @param {(boardId: string) => void} listener */
export function subscribeBoardAuthRequired(bridges, listener) {
  if (!bridges || typeof listener !== 'function') return () => {};
  const listeners = getAuthChannel(bridges);
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** @param {object | null | undefined} bridges @param {string} boardId */
export function emitBoardAuthRequired(bridges, boardId) {
  if (!bridges || !boardId) return;
  const listeners = authRequiredChannels.get(bridges);
  if (!listeners?.size) return;
  for (const listener of listeners) listener(boardId);
}
