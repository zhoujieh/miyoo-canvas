import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { HStack, Text } from '../ui/controls';
import cellular from '../../assets/status-cellular.svg';
import wifi from '../../assets/status-wifi.svg';
import battery from '../../assets/status-battery.svg';
import { isAppTabBarActive, isStackActive, normalizeTabBar } from './app-stack.mjs';
import { useAppStackState, useBridgeShell } from './board-bridge';
import { resolveLockedStatusAppearance } from './board-status.mjs';
import { contrastTone, parseStatusBarColor } from './devices.mjs';
import { BoardCurtainOverlay, BoardInterruptedOverlay, useCurtainReveal } from './curtain-reveal';
import { CURTAIN_PHASES, isCurtainHoldingLoad } from './curtain-reveal-model.mjs';
import { BoardContent, LayerCover, PreviewOffline, sourceLabel } from './board-content-layers';
import { LiveContent } from './board-live-content';
import { MiniappCapsuleOverlay } from './miniapp-capsule';
import { resolveBoardSurfaceDriver } from './surface-drivers.mjs';
import { VisualDiffOverlay, VisualDiffToggle } from './visual-diff-toggle';
import './surface-chrome.css';

export { LayerCover, sourceLabel };

export function DeviceFrame({
  board, source, display: state, interactive: enabled, mode, bridges,
  isPublicReview = false, onRetryBoard = null, onResumeInterruptedBoard = null,
  selected = false, visible = undefined, selectedNodeId = null, onSelectSurfaceNode = null,
  visualDiff = null, children,
}) {
  const warm = state === 'warm';
  const [curtainRetryNonce, setCurtainRetryNonce] = useState(0);
  const [frameStatusInfo, setFrameStatusInfo] = useState({ status: null, error: null });
  const handleFrameStatus = useCallback((nextStatus, nextError) => {
    setFrameStatusInfo(prev => (prev.status === nextStatus && prev.error === nextError ? prev : { status: nextStatus, error: nextError }));
  }, []);
  const handleSilentRetry = useCallback(() => { setCurtainRetryNonce(n => n + 1); }, []);
  const surfaceInfo = useMemo(() => resolveBoardSurfaceDriver(board, source), [board, source]);
  const curtain = useCurtainReveal({
    board,
    frameStatus: source && surfaceInfo.driver.usesCurtain ? frameStatusInfo.status : null,
    loadError: frameStatusInfo.error,
    onSilentRetry: handleSilentRetry,
  });
  // 保活时设备外壳沿用实时布局，避免安全区跳变；内容层仍按原始状态处理快照与交互。
  const content = useRef(null);
  useLayoutEffect(() => {
    if (warm && content.current?.contains(document.activeElement)) document.activeElement.blur();
  }, [warm]);
  const { w, h, kind, top, bottom, left, right, island, statusPosition, cameraCutout } = board.device;
  const tabBar = useMemo(
    () => (isAppTabBarActive(board, source) ? normalizeTabBar(board.context?.tabBar) : null),
    [board, source],
  );
  const stackActive = isStackActive(board, source);
  const stack = useAppStackState(bridges, board.id);
  const activeLayerIndex = stack ? stack.activeLayerIndex : 0;
  const activeLayerId = stack?.activeLayerId ?? ':single';
  const shell = useBridgeShell(bridges, board.id);
  const appearanceCacheRef = useRef({ byLayer: new Map(), lastLive: null });
  const appearance = resolveLockedStatusAppearance(state, activeLayerId, shell.statusAppearance, appearanceCacheRef.current);

  const defaultTone = board.theme === 'dark' ? 'light' : 'dark';
  const overrideColor = activeLayerIndex === 0 ? parseStatusBarColor(board.context?.statusBarColor) : null;
  let stripBg;
  let leftTone = defaultTone;
  let rightTone = defaultTone;
  if (overrideColor) {
    stripBg = overrideColor.hex;
    const tone = contrastTone(overrideColor.rgb);
    leftTone = tone;
    rightTone = tone;
  } else {
    leftTone = appearance?.leftTone ?? defaultTone;
    rightTone = appearance?.rightTone ?? defaultTone;
  }
  const bottomTone = tabBar && activeLayerIndex === 0 ? defaultTone : (appearance?.bottomTone ?? defaultTone);
  const showMiniappCapsule = surfaceInfo.kind === 'miniapp' && surfaceInfo.driver.supportsCapsule && !board.device.isPc;

  return <div className="device-screen" data-device={kind} data-board-theme={board.theme}
    data-surface-kind={surfaceInfo.kind}
    style={{ '--screen-width': w + 'px', '--device-safe-bottom': bottom + 'px', width: w, height: h }}>
    {statusPosition !== 'right' && top > 0 && <div className="device-status" data-overlay="true"
      style={{ height: top, ...(stripBg && { background: stripBg }) }} aria-hidden="true">
      {kind !== 'none' && <>
        <span className="device-status-slot" data-slot="left" data-tone={leftTone}><Text>9:41</Text></span>
        {island && <div className="device-island" />}
        <HStack className="device-status-end device-status-slot" data-slot="right" data-tone={rightTone} align="center">
          <img src={cellular} alt="" /><img src={wifi} alt="" /><img src={battery} alt="" />
        </HStack>
      </>}
    </div>}
    {statusPosition === 'right' && right > 0 && <div className="device-duo-status" data-overlay="true"
      style={{ width: right, ...(stripBg && { background: stripBg }) }} aria-hidden="true">
      <span className="device-status-slot" data-slot="left" data-tone={leftTone}><Text>9:41</Text></span>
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
    {bottom > 0 && kind === 'phone' && <div className="device-home" data-overlay="true" data-tone={bottomTone}
      style={{ height: bottom }} aria-hidden="true" />}
  </div>;

  function renderContent(display, interactive) {
    const holdingCurtain = isCurtainHoldingLoad(curtain.phase);
    const interrupted = curtain.phase === CURTAIN_PHASES.INTERRUPTED;
    const liveAttachRenderer = surfaceInfo.useLiveAttach ? surfaceInfo.liveAttachDriver?.render : null;
    return <div className="device-content" ref={content} inert={warm} style={{ width: w, height: h }}>
      {source?.offline ? <PreviewOffline key={'offline:' + source.previewId} board={board} previewId={source.previewId}
          isPublicReview={isPublicReview} onRetry={() => { if (onRetryBoard) onRetryBoard(); else bridges?.changed?.(); }} />
        : liveAttachRenderer ? liveAttachRenderer({ board, source, display, interactive, mode, isPublicReview, selectedNodeId, onSelectSurfaceNode })
        : source ? <LiveContent key={source.configHash ? `${source.url}\0${source.configHash}` : source.url}
          board={board} source={source} display={display} interactive={interactive} mode={mode} bridges={bridges}
          isPublicReview={isPublicReview} tabBar={tabBar} stackActive={stackActive} selected={selected} visible={visible}
          curtainRetryNonce={curtainRetryNonce} suppressFailureOverlay={holdingCurtain} onFrameStatus={handleFrameStatus} />
        : interrupted ? <BoardInterruptedOverlay board={board} isPublicReview={isPublicReview} onResume={onResumeInterruptedBoard} />
        : <BoardContent key={board.source?.src ?? board.source?.snapshotSrc ?? board.source?.kind}
            board={board} isPublicReview={isPublicReview} interactive={interactive}
            selectedNodeId={selectedNodeId} onSelectSurfaceNode={onSelectSurfaceNode} />}
      {visualDiff?.beforeSrc && (
        <>
          <VisualDiffOverlay beforeSrc={visualDiff.beforeSrc} mode={visualDiff.mode} opacity={visualDiff.opacity} title={board.title} />
          {visualDiff.showToggle !== false && (
            <VisualDiffToggle
              mode={visualDiff.mode}
              opacity={visualDiff.opacity}
              disabled={visualDiff.disabled}
              onModeChange={visualDiff.onModeChange}
              onOpacityChange={visualDiff.onOpacityChange}
            />
          )}
        </>
      )}
      <BoardCurtainOverlay phase={curtain.phase} />
      {children}
    </div>;
  }
}
