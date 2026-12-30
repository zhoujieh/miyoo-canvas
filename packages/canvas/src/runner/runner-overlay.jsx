// @ts-check
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { disposeQuietly } from '@miyoo/schema/errors';
import { hasNavigatedAwayFromLogin } from '@miyoo/schema/service-login';
import {
  Button as RawButton,
  OverlayPortal as RawOverlayPortal,
  Text as RawText,
  canvasTheme,
} from '../ui/controls';
import { Glyph as RawGlyph } from '../ui/icons';
import { MOTION_DURATION, MOTION_EASE, motion, useReducedMotion } from '../ui/motion';
import {
  PageRecovery,
  subscribeAllBridgeInspections,
  useBoardBridges,
  useBridgeUpdates,
} from '../board/board-bridge';
import { imageUrl } from '../board/board-content-layers';
import { DeviceFrame } from '../board/device-frame';
import { NativeLiveContainer } from '../board/native-live-container';
import { projectUrl, withPageTokenHeaders } from '../canvas/project-path.mjs';
import { fetchServiceAuthState, subscribeBoardAuthRequired } from '../workspace/service-login-model.mjs';
import {
  NATIVE_PLATFORM_LABELS,
  RUNNER_VIRTUAL_BOARD_ID,
  buildRunnerBoardAndSource,
  buildRunnerFrameOverride,
  classifyRunnerSwitch,
  computeStageScale,
  discoverRunnerCapabilities,
  isRunnerOnLoginRoute,
  resolveInitialRunnerState,
  resolveRunnerEffectiveLogin,
} from './runner-model.mjs';
import { RunnerTopbar } from './runner-topbar';

const OverlayPortal = /** @type {import('react').ComponentType<any>} */ (RawOverlayPortal);
const Button = /** @type {import('react').ComponentType<any>} */ (RawButton);
const Text = /** @type {import('react').ComponentType<any>} */ (RawText);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);

const STAGE_PADDING_PX = 40;

/** @param {any} props */
function NativeSimulatorEmptyGuide({ platform, simStatus, loadingStatus, onRefreshStatus, onSwitchToWeb, hasWebFallback }) {
  const label = NATIVE_PLATFORM_LABELS[/** @type {keyof typeof NATIVE_PLATFORM_LABELS} */ (platform)] || platform;
  const platformStatus = simStatus?.[platform] ?? null;
  const devices = Array.isArray(platformStatus?.devices) ? platformStatus.devices : [];
  const availableText = devices.length > 0
    ? `已检测到 ${devices.length} 台本机 ${label} 模拟器（如 ${devices[0]?.name || devices[0]?.id}）`
    : (platform === 'harmony'
      ? '鸿蒙端侧预览需在项目配置 nativeApps.harmony 与 DevEco Previewer'
      : `暂未检测到可用的本机 ${label} 模拟器或应用标识`);

  return (
    <div className="runner-empty-guide" data-testid="runner-native-empty">
      <div className="runner-empty-icon">
        <Glyph name="Smartphone" size={28} />
      </div>
      <Text as="h3" className="runner-empty-title">{`${label} 端暂未配置应用标识`}</Text>
      <Text className="runner-empty-desc">{availableText}</Text>
      <Text className="runner-empty-hint">{`可在 canvas.json 或 profile.json 的 nativeApps.${platform} 中配置 bundleId / appId`}</Text>
      <div className="runner-empty-actions">
        <Button size="sm" variant="secondary" onClick={onRefreshStatus} isDisabled={loadingStatus}>
          {loadingStatus ? '正在检测…' : '重新检测模拟器'}
        </Button>
        {hasWebFallback && (
          <Button size="sm" variant="primary" onClick={onSwitchToWeb}>
            切到 H5 预览
          </Button>
        )}
      </div>
    </div>
  );
}

