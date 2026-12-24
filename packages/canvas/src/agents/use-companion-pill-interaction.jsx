import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { motion, useMotionValue } from '../ui/motion';
import { AVATAR_LOOK_RADIUS_PX, MiyooAvatar, computeAvatarLookOffset } from '../ui/miyoo-avatar';
import { AgentAuroraGlow } from './agent-aurora-glow';
import { COMPANION_PILL_SIZE, shouldReplayCompanionEntry } from './companion-entry-model.mjs';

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

/** 阶段 ① 44×44 品牌微光悬浮球内层按钮（含工作态 Shader 光晕与 28px MiYoo IP 表情/视线互动）。 */
export function CompanionPillButton({
  pendingAskCount, isSceneWorking, connected, pillAvatarStatus,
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
      {isSceneWorking && (
        <span className="companion-pill-aurora" data-testid="companion-pill-aurora" aria-hidden="true">
          <AgentAuroraGlow
            active
            variant="toolbar"
            width={COMPANION_PILL_SIZE}
            height={COMPANION_PILL_SIZE}
            borderRadius={COMPANION_PILL_SIZE / 2}
            roundness={1}
            thickness={0.14}
            scale={0.72}
          />
        </span>
      )}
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
