import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { worldToScreen } from '../canvas/canvas-camera-store.mjs';
import { resolveAuthorIdentity } from '../review/review-author.mjs';
import { ReviewAvatar } from '../review/review-author-popover';
import { PIN_SIZE } from '../review/review-geometry.mjs';
import { PIN_LIFECYCLES, derivePinVisualState } from '../review/unified-avatar-pin-model.mjs';
import { undoPendingStyleItems } from '../review/world-avatar-pins';
import { selectElementDeliverableItemIds } from '../workspace/agent-selection-model.mjs';
import { motion, useMotionValue } from '../ui/motion';
import { AVATAR_LOOK_RADIUS_PX, MiyooAvatar, computeAvatarLookOffset } from '../ui/miyoo-avatar';
import {
  COMPANION_ANCHOR_KINDS,
  COMPANION_COMPOSER_HEIGHT,
  COMPANION_COMPOSER_WIDTH,
  COMPANION_PILL_SIZE,
  COMPANION_STATES,
  buildFreeCanvasPromptPayload,
  computeCompanionPlacement,
  computeCompanionSafeViewport,
  computeDraggedCompanionPlacement,
  computePinContainerMorphPlacement,
  ensureAnchorCropAttached,
  shouldReplayCompanionEntry,
} from './companion-entry-model.mjs';
import { companionStreamStore } from './companion-stream-store.mjs';

export const PILL_DRAG_THRESHOLD_PX = 4;
export const PILL_DRAG_ELASTIC = 0.14;
export const PILL_DRAG_TRANSITION = Object.freeze({
  bounceStiffness: 420,
  bounceDamping: 28,
  power: 0.25,
  timeConstant: 180,
});

const ZERO_LOOK = Object.freeze({ x: 0, y: 0 });
const clamp = (value, min, max) => (max < min ? min : Math.max(min, Math.min(value, max)));

/** 推导随行入口阶段 ① 悬浮球的 MiYoo IP 实时状态。 */
export function resolveCompanionPillAvatarStatus({ pendingAskCount = 0, isSceneWorking = false, isHovering = false, isDragging = false } = {}) {
  if (isDragging) return 'dragging';
  if (pendingAskCount > 0) return 'needs-you';
  if (isSceneWorking) return 'working';
  if (isHovering) return 'hover';
  return 'idle';
}

/** 推导随行入口统一光效环（MiyooStatusRing）的受控状态。 */
export function resolveCompanionRingStatus({
  connected = true,
  pendingAskCount = 0,
  isSceneWorking = false,
  isHovering = false,
  isDragging = false,
  hasError = false,
  isDone = false,
} = {}) {
  if (!connected) return 'offline';
  if (hasError) return 'error';
  if (pendingAskCount > 0) return 'needs-you';
  if (isSceneWorking) return 'working';
  if (isDragging || isHovering) return 'hover';
  if (isDone) return 'done';
  return 'idle';
}

/**
 * 追踪随行入口的原位方向入场重播计数（目标切换或同阶段跳变 > 36px 递增；原地展开/拖拽停驻绝不重播）。
 */
export function useCompanionEntryNonce({
  isVisible, anchorTargetKey, stageName, anchorX, roundedY,
  reduced, isPinSurfaceShared, isCommentDraft, isDraggedOnCurrentTarget,
}) {
  const [entryTrack, setEntryTrack] = useState(() => ({
    nonce: 0,
    visible: isVisible,
    targetKey: isVisible ? anchorTargetKey : '',
    stage: isVisible ? stageName : '',
    x: anchorX,
    y: roundedY,
  }));

  if (!isVisible) {
    if (entryTrack.visible) {
      setEntryTrack({ nonce: entryTrack.nonce, visible: false, targetKey: '', stage: '', x: 0, y: 0 });
    }
  } else if (
    !entryTrack.visible
    || entryTrack.targetKey !== anchorTargetKey
    || entryTrack.stage !== stageName
    || entryTrack.x !== anchorX
    || entryTrack.y !== roundedY
  ) {
    const nextSnapshot = { visible: true, targetKey: anchorTargetKey, stage: stageName, x: anchorX, y: roundedY };
    const isSameTargetStageMorph = entryTrack.visible && entryTrack.targetKey === anchorTargetKey && entryTrack.stage !== stageName;
    const isSameTargetDragged = Boolean(isDraggedOnCurrentTarget && entryTrack.visible && entryTrack.targetKey === anchorTargetKey);
    const replay = (isSameTargetStageMorph || isSameTargetDragged) ? false : shouldReplayCompanionEntry({
      prev: entryTrack, next: nextSnapshot, reduced, isPinSurfaceShared, isCommentDraft,
    });
    setEntryTrack({ ...nextSnapshot, nonce: replay ? entryTrack.nonce + 1 : entryTrack.nonce });
  }
  return entryTrack.nonce;
}

