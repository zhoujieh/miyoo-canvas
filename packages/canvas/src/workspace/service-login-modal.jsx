import React, { useCallback, useEffect, useRef, useState } from 'react';
import { BRIDGE_CHANNEL, BRIDGE_HOST_TYPES, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { projectUrl } from '../canvas/project-path.mjs';
import { PanelHeader, PanelShell, SpotlightGuide, ToolButton } from '../ui';
import { Dialog, Tooltip } from '../ui/controls';
import { MOTION_PRESETS, getOverlayTransition, motion, useReducedMotion } from '../ui/motion';
import {
  buildServiceLoginUrl,
  parseLoginFrameContextMessage,
  shouldAutoCloseLogin,
} from './service-login-model.mjs';
import '../ui/service-login.css';

/**
 * 服务级快捷登录内嵌弹窗：
 * - 居中毛玻璃小窗（432px × min(720px, 85vh)），直嵌 proxyOrigin + loginPath，留足图形/滑块验证码空间；
 * - 顶栏极简：标题 + 刷新 / 在新标签打开（兜底禁嵌 X-Frame-Options） / 关闭；
 * - 响应 board-request / nested-release 放行 frame-context 握手，避免首帧白屏卡顿 3.5s；
 * - 防验证码与残留旧 Cookie 误关窗：Cookie 模式仅在 false -> true 或路由已跳离 loginPath 时自动关闭并刷新；
 * - 支持「在新标签打开」后切回画布标签页（visibilitychange / focus）按基线复查并完成联动收口。
 */
export function ServiceLoginModal({
  service,
  initialHasLoginCookie = null,
  onClose,
  onLoginSuccess,
  onProbeServiceAuth,
  onFallbackRefresh,
}) {
  const reduced = Boolean(useReducedMotion());
  const iframeRef = useRef(null);
  const completedRef = useRef(false);
  const interactedRef = useRef(false);
  const initialAuthRef = useRef(initialHasLoginCookie);
  initialAuthRef.current = initialHasLoginCookie;
  const previousCookieRef = useRef(initialHasLoginCookie);
  const latestRouteRef = useRef(service?.loginPath ?? '');
  const [reloadTick, setReloadTick] = useState(0);

  const loginUrl = service ? buildServiceLoginUrl(service) : null;
  const serviceName = service?.label || service?.id || '';

  const requestIframeAuthState = useCallback(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win || !service?.proxyOrigin) return;
    try {
      win.postMessage({ channel: BRIDGE_CHANNEL, type: BRIDGE_HOST_TYPES.REQUEST_AUTH_STATE }, service.proxyOrigin);
    } catch {
      // 跨域禁嵌或窗口卸载期间静默跳过。
    }
  }, [service?.proxyOrigin]);

  const completeOnce = useCallback(() => {
    if (!service || completedRef.current) return;
    completedRef.current = true;
    onLoginSuccess?.(service);
  }, [service, onLoginSuccess]);

  useEffect(() => {
    completedRef.current = false;
    interactedRef.current = false;
    previousCookieRef.current = initialAuthRef.current === true || initialAuthRef.current === false
      ? initialAuthRef.current
      : null;
    latestRouteRef.current = service?.loginPath ?? '';
    setReloadTick(0);
  }, [service?.id, service?.loginPath]);

  useEffect(() => {
    if (!service || !loginUrl) return undefined;
    const handleMessage = event => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      if (event.origin !== service.proxyOrigin) return;
      const data = event.data;
      if (data?.channel !== BRIDGE_CHANNEL) return;
      const frameRelease = parseLoginFrameContextMessage(data, event.origin, service.proxyOrigin);
      if (frameRelease) {
        void fetch(projectUrl('/api/frame-context'), {
          method: 'POST',
          headers: {
            'X-Miyoo-Frame': frameRelease.nonce,
            'X-Miyoo-Origin': frameRelease.origin,
            'X-Miyoo-Board': frameRelease.boardHeader,
          },
        }).catch(() => {});
        return;
      }
      if (completedRef.current) return;
      if (data.type === BRIDGE_PAGE_TYPES.AUTH_STATE) {
        const hasLoginCookie = data.hasLoginCookie === true || data.hasLoginCookie === false
          ? data.hasLoginCookie
          : null;
        const route = typeof data.route === 'string' && data.route ? data.route : latestRouteRef.current;
        latestRouteRef.current = route;
        const prevCookie = previousCookieRef.current;
        previousCookieRef.current = hasLoginCookie;
        if (service.hasLoggedInCookieCheck && hasLoginCookie === false) {
          interactedRef.current = true;
        }
        if (shouldAutoCloseLogin({
          service,
          initialLoginPath: service.loginPath,
          currentRoute: route,
          hasLoginCookie,
          previousHasLoginCookie: prevCookie,
        })) {
          completeOnce();
        }
      } else if (data.type === BRIDGE_PAGE_TYPES.LOGIN_ROUTE) {
        const route = typeof data.route === 'string' && data.route ? data.route : latestRouteRef.current;
        latestRouteRef.current = route;
        if (!service.hasLoggedInCookieCheck && shouldAutoCloseLogin({
          service,
          initialLoginPath: service.loginPath,
          currentRoute: route,
          hasLoginCookie: null,
        })) {
          completeOnce();
        }
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [service, loginUrl, completeOnce]);

  useEffect(() => {
    if (!service || !loginUrl) return undefined;
    const recheck = () => {
      if (completedRef.current) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      requestIframeAuthState();
      if (typeof onProbeServiceAuth === 'function') {
        void Promise.resolve(onProbeServiceAuth(service.id)).then(result => {
          if (completedRef.current) return;
          const hasLoginCookie = result?.hasLoginCookie === true || result?.hasLoginCookie === false
            ? result.hasLoginCookie
            : null;
          if (hasLoginCookie === null) return;
          const prevCookie = previousCookieRef.current;
          previousCookieRef.current = hasLoginCookie;
          if (service.hasLoggedInCookieCheck && hasLoginCookie === false) {
            interactedRef.current = true;
          }
          if (service.hasLoggedInCookieCheck && shouldAutoCloseLogin({
            service,
            initialLoginPath: service.loginPath,
            currentRoute: latestRouteRef.current,
            hasLoginCookie,
            previousHasLoginCookie: prevCookie,
          })) {
            completeOnce();
          }
        }).catch(() => {});
      }
    };
    window.addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', recheck);
    return () => {
      window.removeEventListener('focus', recheck);
      document.removeEventListener('visibilitychange', recheck);
    };
  }, [service, loginUrl, requestIframeAuthState, onProbeServiceAuth, completeOnce]);

  if (!service || !loginUrl) return null;

  const handleClose = () => {
    if (!completedRef.current && interactedRef.current) {
      onFallbackRefresh?.(service);
    }
    onClose?.();
  };

  const handleRefresh = () => {
    interactedRef.current = true;
    setReloadTick(tick => tick + 1);
  };

  const handleOpenNewTab = () => {
    interactedRef.current = true;
    window.open(loginUrl, '_blank', 'noopener,noreferrer');
  };

  const dialogInitial = reduced ? { opacity: 0 } : { opacity: 1, ...MOTION_PRESETS.dialog.from };
  const dialogAnimate = { opacity: 1, ...MOTION_PRESETS.dialog.to };
  const dialogTransition = getOverlayTransition(true, { reduced, pace: 'base' });

  return (
    <Dialog
      isOpen
      onOpenChange={nextOpen => { if (!nextOpen) handleClose(); }}
      purpose="info"
      width={432}
      maxHeight="85vh"
      padding={0}
      className="service-login-dialog"
      aria-label={`登录 ${serviceName}`}
      data-testid="service-login-modal"
    >
      <motion.div
        style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}
        initial={dialogInitial}
        animate={dialogAnimate}
        transition={dialogTransition}
      >
        <PanelShell
          bodyClassName="service-login-panel-body"
          header={(
            <PanelHeader
              title={`登录 · ${serviceName}`}
              onClose={null}
              actions={(
                <>
                  <Tooltip focusTrigger="always" hasHoverIndication={false} placement="below" content="刷新登录页">
                    <ToolButton
                      size={16}
                      label="刷新登录页"
                      icon="RefreshCw"
                      data-testid="service-login-refresh"
                      onClick={handleRefresh}
                    />
                  </Tooltip>
                  <Tooltip focusTrigger="always" hasHoverIndication={false} placement="below" content="在新标签打开">
                    <ToolButton
                      size={16}
                      label="在新标签打开"
                      icon="ExternalLink"
                      data-testid="service-login-open-tab"
                      onClick={handleOpenNewTab}
                    />
                  </Tooltip>
                  <Tooltip focusTrigger="always" hasHoverIndication={false} placement="below" content="关闭">
                    <ToolButton
                      size={16}
                      label="关闭登录弹窗"
                      icon="X"
                      data-testid="service-login-close"
                      onClick={handleClose}
                    />
                  </Tooltip>
                </>
              )}
            />
          )}
        >
          <div className="service-login-body">
            <iframe
              key={`${service.id}:${reloadTick}`}
              ref={iframeRef}
              src={loginUrl}
              title={`登录 · ${serviceName}`}
              className="service-login-iframe"
              data-testid="service-login-iframe"
              allow="clipboard-read; clipboard-write"
              onLoad={() => {
                interactedRef.current = true;
                requestIframeAuthState();
              }}
            />
          </div>
        </PanelShell>
      </motion.div>
    </Dialog>
  );
}

export function ServiceLoginOverlay({ login }) {
  if (!login) return null;
  return <>
    <SpotlightGuide
      open={login.guideOpen}
      targetRef={login.loginButtonRef}
      message="登录服务账号以查看页面"
      onDismiss={login.dismissGuide}
      testId="service-login-guide"
    />
    {login.activeService && (
      <ServiceLoginModal
        service={login.activeService}
        initialHasLoginCookie={login.activeServiceHasLoginCookie ?? null}
        onClose={login.closeLoginModal}
        onLoginSuccess={login.handleLoginSuccess}
        onProbeServiceAuth={login.probeServiceAuth}
        onFallbackRefresh={login.handleFallbackRefresh}
      />
    )}
  </>;
}