/** @param {any} props */
function RunnerStageContent({
  state, isPublicReview, hasNativeConfig, board, source, nativeTarget, nativePoster, nativeActionRef,
  simStatus, loadingSimStatus, onRefreshSimStatus, capabilities, onSwitchToWeb,
  runnerPagesRef, runnerBridges, frameOverride, frameReloadKey, adaptive, shellW, shellH, stageScale,
}) {
  const bezelStyle = /** @type {import('react').CSSProperties} */ ({
    width: shellW,
    height: shellH,
    '--board-radius': `${board?.device?.radius ?? 0}px`,
    '--board-outline-idle': 'var(--hairline-width)',
  });

  if (state.mode === 'native' && !isPublicReview) {
    if (!hasNativeConfig || !board) {
      return (
        <NativeSimulatorEmptyGuide
          platform={state.nativePlatform}
          simStatus={simStatus}
          loadingStatus={loadingSimStatus}
          onRefreshStatus={onRefreshSimStatus}
          hasWebFallback={capabilities.hasWeb || capabilities.hasMiniapp}
          onSwitchToWeb={onSwitchToWeb}
        />
      );
    }
    const posterUrl = nativePoster ? imageUrl(nativePoster) : null;
    return (
      <div className="runner-scale-wrapper" style={{ width: Math.round(shellW * stageScale), height: Math.round(shellH * stageScale) }}>
        <div className="runner-scale-inner" style={{ width: shellW, height: shellH, transform: stageScale < 1 ? `scale(${stageScale})` : undefined }}>
          <div className="board-surface runner-device-bezel" style={bezelStyle}>
            <div className="device-screen" data-device={board.device.kind} data-board-theme={board.theme} data-surface-kind="native-app" style={{ width: shellW, height: shellH }}>
              <NativeLiveContainer
                key={`${board.id}:${state.nativePlatform}`}
                board={board}
                posterUrl={posterUrl}
                rawSrc={nativePoster || ''}
                selected
                visible
                interactive
                mode="preview"
                isPublicReview={false}
                stageScale={stageScale}
                nativeTarget={nativeTarget}
                actionRef={nativeActionRef}
              />
            </div>
          </div>
        </div>
      </div>
    );
  }
  if (!board || !source) {
    if (state.mode === 'miniapp') {
      return (
        <div className="runner-empty-guide" data-testid="runner-miniapp-empty">
          <div className="runner-empty-icon"><Glyph name="Smartphone" size={28} /></div>
          <Text as="h3" className="runner-empty-title">暂未接入小程序预览服务</Text>
          <Text className="runner-empty-desc">可在 profile.json 绑定小程序预览服务或在画布接入小程序源</Text>
          {capabilities?.hasWeb && (
            <div className="runner-empty-actions">
              <Button size="sm" variant="primary" onClick={onSwitchToWeb}>
                切到 H5 预览
              </Button>
            </div>
          )}
        </div>
      );
    }
    const unboundIds = Array.isArray(capabilities?.unboundServiceIds) ? capabilities.unboundServiceIds : [];
    const hasUnbound = unboundIds.length > 0;
    return (
      <div className="runner-empty-guide" data-testid="runner-web-empty">
        <div className="runner-empty-icon"><Glyph name="MonitorSmartphone" size={28} /></div>
        <Text as="h3" className="runner-empty-title">
          {hasUnbound ? '本地开发服务尚未绑定' : '当前端暂无可预览内容'}
        </Text>
        <Text className="runner-empty-desc">
          {hasUnbound
            ? `当前画布引用的服务（${unboundIds.join('、')}）尚未绑定本地开发地址`
            : '请先绑定本地开发服务或添加对应画板后再体验'}
        </Text>
      </div>
    );
  }
  const frameEl = (
    <DeviceFrame
      board={board}
      source={source}
      display="live"
      interactive
      mode="preview"
      bridges={runnerBridges}
      isPublicReview={isPublicReview}
      selected
      visible
      frameOverride={frameOverride}
      disableSnapshots
      frameReloadKey={frameReloadKey}
      fillContainer={adaptive}
    />
  );
  return (
    <PageRecovery.Provider value={/** @type {any} */ (runnerPagesRef.current)}>
      <div
        className={adaptive ? 'runner-scale-wrapper runner-scale-wrapper--adaptive' : 'runner-scale-wrapper'}
        style={adaptive ? undefined : { width: Math.round(shellW * stageScale), height: Math.round(shellH * stageScale) }}
      >
        <div
          className={adaptive ? 'runner-scale-inner runner-scale-inner--adaptive' : 'runner-scale-inner'}
          style={adaptive ? undefined : { width: shellW, height: shellH, transform: stageScale < 1 ? `scale(${stageScale})` : undefined }}
        >
          {adaptive ? frameEl : (
            <div className="board-surface runner-device-bezel" style={bezelStyle}>
              {frameEl}
            </div>
          )}
        </div>
      </div>
    </PageRecovery.Provider>
  );
}

