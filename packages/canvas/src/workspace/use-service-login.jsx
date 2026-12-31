// @ts-check
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { ToolButton as RawToolButton } from '../ui/workspace-ui';
import { DropdownMenu, Tooltip } from '../ui/workspace-controls';
import { projectUrl, readPageToken } from '../canvas/project-path.mjs';
import { getSafeStorage } from '../canvas/shared-utils.mjs';

const ToolButton = /** @type {import('react').ComponentType<any>} */ (RawToolButton);
import {
  clearServiceLoggedIn,
  collectServiceBoardIds,
  fetchServiceAuthState,
  getInteractiveLoginServices,
  hasRecordedServiceLogin,
  hasSeenLoginGuide,
  isVisitorLoginBoard,
  markLoginGuideSeen,
  markServiceLoggedIn,
  shouldTriggerLoginGuide,
  subscribeBoardAuthRequired,
} from './service-login-model.mjs';

function sessionStorageSafe() {
  return getSafeStorage('session');
}

function loginStateStorageSafe() {
  return getSafeStorage('local') ?? getSafeStorage('session');
}

/** @param {...any} refs */
function mergeRefs(...refs) {
  return (/** @type {any} */ node) => {
    for (const ref of refs) {
      if (typeof ref === 'function') ref(node);
      else if (ref && typeof ref === 'object') ref.current = node;
    }
  };
}

/**
 * @param {string} serviceId
 * @param {{ loginPath?: string | null, loggedInCookie?: string | null }} patch
 * @param {{ isPublicReview: boolean, onConfigSaved: any, onStatus: any }} deps
 */
async function postServiceLoginConfig(serviceId, patch, { isPublicReview, onConfigSaved, onStatus }) {
  if (isPublicReview || !serviceId) {
    return { ok: false, message: '公网评审模式不可修改登录检测设置' };
  }
  const pageToken = readPageToken();
  const response = await fetch(projectUrl(`/api/services/${encodeURIComponent(serviceId)}/login-config`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(pageToken ? { 'X-Miyoo-Page-Token': pageToken } : {}) },
    body: JSON.stringify(patch),
  });
  /** @type {any} */
  let payload = null;
  try {
    payload = await response.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      return { ok: false, code: 'SAVE_FAILED', message: '读取响应失败，请刷新画布后重试' };
    }
  }
  if (!response.ok || !payload?.ok) {
    return { ok: false, code: payload?.code ?? 'SAVE_FAILED', message: payload?.message || '保存失败，请刷新画布后重试' };
  }
  await onConfigSaved?.();
  onStatus?.('已保存登录检测设置');
  return payload;
}

/** @param {any[]} loginableServices @param {any} loginButtonRef @param {(id: string) => void} openLoginModal */
function renderLoginHeaderAction(loginableServices, loginButtonRef, openLoginModal) {
  if (!loginableServices.length) return null;
  if (loginableServices.length === 1) {
    const only = loginableServices[0];
    return (
      <Tooltip focusTrigger="always" hasHoverIndication={false} placement="above" alignment="center" content="登录服务账号">
        <ToolButton ref={loginButtonRef} label="登录服务账号" title={undefined} icon="LogIn" size={16}
          data-testid="service-login-trigger" onClick={() => openLoginModal(only.id)} />
      </Tooltip>
    );
  }
  return (
    <DropdownMenu placement="above" alignment="start" presentation="popover" hasChevron={false} menuWidth={180}
      renderTrigger={props => (
        <Tooltip focusTrigger="always" hasHoverIndication={false} placement="above" alignment="center" content="登录服务账号">
          <ToolButton {...props} ref={mergeRefs(props.ref, loginButtonRef)} label="登录服务账号" title={undefined}
            icon="LogIn" size={16} data-testid="service-login-trigger" />
        </Tooltip>
      )}
      items={loginableServices.map(service => ({ id: service.id, label: service.label || service.id, onClick: () => openLoginModal(service.id) }))}
    />
  );
}

