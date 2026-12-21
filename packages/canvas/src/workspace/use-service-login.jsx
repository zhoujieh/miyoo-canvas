import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { ToolButton } from '../ui';
import { DropdownMenu, Tooltip } from '../ui/controls';
import {
  collectServiceBoardIds,
  getLoginableServices,
  hasSeenLoginGuide,
  isVisitorLoginBoard,
  markLoginGuideSeen,
  shouldTriggerLoginGuide,
  subscribeBoardAuthRequired,
} from './service-login-model.mjs';

function sessionStorageSafe() {
  try { return window.sessionStorage; } catch { return undefined; }
}

function mergeRefs(...refs) {
  return node => {
    for (const ref of refs) {
      if (typeof ref === 'function') ref(node);
      else if (ref && typeof ref === 'object') ref.current = node;
    }
  };
}

/**
 * 服务级快捷登录编排 hook：
 * - 筛选可自登服务（含 loginPath、开启代理且非 scenario-only）；
 * - 监听已挂载画板桥的 401 信号并按需探测 hasLoginCookie（零 CORS connect-src 放宽）；
 * - 管理首次聚光灯引导去重（sessionStorage: scope + serviceId）；
 * - 登录完成/兜底关闭时仅原地静默重载目标服务已挂载画板，不触发整页 reload。
 */
export function useServiceLogin({
  scope,
  runtimeServices,
  allBoards,
  bridges,
  refreshScene,
  onStatus,
}) {
  const loginButtonRef = useRef(null);
  const [activeServiceId, setActiveServiceId] = useState(null);
  const [guideServiceId, setGuideServiceId] = useState(null);
  const [authByService, setAuthByService] = useState(() => ({}));
  const probedKeysRef = useRef(new Set());
  const allBoardsRef = useRef(allBoards);
  const refreshSceneRef = useRef(refreshScene);
  allBoardsRef.current = allBoards;
  refreshSceneRef.current = refreshScene;

  const loginableServices = useMemo(() => getLoginableServices(runtimeServices), [runtimeServices]);
  const loginableById = useMemo(
    () => new Map(loginableServices.map(service => [service.id, service])),
    [loginableServices],
  );
  const activeService = activeServiceId ? (loginableById.get(activeServiceId) ?? null) : null;

  const updateServiceAuth = useCallback((serviceId, patch) => {
    setAuthByService(prev => {
      const current = prev[serviceId] ?? { hasLoginCookie: null, saw401: false };
      const next = { ...current, ...patch };
      if (next.hasLoginCookie === current.hasLoginCookie && next.saw401 === current.saw401) {
        return prev;
      }
      return { ...prev, [serviceId]: next };
    });
  }, []);

  const probeServiceAuth = useCallback(async serviceId => {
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
    return { hasLoginCookie: null };
  }, [bridges, updateServiceAuth]);

  const refreshServiceBoards = useCallback(async serviceId => {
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

  // 判断是否需要弹出首次聚光灯引导。
  useEffect(() => {
    if (activeServiceId || guideServiceId || !loginableServices.length) return;
    const store = sessionStorageSafe();
    for (const service of loginableServices) {
      const seen = hasSeenLoginGuide(store, scope, service.id);
      if (shouldTriggerLoginGuide({ service, authState: authByService[service.id], seen })) {
        setGuideServiceId(service.id);
        break;
      }
    }
  }, [activeServiceId, guideServiceId, loginableServices, authByService, scope]);

  const dismissGuide = useCallback(() => {
    if (guideServiceId) {
      markLoginGuideSeen(sessionStorageSafe(), scope, guideServiceId);
      setGuideServiceId(null);
    }
  }, [guideServiceId, scope]);

  const openLoginModal = useCallback(serviceId => {
    if (!serviceId || !loginableById.has(serviceId)) return;
    markLoginGuideSeen(sessionStorageSafe(), scope, serviceId);
    setGuideServiceId(null);
    setActiveServiceId(serviceId);
  }, [loginableById, scope]);

  const handleLoginSuccess = useCallback(service => {
    setActiveServiceId(null);
    if (!service?.id) return;
    updateServiceAuth(service.id, { hasLoginCookie: true, saw401: false });
    onStatus?.(`已登录 ${service.label || service.id}，正在刷新页面…`);
    void refreshServiceBoards(service.id);
  }, [updateServiceAuth, refreshServiceBoards, onStatus]);

  const handleFallbackRefresh = useCallback(service => {
    if (!service?.id) return;
    void refreshServiceBoards(service.id);
  }, [refreshServiceBoards]);

  const headerAction = useMemo(() => {
    if (!loginableServices.length) return null;
    if (loginableServices.length === 1) {
      const only = loginableServices[0];
      return (
        <Tooltip focusTrigger="always" hasHoverIndication={false} placement="below" alignment="center" content="登录服务账号">
          <ToolButton
            ref={loginButtonRef}
            label="登录服务账号"
            title={undefined}
            icon="LockKeyhole"
            data-testid="service-login-trigger"
            onClick={() => openLoginModal(only.id)}
          />
        </Tooltip>
      );
    }
    return (
      <DropdownMenu
        placement="below"
        alignment="end"
        presentation="popover"
        hasChevron={false}
        menuWidth={180}
        renderTrigger={props => (
          <Tooltip focusTrigger="always" hasHoverIndication={false} placement="below" alignment="center" content="登录服务账号">
            <ToolButton
              {...props}
              ref={mergeRefs(props.ref, loginButtonRef)}
              label="登录服务账号"
              title={undefined}
              icon="LockKeyhole"
              data-testid="service-login-trigger"
            />
          </Tooltip>
        )}
        items={loginableServices.map(service => ({
          id: service.id,
          label: service.label || service.id,
          onClick: () => openLoginModal(service.id),
        }))}
      />
    );
  }, [loginableServices, openLoginModal]);

  return {
    headerAction,
    loginButtonRef,
    guideOpen: Boolean(guideServiceId && !activeServiceId && loginableById.has(guideServiceId)),
    dismissGuide,
    activeService,
    activeServiceHasLoginCookie: activeService ? (authByService[activeService.id]?.hasLoginCookie ?? null) : null,
    closeLoginModal: useCallback(() => setActiveServiceId(null), []),
    handleLoginSuccess,
    handleFallbackRefresh,
    probeServiceAuth,
  };
}
