// @ts-check
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { disposeQuietly } from '@miyoo/schema/errors';
import { requestJsonResponse } from '../lib/request-json.mjs';
import { MOTION_DURATION, MOTION_EASE, motion, useReducedMotion } from '../ui/motion';
import {
  subscribeAllBridgeInspections,
  useBoardBridges,
  useBridgeUpdates,
} from '../board/board-bridge';
import {
  RUNNER_VIRTUAL_BOARD_ID,
  buildRunnerBoardAndSource,
  buildRunnerFrameOverride,
  classifyRunnerSwitch,
  computeStageScale,
  discoverRunnerCapabilities,
  isRunnerOnLoginRoute,
  resolveInitialRunnerState,
} from './runner-model.mjs';
import { RunnerTopbar } from './runner-topbar';
import { RunnerStageContent } from './runner-stage-content';
import {
  RunnerChatPane,
  buildRunnerChatContextEnvelope,
  formatRunnerContextSummary,
} from './runner-chat-pane';
import { useRunnerAuthProbe, useRunnerFrozenStartPath, useRunnerStageSize } from './use-runner-session';

const STAGE_PADDING_PX = 40;

/** @param {any} capabilities @param {any} prev @param {any} next */
function shouldReloadOnRunnerSwitch(capabilities, prev, next) {
  const poolOf = (/** @type {string} */ m) => (m === 'miniapp'
    ? capabilities.miniappEntries
    : (capabilities.webEntries.length > 0 ? capabilities.webEntries : capabilities.miniappEntries));
  const pEntry = poolOf(prev.mode).find((/** @type {any} */ e) => e.id === prev.entryId) ?? poolOf(prev.mode)[0] ?? null;
  const nEntry = poolOf(next.mode).find((/** @type {any} */ e) => e.id === next.entryId) ?? poolOf(next.mode)[0] ?? null;
  const pSvc = pEntry?.serviceId ? capabilities.serviceMap.get(pEntry.serviceId) : null;
  const nSvc = nEntry?.serviceId ? capabilities.serviceMap.get(nEntry.serviceId) : null;
  return classifyRunnerSwitch(
    { mode: prev.mode, entryId: pEntry?.id, serviceId: pEntry?.serviceId ?? null, serviceContainerKind: pSvc?.container?.kind ?? null },
    { mode: next.mode, entryId: nEntry?.id, serviceId: nEntry?.serviceId ?? null, serviceContainerKind: nSvc?.container?.kind ?? null },
  ) === 'reload';
}

/** @param {any} params */
function bindRunnerEscapeClose({ overlayRef, runnerBridges, onClose }) {
  const onKeyDown = (/** @type {KeyboardEvent} */ event) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    const targetEl = event.target instanceof Element ? event.target : null;
    const overlayPopupOpen = Boolean(
      overlayRef.current?.querySelector(
        '[aria-expanded="true"][role="combobox"], [aria-expanded="true"][aria-haspopup="listbox"], [aria-expanded="true"][aria-haspopup="menu"]',
      ),
    );
    const targetInVisiblePopup = Boolean(targetEl?.closest?.('[role="listbox"], [role="menu"], [role="dialog"], [popover]:popover-open, [data-agent-picker-popover]'));
    const targetInEditable = Boolean(targetEl?.closest?.('input, textarea, [contenteditable="true"]'));
    const externalDialogOpen = Boolean(document.querySelector('[role="dialog"][aria-modal="true"], [data-agent-picker-popover]:not([data-motion-exit])'));
    if (overlayPopupOpen || targetInVisiblePopup || targetInEditable || externalDialogOpen) return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
  };
  window.addEventListener('keydown', onKeyDown, true);
  const unsubBridge = subscribeAllBridgeInspections(runnerBridges, (/** @type {any} */ _b, /** @type {any} */ _f, /** @type {any} */ msg) => {
    if (msg?.type === BRIDGE_PAGE_TYPES.SHORTCUT && msg?.key === 'escape') onClose();
  });
  return () => {
    window.removeEventListener('keydown', onKeyDown, true);
    unsubBridge?.();
  };
}

/**
 * 多端体验右栏画布区内嵌双引擎容器（挂载在 .workspace-unified-card 内，保留左侧边栏可见可交互，物理隔离主画布桥接与状态）。
 * @param {{
 *   open: boolean,
 *   data: any,
 *   model: any,
 *   previews?: any,
 *   isPublicReview?: boolean,
 *   canCollaborateAgent?: boolean,
 *   collab?: any,
 *   storage?: any,
 *   onClose: () => void,
 * }} props
 */