/**
 * 服务级快捷登录编排 hook
 * @param {{
 *   scope: string,
 *   runtimeServices: any,
 *   allBoards: any,
 *   selectedBoard?: any,
 *   isPublicReview?: boolean,
 *   bridges: any,
 *   refreshScene: any,
 *   onConfigSaved?: (() => Promise<any> | void) | null,
 *   reviewerEntryOpen?: boolean,
 *   onStatus?: ((msg: any) => void) | null,
 * }} params
 */
export function useServiceLogin({
  scope,
  runtimeServices,
  allBoards,
  selectedBoard = null,
  isPublicReview = false,
  bridges,
  refreshScene,
  onConfigSaved = null,
  reviewerEntryOpen = false,
  onStatus,
}) {
  const loginButtonRef = useRef(null);
  const [activeServiceId, setActiveServiceId] = useState(/** @type {string | null} */ (null));
  const [guideServiceId, setGuideServiceId] = useState(/** @type {string | null} */ (null));
  const [authByService, setAuthByService] = useState(() => /** @type {Record<string, any>} */ ({}));
  /** @type {import('react').MutableRefObject<Record<string, any>>} */
  const authByServiceRef = useRef({});
  const probedKeysRef = useRef(new Set());
  const directProbedKeysRef = useRef(new Set());
  const allBoardsRef = useRef(allBoards);
  const refreshSceneRef = useRef(refreshScene);
  allBoardsRef.current = allBoards;
  refreshSceneRef.current = refreshScene;

  const loginableServices = useMemo(
    () => getInteractiveLoginServices(runtimeServices, { isPublicReview, allBoards }),
    [runtimeServices, isPublicReview, allBoards],
  );
  const loginableById = useMemo(
    () => new Map(loginableServices.map(service => [service.id, service])),
    [loginableServices],
  );
  const activeService = activeServiceId ? (loginableById.get(activeServiceId) ?? null) : null;

  const updateServiceAuth = useCallback((/** @type {string} */ serviceId, /** @type {Record<string, any>} */ patch) => {
    const current = authByServiceRef.current[serviceId] ?? { hasLoginCookie: null, saw401: false };
    const next = { ...current, ...patch };
    if (next.hasLoginCookie === current.hasLoginCookie && next.saw401 === current.saw401) {
      return;
    }
    authByServiceRef.current = { ...authByServiceRef.current, [serviceId]: next };
    const loginStorage = loginStateStorageSafe();
    const hadRecordedLogin = hasRecordedServiceLogin(loginStorage, scope, serviceId);
    const wasLoggedIn = current.hasLoginCookie === true || hadRecordedLogin;
    if (next.hasLoginCookie === true && next.saw401 !== true) {
      markServiceLoggedIn(loginStorage, scope, serviceId);
    } else if (wasLoggedIn && (next.hasLoginCookie === false || next.saw401 === true)) {
      // 观测到已登录态（含跨刷新持久化标记）失效：递增 authEpoch 并清空该项目 IDB 快照防敏感残图。
      clearServiceLoggedIn(loginStorage, scope, serviceId);
      bridges?.bumpAuthEpoch?.({ clearStore: true });
    }
    setAuthByService(prev => {
      const prevEntry = prev[serviceId] ?? { hasLoginCookie: null, saw401: false };
      const merged = { ...prevEntry, ...patch };
      if (merged.hasLoginCookie === prevEntry.hasLoginCookie && merged.saw401 === prevEntry.saw401) {
        return prev;
      }
      return { ...prev, [serviceId]: merged };
    });
  }, [bridges, scope]);

  const probeServiceAuth = useCallback(async (/** @type {string} */ serviceId) => {
    const boardIds = collectServiceBoardIds(allBoardsRef.current, serviceId, { sharedCookieOnly: true });
    for (const boardId of boardIds) {
      const frame = bridges?.get?.(boardId);
      if (!frame?.ready) continue;
      try {
        const result = await frame.request(BRIDGE_COMMANDS.CHECK_AUTH_STATE, {});
        const hasLoginCookie = result?.hasLoginCookie === true || result?.hasLoginCookie === false
          ? result.hasLoginCookie
          : null;
        if (hasLoginCookie !== null) {
          updateServiceAuth(serviceId, {
            hasLoginCookie,
            ...(hasLoginCookie === true ? { saw401: false } : {}),
          });
        }
        return { hasLoginCookie };
      } catch {
        // 尝试下一块已就绪的同服务共享 Cookie 画板。
      }
    }
    const service = loginableById.get(serviceId);
    const { hasLoginCookie } = await fetchServiceAuthState(service);
    if (hasLoginCookie !== null) {
      updateServiceAuth(serviceId, {
        hasLoginCookie,
        ...(hasLoginCookie === true ? { saw401: false } : {}),
      });
    }
    return { hasLoginCookie };
  }, [bridges, loginableById, updateServiceAuth]);

  const refreshServiceBoards = useCallback(async (/** @type {string} */ serviceId) => {
    const boardIds = collectServiceBoardIds(allBoardsRef.current, serviceId, { excludeIdentityBoards: true });
    if (!boardIds.length) return;
    const mounted = [];
    for (const boardId of boardIds) {
      if (bridges?.get?.(boardId)?.ready) mounted.push(boardId);
      else bridges?.invalidateSnapshots?.(boardId);
    }
    if (mounted.length) {
      await Promise.allSettled(
        mounted.map(boardId => refreshSceneRef.current?.(boardId, { silent: true })),
      );
    }
  }, [bridges]);

  // 监听画板桥上报的 HTTP 401 信号（排除带 data.identity 的场景账号画板）。
  useEffect(() => {
    if (!bridges || !loginableServices.length) return undefined;
    return subscribeBoardAuthRequired(bridges, boardId => {
      const boards = allBoardsRef.current;
      const board = boards instanceof Map
        ? boards.get(boardId)
        : (Array.isArray(boards) ? boards.find(entry => entry?.id === boardId) : null);
      if (!isVisitorLoginBoard(board, board?.source?.service)) return;
      const serviceId = board.source.service;
      if (!loginableById.has(serviceId)) return;
      updateServiceAuth(serviceId, { saw401: true });
    });
  }, [bridges, loginableServices.length, loginableById, updateServiceAuth]);

  // 在同服务非 b-- 隔离子域画板首次就绪时轻量探测一次 loggedInCookie 状态。
  useEffect(() => {
    if (!bridges || !loginableServices.length) return undefined;
    const checkMounted = () => {
      for (const service of loginableServices) {
        if (!service.hasLoggedInCookieCheck) continue;
        const boardIds = collectServiceBoardIds(allBoardsRef.current, service.id, { sharedCookieOnly: true });
        for (const boardId of boardIds) {
          const frame = bridges.get?.(boardId);
          if (!frame?.ready) continue;
          const probeKey = `${service.id}:${boardId}:${frame.documentKey ?? ''}`;
          if (probedKeysRef.current.has(probeKey)) break;
          probedKeysRef.current.add(probeKey);
          void probeServiceAuth(service.id);
          break;
        }
      }
    };
    checkMounted();
    return bridges.subscribe?.(checkMounted);
  }, [bridges, loginableServices, probeServiceAuth]);

  // 挂载后对配置了 loggedInCookie 的可登录服务直接发起 1 次轻量 CORS 探测（覆盖大画布 0 个 live iframe 概览态）。
  useEffect(() => {
    if (!loginableServices.length) return undefined;
    let cancelled = false;
    for (const service of loginableServices) {
      if (!service.hasLoggedInCookieCheck || !service.proxyOrigin) continue;
      const directKey = `${scope ?? 'default'}:${service.id}`;
      if (directProbedKeysRef.current.has(directKey)) continue;
      directProbedKeysRef.current.add(directKey);
      void fetchServiceAuthState(service).then(({ hasLoginCookie }) => {
        if (cancelled || hasLoginCookie === null) return;
        updateServiceAuth(service.id, {
          hasLoginCookie,
          ...(hasLoginCookie === true ? { saw401: false } : {}),
        });
      });
    }
    return () => { cancelled = true; };
  }, [loginableServices, scope, updateServiceAuth]);

  // 判断是否需要弹出首次聚光灯引导（欢迎参与评审弹窗开启期间暂不打扰）。
  useEffect(() => {
    if (reviewerEntryOpen || activeServiceId || guideServiceId || !loginableServices.length) return;
    const store = sessionStorageSafe();
    for (const service of loginableServices) {
      const seen = hasSeenLoginGuide(store, scope, service.id);
      if (shouldTriggerLoginGuide({ service, authState: authByService[service.id], seen, isPublicReview })) {
        setGuideServiceId(service.id);
        break;
      }
    }
  }, [reviewerEntryOpen, activeServiceId, guideServiceId, loginableServices, authByService, scope, isPublicReview]);

  const dismissGuide = useCallback(() => {
    if (guideServiceId) {
      markLoginGuideSeen(sessionStorageSafe(), scope, guideServiceId);
      setGuideServiceId(null);
    }
  }, [guideServiceId, scope]);

  const canLoginService = useCallback(
    (/** @type {string | null | undefined} */ serviceId) => Boolean(!isPublicReview && serviceId && loginableById.has(serviceId)),
    [isPublicReview, loginableById],
  );

  const openLoginModal = useCallback((/** @type {string} */ serviceId) => {
    if (!serviceId || !loginableById.has(serviceId)) return;
    markLoginGuideSeen(sessionStorageSafe(), scope, serviceId);
    setGuideServiceId(null);
    setActiveServiceId(serviceId);
  }, [loginableById, scope]);

  const saveServiceLoginConfig = useCallback(
    (/** @type {string} */ serviceId, /** @type {{ loginPath?: string | null, loggedInCookie?: string | null }} */ patch) => (
      postServiceLoginConfig(serviceId, patch, { isPublicReview, onConfigSaved, onStatus })
    ),
    [isPublicReview, onConfigSaved, onStatus],
  );

  const handleLoginSuccess = useCallback((/** @type {any} */ service) => {
    setActiveServiceId(null);
    if (!service?.id) return;
    bridges?.bumpAuthEpoch?.({ clearStore: true });
    markServiceLoggedIn(loginStateStorageSafe(), scope, service.id);
    updateServiceAuth(service.id, { hasLoginCookie: true, saw401: false });
    onStatus?.(`已登录 ${service.label || service.id}，正在刷新页面…`);
    void refreshServiceBoards(service.id);
  }, [bridges, scope, updateServiceAuth, refreshServiceBoards, onStatus]);

  const handleFallbackRefresh = useCallback((/** @type {any} */ service) => {
    if (!service?.id) return;
    bridges?.bumpAuthEpoch?.({ clearStore: true });
    void refreshServiceBoards(service.id);
  }, [bridges, refreshServiceBoards]);

  const headerAction = useMemo(
    () => renderLoginHeaderAction(loginableServices, loginButtonRef, openLoginModal),
    [loginableServices, openLoginModal],
  );

  return {
    headerAction, loginButtonRef, dismissGuide, activeService, selectedBoard, allBoards, isPublicReview,
    guideOpen: Boolean(guideServiceId && !activeServiceId && !reviewerEntryOpen && loginableById.has(guideServiceId)),
    activeServiceHasLoginCookie: activeService ? (authByService[activeService.id]?.hasLoginCookie ?? null) : null,
    canLoginService, openLoginModal, saveServiceLoginConfig,
    closeLoginModal: useCallback(() => setActiveServiceId(null), []),
    handleLoginSuccess, handleFallbackRefresh, probeServiceAuth,
  };
}