/** 阶段 ① 44×44 品牌微光悬浮球内层按钮（统一由外层 MiyooStatusRing 驱动光效 + 28px MiYoo IP 表情/视线互动）。 */
export function CompanionPillButton({
  pendingAskCount, connected, pillAvatarStatus,
  lookOffset, dragTilt, settleBlinkNonce, contentFadeTransition,
  onPointerEnter, onPointerMove, onPointerLeave, onClick,
}) {
  return (
    <motion.button
      type="button"
      className="companion-pill-btn"
      data-testid="companion-entry-pill"
      data-has-ask={pendingAskCount > 0 || undefined}
      aria-label="MiYoo 随行 AI 入口"
      initial={false}
      animate={{ opacity: 1 }}
      transition={contentFadeTransition}
      onPointerEnter={onPointerEnter}
      onPointerMove={onPointerMove}
      onPointerLeave={onPointerLeave}
      onClick={onClick}
    >
      <MiyooAvatar
        size={28}
        status={pillAvatarStatus}
        breathing={connected}
        lookOffset={lookOffset}
        dragTilt={dragTilt}
        settleBlinkNonce={settleBlinkNonce}
        label="MiYoo AI"
      />
      {pendingAskCount > 0 && <span className="companion-pill-ask-dot" aria-hidden="true" />}
    </motion.button>
  );
}

/** 根据拖拽水平速度计算 MiYoo IP 身体倾斜角（deg，钳位至 [-18, 18]）。 */
export function computePillDragTilt(velocityX = 0) {
  const raw = Number(velocityX) || 0;
  const deg = clamp(raw * 0.022, -18, 18);
  return Math.round(deg * 2) / 2;
}

/**
 * 随行 AI 悬浮球交互 Hook：
 * 1) 160px 半径内轻量 `pointermove` 视线追随（自动节流、离开范围回中、减敏降级）；
 * 2) Motion 原生自由拖动 + 惯性停稳释放停驻（绑定 `anchorTargetKey`，切新目标自动清空回到 `#130H` 定位）；
 * 3) 防误触（位移 > 4px 立刻取消蓄力并屏蔽本次点击展开，停稳触发 Q 弹回正与单次眨眼）。
 */
