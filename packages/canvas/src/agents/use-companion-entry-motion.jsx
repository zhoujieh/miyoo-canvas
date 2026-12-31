// @ts-check
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { resolveCompanionSurfaceRadius, useMeasuredMorphHeight, useUiFontScale } from '../ui/companion-composer';
import { animateMotionValue, useMotionValue } from '../ui/motion';
import { PIN_SIZE } from '../review/review-geometry.mjs';
import { CAPSULE_EXPANDED_WIDTH, resolveLeadingIconMorph } from './companion-capsule';
import {
  COMPANION_CARD_WIDTH,
  COMPANION_ENTRY_GLIDE_MAX_PX,
  COMPANION_ENTRY_GLIDE_TRANSITION,
  COMPANION_PILL_SIZE,
  COMPANION_STATES,
  computePillDragConstraints,
  isCompanionDirtyLocked,
} from './companion-entry-model.mjs';
import {
  useCompanionEntryNonce,
  useCompanionPillInteraction,
  useCompanionPlacementSolver,
} from './use-companion-pill-interaction';
import '../ui/companion-entry.css';

/** @param {any} params */
function useCompanionGlideAndMeasure({
  state,
  ui,
  dispatchUi,
  isVisible,
  isPinPopover,
  isCommentDraft,
  isPill,
  isComposer,
  isExpandIntent,
  placement,
  liveCamera,
  layoutSnapshot,
  pillInteraction,
  activeDraggedPos,
  targetWidth,
  entryNonce,
  roundedX,
  roundedY,
  stageName,
  reduced,
}) {
  const morphInnerRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const prevMorphRef = useRef({ width: targetWidth, nonce: 0 });
  const glidePrevRef = useRef({ x: roundedX, y: roundedY, nonce: entryNonce, visible: false, ready: false });

  useEffect(() => {
    if (reduced || !isVisible || isPinPopover || prevMorphRef.current.nonce !== entryNonce) {
      prevMorphRef.current = { width: targetWidth, nonce: entryNonce };
      dispatchUi({ type: 'SET_FIELD', key: 'morphing', value: false });
      return undefined;
    }
    if (prevMorphRef.current.width === targetWidth) return undefined;
    prevMorphRef.current = { width: targetWidth, nonce: entryNonce };
    dispatchUi({ type: 'SET_FIELD', key: 'morphing', value: true });
    const timer = setTimeout(() => dispatchUi({ type: 'SET_FIELD', key: 'morphing', value: false }), 420);
    return () => clearTimeout(timer);
  }, [targetWidth, entryNonce, reduced, isVisible, isPinPopover, dispatchUi]);

  const glideX = useMotionValue(0);
  const glideY = useMotionValue(0);
  const glideEnabled = Boolean(isVisible && !isPinPopover && !isCommentDraft && isPill && placement);
  const glideInstant = Boolean(liveCamera?.moving || layoutSnapshot?.cameraMoving || pillInteraction.isDragging || activeDraggedPos);
  useLayoutEffect(() => {
    const prev = glidePrevRef.current;
    if (!glideEnabled || reduced || glideInstant || !prev.ready || !prev.visible || prev.nonce !== entryNonce) {
      glideX.jump(0);
      glideY.jump(0);
      glidePrevRef.current = { x: roundedX, y: roundedY, nonce: entryNonce, visible: isVisible, ready: glideEnabled };
      return undefined;
    }
    const dx = (prev.x + glideX.get()) - roundedX;
    const dy = (prev.y + glideY.get()) - roundedY;
    glidePrevRef.current = { x: roundedX, y: roundedY, nonce: entryNonce, visible: true, ready: true };
    const dist = Math.hypot(dx, dy);
    if (dist < 1 || dist > COMPANION_ENTRY_GLIDE_MAX_PX) {
      glideX.jump(0);
      glideY.jump(0);
      return undefined;
    }
    glideX.jump(dx);
    glideY.jump(dy);
    const ax = animateMotionValue(glideX, 0, COMPANION_ENTRY_GLIDE_TRANSITION);
    const ay = animateMotionValue(glideY, 0, COMPANION_ENTRY_GLIDE_TRANSITION);
    return () => { ax?.stop?.(); ay?.stop?.(); };
  }, [glideEnabled, isVisible, reduced, glideInstant, roundedX, roundedY, entryNonce, glideX, glideY]);

  const fontScale = useUiFontScale();
  const hasComposerContextBar = Boolean(
    state.styleSummary
    || (Array.isArray(state.styleDiffs) && state.styleDiffs.length > 0)
    || ui.selectedSkills.length > 0
    || ui.selectedMcps.length > 0
    || (isExpandIntent && state.anchor?.expandIntentLabel)
    || ui.submitError,
  );
  const isSteadyComposer = isComposer && (isPinPopover ? ui.pinMorphSettled : !ui.morphing);
  const shouldMeasureMorphHeight = isVisible && !reduced && !isCommentDraft && !isSteadyComposer && !isPill;
  const measuredMorphHeight = useMeasuredMorphHeight(morphInnerRef, {
    enabled: shouldMeasureMorphHeight,
    depsKey: `${isPinPopover ? state.focusPinId ?? '' : 'main'}:${stageName}:${ui.capsuleMultiline ? 'm' : 's'}`,
  });
  const shouldMeasureComposerRadiusHeight = isVisible && isComposer && !ui.capsuleMultiline && !hasComposerContextBar;
  const measuredComposerRadiusHeight = useMeasuredMorphHeight(morphInnerRef, {
    enabled: shouldMeasureComposerRadiusHeight,
    depsKey: `${isPinPopover ? state.focusPinId ?? '' : 'main'}:r:${fontScale}:${stageName}:${ui.capsuleMultiline ? 'm' : 's'}`,
  });
  const targetRadius = resolveCompanionSurfaceRadius({
    isComposer, multiline: ui.capsuleMultiline, hasContextBar: hasComposerContextBar,
    measuredHeight: measuredComposerRadiusHeight ?? measuredMorphHeight, fontScale,
  });

  return { morphInnerRef, targetRadius, glideX, glideY, shouldMeasureMorphHeight, measuredMorphHeight };
}