export function MultiDeviceRunnerOverlay({
  open,
  data,
  model,
  previews = null,
  isPublicReview = false,
  canCollaborateAgent = false,
  collab = null,
  storage = null,
  onClose,
}) {
  if (!open) return null;
  return (
    <MultiDeviceRunnerSession
      data={data}
      model={model}
      previews={previews}
      isPublicReview={isPublicReview}
      canCollaborateAgent={canCollaborateAgent}
      collab={collab}
      storage={storage}
      onClose={onClose}
    />
  );
}

/** @param {any} state @param {any} capabilities */
function resolveRunnerActiveEntry(state, capabilities) {
  if (state.mode === 'native') return null;
  const pool = state.mode === 'miniapp'
    ? capabilities.miniappEntries
    : (capabilities.webEntries.length > 0 ? capabilities.webEntries : capabilities.miniappEntries);
  return pool.find((/** @type {any} */ item) => item.id === state.entryId) ?? pool[0] ?? null;
}

/** @param {any} params */
function deriveRunnerChatContext({ state, entry, activeRoute, frozenStartPath, board, shellW, shellH, appConfig, hasLoginCookie }) {
  const deviceLabel = board?.device?.label
    || (state.mode === 'tablet' ? state.tabletPreset : (state.mode === 'h5' ? state.h5Preset : null));
  const nativeApp = state.mode === 'native' && appConfig
    ? { bundleId: appConfig.bundleId, appId: appConfig.appId, entryRoute: appConfig.entryRoute, entryScheme: appConfig.entryScheme }
    : null;
  const authState = hasLoginCookie === true ? 'logged-in' : (hasLoginCookie === false ? 'login-required' : null);
  return buildRunnerChatContextEnvelope({
    mode: state.mode,
    nativePlatform: state.nativePlatform,
    entryLabel: entry?.label ?? '',
    serviceId: entry?.serviceId ?? null,
    route: activeRoute,
    startPath: frozenStartPath || entry?.startPath || null,
    deviceLabel,
    shellW,
    shellH,
    orientation: state.orientation,
    nativeApp,
    authState,
  });
}

/** @param {any} simStatus @param {any} state */
function resolveNativeDeviceSelection(simStatus, state) {
  const platform = state?.nativePlatform || 'ios';
  const info = simStatus?.[platform] ?? null;
  const rawList = Array.isArray(info?.availableDevices) && info.availableDevices.length > 0
    ? info.availableDevices
    : (Array.isArray(info?.devices) ? info.devices : []);
  const options = rawList
    .filter((/** @type {any} */ d) => d && typeof d.id === 'string' && d.id)
    .map((/** @type {any} */ d) => {
      const booted = String(d.state || '').toLowerCase() === 'booted' || String(d.state || '').toLowerCase() === 'device';
      const baseName = d.name || d.id;
      return { value: d.id, label: booted ? `${baseName} · 已开机` : baseName, raw: d };
    });
  const savedId = state?.nativeDeviceByPlatform?.[platform] || '';
  const selectedOpt = (savedId ? options.find((/** @type {any} */ o) => o.value === savedId) : null) ?? options[0] ?? null;
  return {
    nativeDeviceOptions: options.map((/** @type {any} */ o) => ({ value: o.value, label: o.label })),
    selectedNativeDeviceId: selectedOpt?.value || '',
    selectedNativeDevice: selectedOpt?.raw ?? null,
  };
}