export function useCompanionPillInteraction({
  isPill = false,
  isVisible = false,
  canDragPill = false,
  anchorTargetKey = '',
  baseX = 0,
  baseY = 0,
  safeViewport = null,
  reduced = false,
  onDragThresholdCrossed = null,
} = {}) {
  const dragX = useMotionValue(0);
  const dragY = useMotionValue(0);

  const [isDragging, setIsDragging] = useState(false);
  const [dragTilt, setDragTilt] = useState(0);
  const [draggedPos, setDraggedPos] = useState(null);
  const [settleBlinkNonce, setSettleBlinkNonce] = useState(0);
  const [lookOffset, setLookOffset] = useState(ZERO_LOOK);

  const dragMovedRef = useRef(false);
  const awaitingSettleRef = useRef(false);
  const suppressClickRef = useRef(false);
  const suppressTimerRef = useRef(null);
  const settleTimerRef = useRef(null);
  const pendingJumpResetRef = useRef(false);
  const seqRef = useRef(0);

  const liveRef = useRef({
    anchorTargetKey,
    baseX,
    baseY,
    safeViewport,
    reduced,
    onDragThresholdCrossed,
  });
  liveRef.current.anchorTargetKey = anchorTargetKey;
  liveRef.current.reduced = reduced;
  liveRef.current.onDragThresholdCrossed = onDragThresholdCrossed;
  if (Number.isFinite(baseX) && baseX !== 0) liveRef.current.baseX = baseX;
  if (Number.isFinite(baseY) && baseY !== 0) liveRef.current.baseY = baseY;
  if (safeViewport) liveRef.current.safeViewport = safeViewport;

  const syncGeometry = useCallback(({ baseX: bx, baseY: by, safeViewport: safe } = {}) => {
    if (Number.isFinite(bx)) liveRef.current.baseX = bx;
    if (Number.isFinite(by)) liveRef.current.baseY = by;
    if (safe) liveRef.current.safeViewport = safe;
  }, []);

  // 目标切换（新画板 / 新元素 / 切场景）自动清空自定义停驻坐标，回归 #130H 定位算法
  const prevTargetKeyRef = useRef(anchorTargetKey);
  useEffect(() => {
    if (prevTargetKeyRef.current === anchorTargetKey) return;
    prevTargetKeyRef.current = anchorTargetKey;
    clearTimeout(settleTimerRef.current);
    clearTimeout(suppressTimerRef.current);
    dragMovedRef.current = false;
    awaitingSettleRef.current = false;
    suppressClickRef.current = false;
    pendingJumpResetRef.current = false;
    dragX.jump(0);
    dragY.jump(0);
    setIsDragging(false);
    setDragTilt(0);
    setDraggedPos(null);
  }, [anchorTargetKey, dragX, dragY]);

  useEffect(() => () => {
    clearTimeout(settleTimerRef.current);
    clearTimeout(suppressTimerRef.current);
  }, []);

  // 非 PILL 态保证 drag 偏移清零，不干扰展开形变
  useLayoutEffect(() => {
    if (!canDragPill) {
      if (dragX.get() !== 0) dragX.jump(0);
      if (dragY.get() !== 0) dragY.jump(0);
    }
  }, [canDragPill, dragX, dragY]);

  // 提交释放停驻坐标后，在浏览器首帧绘制前同步把 dragX/dragY jump 回 0，彻底消除 1 帧闪烁
  useLayoutEffect(() => {
    if (!pendingJumpResetRef.current) return;
    pendingJumpResetRef.current = false;
    dragX.jump(0);
    dragY.jump(0);
  }, [draggedPos, dragX, dragY]);

  const commitDraggedPosition = useCallback(() => {
    clearTimeout(settleTimerRef.current);
    awaitingSettleRef.current = false;
    dragMovedRef.current = false;
    const { anchorTargetKey: key, baseX: bx, baseY: by, safeViewport: safe } = liveRef.current;
    const rawX = Math.round(bx + dragX.get());
    const rawY = Math.round(by + dragY.get());
    const finalX = safe ? clamp(rawX, safe.left, safe.right - COMPANION_PILL_SIZE) : rawX;
    const finalY = safe ? clamp(rawY, safe.top, safe.bottom - COMPANION_PILL_SIZE) : rawY;
    pendingJumpResetRef.current = true;
    seqRef.current += 1;
    setDraggedPos({ targetKey: key, x: finalX, y: finalY, seq: seqRef.current });
    setIsDragging(false);
    setDragTilt(0);
    setSettleBlinkNonce(n => n + 1);
  }, [dragX, dragY]);

  const handleDragStart = useCallback(() => {
    clearTimeout(settleTimerRef.current);
    dragMovedRef.current = false;
    awaitingSettleRef.current = false;
  }, []);

  const handleDrag = useCallback((_event, info) => {
    const ox = Number.isFinite(info?.offset?.x) ? info.offset.x : dragX.get();
    const oy = Number.isFinite(info?.offset?.y) ? info.offset.y : dragY.get();
    const dist = Math.hypot(ox, oy);
    if (!dragMovedRef.current && dist > PILL_DRAG_THRESHOLD_PX) {
      dragMovedRef.current = true;
      suppressClickRef.current = true;
      setIsDragging(true);
      setLookOffset(ZERO_LOOK);
      liveRef.current.onDragThresholdCrossed?.();
    }
    if (dragMovedRef.current && !liveRef.current.reduced) {
      const nextTilt = computePillDragTilt(info?.velocity?.x ?? 0);
      setDragTilt(prev => (prev === nextTilt ? prev : nextTilt));
    }
  }, [dragX, dragY]);

  const handleDragEnd = useCallback((_event, info) => {
    const ox = Number.isFinite(info?.offset?.x) ? info.offset.x : dragX.get();
    const oy = Number.isFinite(info?.offset?.y) ? info.offset.y : dragY.get();
    const dist = Math.hypot(ox, oy);
    if (!dragMovedRef.current && dist <= PILL_DRAG_THRESHOLD_PX) {
      dragX.jump(0);
      dragY.jump(0);
      setIsDragging(false);
      setDragTilt(0);
      return;
    }
    dragMovedRef.current = true;
    suppressClickRef.current = true;
    clearTimeout(suppressTimerRef.current);
    suppressTimerRef.current = setTimeout(() => { suppressClickRef.current = false; }, 280);

    if (liveRef.current.reduced) {
      commitDraggedPosition();
      return;
    }
    awaitingSettleRef.current = true;
    clearTimeout(settleTimerRef.current);
    settleTimerRef.current = setTimeout(() => {
      if (awaitingSettleRef.current) commitDraggedPosition();
    }, 450);
  }, [commitDraggedPosition, dragX, dragY]);

  const handleDragTransitionEnd = useCallback(() => {
    if (awaitingSettleRef.current) commitDraggedPosition();
  }, [commitDraggedPosition]);

  const consumeSuppressedClick = useCallback(() => {
    if (!suppressClickRef.current && !dragMovedRef.current) return false;
    suppressClickRef.current = false;
    clearTimeout(suppressTimerRef.current);
    return true;
  }, []);

  // 160px 内轻量视线追随（pointermove + rAF 合并，离开范围平滑回中）
  useEffect(() => {
    if (!isPill || !isVisible || reduced || isDragging || typeof window === 'undefined') {
      setLookOffset(prev => (prev.x === 0 && prev.y === 0 ? prev : ZERO_LOOK));
      return undefined;
    }
    let rafId = 0;
    let pendingPoint = null;
    const flush = () => {
      rafId = 0;
      const pt = pendingPoint;
      pendingPoint = null;
      if (!pt) return;
      const center = {
        x: liveRef.current.baseX + COMPANION_PILL_SIZE / 2 + dragX.get(),
        y: liveRef.current.baseY + COMPANION_PILL_SIZE / 2 + dragY.get(),
      };
      const next = computeAvatarLookOffset({
        pointer: pt,
        center,
        radius: AVATAR_LOOK_RADIUS_PX,
        reduced: liveRef.current.reduced,
      });
      setLookOffset(prev => {
        if (!next.active && prev.x === 0 && prev.y === 0) return prev;
        if (Math.abs(prev.x - next.x) < 0.02 && Math.abs(prev.y - next.y) < 0.02) return prev;
        return next.active ? { x: next.x, y: next.y } : ZERO_LOOK;
      });
    };
    const onPointerMove = event => {
      if (!Number.isFinite(event?.clientX) || !Number.isFinite(event?.clientY)) return;
      pendingPoint = { x: event.clientX, y: event.clientY };
      if (!rafId) rafId = window.requestAnimationFrame(flush);
    };
    const onPointerLeaveWindow = () => {
      pendingPoint = null;
      setLookOffset(prev => (prev.x === 0 && prev.y === 0 ? prev : ZERO_LOOK));
    };
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    document.addEventListener('pointerleave', onPointerLeaveWindow);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener('pointermove', onPointerMove);
      document.removeEventListener('pointerleave', onPointerLeaveWindow);
    };
  }, [isPill, isVisible, reduced, isDragging, dragX, dragY]);

  const activeDraggedPos = (draggedPos && anchorTargetKey && draggedPos.targetKey === anchorTargetKey)
    ? draggedPos
    : null;

  return {
    dragX,
    dragY,
    isDragging,
    dragTilt,
    draggedPos,
    activeDraggedPos,
    settleBlinkNonce,
    lookOffset,
    syncGeometry,
    consumeSuppressedClick,
    dragHandlers: {
      onDragStart: handleDragStart,
      onDrag: handleDrag,
      onDragEnd: handleDragEnd,
      onDragTransitionEnd: handleDragTransitionEnd,
    },
  };
}

