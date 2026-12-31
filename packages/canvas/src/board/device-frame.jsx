// @ts-check
import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { HStack, Text } from '../ui/workspace-controls';
import cellular from '../../assets/status-cellular.svg';
import wifi from '../../assets/status-wifi.svg';
import battery from '../../assets/status-battery.svg';
import { isAppTabBarActive, isStackActive, normalizeTabBar } from './app-stack.mjs';
import { useAppStackState, useBridgeShell, useBridgeViewportFit } from './board-bridge';
import { resolveLockedStatusAppearance } from './board-status.mjs';
import { contrastTone, parseStatusBarColor } from './devices.mjs';
import { BoardCurtainOverlay, BoardInterruptedOverlay, useCurtainReveal } from './curtain-reveal';
import { CURTAIN_PHASES, isCurtainHoldingLoad } from './curtain-reveal-model.mjs';
import { BoardContent, LayerCover, PreviewOffline, preloadNativeLiveContainer, sourceLabel } from './board-content-layers';
import { LiveContent } from './board-live-content';
import { MiniappCapsuleOverlay } from './miniapp-capsule';
import {
  isAppFullscreenActive,
  resolveDeclaredSafeAreaMode,
  resolveDeviceContentLayout,
  resolveEffectiveSafeAreaMode,
} from './safe-area-mode.mjs';
import { resolveBoardSurfaceDriver } from './surface-drivers.mjs';
import './surface-chrome.css';

/** @public */
export { LayerCover, preloadNativeLiveContainer, resolveDeviceContentLayout, resolveEffectiveSafeAreaMode, sourceLabel };