/** @param {any} props */
function renderRunnerSessionView({
  overlayRef, reducedMotion, state, capabilities, isPublicReview, activeFrame, stackState,
  showingDeviceShell, stageScale, runnerBridges, setState, handleHome, nativeActionRef,
  applyStateUpdate, onClose, setStageEl, adaptive, authProbing, hasNativeConfig, board,
  source, nativeTarget, nativePoster, simStatus, loadingSimStatus, fetchSimulatorStatus,
  runnerPagesRef, frameOverride, hostTag, entry, shellW, shellH,
  nativeDeviceOptions, selectedNativeDeviceId, onChangeNativeDevice,
  canCollaborateAgent, chatOpen, chatResizing, onToggleChat, onChatResizingChange, collab, storage, chatContextEnvelope, chatContextSummary,
}) {
  const showChatFeature = !isPublicReview && Boolean(canCollaborateAgent);
  return (
    <motion.div
      ref={overlayRef} className="runner-overlay" data-testid="multi-device-runner-overlay" data-runner-mode={state.mode}
      role="region" aria-label="多端体验"
      initial={reducedMotion ? { opacity: 1 } : { y: 10 }} animate={{ y: 0, opacity: 1 }}
      transition={reducedMotion ? { duration: MOTION_DURATION.reduced } : { duration: MOTION_DURATION.base, ease: MOTION_EASE.out }}
    >
      <RunnerTopbar
        state={state} capabilities={capabilities} isPublicReview={isPublicReview}
        canGoBack={Boolean(activeFrame?.canGoBack || (stackState && stackState.depth > 1))}
        canGoForward={Boolean(activeFrame?.canGoForward)} stageScale={showingDeviceShell ? stageScale : 1}
        onBack={() => runnerBridges.back(RUNNER_VIRTUAL_BOARD_ID)} onForward={() => runnerBridges.forward(RUNNER_VIRTUAL_BOARD_ID)}
        onReload={() => { const f = runnerBridges.get(RUNNER_VIRTUAL_BOARD_ID); if (f) f.reload(); else setState((/** @type {any} */ p) => ({ ...p, reloadSeq: (p.reloadSeq ?? 0) + 1 })); }}
        onHome={handleHome} onNativeBack={() => nativeActionRef.current?.sendSwipeBack?.()}
        onNativeHome={() => nativeActionRef.current?.sendKey?.('Home')} onNativeReload={() => nativeActionRef.current?.reload?.()}
        onChangeMode={(/** @type {string} */ m) => applyStateUpdate((/** @type {any} */ p) => ({ ...p, mode: m }))}
        onChangeNativePlatform={(/** @type {string} */ pf) => applyStateUpdate((/** @type {any} */ p) => ({ ...p, nativePlatform: pf }))}
        nativeDeviceOptions={nativeDeviceOptions}
        selectedNativeDeviceId={selectedNativeDeviceId}
        onChangeNativeDevice={onChangeNativeDevice}
        onChangeEntry={(/** @type {string} */ id) => applyStateUpdate((/** @type {any} */ p) => ({ ...p, entryId: id }))}
        onChangeH5Preset={(/** @type {string} */ h5Preset) => applyStateUpdate((/** @type {any} */ p) => ({ ...p, h5Preset }))}
        onChangeTabletPreset={(/** @type {string} */ tabletPreset) => applyStateUpdate((/** @type {any} */ p) => ({ ...p, tabletPreset }))}
        onToggleOrientation={() => applyStateUpdate((/** @type {any} */ p) => ({ ...p, orientation: p.orientation === 'landscape' ? 'portrait' : 'landscape' }))}
        showChatToggle={showChatFeature}
        chatOpen={chatOpen}
        onToggleChat={onToggleChat}
        onClose={onClose}
      />
      <div
        className="runner-body"
        data-testid="runner-body"
        data-chat-open={showChatFeature && chatOpen ? 'true' : 'false'}
        data-chat-resizing={chatResizing ? 'true' : undefined}
      >
        <div ref={setStageEl} className={adaptive ? 'runner-stage runner-stage--adaptive' : 'runner-stage'} data-testid="runner-stage">
          {!authProbing && (
            <RunnerStageContent
              state={state} isPublicReview={isPublicReview} hasNativeConfig={hasNativeConfig} board={board} source={source}
              nativeTarget={nativeTarget} nativePoster={nativePoster} nativeActionRef={nativeActionRef}
              simStatus={simStatus} loadingSimStatus={loadingSimStatus} onRefreshSimStatus={fetchSimulatorStatus}
              capabilities={capabilities}
              onSwitchToWeb={() => applyStateUpdate((/** @type {any} */ p) => ({ ...p, mode: p.mode === 'miniapp' ? 'h5' : (capabilities.hasMiniapp ? 'miniapp' : 'h5') }))}
              runnerPagesRef={runnerPagesRef} runnerBridges={runnerBridges} frameOverride={frameOverride}
              frameReloadKey={`${state.reloadSeq ?? 0}:${hostTag}:${entry?.id ?? ''}`}
              adaptive={adaptive} shellW={shellW} shellH={shellH} stageScale={stageScale}
            />
          )}
        </div>
        {showChatFeature && chatOpen && (
          <RunnerChatPane
            contextEnvelope={chatContextEnvelope}
            contextSummary={chatContextSummary}
            isPublicReview={isPublicReview}
            canCollaborateAgent={canCollaborateAgent}
            collab={collab}
            storage={storage}
            onResizingChange={onChatResizingChange}
          />
        )}
      </div>
    </motion.div>
  );
}

