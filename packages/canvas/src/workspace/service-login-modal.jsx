// @ts-check
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { BRIDGE_CHANNEL, BRIDGE_HOST_TYPES, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { disposeQuietly } from '@miyoo/schema/errors';
import { projectUrl } from '../canvas/project-path.mjs';
import { PanelHeader as RawPanelHeader, PanelShell as RawPanelShell, SpotlightGuide as RawSpotlightGuide, ToolButton as RawToolButton } from '../ui';
import { Dialog as RawDialog, Tooltip } from '../ui/controls';
import { MOTION_PRESETS, getOverlayTransition, motion, useReducedMotion } from '../ui/motion';
import { ServiceLoginFooter } from './service-login-footer';
import {
  parseLoginFrameContextMessage,
  resolveModalLoginEntryUrl,
  shouldAutoCloseLogin,
} from './service-login-model.mjs';
import '../ui/service-login.css';

const PanelHeader = /** @type {import('react').ComponentType<any>} */ (RawPanelHeader);
const PanelShell = /** @type {import('react').ComponentType<any>} */ (RawPanelShell);
const SpotlightGuide = /** @type {import('react').ComponentType<any>} */ (RawSpotlightGuide);
const ToolButton = /** @type {import('react').ComponentType<any>} */ (RawToolButton);
const Dialog = /** @type {import('react').ComponentType<any>} */ (RawDialog);

/**
 * 服务级快捷登录内嵌弹窗
 * @param {{
 *   service: any,
 *   selectedBoard?: any,
 *   allBoards?: any,
 *   isPublicReview?: boolean,
 *   initialHasLoginCookie?: boolean | null,
 *   onClose?: (() => void) | null,
 *   onLoginSuccess?: ((service: any) => void) | null,
 *   onProbeServiceAuth?: ((serviceId: string) => Promise<any>) | null,
 *   onFallbackRefresh?: ((service: any) => void) | null,
 *   onSaveLoginConfig?: ((serviceId: string, patch: { loginPath?: string | null, loggedInCookie?: string | null }) => Promise<any>) | null,
 * }} props
 */
export function ServiceLoginModal({
  service,
  selectedBoard = null,
  allBoards = null,
  isPublicReview = false,
  initialHasLoginCookie = null,
  onClose,
  onLoginSuccess,
  onProbeServiceAuth,
  onFallbackRefresh,
  onSaveLoginConfig,
}) {
  const reduced = Boolean(useReducedMotion());
  /** @type {import('react').MutableRefObject<HTMLIFrameElement | null>} */
  const iframeRef = useRef(null);
  const stateRef = useRef({
    completed: false,
    interacted: false,
    previousCookie: initialHasLoginCookie,
    latestRoute: service?.loginPath ?? '',
  });
  const propsRef = useRef({ service, selectedBoard, allBoards, initialHasLoginCookie });
  propsRef.current = { service, selectedBoard, allBoards, initialHasLoginCookie };
  const serviceId = service?.id ?? null;
  const resolveEntry = (/** @type {any} */ svc = propsRef.current.service) => (
    svc ? resolveModalLoginEntryUrl(svc, { selectedBoard: propsRef.current.selectedBoard, allBoards: propsRef.current.allBoards }) : null
  );
  const [frameSession, setFrameSession] = useState(() => ({ serviceId, url: resolveEntry(service), tick: 0 }));
  const [latestRoute, setLatestRoute] = useState(service?.loginPath ?? '');
  const modalUrl = frameSession.serviceId === serviceId ? frameSession.url : resolveEntry(service);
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
    if (!service || stateRef.current.completed) return;
    stateRef.current.completed = true;
    onLoginSuccess?.(service);
  }, [service, onLoginSuccess]);

  useEffect(() => {
    const initAuth = propsRef.current.initialHasLoginCookie;
    const initialRoute = propsRef.current.service?.loginPath ?? '';
    stateRef.current = {
      completed: false,
      interacted: false,
      previousCookie: initAuth === true || initAuth === false ? initAuth : null,
      latestRoute: initialRoute,
    };
    setLatestRoute(initialRoute);
    setFrameSession(prev => (prev.serviceId === serviceId && prev.tick === 0 ? prev : { serviceId, url: resolveEntry(propsRef.current.service), tick: 0 }));
  }, [serviceId]);

  useEffect(() => {
    if (!service || !modalUrl) return undefined;
    /** @param {MessageEvent} event */
    const handleMessage = event => {
      if (event.source !== iframeRef.current?.contentWindow || event.origin !== service.proxyOrigin) return;
      const data = event.data;
      if (data?.channel !== BRIDGE_CHANNEL) return;
      const frameRelease = parseLoginFrameContextMessage(data, event.origin, service.proxyOrigin);
      if (frameRelease) {
        void disposeQuietly(fetch(projectUrl('/api/frame-context'), {
          method: 'POST',
          headers: { 'X-Miyoo-Frame': frameRelease.nonce, 'X-Miyoo-Origin': frameRelease.origin, 'X-Miyoo-Board': frameRelease.boardHeader },
        }));
        return;
      }
      if (stateRef.current.completed) return;
      if (data.type === BRIDGE_PAGE_TYPES.AUTH_STATE) {
        const hasLoginCookie = data.hasLoginCookie === true || data.hasLoginCookie === false ? data.hasLoginCookie : null;
        const route = typeof data.route === 'string' && data.route ? data.route : stateRef.current.latestRoute;
        stateRef.current.latestRoute = route;
        setLatestRoute(route);
        const prevCookie = stateRef.current.previousCookie;
        stateRef.current.previousCookie = hasLoginCookie;
        if (service.hasLoggedInCookieCheck && hasLoginCookie === false) stateRef.current.interacted = true;
        if (shouldAutoCloseLogin({ service, initialLoginPath: service.loginPath, currentRoute: route, hasLoginCookie, previousHasLoginCookie: prevCookie })) {
          completeOnce();
        }
      } else if (data.type === BRIDGE_PAGE_TYPES.LOGIN_ROUTE) {
        const route = typeof data.route === 'string' && data.route ? data.route : stateRef.current.latestRoute;
        stateRef.current.latestRoute = route;
        setLatestRoute(route);
        if (!service.hasLoggedInCookieCheck && shouldAutoCloseLogin({ service, initialLoginPath: service.loginPath, currentRoute: route, hasLoginCookie: null })) {
          completeOnce();
        }
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [service, modalUrl, completeOnce]);

  useEffect(() => {
    if (!service || !modalUrl) return undefined;
    const recheck = () => {
      if (stateRef.current.completed || (typeof document !== 'undefined' && document.hidden)) return;
      requestIframeAuthState();
      if (typeof onProbeServiceAuth !== 'function') return;
      void disposeQuietly(Promise.resolve(onProbeServiceAuth(service.id)).then(result => {
        if (stateRef.current.completed) return;
        const hasLoginCookie = result?.hasLoginCookie === true || result?.hasLoginCookie === false ? result.hasLoginCookie : null;
        if (hasLoginCookie === null) return;
        const prevCookie = stateRef.current.previousCookie;
        stateRef.current.previousCookie = hasLoginCookie;
        if (service.hasLoggedInCookieCheck && hasLoginCookie === false) stateRef.current.interacted = true;
        if (service.hasLoggedInCookieCheck && shouldAutoCloseLogin({ service, initialLoginPath: service.loginPath, currentRoute: stateRef.current.latestRoute, hasLoginCookie, previousHasLoginCookie: prevCookie })) {
          completeOnce();
        }
      }));
    };
    window.addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', recheck);
    return () => {
      window.removeEventListener('focus', recheck);
      document.removeEventListener('visibilitychange', recheck);
    };
  }, [service, modalUrl, requestIframeAuthState, onProbeServiceAuth, completeOnce]);

  if (!service || !modalUrl) return null;
  const handleClose = () => { if (!stateRef.current.completed && stateRef.current.interacted) onFallbackRefresh?.(service); onClose?.(); };
  const canSaveConfig = !isPublicReview && typeof onSaveLoginConfig === 'function';
  const dialogInitial = /** @type {any} */ (reduced ? { opacity: 0 } : { opacity: 1, ...MOTION_PRESETS.dialog.from });
  const dialogAnimate = /** @type {any} */ ({ opacity: 1, ...MOTION_PRESETS.dialog.to });
  const dialogTransition = /** @type {any} */ (getOverlayTransition(true, { reduced, pace: 'base' }));

  return (
    <Dialog isOpen onOpenChange={(/** @type {boolean} */ nextOpen) => { if (!nextOpen) handleClose(); }}
      purpose="info" width={432} maxHeight="85vh" padding={0} className="service-login-dialog"
      aria-label={`登录 ${serviceName}`} data-testid="service-login-modal">
      <motion.div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}
        initial={dialogInitial} animate={dialogAnimate} transition={dialogTransition}>
        <PanelShell bodyClassName="service-login-panel-body" header={(
          <PanelHeader title={`登录 · ${serviceName}`} onClose={null} actions={(<>
            <Tooltip focusTrigger="always" hasHoverIndication={false} placement="below" content="已登录，刷新画板">
              <ToolButton size={16} label="已登录，刷新画板" icon="Check" data-testid="service-login-done-refresh" onClick={completeOnce} />
            </Tooltip>
            <Tooltip focusTrigger="always" hasHoverIndication={false} placement="below" content="刷新登录页">
              <ToolButton size={16} label="刷新登录页" icon="RefreshCw" data-testid="service-login-refresh" onClick={() => { stateRef.current.interacted = true; setFrameSession(prev => ({ serviceId, url: resolveEntry(propsRef.current.service), tick: prev.tick + 1 })); }} />
            </Tooltip>
            <Tooltip focusTrigger="always" hasHoverIndication={false} placement="below" content="在新标签打开">
              <ToolButton size={16} label="在新标签打开" icon="ExternalLink" data-testid="service-login-open-tab" onClick={() => { stateRef.current.interacted = true; window.open(modalUrl, '_blank', 'noopener,noreferrer'); }} />
            </Tooltip>
            <Tooltip focusTrigger="always" hasHoverIndication={false} placement="below" content="关闭">
              <ToolButton size={16} label="关闭登录弹窗" icon="X" data-testid="service-login-close" onClick={handleClose} />
            </Tooltip>
          </>)} />
        )}>
          <div className="service-login-body">
            <iframe key={`${serviceId}:${frameSession.tick}`} ref={iframeRef} src={modalUrl} title={`登录 · ${serviceName}`}
              className="service-login-iframe" data-testid="service-login-iframe" allow="clipboard-read; clipboard-write"
              onLoad={() => { stateRef.current.interacted = true; requestIframeAuthState(); }} />
            {canSaveConfig && (
              <ServiceLoginFooter service={service} latestRoute={latestRoute} reduced={reduced}
                onComplete={completeOnce} onSaveLoginConfig={onSaveLoginConfig} />
            )}
          </div>
        </PanelShell>
      </motion.div>
    </Dialog>
  );
}

/** @param {{ login: any }} props */
export function ServiceLoginOverlay({ login }) {
  if (!login) return null;
  return <>
    <SpotlightGuide open={login.guideOpen} targetRef={login.loginButtonRef} message="登录服务账号以查看页面"
      onDismiss={login.dismissGuide} testId="service-login-guide" />
    {login.activeService && (
      <ServiceLoginModal service={login.activeService} selectedBoard={login.selectedBoard ?? null} allBoards={login.allBoards ?? null}
        isPublicReview={Boolean(login.isPublicReview)} initialHasLoginCookie={login.activeServiceHasLoginCookie ?? null}
        onClose={login.closeLoginModal} onLoginSuccess={login.handleLoginSuccess} onProbeServiceAuth={login.probeServiceAuth}
        onFallbackRefresh={login.handleFallbackRefresh} onSaveLoginConfig={login.saveServiceLoginConfig} />
    )}
  </>;
}