/**
 * 经 callback ref 追踪 OverlayPortal 异步挂载后的舞台真实宽高。
 */
function useRunnerStageSize() {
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

const AUTH_PROBE_TIMEOUT_MS = 1500;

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
function useRunnerAuthProbe({ mode, entry, service, runnerBridges, activeRoute, onAuthExpired }) {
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

  // 一旦从 loginPath 真实跳离，立即记录本会话已登录，切端重载或点首页不再被旧 Cookie 探测踢回登录页
  useEffect(() => {
    if (!serviceId || !entry?.loginPath || !activeRoute) return;
    if (hasLoginCookie === false && hasNavigatedAwayFromLogin(entry.loginPath, activeRoute)) {
      setSessionLogin(serviceId, true);
    }
  }, [serviceId, entry?.loginPath, activeRoute, hasLoginCookie, setSessionLogin]);

  // 收到真实 401 时，若服务配置了 loginPath 则回落登录页引导登录
  useEffect(() => {
    if (!runnerBridges || !serviceId || !entry?.loginPath) return undefined;
    return subscribeBoardAuthRequired(runnerBridges, (/** @type {string} */ boardId) => {
      if (boardId !== RUNNER_VIRTUAL_BOARD_ID) return;
      setSessionLogin(serviceId, false);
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
 * 多端体验独立全屏双引擎容器（经 OverlayPortal 挂载，物理隔离主画布桥接与状态）。
 * @param {{ open: boolean, data: any, model: any, previews?: any, isPublicReview?: boolean, onClose: () => void }} props
 */
export function MultiDeviceRunnerOverlay({ open, data, model, previews = null, isPublicReview = false, onClose }) {
  if (!open) return null;
  return <MultiDeviceRunnerSession data={data} model={model} previews={previews} isPublicReview={isPublicReview} onClose={onClose} />;
}

/** @param {any} props */
function MultiDeviceRunnerSession({ data, model, previews, isPublicReview, onClose }) {
  const reducedMotion = Boolean(useReducedMotion());
  const capabilities = useMemo(() => discoverRunnerCapabilities({ data, model, isPublicReview }), [data, model, isPublicReview]);
  const [state, setState] = useState(() => ({ ...resolveInitialRunnerState({ capabilities, isPublicReview }), reloadSeq: 0 }));
  const [simStatus, setSimStatus] = useState(/** @type {any} */ (null));
  const [loadingSimStatus, setLoadingSimStatus] = useState(false);

  const overlayRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const nativeActionRef = useRef(/** @type {any} */ (null));
  const runnerPagesRef = useRef(new Map());
  const { stageSize, setStageEl } = useRunnerStageSize();
  const runnerBridges = useBoardBridges({ isPublicReview });
  useBridgeUpdates(runnerBridges);

  const fetchSimulatorStatus = useCallback(() => {
    if (isPublicReview) return;
    setLoadingSimStatus(true);
    void disposeQuietly(
      fetch(projectUrl('/api/native-simulators/status'), { headers: withPageTokenHeaders() })
        .then(res => (res.ok ? res.json() : null))
        .then(payload => { if (payload?.ok) setSimStatus(payload.platforms ?? payload); })
        .finally(() => setLoadingSimStatus(false)),
    );
  }, [isPublicReview]);

  useEffect(() => {
    if (!isPublicReview && state.mode === 'native' && !simStatus) fetchSimulatorStatus();
  }, [isPublicReview, state.mode, simStatus, fetchSimulatorStatus]);

  useEffect(() => {
    const onKeyDown = (/** @type {KeyboardEvent} */ event) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        const targetEl = event.target instanceof Element ? event.target : null;
        const overlayPopupOpen = Boolean(
          overlayRef.current?.querySelector(
            '[aria-expanded="true"][role="combobox"], [aria-expanded="true"][aria-haspopup="listbox"], [aria-expanded="true"][aria-haspopup="menu"]',
          ),
        );
        const targetInVisiblePopup = Boolean(
          targetEl?.closest?.('[role="listbox"], [role="menu"], [popover]:popover-open'),
        );
        if (overlayPopupOpen || targetInVisiblePopup) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    const unsubBridge = subscribeAllBridgeInspections(runnerBridges, (/** @type {any} */ _b, /** @type {any} */ _f, /** @type {any} */ msg) => {
      if (msg?.type === BRIDGE_PAGE_TYPES.SHORTCUT && msg?.key === 'escape') onClose();
    });
    return () => { window.removeEventListener('keydown', onKeyDown, true); unsubBridge?.(); };
  }, [onClose, runnerBridges]);

  const activeEntry = useMemo(() => {
    if (state.mode === 'native') return null;
    const pool = state.mode === 'miniapp'
      ? capabilities.miniappEntries
      : (capabilities.webEntries.length > 0 ? capabilities.webEntries : capabilities.miniappEntries);
    return pool.find((/** @type {any} */ item) => item.id === state.entryId) ?? pool[0] ?? null;
  }, [state.mode, state.entryId, capabilities.miniappEntries, capabilities.webEntries]);
  const currentService = activeEntry?.serviceId ? (capabilities.serviceMap.get(activeEntry.serviceId) ?? null) : null;
  const activeFrame = runnerBridges.get(RUNNER_VIRTUAL_BOARD_ID);
  const activeRoute = typeof activeFrame?.state?.route === 'string' ? activeFrame.state.route : null;
  const triggerAuthExpiredReload = useCallback(() => {
    runnerPagesRef.current.clear();
    runnerBridges.clearStack(RUNNER_VIRTUAL_BOARD_ID);
    setState(p => ({ ...p, reloadSeq: (p.reloadSeq ?? 0) + 1 }));
  }, [runnerBridges]);
  const { probing: authProbing, hasLoginCookie, refreshAuth, setSessionLogin } = useRunnerAuthProbe({
    mode: state.mode,
    entry: activeEntry,
    service: currentService,
    runnerBridges,
    activeRoute,
    onAuthExpired: triggerAuthExpiredReload,
  });

  const { board, source, nativeTarget, appConfig, nativePoster, entry, adaptive } = useMemo(
    () => buildRunnerBoardAndSource({ state, capabilities, data, previews, stageSize, hasLoginCookie }),
    [state, capabilities, data, previews, stageSize, hasLoginCookie],
  );
  const frameOverride = useMemo(
    () => buildRunnerFrameOverride({
      mode: state.mode, h5Preset: state.h5Preset, tabletPreset: state.tabletPreset,
      orientation: state.orientation, serviceId: entry?.serviceId ?? null,
      serviceContainerKind: currentService?.container?.kind ?? null,
      entryHost: entry?.board?.context?.host ?? null,
    }),
    [state.mode, state.h5Preset, state.tabletPreset, state.orientation, entry?.serviceId, currentService?.container?.kind, entry?.board?.context?.host],
  );

  const prevReloadSeqRef = useRef(0);
  useEffect(() => {
    const seq = state.reloadSeq ?? 0;
    if (seq !== prevReloadSeqRef.current) {
      prevReloadSeqRef.current = seq;
      runnerBridges.clearStack(RUNNER_VIRTUAL_BOARD_ID);
    }
  }, [state.reloadSeq, runnerBridges]);

  const applyStateUpdate = useCallback((/** @type {(prev: any) => any} */ updater) => {
    setState(prev => {
      const next = updater(prev);
      const poolOf = (/** @type {string} */ m) => (m === 'miniapp'
        ? capabilities.miniappEntries
        : (capabilities.webEntries.length > 0 ? capabilities.webEntries : capabilities.miniappEntries));
      const pEntry = poolOf(prev.mode).find((/** @type {any} */ e) => e.id === prev.entryId) ?? poolOf(prev.mode)[0] ?? null;
      const nEntry = poolOf(next.mode).find((/** @type {any} */ e) => e.id === next.entryId) ?? poolOf(next.mode)[0] ?? null;
      const pSvc = pEntry?.serviceId ? capabilities.serviceMap.get(pEntry.serviceId) : null;
      const nSvc = nEntry?.serviceId ? capabilities.serviceMap.get(nEntry.serviceId) : null;
      const kind = classifyRunnerSwitch(
        { mode: prev.mode, entryId: pEntry?.id, serviceId: pEntry?.serviceId ?? null, serviceContainerKind: pSvc?.container?.kind ?? null },
        { mode: next.mode, entryId: nEntry?.id, serviceId: nEntry?.serviceId ?? null, serviceContainerKind: nSvc?.container?.kind ?? null },
      );
      if (kind === 'reload') {
        runnerPagesRef.current.clear();
        return { ...next, reloadSeq: (prev.reloadSeq ?? 0) + 1 };
      }
      return next;
    });
  }, [capabilities]);

  const handleHome = useCallback(() => {
    const onLoginPage = isRunnerOnLoginRoute({ entry: activeEntry, currentRoute: activeRoute }) || hasLoginCookie === false;
    if (onLoginPage && currentService?.id) {
      // 用户当前停留在登录页且主动点首页时，直接放行至 homePath 防死锁
      setSessionLogin(currentService.id, true);
      runnerPagesRef.current.clear();
      runnerBridges.clearStack(RUNNER_VIRTUAL_BOARD_ID);
      setState(p => ({ ...p, reloadSeq: (p.reloadSeq ?? 0) + 1 }));
      return;
    }
    void refreshAuth().finally(() => {
      runnerPagesRef.current.clear();
      runnerBridges.clearStack(RUNNER_VIRTUAL_BOARD_ID);
      setState(p => ({ ...p, reloadSeq: (p.reloadSeq ?? 0) + 1 }));
    });
  }, [activeEntry, activeRoute, hasLoginCookie, currentService?.id, setSessionLogin, refreshAuth, runnerBridges]);

  const shellW = board?.device?.w ?? 393;
  const shellH = board?.device?.h ?? 852;
  const stageScale = computeStageScale({
    availW: Math.max(240, stageSize.w - (adaptive ? 0 : STAGE_PADDING_PX)),
    availH: Math.max(240, stageSize.h - (adaptive ? 0 : STAGE_PADDING_PX)),
    shellW, shellH, adaptive,
  });
  const stackState = runnerBridges.getStack(RUNNER_VIRTUAL_BOARD_ID);
  const hasNativeConfig = Boolean(appConfig && (appConfig.bundleId || appConfig.appId || appConfig.entryScheme || appConfig.entryRoute));
  const showingDeviceShell = state.mode === 'native'
    ? (!isPublicReview && hasNativeConfig && Boolean(board))
    : Boolean(board && source);
  const topbarStageScale = showingDeviceShell ? stageScale : 1;
  const hostTag = state.mode === 'pc' ? 'pc' : (state.mode === 'miniapp' ? 'miniapp' : (currentService?.container?.kind === 'app' ? 'app' : 'browser'));

  return (
    <OverlayPortal theme={canvasTheme}>
      <motion.div
        ref={overlayRef}
        className="runner-overlay"
        data-testid="multi-device-runner-overlay"
        data-runner-mode={state.mode}
        role="dialog"
        aria-modal="true"
        aria-label="多端体验"
        initial={reducedMotion ? { opacity: 1 } : { y: 10 }}
        animate={{ y: 0, opacity: 1 }}
        transition={reducedMotion ? { duration: MOTION_DURATION.reduced } : { duration: MOTION_DURATION.base, ease: MOTION_EASE.out }}
      >
        <RunnerTopbar
          state={state}
          capabilities={capabilities}
          isPublicReview={isPublicReview}
          canGoBack={Boolean(activeFrame?.canGoBack || (stackState && stackState.depth > 1))}
          canGoForward={Boolean(activeFrame?.canGoForward)}
          stageScale={topbarStageScale}
          onBack={() => runnerBridges.back(RUNNER_VIRTUAL_BOARD_ID)}
          onForward={() => runnerBridges.forward(RUNNER_VIRTUAL_BOARD_ID)}
          onReload={() => { const f = runnerBridges.get(RUNNER_VIRTUAL_BOARD_ID); if (f) f.reload(); else setState(p => ({ ...p, reloadSeq: (p.reloadSeq ?? 0) + 1 })); }}
          onHome={handleHome}
          onNativeBack={() => nativeActionRef.current?.sendSwipeBack?.()}
          onNativeHome={() => nativeActionRef.current?.sendKey?.('Home')}
          onNativeReload={() => nativeActionRef.current?.reload?.()}
          onChangeMode={(/** @type {string} */ m) => applyStateUpdate(p => ({ ...p, mode: m }))}
          onChangeNativePlatform={(/** @type {string} */ pf) => applyStateUpdate(p => ({ ...p, nativePlatform: pf }))}
          onChangeEntry={(/** @type {string} */ id) => applyStateUpdate(p => ({ ...p, entryId: id }))}
          onChangeH5Preset={(/** @type {string} */ h5Preset) => applyStateUpdate(p => ({ ...p, h5Preset }))}
          onChangeTabletPreset={(/** @type {string} */ tabletPreset) => applyStateUpdate(p => ({ ...p, tabletPreset }))}
          onToggleOrientation={() => applyStateUpdate(p => ({ ...p, orientation: p.orientation === 'landscape' ? 'portrait' : 'landscape' }))}
          onClose={onClose}
        />
        <div ref={setStageEl} className={adaptive ? 'runner-stage runner-stage--adaptive' : 'runner-stage'} data-testid="runner-stage">
          {authProbing ? null : (
            <RunnerStageContent
              state={state}
              isPublicReview={isPublicReview}
              hasNativeConfig={hasNativeConfig}
              board={board}
              source={source}
              nativeTarget={nativeTarget}
              nativePoster={nativePoster}
              nativeActionRef={nativeActionRef}
              simStatus={simStatus}
              loadingSimStatus={loadingSimStatus}
              onRefreshSimStatus={fetchSimulatorStatus}
              capabilities={capabilities}
              onSwitchToWeb={() => applyStateUpdate(p => ({ ...p, mode: p.mode === 'miniapp' ? 'h5' : (capabilities.hasMiniapp ? 'miniapp' : 'h5') }))}
              runnerPagesRef={runnerPagesRef}
              runnerBridges={runnerBridges}
              frameOverride={frameOverride}
              frameReloadKey={`${state.reloadSeq ?? 0}:${hostTag}:${entry?.id ?? ''}`}
              adaptive={adaptive}
              shellW={shellW}
              shellH={shellH}
              stageScale={stageScale}
            />
          )}
        </div>
      </motion.div>
    </OverlayPortal>
  );
}