export function DeviceFrame(/** @type {any} */ {
  board, source, display: state, interactive: enabled, mode, bridges,
  isPublicReview = false, onRetryBoard = null, onResumeInterruptedBoard = null,
  selected = false, visible = undefined, selectedNodeId = null, onSelectSurfaceNode = null,
  frameOverride = null, skipFrameContext = false, disableSnapshots = false, frameReloadKey = '',
  fillContainer = false,
  children,
}) {
  const warm = state === 'warm';
  const [curtainRetryNonce, setCurtainRetryNonce] = useState(0);
  const [frameStatusInfo, setFrameStatusInfo] = useState({ status: null, error: null });
  const handleFrameStatus = useCallback((/** @type {any} */ nextStatus, /** @type {any} */ nextError) => {
    setFrameStatusInfo((/** @type {any} */ prev) => (prev.status === nextStatus && prev.error === nextError ? prev : { status: nextStatus, error: nextError }));
  }, []);
  const handleSilentRetry = useCallback(() => { setCurtainRetryNonce((/** @type {any} */ n) => n + 1); }, []);
  const surfaceInfo = useMemo(() => resolveBoardSurfaceDriver(board, source), [board, source]);
  const curtain = useCurtainReveal({
    board,
    frameStatus: source && surfaceInfo.driver.usesCurtain ? frameStatusInfo.status : null,
    loadError: frameStatusInfo.error,
    onSilentRetry: handleSilentRetry,
  });
  // 保活时设备外壳沿用实时布局，避免安全区跳变；内容层仍按原始状态处理快照与交互。
  const content = useRef(/** @type {any} */ (null));
  useLayoutEffect(() => {
    if (warm && document.activeElement instanceof HTMLElement && content.current?.contains(document.activeElement)) {
      document.activeElement.blur();
    }
  }, [warm]);
  const { w, h, kind, top, bottom, right, island, statusPosition, cameraCutout } = board.device;
  const tabBar = useMemo(
    () => (isAppTabBarActive(board, source) ? normalizeTabBar(board.context?.tabBar) : null),
    [board, source],
  );
  const stackActive = isStackActive(board, source);
  const stack = useAppStackState(bridges, board.id);
  const activeLayerIndex = stack ? stack.activeLayerIndex : 0;
  const activeLayerId = stack?.activeLayerId ?? ':single';
  const shell = useBridgeShell(bridges, board.id);
  const liveViewportFit = useBridgeViewportFit(bridges, board.id);
  const viewportFitCacheRef = useRef({ url: null, fit: null });
  const sourceUrl = source?.url ?? null;
  if (viewportFitCacheRef.current.url !== sourceUrl) viewportFitCacheRef.current = { url: sourceUrl, fit: null };
  if (liveViewportFit) viewportFitCacheRef.current.fit = liveViewportFit;
  const pageViewportFit = liveViewportFit ?? viewportFitCacheRef.current.fit ?? undefined;
  const isAppFullscreen = isAppFullscreenActive(source?.container, board.context);
  const declaredSafeAreaMode = resolveDeclaredSafeAreaMode({ boardMode: board.context?.safeAreaMode, serviceMode: source?.safeAreaMode });
  const effectiveSafeAreaMode = resolveEffectiveSafeAreaMode({
    boardMode: board.context?.safeAreaMode, serviceMode: source?.safeAreaMode, pageViewportFit,
    isAppFullscreen, isPc: board.device.isPc, surfaceKind: surfaceInfo.kind,
  });
  const contentLayout = resolveDeviceContentLayout({ device: board.device, effectiveSafeAreaMode, surfaceKind: surfaceInfo.kind });
  const appearanceCacheRef = useRef({ byLayer: new Map(), lastLive: null });
  const appearance = resolveLockedStatusAppearance(state, activeLayerId, shell.statusAppearance, appearanceCacheRef.current);

  const defaultTone = board.theme === 'dark' ? 'light' : 'dark';
  const overrideColor = activeLayerIndex === 0 ? parseStatusBarColor(board.context?.statusBarColor) : null;
  let stripBg;
  let bottomBg;
  let leftTone = defaultTone;
  let rightTone = defaultTone;
  if (overrideColor) {
    stripBg = overrideColor.hex;
    const tone = contrastTone(overrideColor.rgb);
    leftTone = tone;
    rightTone = tone;
  } else if (!contentLayout.isInset) {
    leftTone = appearance?.leftTone ?? defaultTone;
    rightTone = appearance?.rightTone ?? defaultTone;
  } else if (appearance?.topBg) {
    stripBg = appearance.topBg;
    leftTone = appearance.leftTone ?? defaultTone;
    rightTone = appearance.rightTone ?? defaultTone;
  }
  const showTabBottom = Boolean(tabBar && activeLayerIndex === 0);
  if (contentLayout.isInset && !showTabBottom && appearance?.bottomBg) {
    bottomBg = appearance.bottomBg;
  }
  const bottomTone = showTabBottom
    ? defaultTone
    : (contentLayout.isInset
      ? (bottomBg ? (appearance?.bottomTone ?? defaultTone) : defaultTone)
      : (appearance?.bottomTone ?? defaultTone));
  const hideChromeBars = surfaceInfo.kind === 'native-app' || surfaceInfo.kind === 'image';
  const showMiniappCapsule = surfaceInfo.kind === 'miniapp' && surfaceInfo.driver.supportsCapsule && !board.device.isPc;

  const AnyText = /** @type {any} */ (Text);
  const screenStyle = fillContainer
    ? { '--screen-width': '100%', '--device-safe-bottom': '0px', width: '100%', height: '100%', position: 'relative' }
    : { '--screen-width': w + 'px', '--device-safe-bottom': (contentLayout.isInset ? 0 : bottom) + 'px', width: w, height: h };
  return <div className="device-screen" data-device={kind} data-board-theme={board.theme}
    data-surface-kind={surfaceInfo.kind}
    data-safe-area-mode={effectiveSafeAreaMode}
    style={/** @type {any} */ (screenStyle)}>
    {!hideChromeBars && statusPosition !== 'right' && top > 0 && <div className="device-status" data-overlay="true"
      style={{ height: top, ...(stripBg && { background: stripBg }) }} aria-hidden="true">
      {kind !== 'none' && <>
        <span className="device-status-slot" data-slot="left" data-tone={leftTone}><AnyText>9:41</AnyText></span>
        {island && <div className="device-island" />}
        <HStack className="device-status-end device-status-slot" data-slot="right" data-tone={rightTone} align="center">
          <img src={cellular} alt="" /><img src={wifi} alt="" /><img src={battery} alt="" />
        </HStack>
      </>}
    </div>}
    {!hideChromeBars && statusPosition === 'right' && right > 0 && <div className="device-duo-status" data-overlay="true"
      style={{ width: right, ...(stripBg && { background: stripBg }) }} aria-hidden="true">
      <span className="device-status-slot" data-slot="left" data-tone={leftTone}><AnyText>9:41</AnyText></span>
      {cameraCutout && <div className="device-duo-camera" />}
      <div className="device-duo-icons device-status-slot" data-slot="right" data-tone={rightTone}>
        <img src={cellular} alt="" /><img src={wifi} alt="" /><img src={battery} alt="" />
      </div>
    </div>}
    {renderContent(state, enabled && !warm)}
    {showMiniappCapsule && (
      <MiniappCapsuleOverlay
        board={board}
        viewport={{ w, h, safeAreaTop: top }}
        device={board.device}
      />
    )}
    {!hideChromeBars && bottom > 0 && kind === 'phone' && <div className="device-home" data-overlay="true" data-tone={bottomTone}
      style={{ height: bottom, ...(bottomBg && { background: bottomBg }) }} aria-hidden="true" />}
  </div>;

  function renderContent(/** @type {any} */ display, /** @type {any} */ interactive) {
    const holdingCurtain = isCurtainHoldingLoad(curtain.phase);
    const interrupted = curtain.phase === CURTAIN_PHASES.INTERRUPTED;
    const liveAttachRenderer = surfaceInfo.useLiveAttach ? surfaceInfo.liveAttachDriver?.render : null;
    const contentStyle = fillContainer
      ? { width: '100%', height: '100%' }
      : (contentLayout.isInset
        ? { top: contentLayout.insetTop, left: contentLayout.insetLeft, width: contentLayout.contentW, height: contentLayout.contentH }
        : { width: w, height: h });
    return <div className="device-content" data-safe-area-mode={effectiveSafeAreaMode} ref={content} inert={warm} style={contentStyle}>
      {source?.offline ? <PreviewOffline key={'offline:' + source.previewId} board={board} previewId={source.previewId}
          isPublicReview={isPublicReview} onRetry={() => { if (onRetryBoard) onRetryBoard(); else bridges?.changed?.(); }} />
        : liveAttachRenderer ? liveAttachRenderer({ board, source, display, interactive, mode, isPublicReview, selectedNodeId, onSelectSurfaceNode })
        : source ? <LiveContent key={`${frameReloadKey ? `${frameReloadKey}\0` : ''}${source.configHash ? `${source.url}\0${source.configHash}` : source.url}`}
          board={board} source={source} display={display} interactive={interactive} mode={mode} bridges={bridges}
          isPublicReview={isPublicReview} tabBar={tabBar} stackActive={stackActive} selected={selected} visible={visible}
          curtainRetryNonce={curtainRetryNonce} suppressFailureOverlay={holdingCurtain} onFrameStatus={handleFrameStatus}
          effectiveSafeAreaMode={effectiveSafeAreaMode} declaredSafeAreaMode={declaredSafeAreaMode}
          frameOverride={frameOverride} skipFrameContext={skipFrameContext} disableSnapshots={disableSnapshots} />
        : interrupted ? <BoardInterruptedOverlay board={board} isPublicReview={isPublicReview} onResume={onResumeInterruptedBoard} />
        : <BoardContent key={board.source?.src ?? board.source?.snapshotSrc ?? board.source?.kind}
            board={board} isPublicReview={isPublicReview} selected={selected} visible={visible !== false} mode={mode}
            interactive={interactive} selectedNodeId={selectedNodeId} onSelectSurfaceNode={onSelectSurfaceNode} />}
      <BoardCurtainOverlay phase={curtain.phase} />
      {children}
    </div>;
  }
}