const DEFAULT_VIEWPORT_RECT = Object.freeze({ left: 0, top: 0, width: 1280, height: 720 });
const EMPTY_LIST = Object.freeze([]);

/** 构建气泡展开胶囊与回缩圆形壳共享的头像节点对。 */
export function usePinAvatarNodes({ isPinPopover, focusPin, authorProfile }) {
  return useMemo(() => {
    if (!isPinPopover) return { pinAvatarSmall: null, pinAvatarGhost: null };
    const visual = focusPin ? derivePinVisualState(focusPin) : { mode: 'avatar', status: null };
    const identity = resolveAuthorIdentity(
      { author: focusPin?.author ?? authorProfile?.name, 'x-author-avatar': focusPin?.authorAvatar },
      authorProfile,
    );
    if (visual.mode === 'avatar-ip') {
      return {
        pinAvatarSmall: <MiyooAvatar size={22} status={visual.status} breathing={visual.status !== 'done'} label="MiYoo AI" />,
        pinAvatarGhost: <MiyooAvatar size={26} status={visual.status} breathing={false} label="MiYoo AI" />,
      };
    }
    return {
      pinAvatarSmall: <ReviewAvatar name={identity.name} avatar={identity.avatar} src={identity.src} size={22} />,
      pinAvatarGhost: <ReviewAvatar name={identity.name} avatar={identity.avatar} src={identity.src} size={PIN_SIZE - 4} />,
    };
  }, [isPinPopover, focusPin, authorProfile]);
}