/** @param {any} props */
function MultiDeviceRunnerSession({ data, model, previews, isPublicReview, canCollaborateAgent, collab, storage, onClose }) {
  const reducedMotion = Boolean(useReducedMotion());
  const capabilities = useMemo(() => discoverRunnerCapabilities({ data, model, isPublicReview }), [data, model, isPublicReview]);
  const [state, setState] = useState(() => ({ ...resolveInitialRunnerState({ capabilities, isPublicReview }), reloadSeq: 0 }));
  const [simStatus, setSimStatus] = useState(/** @type {any} */ (null));
  const [loadingSimStatus, setLoadingSimStatus] = useState(false);
  const [chatUiState, setChatUiState] = useState({ open: true, resizing: false });

  const overlayRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const nativeActionRef = useRef(/** @type {any} */ (null));
  const runnerPagesRef = useRef(new Map());
  const prevReloadSeqRef = useRef(0);
  const { stageSize, setStageEl } = useRunnerStageSize();
  const runnerBridges = useBoardBridges({ isPublicReview });
  useBridgeUpdates(runnerBridges);

  const fetchSimulatorStatus = useCallback(() => {
    if (isPublicReview) return;
    setLoadingSimStatus(true);
    void disposeQuietly(
      requestJsonResponse('/api/native-simulators/status', { method: 'GET', withPageToken: true })
        .then(({ ok, payload }) => { if (ok && payload?.ok) setSimStatus(payload.platforms ?? payload); })
        .finally(() => setLoadingSimStatus(false)),
    );
  }, [isPublicReview]);

  useEffect(() => {
    if (!isPublicReview && state.mode === 'native' && !simStatus) fetchSimulatorStatus();
  }, [isPublicReview, state.mode, simStatus, fetchSimulatorStatus]);

  useEffect(() => bindRunnerEscapeClose({ overlayRef, runnerBridges, onClose }), [onClose, runnerBridges]);

  useEffect(() => {
    const seq = state.reloadSeq ?? 0;
    if (seq !== prevReloadSeqRef.current) {
      prevReloadSeqRef.current = seq;
      runnerBridges.clearStack(RUNNER_VIRTUAL_BOARD_ID);
    }
  }, [state.reloadSeq, runnerBridges]);

  const activeEntry = useMemo(() => resolveRunnerActiveEntry(state, capabilities), [state, capabilities]);
  const currentService = activeEntry?.serviceId ? (capabilities.serviceMap.get(activeEntry.serviceId) ?? null) : null;
  const activeFrame = runnerBridges.get(RUNNER_VIRTUAL_BOARD_ID);
  const activeRoute = typeof activeFrame?.state?.route === 'string' ? activeFrame.state.route : null;

  const triggerReload = useCallback(() => {
    runnerPagesRef.current.clear();
    runnerBridges.clearStack(RUNNER_VIRTUAL_BOARD_ID);
    setState(p => ({ ...p, reloadSeq: (p.reloadSeq ?? 0) + 1 }));
  }, [runnerBridges]);

  const { probing: authProbing, hasLoginCookie, refreshAuth, setSessionLogin } = useRunnerAuthProbe({
    mode: state.mode, entry: activeEntry, service: currentService, runnerBridges, activeRoute, onAuthExpired: triggerReload,
  });

  const hostTag = state.mode === 'pc' ? 'pc' : (state.mode === 'miniapp' ? 'miniapp' : (currentService?.container?.kind === 'app' ? 'app' : 'browser'));
  const runnerSessionKey = activeEntry ? `${activeEntry.id}:${hostTag}:${state.reloadSeq ?? 0}` : '';
  const frozenStartPath = useRunnerFrozenStartPath({
    sessionKey: runnerSessionKey, entry: activeEntry, hasLoginCookie, probing: authProbing,
  });

  const { nativeDeviceOptions, selectedNativeDeviceId, selectedNativeDevice } = useMemo(
    () => resolveNativeDeviceSelection(simStatus, state),
    [simStatus, state],
  );
  const { board, source, nativeTarget, appConfig, nativePoster, entry, adaptive } = useMemo(
    () => buildRunnerBoardAndSource({ state, capabilities, data, previews, stageSize, hasLoginCookie, startPathOverride: frozenStartPath, selectedNativeDevice }),
    [state, capabilities, data, previews, stageSize, hasLoginCookie, frozenStartPath, selectedNativeDevice],
  );
  const frameOverride = useMemo(
    () => buildRunnerFrameOverride({
      mode: state.mode, h5Preset: state.h5Preset, tabletPreset: state.tabletPreset,
      orientation: state.orientation, serviceId: entry?.serviceId ?? null,
      serviceContainerKind: currentService?.container?.kind ?? null, entryHost: entry?.board?.context?.host ?? null,
    }),
    [state.mode, state.h5Preset, state.tabletPreset, state.orientation, entry?.serviceId, currentService?.container?.kind, entry?.board?.context?.host],
  );

  const applyStateUpdate = useCallback((/** @type {(prev: any) => any} */ updater) => {
    setState(prev => {
      const next = updater(prev);
      if (shouldReloadOnRunnerSwitch(capabilities, prev, next)) {
        runnerPagesRef.current.clear();
        return { ...next, reloadSeq: (prev.reloadSeq ?? 0) + 1 };
      }
      return next;
    });
  }, [capabilities]);

  const handleHome = useCallback(() => {
    const onLoginPage = isRunnerOnLoginRoute({ entry: activeEntry, currentRoute: activeRoute }) || hasLoginCookie === false;
    if (onLoginPage && currentService?.id) {
      setSessionLogin(currentService.id, true);
      triggerReload();
      return;
    }
    void refreshAuth().finally(triggerReload);
  }, [activeEntry, activeRoute, hasLoginCookie, currentService?.id, setSessionLogin, refreshAuth, triggerReload]);

  const shellW = board?.device?.w ?? 393;
  const shellH = board?.device?.h ?? 852;
  const stageScale = computeStageScale({
    availW: Math.max(240, stageSize.w - (adaptive ? 0 : STAGE_PADDING_PX)),
    availH: Math.max(240, stageSize.h - (adaptive ? 0 : STAGE_PADDING_PX)),
    shellW, shellH, adaptive,
  });
  const stackState = runnerBridges.getStack(RUNNER_VIRTUAL_BOARD_ID);
  const hasNativeConfig = Boolean(appConfig && (appConfig.bundleId || appConfig.appId || appConfig.entryScheme || appConfig.entryRoute));
  const showingDeviceShell = state.mode === 'native' ? (!isPublicReview && hasNativeConfig && Boolean(board)) : Boolean(board && source);
  const chatContextEnvelope = useMemo(
    () => deriveRunnerChatContext({ state, entry, activeRoute, frozenStartPath, board, shellW, shellH, appConfig, hasLoginCookie }),
    [state, entry, activeRoute, frozenStartPath, board, shellW, shellH, appConfig, hasLoginCookie],
  );
  const chatContextSummary = useMemo(() => formatRunnerContextSummary({
    mode: state.mode,
    nativePlatform: state.nativePlatform,
    entryLabel: entry?.label ?? '',
    route: activeRoute,
  }), [state.mode, state.nativePlatform, entry?.label, activeRoute]);
  const handleChangeNativeDevice = useCallback((/** @type {string} */ deviceId) => {
    setState((/** @type {any} */ prev) => ({ ...prev, nativeDeviceByPlatform: { ...(prev.nativeDeviceByPlatform || {}), [prev.nativePlatform]: deviceId } }));
  }, []);
  const handleToggleChat = useCallback(() => setChatUiState(prev => ({ ...prev, open: !prev.open, resizing: false })), []);
  const handleChatResizingChange = useCallback((/** @type {boolean} */ resizing) => setChatUiState(prev => (prev.resizing === resizing ? prev : { ...prev, resizing })), []);

  return renderRunnerSessionView({
    overlayRef, reducedMotion, state, capabilities, isPublicReview, activeFrame, stackState,
    showingDeviceShell, stageScale, runnerBridges, setState, handleHome, nativeActionRef,
    applyStateUpdate, onClose, setStageEl, adaptive, authProbing, hasNativeConfig, board,
    source, nativeTarget, nativePoster, simStatus, loadingSimStatus, fetchSimulatorStatus,
    runnerPagesRef, frameOverride, hostTag, entry, shellW, shellH,
    nativeDeviceOptions, selectedNativeDeviceId, onChangeNativeDevice: handleChangeNativeDevice,
    canCollaborateAgent, chatOpen: chatUiState.open, chatResizing: chatUiState.resizing,
    onToggleChat: handleToggleChat, onChatResizingChange: handleChatResizingChange,
    collab, storage, chatContextEnvelope, chatContextSummary,
  });
}
