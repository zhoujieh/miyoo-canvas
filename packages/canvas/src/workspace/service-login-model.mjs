import {
  hasNavigatedAwayFromLogin,
  isLoginEligibleService,
  resolveServiceLoginUrl,
} from '@miyoo/schema/service-login';

const GUIDE_STORAGE_PREFIX = 'miyoo-login-guide:';

/**
 * 构建 sessionStorage 引导去重键（按 scope + serviceId 严格隔离）。
 */
export function loginGuideStorageKey(scope, serviceId) {
  return `${GUIDE_STORAGE_PREFIX}${scope ?? 'default'}:${serviceId}`;
}

export function hasSeenLoginGuide(storage, scope, serviceId) {
  if (!storage || !serviceId) return false;
  try {
    return storage.getItem(loginGuideStorageKey(scope, serviceId)) === '1';
  } catch {
    return false;
  }
}

export function markLoginGuideSeen(storage, scope, serviceId) {
  if (!storage || !serviceId) return;
  try {
    storage.setItem(loginGuideStorageKey(scope, serviceId), '1');
  } catch {
    // 会话存储不可用时静默跳过持久化，不影响当次交互。
  }
}

/**
 * 筛选所有可快捷登录的服务：开启代理、有 proxyOrigin、合法 loginPath 且非 scenario-only。
 */
export function getLoginableServices(runtimeServices) {
  if (!Array.isArray(runtimeServices)) return [];
  return runtimeServices.filter(service => (
    isLoginEligibleService(service) && Boolean(resolveServiceLoginUrl(service))
  ));
}

export function buildServiceLoginUrl(service) {
  return resolveServiceLoginUrl(service);
}

/**
 * 判断是否应触发聚光灯首次引导：
 * - 服务具备快捷登录资格；
 * - 本会话尚未引导过（scope + serviceId）；
 * - 当前访客尚未持有登录 Cookie（hasLoginCookie === false）或已捕获该服务 HTTP 401。
 */
export function shouldTriggerLoginGuide({ service, authState, seen = false }) {
  if (seen || !isLoginEligibleService(service) || !resolveServiceLoginUrl(service)) {
    return false;
  }
  return authState?.hasLoginCookie === false || authState?.saw401 === true;
}

/**
 * 精准判定登录弹窗是否应自动关闭（防验证码拉图/滑块 POST 与临时 Cookie 误触发）：
 * - 配置了 loggedInCookie（hasLoggedInCookieCheck === true）：仅当 hasLoginCookie 从 false/unknown 变为 true；
 * - 未配置 loggedInCookie：仅当 URL（pathname 或 hash 路由）真正跳离初始 loginPath。
 */
export function shouldAutoCloseLogin({
  service,
  initialLoginPath,
  currentRoute,
  hasLoginCookie,
  previousHasLoginCookie = null,
}) {
  if (!service) return false;
  if (service.hasLoggedInCookieCheck) {
    return hasLoginCookie === true && previousHasLoginCookie !== true;
  }
  return hasNavigatedAwayFromLogin(initialLoginPath ?? service.loginPath, currentRoute);
}

/**
 * 收集属于目标 serviceId 的全部画板 ID，确保登录后仅刷新该服务画板，不误伤其他服务。
 */
export function collectServiceBoardIds(boards, serviceId) {
  if (!boards || !serviceId) return [];
  const entries = boards instanceof Map
    ? [...boards.values()]
    : (Array.isArray(boards) ? boards : []);
  const ids = [];
  const seen = new Set();
  for (const board of entries) {
    if (!board?.id || seen.has(board.id)) continue;
    if (board.source?.kind === 'url' && board.source.service === serviceId) {
      seen.add(board.id);
      ids.push(board.id);
    }
  }
  return ids;
}

const authRequiredChannels = new WeakMap();

function getAuthChannel(bridges) {
  let listeners = authRequiredChannels.get(bridges);
  if (!listeners) {
    listeners = new Set();
    authRequiredChannels.set(bridges, listeners);
  }
  return listeners;
}

export function subscribeBoardAuthRequired(bridges, listener) {
  if (!bridges || typeof listener !== 'function') return () => {};
  const listeners = getAuthChannel(bridges);
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function emitBoardAuthRequired(bridges, boardId) {
  if (!bridges || !boardId) return;
  const listeners = authRequiredChannels.get(bridges);
  if (!listeners?.size) return;
  for (const listener of listeners) listener(boardId);
}