/** 统一求解随行 AI 悬浮球与头像钉容器本体形变落点。 */
export function useCompanionPlacementSolver({
  state, isPinPopover, isCommentDraft, isPill, focusPin, anchorStore, liveCamera, liveAnchorSnap, bridges,
  anchorTargetKey, activeDraggedPos, layoutSnapshot, viewportRect, placementPhase, rawTargetWidth,
  keepExpandLock, layoutVersion, pointerKey, obstacles, lastPointerPoint,
  inspectorRect, toolbarRect, leftPanelRect, bottomBarRect, pinnedSideRef, prevPlacementRef,
}) {
  return useMemo(() => {
    void liveAnchorSnap;
    const chromeRects = layoutSnapshot?.chromeRects ?? {};
    const vp = viewportRect ?? layoutSnapshot?.viewportRect ?? DEFAULT_VIEWPORT_RECT;
    const resolvedInspector = inspectorRect ?? chromeRects.inspectorRect ?? null;
    const resolvedToolbar = toolbarRect ?? chromeRects.toolbarRect ?? null;
    const resolvedLeft = leftPanelRect ?? chromeRects.leftPanelRect ?? null;
    const resolvedBottom = bottomBarRect ?? chromeRects.bottomBarRect ?? null;
    const safe = computeCompanionSafeViewport({
      viewport: vp, inspectorRect: resolvedInspector, toolbarRect: resolvedToolbar,
      leftPanelRect: resolvedLeft, bottomBarRect: resolvedBottom,
    });
    if (!state.anchor) {
      pinnedSideRef.current = { key: '', side: null, expandDir: null, layoutVersion, pointerKey: '', draggedSeq: 0 };
      prevPlacementRef.current = null;
      return { placement: null, pinMorph: null, safeViewport: safe, livePinPoint: null };
    }
    if (isPinPopover) {
      const planeRect = layoutSnapshot?.planeRect ?? null;
      const projected = (focusPin && anchorStore && liveCamera && planeRect)
        ? anchorStore.projectPinToScreen(focusPin, liveCamera, planeRect, bridges, { includeAvoidance: true, activeSceneOnly: true })
        : (state.anchor.freeCanvas && state.anchor.worldPoint && liveCamera && planeRect
          ? worldToScreen(state.anchor.worldPoint, liveCamera, planeRect)
          : null);
      const screenPoint = (projected && Number.isFinite(projected.x) && Number.isFinite(projected.y))
        ? { x: Math.round(projected.x), y: Math.round(projected.y) }
        : (state.anchor.point ?? null);
      if (pinnedSideRef.current.key !== anchorTargetKey) {
        pinnedSideRef.current = { key: anchorTargetKey, side: null, expandDir: null, layoutVersion, pointerKey: '', draggedSeq: 0 };
      }
      const solved = computePinContainerMorphPlacement({
        pinScreenPoint: screenPoint, pinSize: PIN_SIZE, viewport: vp, safe,
        phase: placementPhase, width: rawTargetWidth,
        lockedSide: state.lockedSide ?? pinnedSideRef.current.side,
        lockedExpandDir: pinnedSideRef.current.expandDir,
      });
      if (solved && (!pinnedSideRef.current.side || !pinnedSideRef.current.expandDir)) {
        pinnedSideRef.current = {
          key: anchorTargetKey,
          side: pinnedSideRef.current.side ?? solved.side ?? null,
          expandDir: pinnedSideRef.current.expandDir ?? solved.expandDir ?? null,
          layoutVersion, pointerKey: '', draggedSeq: 0,
        };
      }
      return { placement: null, pinMorph: solved, safeViewport: safe, livePinPoint: screenPoint };
    }

    const hasStyleContext = Boolean(state.styleSummary || state.styleDiffs?.length);
    const composerSurfaceSize = placementPhase === COMPANION_STATES.COMPOSER
      ? { surfaceWidth: COMPANION_COMPOSER_WIDTH, surfaceHeight: COMPANION_COMPOSER_HEIGHT + (hasStyleContext ? 36 : 0) }
      : null;
    const draggedSeq = activeDraggedPos?.seq ?? 0;
    if (
      pinnedSideRef.current.key !== anchorTargetKey
      || pinnedSideRef.current.draggedSeq !== draggedSeq
      || (!keepExpandLock && (pinnedSideRef.current.layoutVersion !== layoutVersion || pinnedSideRef.current.pointerKey !== pointerKey))
    ) {
      pinnedSideRef.current = { key: anchorTargetKey, side: null, expandDir: null, layoutVersion, pointerKey, draggedSeq };
    }
    const lockedExpandDir = keepExpandLock ? pinnedSideRef.current.expandDir : null;
    if (activeDraggedPos) {
      const draggedResolved = computeDraggedCompanionPlacement({
        draggedPos: activeDraggedPos, safe, phase: placementPhase, lockedExpandDir, ...composerSurfaceSize,
      });
      if (draggedResolved) {
        prevPlacementRef.current = draggedResolved;
        const nextExpandDir = (!isPill && draggedResolved.expandDir)
          ? draggedResolved.expandDir
          : (keepExpandLock ? (pinnedSideRef.current.expandDir ?? draggedResolved.expandDir ?? null) : (draggedResolved.expandDir ?? null));
        pinnedSideRef.current = { key: anchorTargetKey, side: draggedResolved.side ?? null, expandDir: nextExpandDir, layoutVersion, pointerKey, draggedSeq };
      }
      return { placement: draggedResolved, pinMorph: null, safeViewport: safe, livePinPoint: null };
    }

    let effectiveAnchor = state.anchor;
    if (isCommentDraft && state.anchor.freeCanvas && state.anchor.worldPoint && liveCamera && layoutSnapshot?.planeRect) {
      const projected = worldToScreen(state.anchor.worldPoint, liveCamera, layoutSnapshot.planeRect);
      if (projected) effectiveAnchor = { ...state.anchor, point: { x: Math.round(projected.x), y: Math.round(projected.y) } };
    }
    const effectiveLockedSide = state.lockedSide ?? (keepExpandLock ? pinnedSideRef.current.side : null);
    const resolved = computeCompanionPlacement({
      anchor: effectiveAnchor, viewport: vp, phase: placementPhase, ...composerSurfaceSize,
      obstacles: obstacles ?? layoutSnapshot?.liveObstacles ?? EMPTY_LIST, lastPointerPoint,
      inspectorRect: resolvedInspector, toolbarRect: resolvedToolbar, leftPanelRect: resolvedLeft, bottomBarRect: resolvedBottom,
      prevSide: state.placementSide, prevPlacement: prevPlacementRef.current, lockedSide: effectiveLockedSide, lockedExpandDir,
    });
    if (resolved) {
      prevPlacementRef.current = resolved;
      const nextSide = pinnedSideRef.current.side || (resolved.side && resolved.side !== 'center' ? resolved.side : null);
      const nextExpandDir = (!isPill && resolved.expandDir)
        ? resolved.expandDir
        : (keepExpandLock ? (pinnedSideRef.current.expandDir ?? resolved.expandDir ?? null) : (resolved.expandDir ?? null));
      pinnedSideRef.current = { key: anchorTargetKey, side: nextSide, expandDir: nextExpandDir, layoutVersion, pointerKey, draggedSeq };
    }
    return { placement: resolved, pinMorph: null, safeViewport: safe, livePinPoint: null };
  }, [
    state.anchor, isPinPopover, isCommentDraft, focusPin, anchorStore, liveCamera, liveAnchorSnap, bridges,
    anchorTargetKey, activeDraggedPos, layoutSnapshot, viewportRect, placementPhase, rawTargetWidth,
    keepExpandLock, isPill, layoutVersion, pointerKey, obstacles, lastPointerPoint, inspectorRect, toolbarRect,
    leftPanelRect, bottomBarRect, state.placementSide, state.lockedSide, state.styleSummary, state.styleDiffs,
    pinnedSideRef, prevPlacementRef,
  ]);
}

