// @ts-check
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { deriveBoardPointFromAnchor } from '@miyoo/schema/element-anchor';
import { canvasCameraStore, worldToScreen } from '../canvas/canvas-camera-store.mjs';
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
  shouldDismissComposerOnBlur,
  shouldDismissPinAfterVerify,
  shouldReplayCompanionEntry,
} from './companion-entry-model.mjs';
import { collectCompanionLiveObstacles, isPointNearUnifiedPin } from './companion-anchor-dom.mjs';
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
const clamp = (/** @type {any} */ value, /** @type {any} */ min, /** @type {any} */ max) => (max < min ? min : Math.max(min, Math.min(value, max)));

/** 推导随行入口阶段 ① 悬浮球的 MiYoo IP 实时状态。 */
export function resolveCompanionPillAvatarStatus(/** @type {any} */ { pendingAskCount = 0, isSceneWorking = false, isHovering = false, isDragging = false, voiceReady = false, isVoiceRecording = false } = {}) {
  if (isDragging) return 'dragging';
  if (isVoiceRecording) return 'voice-recording';
  if (pendingAskCount > 0) return 'needs-you';
  if (isSceneWorking) return 'working';
  if (isHovering) return 'hover';
  if (voiceReady) return 'voice-ready';
  return 'idle';
}

