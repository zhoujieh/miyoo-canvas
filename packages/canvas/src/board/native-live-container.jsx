// @ts-check
import React, { useRef } from 'react';
import { LoadingOverlay as _LoadingOverlay, StateView as _StateView } from '../ui';
import { SurfaceTreeOverlay as _SurfaceTreeOverlay } from '../review/surface-tree-overlay';
import {
  formatNativeLiveOverlayCopy,
  shouldActivateNativeLive,
  shouldShowNativeLiveStatus,
} from './native-live-model.mjs';
import { useNativeLiveFrameCache } from './use-native-live-frame-cache';
import { useNativeLiveInput } from './use-native-live-input';
import { useNativeLiveStream } from './use-native-live-stream';
import './surface-chrome.css';

const LoadingOverlay = /** @type {any} */ (_LoadingOverlay);
const StateView = /** @type {any} */ (_StateView);
const SurfaceTreeOverlay = /** @type {any} */ (_SurfaceTreeOverlay);

/** @param {any} props */
function renderNativeLiveFallbackMedia({ displaySrc, frameCache, liveActive, board, showStatusPill, rawSrc, isPublicReview, effectiveUiTree }) {
  if (displaySrc && !frameCache.broken) {
    return (
      <img
        key={frameCache.imgAttempt}
        className="board-image device-native-live-frame"
        data-content-state={liveActive ? 'native-live' : 'native-snapshot'}
        data-surface-kind="native-app"
        src={displaySrc}
        alt={board.title}
        draggable={false}
        referrerPolicy="no-referrer"
        onError={frameCache.markBroken}
      />
    );
  }
  if (showStatusPill) return null;
  return (
    <StateView
      isCompact
      kind={rawSrc ? 'image-failed' : 'unconnected'}
      theme={board.theme}
      isPublicReview={isPublicReview}
      diagnostic={{
        boardTitle: board.title,
        boardId: board.id,
        filePath: rawSrc || '',
        summary: rawSrc ? '原生画面资源加载失败' : (effectiveUiTree ? '未提供首帧图，已挂载控件树' : '尚未连接原生模拟器或首帧'),
      }}
      onRetry={rawSrc ? frameCache.retryImage : undefined}
    />
  );
}

/**
 * 原生 App（iOS / Android / HarmonyOS）单共享模拟器实时交互容器：
 * - 未选中或切离时仅展示最新定格帧（零 CPU / 零模拟器占用）；
 * - 预览模式点击选中后自动附着到每端唯一共享模拟器，优先订阅 MJPEG 24fps 推送流 + 双缓冲 canvas 防闪屏；
 * - 所有点击/滑动/打字经 FIFO 串行队列并合并快速按键，避免远程与连打乱序；
 * - 切到 `V`（编辑）或 `C`（评论）时自动同步当前实时控件树，供 `SurfaceTreeOverlay` 精确拾取。
 */
export function NativeLiveContainer(/** @type {any} */ {
  board,
  posterUrl = null,
  rawSrc = '',
  selected = false,
  visible = true,
  interactive = false,
  mode = 'preview',
  isPublicReview = false,
  selectedNodeId = null,
  onSelectSurfaceNode = null,
  stageScale = 1,
  nativeTarget = null,
  actionRef = null,
}) {
  const containerRef = useRef(/** @type {any} */ (null));
  const canvasRef = useRef(/** @type {any} */ (null));
  const inputRef = useRef(/** @type {any} */ (null));
  const burstUntilRef = useRef(0);
  const flushPendingTextRef = useRef(/** @type {any} */ (null));
  const markBurstRef = useRef(/** @type {any} */ (null));

  const liveActive = shouldActivateNativeLive({ board, selected, visible, interactive, mode, isPublicReview });
  const inspectActive = selected && !isPublicReview && (mode === 'edit' || mode === 'comment');

  const frameCache = useNativeLiveFrameCache({ boardId: board.id, canvasRef });
  const stream = useNativeLiveStream({
    board,
    liveActive,
    inspectActive,
    nativeTarget,
    frameCache,
    burstUntilRef,
    flushPendingTextRef,
    markBurstRef,
  });
  const liveReady = liveActive && stream.attachPhase === 'live' && frameCache.hasLiveCanvasFrame;
  const input = useNativeLiveInput({
    boardId: board.id,
    liveReady,
    stageScale,
    containerRef,
    inputRef,
    actionRef,
    burstUntilRef,
    flushPendingTextRef,
    markBurstRef,
    triggerForceReload: stream.triggerForceReload,
  });

  const displaySrc = frameCache.liveFrameUrl || posterUrl;
  const effectiveUiTree = stream.liveUiTree ?? board?.source?.uiTree ?? null;
  const showOverlay = Boolean(effectiveUiTree) && !liveActive;
  const showStatusPill = liveActive && shouldShowNativeLiveStatus({
    attachPhase: stream.attachPhase,
    hasLiveCanvasFrame: frameCache.hasLiveCanvasFrame,
  });
  const overlayCopy = formatNativeLiveOverlayCopy({
    phase: stream.attachPhase,
    deviceName: stream.attachDeviceName,
    bundleId: board?.source?.bundleId || board?.source?.appId || '',
    message: stream.attachPhase === 'error' ? stream.attachError : stream.attachPhaseMessage,
  });

  return (
    <div
      ref={containerRef}
      className="device-native-live nodrag"
      data-surface-kind="native-app"
      data-native-live-active={liveActive ? 'true' : undefined}
      data-native-live-phase={liveActive ? stream.attachPhase : undefined}
      onPointerDown={liveReady ? input.handlePointerDown : undefined}
      onPointerUp={liveReady ? input.handlePointerUp : undefined}
      onPointerCancel={input.handlePointerCancel}
    >
      {renderNativeLiveFallbackMedia({
        displaySrc, frameCache, liveActive, board, showStatusPill, rawSrc, isPublicReview, effectiveUiTree,
      })}
      {liveActive && (
        <canvas
          ref={canvasRef}
          className="board-image device-native-live-canvas"
          data-has-frame={frameCache.hasLiveCanvasFrame ? 'true' : 'false'}
          aria-hidden="true"
        />
      )}
      <LoadingOverlay
        visible={showStatusPill}
        phase={stream.attachPhase === 'error' ? 'error' : 'loading'}
        title={overlayCopy.title}
        detail={overlayCopy.detail}
        actionLabel="重试"
        onAction={stream.retry}
        testId="native-live-loading-overlay"
      />
      {liveActive && (
        <textarea
          ref={inputRef}
          className="device-native-live-input"
          aria-label={`${board.title} 键盘输入`}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          onCompositionStart={input.handleCompositionStart}
          onCompositionEnd={input.handleCompositionEnd}
          onInput={input.handleInput}
          onKeyDown={input.handleKeyDown}
        />
      )}
      {showOverlay && (
        <SurfaceTreeOverlay
          board={board}
          uiTree={effectiveUiTree}
          viewport={board.device ? { w: board.device.w, h: board.device.h } : null}
          interactive={interactive}
          selectedNodeId={selectedNodeId}
          onSelectNode={onSelectSurfaceNode}
        />
      )}
    </div>
  );
}