/** 统一执行孤儿自由草稿与未发送草稿气泡删除。 */
export async function deleteCompanionDraftPin({
  anchor = null, pinId = null, autoReclaimEmpty = false,
  review = null, unifiedPins = EMPTY_LIST, changeSheet = null, styles = null, bridges = null, boards = null,
} = {}) {
  if (anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT) {
    if (anchor.freeCanvas) review?.discardFreeDraft?.(anchor.draftId ?? null);
    else review?.closeDraft?.({ discard: true });
    return true;
  }
  if (anchor?.freeCanvas && (anchor.draftId || pinId)) {
    review?.discardFreeDraft?.(anchor.draftId ?? pinId);
    return true;
  }
  if (autoReclaimEmpty) return false;

  const targetPin = pinId ? unifiedPins.find(p => p.id === pinId) : null;
  if (!targetPin || targetPin.lifecycle !== PIN_LIFECYCLES.DRAFT) return false;
  const styleIds = (targetPin.items ?? []).filter(it => it?.kind === 'style' && it.status === 'pending').map(it => it.id).filter(Boolean);
  if (styleIds.length > 0) {
    await undoPendingStyleItems({ itemIds: styleIds, pinId: targetPin.id, changeSheet, styles, bridges, boards, unifiedPins });
  }
  const commentItems = (targetPin.items ?? []).filter(it => it?.kind === 'comment' && it.status === 'pending' && it.annotationId);
  for (const item of commentItems) {
    await review?.deleteDraftAnnotation?.(item.annotationId);
  }
  return true;
}

