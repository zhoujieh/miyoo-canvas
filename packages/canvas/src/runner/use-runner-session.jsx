// @ts-check
import { useCallback, useEffect, useRef, useState } from 'react';
import { hasNavigatedAwayFromLogin } from '@miyoo/schema/service-login';
import { fetchServiceAuthState, subscribeBoardAuthRequired } from '../workspace/service-login-model.mjs';
import {
  RUNNER_VIRTUAL_BOARD_ID,
  isRunnerOnLoginRoute,
  resolveRunnerEffectiveLogin,
  resolveRunnerStartPath,
} from './runner-model.mjs';

const AUTH_PROBE_TIMEOUT_MS = 1500;

/**
 * 经 callback ref 追踪 OverlayPortal 异步挂载后的舞台真实宽高。
 */
export function useRunnerStageSize() {
  const [stageEl, setStageEl] = useState(/** @type {HTMLDivElement | null} */ (null));
  const [stageSize, setStageSize] = useState({ w: 1280, h: 800 });
  useEffect(() => {
    if (!stageEl || typeof ResizeObserver !== 'function') return undefined;
    const update = () => {
      const rect = stageEl.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize(prev => (Math.abs(prev.w - rect.width) < 1 && Math.abs(prev.h - rect.height) < 1 ? prev : { w: rect.width, h: rect.height }));
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(stageEl);
    return () => ro.disconnect();
  }, [stageEl]);
  return { stageSize, setStageEl };
}

/**
 * 带 1500ms 超时保护的服务登录态探测：不阻塞、不报错，超时静默退化为未知态（直进产品首页）。
 * @param {any} service
 * @returns {Promise<boolean | null>}
 */
function probeServiceLoginSafe(service) {
  let timer = 0;
  const timeoutPromise = new Promise(resolve => {
    timer = setTimeout(() => resolve({ hasLoginCookie: null }), AUTH_PROBE_TIMEOUT_MS);
  });
  return Promise.race([
    fetchServiceAuthState(service).catch(() => ({ hasLoginCookie: null })),
    timeoutPromise,
  ]).then(
    (/** @type {any} */ res) => {
      clearTimeout(timer);
      return res?.hasLoginCookie === true || res?.hasLoginCookie === false ? res.hasLoginCookie : null;
    },
    () => {
      clearTimeout(timer);
      return null;
    },
  );
}

/**
 * 打开多端体验或切换环境时自动探测当前服务登录态，并结合真实路由跳离与 401 回落防止死锁在登录页。
 * @param {{ mode: string, entry: any, service: any, runnerBridges: any, activeRoute: string | null, onAuthExpired?: () => void }} params
 */
export function useRunnerAuthProbe({ mode, entry, service, runnerBridges, activeRoute, onAuthExpired }) {
  const serviceId = service?.id ?? '';
  const shouldProbe = Boolean(mode !== 'native' && entry?.loginPath && service?.hasLoggedInCookieCheck);
  const probeKey = shouldProbe ? `${serviceId}:${service.proxyOrigin ?? ''}:${entry.loginPath}` : '';
  const [authState, setAuthState] = useState(
    /** @type {{ key: string, hasLoginCookie: boolean | null }} */ ({ key: '', hasLoginCookie: null }),
  );
  const [sessionOverrides, setSessionOverrides] = useState(/** @type {Record<string, boolean>} */ ({}));

  useEffect(() => {
    if (!shouldProbe || !probeKey) return undefined;
    let cancelled = false;
    void probeServiceLoginSafe(service).then(hasLoginCookie => {
      if (!cancelled) setAuthState({ key: probeKey, hasLoginCookie });
    });
    return () => { cancelled = true; };
  }, [shouldProbe, probeKey, service]);

  const setSessionLogin = useCallback((/** @type {string} */ sid, /** @type {boolean} */ loggedIn) => {
    if (!sid) return;
    setSessionOverrides(prev => (prev[sid] === loggedIn ? prev : { ...prev, [sid]: loggedIn }));
  }, []);

  const probedHasLoginCookie = shouldProbe && authState.key === probeKey ? authState.hasLoginCookie : null;
  const sessionOverride = serviceId && Object.hasOwn(sessionOverrides, serviceId) ? sessionOverrides[serviceId] : null;
  const hasLoginCookie = resolveRunnerEffectiveLogin({ probedHasLoginCookie, sessionOverride });

  useEffect(() => {
    if (!serviceId || !entry?.loginPath || !activeRoute) return;
    if (hasLoginCookie === false && hasNavigatedAwayFromLogin(entry.loginPath, activeRoute)) {
      setSessionLogin(serviceId, true);
    }
  }, [serviceId, entry?.loginPath, activeRoute, hasLoginCookie, setSessionLogin]);

  const authGuardRef = useRef({ hasLoginCookie, activeRoute, entry });
  authGuardRef.current = { hasLoginCookie, activeRoute, entry };

  useEffect(() => {
    if (!runnerBridges || !serviceId || !entry?.loginPath) return undefined;
    return subscribeBoardAuthRequired(runnerBridges, (/** @type {string} */ boardId) => {
      if (boardId !== RUNNER_VIRTUAL_BOARD_ID) return;
      const latest = authGuardRef.current;
      const bridgeRoute = typeof runnerBridges.get?.(RUNNER_VIRTUAL_BOARD_ID)?.state?.route === 'string'
        ? runnerBridges.get(RUNNER_VIRTUAL_BOARD_ID).state.route
        : latest.activeRoute;
      const alreadyUnauthenticated = latest.hasLoginCookie === false
        || isRunnerOnLoginRoute({ entry: latest.entry, currentRoute: bridgeRoute });
      setSessionLogin(serviceId, false);
      if (alreadyUnauthenticated) return;
      onAuthExpired?.();
    });
  }, [runnerBridges, serviceId, entry?.loginPath, setSessionLogin, onAuthExpired]);

  const refreshAuth = useCallback(async () => {
    if (!shouldProbe || !probeKey) return null;
    const nextCookie = await probeServiceLoginSafe(service);
    setAuthState({ key: probeKey, hasLoginCookie: nextCookie });
    return nextCookie;
  }, [shouldProbe, probeKey, service]);

  const probing = Boolean(shouldProbe && sessionOverride === null && authState.key !== probeKey);
  return { probing, hasLoginCookie, refreshAuth, setSessionLogin };
}

/**
 * 按 `entryId + hostTag + reloadSeq` 冻结已挂载会话的初始 `startPath`，
 * 避免登录成功后 `hasLoginCookie` 翻转改写 `source.url` 导致 `<LiveContent>` 卸载销毁存活 iframe。
 * @param {{ sessionKey: string, entry: any, hasLoginCookie: boolean | null, probing?: boolean }} params
 * @returns {string}
 */
export function useRunnerFrozenStartPath({ sessionKey, entry, hasLoginCookie, probing = false }) {
  const frozenRef = useRef(/** @type {{ key: string, startPath: string }} */ ({ key: '', startPath: '' }));
  const computedStartPath = resolveRunnerStartPath({ entry, hasLoginCookie });
  if (!entry || !sessionKey || probing) {
    if (frozenRef.current.key) frozenRef.current = { key: '', startPath: '' };
    return computedStartPath;
  }
  if (frozenRef.current.key !== sessionKey) {
    frozenRef.current = { key: sessionKey, startPath: computedStartPath };
  }
  return frozenRef.current.startPath;
}