/**
 * 管理随行 AI 浮层定位求解、拖动交互、侧向同步、宽度形变、平滑滑行及测量高度。
 * @param {any} params
 */
export function useCompanionEntryMotion({
  state, dispatch, ui, dispatchUi, effectivePhase, isPill, isComposer, isCard, isCommentDraft, isPinPopover,
  isExpandIntent, canPossiblyShow, focusPin, anchorStore, liveCamera, liveAnchorSnap, bridges, layoutSnapshot,
  viewportRect, layoutVersion, obstacles, lastPointerPoint, inspectorRect, toolbarRect, leftPanelRect, bottomBarRect,
  reduced, placementSideRef, clearArmTimer,
}) {
  const prevPlacementRef = useRef(/** @type {any} */ (null));
  const pinnedSideRef = useRef({
    key: '', side: /** @type {string | null} */ (null), expandDir: /** @type {string | null} */ (null),
    layoutVersion: -1, pointerKey: '', draggedSeq: 0,
  });

  const placementPhase = (effectivePhase === COMPANION_STATES.PILL || effectivePhase === COMPANION_STATES.HOVER_ARMING)
    ? COMPANION_STATES.PILL : effectivePhase;
  const anchorTargetKey = state.anchor
    ? `${state.anchor.kind}:${Array.isArray(state.anchor.boardIds) ? state.anchor.boardIds.join(',') : (state.anchor.boardId ?? '')}:${state.anchor.sectionId ?? ''}:${state.anchor.draftId ?? ''}:${state.anchor.selector ?? ''}:${state.anchor.sceneId ?? ''}:${state.focusPinId ?? state.anchor.anchorId ?? ''}`
    : '';
  const isHoverOrExpanded = state.phase === COMPANION_STATES.HOVER_ARMING || !isPill;
  const pointerKey = lastPointerPoint ? `${lastPointerPoint.x},${lastPointerPoint.y}` : '';
  const canDragPill = Boolean(isPill && canPossiblyShow && !isCommentDraft && !isPinPopover);

  const handleDragThresholdCrossed = useCallback(() => {
    clearArmTimer();
    dispatchUi({ type: 'SET_FIELD', key: 'pillHovered', value: false });
    dispatch({ type: 'POINTER_LEAVE' });
  }, [clearArmTimer, dispatch, dispatchUi]);

  const pillInteraction = useCompanionPillInteraction({
    isPill, isVisible: canPossiblyShow, canDragPill, anchorTargetKey, pointerKey, reduced,
    onDragThresholdCrossed: handleDragThresholdCrossed,
  });
  const activeDraggedPos = (!isCommentDraft && !isPinPopover) ? pillInteraction.activeDraggedPos : null;
  const rawTargetWidth = isPill ? COMPANION_PILL_SIZE : isCard ? COMPANION_CARD_WIDTH : CAPSULE_EXPANDED_WIDTH;
  const keepExpandLock = isHoverOrExpanded || ui.morphing;

  const { placement, pinMorph, safeViewport, livePinPoint, resolvedObstacles } = useCompanionPlacementSolver({
    state, isPinPopover, isCommentDraft, isPill, focusPin, anchorStore, liveCamera, liveAnchorSnap, bridges,
    anchorTargetKey, activeDraggedPos, layoutSnapshot, viewportRect, placementPhase, rawTargetWidth,
    keepExpandLock, layoutVersion, pointerKey, obstacles, lastPointerPoint,
    inspectorRect, toolbarRect, leftPanelRect, bottomBarRect, pinnedSideRef, prevPlacementRef,
  });

  const activeSide = pinMorph?.side ?? placement?.side ?? null;
  if (activeSide) placementSideRef.current = activeSide;
  useEffect(() => { if (activeSide) dispatch({ type: 'SYNC_PLACEMENT_SIDE', side: activeSide }); }, [activeSide, dispatch]);
  useEffect(() => {
    if (!isPinPopover || !liveCamera?.moving || !livePinPoint || !safeViewport || isCompanionDirtyLocked(state.dirty)) return;
    const outOfView = livePinPoint.x < safeViewport.left - PIN_SIZE || livePinPoint.x > safeViewport.right + PIN_SIZE
      || livePinPoint.y < safeViewport.top - PIN_SIZE || livePinPoint.y > safeViewport.bottom + PIN_SIZE;
    if (outOfView) dispatch({ type: 'DISMISS', hideCompletely: true });
  }, [isPinPopover, liveCamera?.moving, livePinPoint, safeViewport, state.dirty, dispatch]);

  const targetWidth = pinMorph?.width
    ? Math.round(pinMorph.width)
    : (placement?.width ? Math.min(rawTargetWidth, Math.round(placement.width)) : rawTargetWidth);
  const isVisible = Boolean(canPossiblyShow && (isPinPopover ? pinMorph : placement));
  const stageName = isPill ? 'pill' : isCard ? 'session-card' : 'composer';
  const activeStageKey = isVisible ? stageName : 'hidden';
  const roundedX = Math.round(placement?.x ?? 0);
  const roundedY = Math.round(placement?.y ?? 0);
  const pillX = placement && Number.isFinite(placement.pillX) ? Math.round(/** @type {number} */ (placement.pillX)) : roundedX;
  const pillY = placement && Number.isFinite(placement.pillY) ? Math.round(/** @type {number} */ (placement.pillY)) : roundedY;
  const effectiveExpandDir = (keepExpandLock ? pinnedSideRef.current.expandDir : null) ?? placement?.expandDir ?? (placement?.side === 'left' ? 'left' : 'right');
  const anchorX = effectiveExpandDir === 'left' ? (roundedX + targetWidth) : roundedX;

  const entryNonce = useCompanionEntryNonce({
    isVisible: Boolean(isVisible && !isPinPopover), anchorTargetKey, stageName, anchorX, roundedY, pillX, pillY,
    side: placement?.side ?? null, hostRect: state.anchor?.rect ?? null, obstacles: resolvedObstacles,
    reduced, isPinSurfaceShared: isPinPopover, isCommentDraft, isMorphing: ui.morphing,
    isDraggedOnCurrentTarget: Boolean(activeDraggedPos || liveCamera?.moving || layoutSnapshot?.cameraMoving),
  });
  if (ui.stageTransition.nonce !== entryNonce || ui.stageTransition.current !== activeStageKey) {
    dispatchUi({ type: 'SYNC_STAGE', nonce: entryNonce, stage: activeStageKey });
  }
  const iconMorph = resolveLeadingIconMorph({ fromStage: ui.stageTransition.prev, toStage: activeStageKey, reduced });
  const isReverseMorphToPill = iconMorph.direction === 'plus-to-pill';
  const showCollapsePlusGhost = isReverseMorphToPill && ui.stageTransition.seq > ui.dismissedGhostSeq;

  pillInteraction.syncGeometry({ baseX: roundedX, baseY: roundedY, safeViewport });
  const dragConstraints = canDragPill ? computePillDragConstraints({ pillX: roundedX, pillY: roundedY, safe: safeViewport }) : undefined;

  const glideAndMeasure = useCompanionGlideAndMeasure({
    state, ui, dispatchUi, isVisible, isPinPopover, isCommentDraft, isPill, isComposer, isExpandIntent,
    placement, liveCamera, layoutSnapshot, pillInteraction, activeDraggedPos, targetWidth, entryNonce,
    roundedX, roundedY, stageName, reduced,
  });

  return {
    placement, pinMorph, activeSide, targetWidth, isVisible, stageName, roundedX, roundedY,
    effectiveExpandDir, entryNonce, iconMorph, isReverseMorphToPill, showCollapsePlusGhost,
    canDragPill, pillInteraction, dragConstraints, ...glideAndMeasure,
  };
}