/** 统一执行随行指令、自由画布草稿与未发评论/样式气泡直发。 */
export async function submitCompanionPromptAction({
  text = '', skills = [], preferredMcps = [], targetAgentId = null, anchor = null, pendingStyleItemIds = [],
  current = null, review = null, selectedBoardIds = EMPTY_LIST, styles = null, changeSheet = null,
  boards = null, sceneBoundAgent = null, targetAgent = null, dispatchTargetItems = null,
  showTransientStatus = null, onResetFreeDraft = null,
} = {}) {
  const trimmed = String(text ?? '').trim();
  const resolvedTargetId = targetAgentId ?? sceneBoundAgent?.agentId ?? targetAgent?.agentId ?? null;

  if (anchor?.freeCanvas && (anchor.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT || anchor.kind === COMPANION_ANCHOR_KINDS.PIN)) {
    if (!trimmed) return false;
    const payload = buildFreeCanvasPromptPayload({
      text: trimmed, anchor, currentSceneId: current?.id ?? null, currentSceneTitle: current?.title ?? null, skills, preferredMcps,
    });
    let created = null;
    try { created = await changeSheet?.upsertPrompt?.(payload); } catch (err) {
      showTransientStatus?.(err?.message || '指令保存失败，请重试');
      return false;
    }
    if (!created?.id) { showTransientStatus?.('指令保存失败，请重试'); return false; }
    const ok = await dispatchTargetItems?.({ itemIds: [created.id], boardId: null, refreshFirst: false, targetAgentId: resolvedTargetId });
    review?.discardFreeDraft?.(anchor.draftId ?? null);
    onResetFreeDraft?.();
    return ok !== false || Boolean(created.id);
  }

  if (anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT && review?.submitDirect) {
    if (!trimmed) return false;
    const res = await review.submitDirect(trimmed, { targetAgentId: resolvedTargetId, skills, preferredMcps });
    if (res?.ok !== false) onResetFreeDraft?.();
    return Boolean(res?.ok !== false);
  }

  if (anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && anchor?.commentItemId && trimmed) {
    if (anchor.commentAnnotationId) await review?.updateDraftAnnotationText?.(anchor.commentAnnotationId, trimmed);
    const ok = await dispatchTargetItems?.({
      itemIds: [anchor.commentItemId], boardId: anchor.boardId ?? null, refreshFirst: false, targetAgentId: resolvedTargetId,
    });
    return Boolean(ok);
  }

  const hasExplicitNullBoard = anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && anchor.boardId === null;
  const boardId = hasExplicitNullBoard ? null : (anchor?.boardId ?? selectedBoardIds[0] ?? null);
  const isSectionTarget = anchor?.kind === COMPANION_ANCHOR_KINDS.SECTION;
  const isElementPin = anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && Boolean(anchor?.selector || anchor?.anchorId || anchor?.anchor);
  const isElementTarget = anchor?.kind === COMPANION_ANCHOR_KINDS.ELEMENT || isElementPin;
  const targetType = isElementTarget ? 'element' : isSectionTarget ? 'section' : boardId ? 'board' : 'scene';

  const itemIds = [...(Array.isArray(pendingStyleItemIds) ? pendingStyleItemIds.filter(Boolean) : [])];
  if (isElementTarget && boardId && anchor?.selector && !itemIds.length) {
    await styles?.flush?.();
    itemIds.push(...selectElementDeliverableItemIds({
      items: changeSheet?.getLatestItems?.() ?? [], sceneId: boardId, selector: anchor.selector, route: anchor.route,
    }));
  }

  if (!trimmed && itemIds.length > 0) {
    return Boolean(await dispatchTargetItems?.({ itemIds, boardId, refreshFirst: false, targetAgentId: resolvedTargetId }));
  }
  if (!trimmed) return false;

  let fullAnchor = anchor?.anchor ?? null;
  const anchorId = anchor?.anchorId ?? fullAnchor?.anchorId ?? null;
  const cachedCrop = anchorId ? companionStreamStore.getAnchorCrop(anchorId) : null;
  if (fullAnchor && cachedCrop && !fullAnchor.cropRef) fullAnchor = { ...fullAnchor, cropRef: cachedCrop };
  const normalizedPt = anchor?.kind === COMPANION_ANCHOR_KINDS.PIN
    ? (anchor.normalizedPoint ?? fullAnchor?.element?.point ?? null)
    : (anchor?.point ?? fullAnchor?.element?.point ?? null);

  let created = null;
  try {
    created = await changeSheet?.upsertPrompt?.({
      text: trimmed, sceneId: isSectionTarget ? anchor.sectionId : (boardId ?? anchor?.sceneId ?? current?.id ?? null),
      sceneTitle: boardId ? (boards?.get?.(boardId)?.title ?? null) : (current?.title ?? null),
      route: anchor?.route ?? null, serviceId: anchor?.serviceId ?? null, selector: anchor?.selector ?? null,
      elementText: anchor?.elementText ?? null, tag: anchor?.tag ?? null,
      point: normalizedPt, anchor: fullAnchor, anchorId, targetType, skills, preferredMcps,
    });
  } catch (err) {
    showTransientStatus?.(err?.message || '指令保存失败，请重试');
    return false;
  }
  if (!created?.id) { showTransientStatus?.('指令保存失败，请重试'); return false; }
  ensureAnchorCropAttached({ anchorId, created, store: companionStreamStore, attachAnchorCrop: changeSheet?.attachAnchorCrop });
  itemIds.push(created.id);
  return Boolean(await dispatchTargetItems?.({ itemIds, boardId, refreshFirst: false, targetAgentId: resolvedTargetId }));
}