/** 推导随行入口统一光效环（MiyooStatusRing）的受控状态。 */
export function resolveCompanionRingStatus(/** @type {any} */ {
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
export function useCompanionEntryNonce(/** @type {any} */ {
  isVisible, anchorTargetKey, stageName, anchorX, roundedY, pillX, pillY, side = null,
  hostRect = null, obstacles = EMPTY_LIST,
  reduced, isPinSurfaceShared, isCommentDraft, isDraggedOnCurrentTarget, isMorphing = false,
}) {
  const rx = Number.isFinite(pillX) ? Math.round(pillX) : anchorX;
  const ry = Number.isFinite(pillY) ? Math.round(pillY) : roundedY;
  const inputSig = isVisible ? `1|${anchorTargetKey}|${stageName}|${anchorX}|${roundedY}|${rx}|${ry}|${side ?? ''}` : '0';
  const trackRef = useRef(/** @type {any} */ (null));
  if (!trackRef.current) {
    trackRef.current = {
      sig: inputSig, nonce: 0, visible: isVisible, targetKey: isVisible ? anchorTargetKey : '',
      stage: isVisible ? stageName : '', x: anchorX, y: roundedY, pillX: rx, pillY: ry, side,
    };
  } else if (trackRef.current.sig !== inputSig) {
    const prev = trackRef.current;
    if (!isVisible) {
      trackRef.current = {
        sig: inputSig, nonce: prev.visible ? prev.nonce + 1 : prev.nonce,
        visible: false, targetKey: '', stage: '', x: 0, y: 0, pillX: 0, pillY: 0, side: null,
      };
    } else {
      const nextSnapshot = {
        sig: inputSig, visible: true, targetKey: anchorTargetKey, stage: stageName,
        x: anchorX, y: roundedY, pillX: rx, pillY: ry, side,
      };
      const isSameTargetDragged = Boolean(isDraggedOnCurrentTarget && prev.visible && prev.targetKey === anchorTargetKey);
      const isMidShrinkTargetSwitch = Boolean(isMorphing && prev.visible && prev.targetKey !== anchorTargetKey);
      const replay = !prev.visible ? false : isMidShrinkTargetSwitch ? true : isSameTargetDragged ? false : shouldReplayCompanionEntry({
        prev, next: nextSnapshot, reduced, isPinSurfaceShared, isCommentDraft, hostRect, obstacles,
      });
      trackRef.current = { ...nextSnapshot, nonce: replay ? prev.nonce + 1 : prev.nonce };
    }
  }
  return trackRef.current.nonce;
}

/** 阶段 ① 44×44 品牌微光悬浮球内层按钮（统一由外层 MiyooStatusRing 驱动光效 + 28px MiYoo IP / 原生声纹竖条变形）。 */
export function CompanionPillButton(/** @type {any} */ {
  pendingAskCount, connected, pillAvatarStatus, voiceReady = false,
  isVoiceRecording = false, voiceLevels = null,
  lookOffset, dragTilt, settleBlinkNonce, contentFadeTransition,
  onPointerEnter, onPointerMove, onPointerLeave, onClick,
}) {
  const ariaLabel = isVoiceRecording
    ? 'MiYoo 正在语音收音'
    : voiceReady
      ? 'MiYoo 语音随行入口（点击开麦，悬停打字）'
      : 'MiYoo 随行 AI 入口';

  return (
    <motion.button
      type="button"
      className="companion-pill-btn"
      data-testid="companion-entry-pill"
      data-has-ask={pendingAskCount > 0 || undefined}
      data-voice-ready={voiceReady ? 'true' : undefined}
      data-recording={isVoiceRecording ? 'true' : undefined}
      aria-label={ariaLabel}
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
        voiceLevels={voiceLevels}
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
export function useCompanionPillInteraction(/** @type {any} */ {
  isPill = false, isVisible = false, canDragPill = false, anchorTargetKey = '', pointerKey = '',
  baseX = 0, baseY = 0, safeViewport = null, reduced = false, onDragThresholdCrossed = null,
} = {}) {
  const dragX = useMotionValue(0);
  const dragY = useMotionValue(0);

  const [isDragging, setIsDragging] = useState(false);
  const [dragTilt, setDragTilt] = useState(0);
  const [draggedPos, setDraggedPos] = useState(/** @type {any} */ (null));
  const [settleBlinkNonce, setSettleBlinkNonce] = useState(0);
  const [lookOffset, setLookOffset] = useState(ZERO_LOOK);

  const dragMovedRef = useRef(false);
  const awaitingSettleRef = useRef(false);
  const suppressClickRef = useRef(false);
  const suppressTimerRef = useRef(/** @type {any} */ (null));
  const settleTimerRef = useRef(/** @type {any} */ (null));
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

  const syncGeometry = useCallback((/** @type {any} */ { baseX: bx, baseY: by, safeViewport: safe } = {}) => {
    if (Number.isFinite(bx)) liveRef.current.baseX = bx;
    if (Number.isFinite(by)) liveRef.current.baseY = by;
    if (safe) liveRef.current.safeViewport = safe;
  }, []);

  // 目标切换或用户在画布/画板新位置主动点击时，自动清空自定义停驻坐标回归跟手定位
  const prevTargetKeyRef = useRef(anchorTargetKey);
  const prevPointerKeyRef = useRef(pointerKey);
  useEffect(() => {
    const targetChanged = prevTargetKeyRef.current !== anchorTargetKey;
    const pointerChanged = prevPointerKeyRef.current !== pointerKey;
    prevTargetKeyRef.current = anchorTargetKey;
    prevPointerKeyRef.current = pointerKey;
    if (!targetChanged && (!pointerChanged || dragMovedRef.current || awaitingSettleRef.current)) return;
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
  }, [anchorTargetKey, pointerKey, dragX, dragY]);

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

  const handleDrag = useCallback((/** @type {any} */ _event, /** @type {any} */ info) => {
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

  const handleDragEnd = useCallback((/** @type {any} */ _event, /** @type {any} */ info) => {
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
    let pendingPoint = /** @type {any} */ (null);
    const flush = () => {
      rafId = 0;
      const pt = pendingPoint;
      pendingPoint = null;
      if (!pt) return;
      const center = {
        x: liveRef.current.baseX + COMPANION_PILL_SIZE / 2 + dragX.get(),
        y: liveRef.current.baseY + COMPANION_PILL_SIZE / 2 + dragY.get(),
      };
      const next = computeAvatarLookOffset({ pointer: pt, center, radius: AVATAR_LOOK_RADIUS_PX, reduced: liveRef.current.reduced });
      setLookOffset((/** @type {any} */ prev) => {
        if (!next.active && prev.x === 0 && prev.y === 0) return prev;
        if (Math.abs(prev.x - next.x) < 0.02 && Math.abs(prev.y - next.y) < 0.02) return prev;
        return /** @type {any} */ (next.active ? { x: next.x, y: next.y } : ZERO_LOOK);
      });
    };
    const onPointerMove = (/** @type {any} */ event) => {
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

  const activeDraggedPos = (draggedPos && anchorTargetKey && draggedPos.targetKey === anchorTargetKey) ? draggedPos : null;
  return {
    dragX, dragY, isDragging, dragTilt, draggedPos, activeDraggedPos, settleBlinkNonce, lookOffset,
    syncGeometry, consumeSuppressedClick,
    dragHandlers: { onDragStart: handleDragStart, onDrag: handleDrag, onDragEnd: handleDragEnd, onDragTransitionEnd: handleDragTransitionEnd },
  };
}

const DEFAULT_VIEWPORT_RECT = Object.freeze({ left: 0, top: 0, width: 1280, height: 720 });
const EMPTY_LIST = /** @type {readonly any[]} */ (Object.freeze([]));

function projectBoardDraftPoint(/** @type {any} */ anchor, /** @type {any} */ { anchorStore, camera, planeRect, bridges }) {
  const contentWorld = anchorStore?.getBoardContentRect?.(anchor.boardId, bridges) ?? null;
  if (!contentWorld) return null;
  const anchored = anchor.draftId ? bridges?.get?.(anchor.boardId)?.anchorPoints?.[anchor.draftId] : null;
  const hasLive = Boolean(anchored && Number.isFinite(anchored.x) && Number.isFinite(anchored.y) && anchored.width > 0 && anchored.height > 0);
  const pt = anchor.normalizedPoint ?? { x: 0.5, y: 0.5 };
  const nx = hasLive ? (anchored.x / anchored.width) : Math.max(0, Math.min(1, pt.x));
  const ny = hasLive ? (anchored.y / anchored.height) : Math.max(0, Math.min(1, pt.y));
  const raw = worldToScreen({ x: contentWorld.x + nx * contentWorld.w, y: contentWorld.y + ny * contentWorld.h }, camera, planeRect);
  return raw ? { x: raw.x + PIN_SIZE / 2, y: raw.y - PIN_SIZE / 2 } : null;
}

/** 构建画板内停泊评论草稿的统一 PIN 锚点对象（供 Hover / Click 复用 PinMorphSurface）。 */
export function buildParkedBoardDraftAnchor(/** @type {any} */ entry, /** @type {any} */ screenPoint, /** @type {any} */ sceneId = null) {
  const pt = screenPoint ?? (Number.isFinite(entry?.x) && Number.isFinite(entry?.y)
    ? { x: entry.x + PIN_SIZE / 2, y: entry.y - PIN_SIZE / 2 }
    : { x: 640, y: 360 });
  return {
    kind: COMPANION_ANCHOR_KINDS.PIN, sceneId: sceneId ?? null,
    boardId: entry?.anchor?.scene ?? entry?.scene ?? null, route: entry?.anchor?.route ?? null,
    anchor: entry?.anchor?.['x-anchor'] ?? null, anchorId: entry?.anchor?.['x-anchor']?.anchorId ?? null,
    normalizedPoint: entry?.anchor?.point ?? null, parkedBoardDraft: true, parkedEntry: entry, isUnsentDraft: true,
    draftId: entry?.id ?? null, draftText: String(entry?.text ?? entry?.draftText ?? ''),
    point: { x: Math.round(pt.x), y: Math.round(pt.y) },
  };
}

/** 构建气泡形变顶层头像节点（收缩时固定置于形变背景之上，与真实头像钉 1:1 一致）。 */
export function renderPinMorphAvatar(/** @type {any} */ { isPinPopover, focusPin, isParkedPinDraft = false, authorProfile }) {
  if (!isPinPopover || (!focusPin && !isParkedPinDraft)) return null;
  const visual = focusPin ? derivePinVisualState(focusPin) : { mode: 'avatar', status: null };
  if (visual.mode === 'avatar-ip') {
    return <MiyooAvatar size={26} status={visual.status} breathing={false} label="MiYoo AI" />;
  }
  const identity = resolveAuthorIdentity(
    { author: focusPin?.author ?? authorProfile?.name, 'x-author-avatar': focusPin?.authorAvatar },
    authorProfile,
  );
  return <ReviewAvatar name={identity.name} avatar={identity.avatar} src={identity.src} size={PIN_SIZE - 4} />;
}

/**
 * 点击「通过」核验气泡条目（或当前气泡从画布消失）时，立即关闭完整会话面板并清理悬停状态。
 */
export function usePinVerifyAutoDismiss(/** @type {any} */ {
  state, stateRef, activeFocusPin, handleVerifyItem, cancelPinHoverArm, setRestoreNotice, lastAnchorSigRef, dispatch,
  showTransientStatus = null, getLastError = null,
}) {
  const hadFocusPinIdRef = useRef(/** @type {any} */ (null));
  const dismissVerifiedPin = useCallback(() => {
    hadFocusPinIdRef.current = null;
    cancelPinHoverArm?.();
    setRestoreNotice?.(null);
    if (lastAnchorSigRef) lastAnchorSigRef.current = '';
    dispatch({ type: 'DISMISS' });
  }, [cancelPinHoverArm, setRestoreNotice, lastAnchorSigRef, dispatch]);

  useEffect(() => {
    const isTrackedPin = Boolean(
      state.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN
      && state.focusPinId
      && !state.anchor?.freeCanvas
      && !state.anchor?.parkedBoardDraft,
    );
    if (isTrackedPin && activeFocusPin) {
      hadFocusPinIdRef.current = state.focusPinId;
      return;
    }
    if (isTrackedPin && !activeFocusPin && hadFocusPinIdRef.current === state.focusPinId) {
      dismissVerifiedPin();
    } else if (!isTrackedPin) {
      hadFocusPinIdRef.current = null;
    }
  }, [state.anchor, state.focusPinId, activeFocusPin, dismissVerifiedPin]);

  return useCallback(async (/** @type {any} */ item) => {
    if (!item?.id) return false;
    const ok = await handleVerifyItem?.(item.id);
    if (ok === false) {
      const errMsg = getLastError?.();
      showTransientStatus?.(errMsg || '验收未生效，请刷新页面后重试', 0);
      return false;
    }
    if (shouldDismissPinAfterVerify({ state: stateRef.current, focusPin: activeFocusPin, verifiedItemId: item.id })) {
      dismissVerifiedPin();
    }
    return ok;
  }, [handleVerifyItem, stateRef, activeFocusPin, dismissVerifiedPin, showTransientStatus, getLastError]);
}

/**
 * 胶囊输入框失焦立刻收起守卫：捕获胶囊内部 pointerdown 防止点击左侧 Agent 图标/语音/发送/删除时误收起，
 * 外部失焦（含点进画板 iframe、点空白、点侧栏或 Tab 切出）立刻触发 dismissRef。
 */
export function useCapsuleBlurDismiss(/** @type {any} */ {
  isComposerActive = true, setCapsuleInputFocused, portalRef, submenuOpenRef, anySubmenuOpen, submitting, composing, voiceActive, dismissRef,
}) {
  const internalPointerRef = useRef(/** @type {any} */ ({ down: false, timer: null }));
  const activeRef = useRef(isComposerActive);
  activeRef.current = isComposerActive;
  useEffect(() => () => clearTimeout(internalPointerRef.current.timer), []);
  const markInternalPointerDown = useCallback(() => {
    internalPointerRef.current.down = true;
    clearTimeout(internalPointerRef.current.timer);
    internalPointerRef.current.timer = setTimeout(() => { internalPointerRef.current.down = false; }, 50);
  }, []);
  const handleCapsuleInputFocusChange = useCallback((/** @type {any} */ focused, /** @type {any} */ event = null) => {
    setCapsuleInputFocused(focused);
    if (!focused && activeRef.current && shouldDismissComposerOnBlur({
      relatedTarget: event?.relatedTarget ?? null,
      currentTarget: event?.currentTarget ?? null,
      portalEl: portalRef?.current ?? null,
      internalPointerDown: internalPointerRef.current.down,
      submenuOpen: Boolean(submenuOpenRef?.current || anySubmenuOpen),
      submitting: Boolean(submitting),
      composing: Boolean(composing),
      voiceActive: Boolean(voiceActive),
    })) {
      dismissRef?.current?.({ hideCompletely: true, fromOutside: true });
    }
  }, [setCapsuleInputFocused, portalRef, submenuOpenRef, anySubmenuOpen, submitting, composing, voiceActive, dismissRef]);
  return { markInternalPointerDown, handleCapsuleInputFocusChange };
}

/** 统一求解随行 AI 悬浮球与头像钉容器本体形变落点。 */
export function useCompanionPlacementSolver(/** @type {any} */ {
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
      return { placement: null, pinMorph: null, safeViewport: safe, livePinPoint: null, resolvedObstacles: EMPTY_LIST };
    }
    if (isPinPopover) {
      const planeRect = layoutSnapshot?.planeRect ?? null;
      const projected = (focusPin && anchorStore && liveCamera && planeRect)
        ? anchorStore.projectPinToScreen(focusPin, liveCamera, planeRect, bridges, { includeAvoidance: true, activeSceneOnly: true })
        : (state.anchor.freeCanvas && state.anchor.worldPoint && liveCamera && planeRect
          ? (() => {
            const raw = worldToScreen(state.anchor.worldPoint, liveCamera, planeRect);
            return raw ? { x: raw.x + PIN_SIZE / 2, y: raw.y - PIN_SIZE / 2 } : null;
          })()
          : (state.anchor.parkedBoardDraft && state.anchor.boardId && anchorStore && liveCamera && planeRect
            ? projectBoardDraftPoint(state.anchor, { anchorStore, camera: liveCamera, planeRect, bridges })
            : null));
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
      return { placement: null, pinMorph: solved, safeViewport: safe, livePinPoint: screenPoint, resolvedObstacles: EMPTY_LIST };
    }

    const hasStyleContext = Boolean(state.styleSummary || state.styleDiffs?.length);
    const composerSurfaceSize = placementPhase === COMPANION_STATES.COMPOSER
      ? { surfaceWidth: COMPANION_COMPOSER_WIDTH, surfaceHeight: COMPANION_COMPOSER_HEIGHT + (hasStyleContext ? 36 : 0) }
      : null;
    const draggedSeq = activeDraggedPos?.seq ?? 0;
    const targetOrPointerChanged = pinnedSideRef.current.key !== anchorTargetKey || pinnedSideRef.current.pointerKey !== pointerKey;
    if (
      targetOrPointerChanged
      || pinnedSideRef.current.draggedSeq !== draggedSeq
      || (!keepExpandLock && pinnedSideRef.current.layoutVersion !== layoutVersion)
    ) {
      if (!keepExpandLock) prevPlacementRef.current = null;
      pinnedSideRef.current = {
        key: anchorTargetKey,
        side: keepExpandLock && !targetOrPointerChanged ? pinnedSideRef.current.side : null,
        expandDir: keepExpandLock && pinnedSideRef.current.key === anchorTargetKey ? pinnedSideRef.current.expandDir : null,
        layoutVersion, pointerKey, draggedSeq,
      };
    }
    const lockedExpandDir = keepExpandLock ? pinnedSideRef.current.expandDir : null;
    const collidesVisiblePin = (/** @type {any} */ box) => {
      if (!box || !isPill || isCommentDraft || !anchorStore?.projectVisiblePinPoints || !layoutSnapshot?.planeRect) return false;
      const pinPoints = anchorStore.projectVisiblePinPoints(liveCamera ?? canvasCameraStore.getSnapshot(), layoutSnapshot.planeRect);
      return isPointNearUnifiedPin({ x: box.x + COMPANION_PILL_SIZE / 2, y: box.y + COMPANION_PILL_SIZE / 2 }, pinPoints, 48);
    };
    if (activeDraggedPos) {
      const draggedResolved = computeDraggedCompanionPlacement({
        draggedPos: activeDraggedPos, safe, phase: placementPhase, lockedExpandDir, ...composerSurfaceSize,
      });
      if (collidesVisiblePin(draggedResolved)) {
        return { placement: null, pinMorph: null, safeViewport: safe, livePinPoint: null, resolvedObstacles: EMPTY_LIST };
      }
      if (draggedResolved) {
        prevPlacementRef.current = draggedResolved;
        const nextExpandDir = (!isPill && draggedResolved.expandDir)
          ? draggedResolved.expandDir
          : (keepExpandLock ? (pinnedSideRef.current.expandDir ?? draggedResolved.expandDir ?? null) : (draggedResolved.expandDir ?? null));
        pinnedSideRef.current = { key: anchorTargetKey, side: draggedResolved.side ?? null, expandDir: nextExpandDir, layoutVersion, pointerKey, draggedSeq };
      }
      return { placement: draggedResolved, pinMorph: null, safeViewport: safe, livePinPoint: null, resolvedObstacles: EMPTY_LIST };
    }

    let effectiveAnchor = state.anchor;
    if (isCommentDraft && state.anchor.freeCanvas && state.anchor.worldPoint && liveCamera && layoutSnapshot?.planeRect) {
      const projected = worldToScreen(state.anchor.worldPoint, liveCamera, layoutSnapshot.planeRect);
      if (projected) {
        effectiveAnchor = {
          ...state.anchor,
          point: { x: Math.round(projected.x + PIN_SIZE / 2), y: Math.round(projected.y - PIN_SIZE / 2) },
        };
      }
    }
    const effectiveLockedSide = state.lockedSide ?? (keepExpandLock ? pinnedSideRef.current.side : null);
    const resolvedObstacles = obstacles ?? (
      (anchorStore && liveCamera && layoutSnapshot?.planeRect)
        ? collectCompanionLiveObstacles(effectiveAnchor, { anchorStore, camera: liveCamera, planeRect: layoutSnapshot.planeRect, doc: null })
        : (layoutSnapshot?.liveObstacles ?? EMPTY_LIST)
    );
    const resolved = computeCompanionPlacement({
      anchor: effectiveAnchor, viewport: vp, phase: placementPhase, ...composerSurfaceSize,
      obstacles: resolvedObstacles, lastPointerPoint,
      inspectorRect: resolvedInspector, toolbarRect: resolvedToolbar, leftPanelRect: resolvedLeft, bottomBarRect: resolvedBottom,
      prevSide: prevPlacementRef.current ? state.placementSide : null,
      prevPlacement: prevPlacementRef.current, lockedSide: effectiveLockedSide, lockedExpandDir,
    });
    if (collidesVisiblePin(resolved)) {
      return { placement: null, pinMorph: null, safeViewport: safe, livePinPoint: null, resolvedObstacles };
    }
    if (resolved) {
      prevPlacementRef.current = resolved;
      const nextSide = (keepExpandLock && pinnedSideRef.current.side) || (resolved.side && resolved.side !== 'center' ? resolved.side : null);
      const nextExpandDir = (!isPill && resolved.expandDir)
        ? resolved.expandDir
        : (keepExpandLock ? (pinnedSideRef.current.expandDir ?? resolved.expandDir ?? null) : (resolved.expandDir ?? null));
      pinnedSideRef.current = { key: anchorTargetKey, side: nextSide, expandDir: nextExpandDir, layoutVersion, pointerKey, draggedSeq };
    }
    return { placement: resolved, pinMorph: null, safeViewport: safe, livePinPoint: null, resolvedObstacles };
  }, [
    state.anchor, isPinPopover, isCommentDraft, focusPin, anchorStore, liveCamera, liveAnchorSnap, bridges,
    anchorTargetKey, activeDraggedPos, layoutSnapshot, viewportRect, placementPhase, rawTargetWidth,
    keepExpandLock, isPill, layoutVersion, pointerKey, obstacles, lastPointerPoint, inspectorRect, toolbarRect,
    leftPanelRect, bottomBarRect, state.placementSide, state.lockedSide, state.styleSummary, state.styleDiffs,
    pinnedSideRef, prevPlacementRef,
  ]);
}

/** 统一执行孤儿自由草稿与未发送草稿气泡删除。 */
export async function deleteCompanionDraftPin(/** @type {any} */ {
  anchor = null, pinId = null, autoReclaimEmpty = false,
  review = null, unifiedPins = EMPTY_LIST, changeSheet = null, styles = null, bridges = null, boards = null,
} = {}) {
  if (anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT) {
    if (anchor.freeCanvas) review?.discardFreeDraft?.(anchor.draftId ?? null);
    else review?.closeDraft?.({ discard: true });
    return true;
  }
  if ((anchor?.freeCanvas || anchor?.parkedBoardDraft) && (anchor.draftId || pinId)) {
    review?.discardFreeDraft?.(anchor.draftId ?? pinId);
    return true;
  }
  if (autoReclaimEmpty) return false;

  const targetPin = pinId ? unifiedPins.find((/** @type {any} */ p) => p.id === pinId) : null;
  if (!targetPin || targetPin.lifecycle !== PIN_LIFECYCLES.DRAFT) return false;
  const styleIds = (targetPin.items ?? []).filter((/** @type {any} */ it) => it?.kind === 'style' && it.status === 'pending').map((/** @type {any} */ it) => it.id).filter(Boolean);
  if (styleIds.length > 0) {
    await undoPendingStyleItems({ itemIds: styleIds, pinId: targetPin.id, changeSheet, styles, bridges, boards, unifiedPins });
  }
  const commentItems = (targetPin.items ?? []).filter((/** @type {any} */ it) => it?.kind === 'comment' && it.status === 'pending' && it.annotationId);
  for (const item of commentItems) {
    await review?.deleteDraftAnnotation?.(item.annotationId);
  }
  return true;
}

/** 统一执行随行指令、自由画布草稿与未发评论/样式气泡直发。 */
export async function submitCompanionPromptAction(/** @type {any} */ {
  text = '', skills = [], preferredMcps = [], targetAgentId = null, anchor = null, pendingStyleItemIds = [],
  current = null, review = null, selectedBoardIds = EMPTY_LIST, styles = null, changeSheet = null,
  boards = null, sceneBoundAgent = null, targetAgent = null, dispatchTargetItems = null,
  showTransientStatus = null, onResetFreeDraft = null, onError = null,
} = {}) {
  const reportError = (/** @type {any} */ errOrMessage, fallback = '指令保存失败，请重试') => {
    const message = (typeof errOrMessage === 'string' ? errOrMessage : errOrMessage?.message) || fallback;
    const code = typeof errOrMessage === 'object' && errOrMessage !== null ? (errOrMessage.code ?? null) : null;
    if (typeof onError === 'function') onError({ message, code });
    else showTransientStatus?.(message, 0);
  };
  const trimmed = String(text ?? '').trim();
  const resolvedTargetId = targetAgentId ?? sceneBoundAgent?.agentId ?? targetAgent?.agentId ?? null;

  if (anchor?.freeCanvas && (anchor.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT || anchor.kind === COMPANION_ANCHOR_KINDS.PIN)) {
    if (!trimmed) return false;
    const payload = buildFreeCanvasPromptPayload({
      text: trimmed, anchor, currentSceneId: current?.id ?? null, currentSceneTitle: current?.title ?? null, skills, preferredMcps,
    });
    let created = null;
    try { created = await changeSheet?.upsertPrompt?.(payload); } catch (err) {
      reportError(err, '指令保存失败，请重试');
      return false;
    }
    if (!created?.id) { reportError(changeSheet?.getLastError?.() || '指令保存失败，请重试'); return false; }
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

  if (anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && anchor?.parkedBoardDraft && review?.submitDirect) {
    if (!trimmed) return false;
    const res = await review.submitDirect(trimmed, {
      targetAgentId: resolvedTargetId, skills, preferredMcps,
      parkedDraftId: anchor.draftId, parkedDraft: anchor.parkedEntry,
    });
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
  const hasConcretePinElement = Boolean(
    anchor?.selector
    || anchor?.normalizedPoint
    || anchor?.anchor?.element?.selector
    || anchor?.anchor?.element?.point
    || anchor?.anchor?.target?.css,
  );
  const isElementPin = anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && hasConcretePinElement;
  const isElementTarget = anchor?.kind === COMPANION_ANCHOR_KINDS.ELEMENT || isElementPin;
  const targetType = isElementTarget ? 'element' : isSectionTarget ? 'section' : boardId ? 'board' : 'scene';

  const itemIds = [...(Array.isArray(pendingStyleItemIds) ? pendingStyleItemIds.filter(Boolean) : [])];
  if (isElementTarget && boardId && anchor?.selector && !itemIds.length) {
    await styles?.flush?.();
    itemIds.push(...selectElementDeliverableItemIds(/** @type {any} */ ({
      items: changeSheet?.getLatestItems?.() ?? [], sceneId: boardId, selector: anchor.selector, route: anchor.route,
    })));
  }

  if (!trimmed && itemIds.length > 0) {
    return Boolean(await dispatchTargetItems?.({ itemIds, boardId, refreshFirst: false, targetAgentId: resolvedTargetId }));
  }
  if (!trimmed) return false;

  let fullAnchor = anchor?.anchor ?? null;
  const anchorId = anchor?.anchorId ?? fullAnchor?.anchorId ?? null;
  const cachedCrop = anchorId ? companionStreamStore.getAnchorCrop(anchorId) : null;
  if (fullAnchor && cachedCrop && !fullAnchor.cropRef) fullAnchor = { ...fullAnchor, cropRef: cachedCrop };
  const fallbackBoardPt = deriveBoardPointFromAnchor(fullAnchor);
  const normalizedPt = anchor?.kind === COMPANION_ANCHOR_KINDS.PIN
    ? (anchor.normalizedPoint ?? fallbackBoardPt)
    : (anchor?.point ?? fallbackBoardPt);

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
    reportError(err, '指令保存失败，请重试');
    return false;
  }
  if (!created?.id) { reportError(changeSheet?.getLastError?.() || '指令保存失败，请重试'); return false; }
  ensureAnchorCropAttached({ anchorId, created, store: companionStreamStore, attachAnchorCrop: changeSheet?.attachAnchorCrop });
  itemIds.push(created.id);
  const dispatched = Boolean(await dispatchTargetItems?.({ itemIds, boardId, refreshFirst: false, targetAgentId: resolvedTargetId }));
  if (!dispatched) reportError(changeSheet?.getLastError?.() || '发送失败，请稍后重试');
  return dispatched;
}
