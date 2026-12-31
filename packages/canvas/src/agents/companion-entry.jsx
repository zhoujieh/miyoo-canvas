// @ts-check
import React, { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { canvasAnchorStore } from '../canvas/canvas-anchor-store.mjs';
import { canvasCameraStore } from '../canvas/canvas-camera-store.mjs';
import { renderPinMorphSurface } from '../ui/companion-composer';
import { MiYooProvider, canvasTheme } from '../ui/controls';
import { MiyooStatusRing } from '../ui/miyoo-status-ring';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, motion, useReducedMotion } from '../ui/motion';
import { buildPinCapsuleContextModel } from '../review/pin-interaction-matrix.mjs';
import { themeStore } from '../workspace/theme.mjs';
import { COMPANION_CHROME_SELECTORS, readCompanionChromeRects } from './companion-anchor-dom.mjs';
import { buildPendingLaunchDisplayAgent, useDefaultBotTarget } from './companion-inline-error';
import { companionStreamStore, isAskVisibleForScene, useCompanionStreamStore } from './companion-stream-store.mjs';
import {
  PILL_DRAG_ELASTIC, PILL_DRAG_TRANSITION,
  renderPinMorphAvatar, resolveCompanionPillAvatarStatus, resolveCompanionRingStatus,
  useCapsuleBlurDismiss,
} from './use-companion-pill-interaction';
import {
  COMPANION_PILL_SIZE, COMPANION_STATES, HOVER_ARM_DELAY_MS, HOVER_LEAVE_DELAY_MS,
  isCompanionPointerInside, resolveCommentDraftMotion, resolveCompanionEntryMotion,
} from './companion-entry-model.mjs';
import {
  deriveCompanionAnchorMeta, resolveCompanionPlaceholder, resolveCompanionPortalStyle, resolveCompanionSurfaceFlags,
} from './companion-entry-reducer.mjs';
import {
  preloadCompanionSessionCard, renderCompanionSurfaceBody, useCompanionOutsideDismiss, useCompanionSurfaceActions,
} from './companion-entry-views';
import { useCompanionEntryDraft } from './use-companion-entry-draft';
import { useCompanionEntryMotion } from './use-companion-entry-motion';

const EMPTY = /** @type {readonly any[]} */ (Object.freeze([]));
const EMPTY_OBJ = /** @type {Readonly<Record<string, any>>} */ (Object.freeze({}));
const NOOP_SUBSCRIBE = () => () => {};
const MORPH_SPRING = { type: /** @type {const} */ ('spring'), stiffness: 420, damping: 34, mass: 0.75 };

/** @public */
export { COMPANION_CHROME_SELECTORS, preloadCompanionSessionCard, readCompanionChromeRects, resolveCompanionPillAvatarStatus, resolveCompanionRingStatus };

/** @param {any} s @param {any} ctx */
function countPendingAsksForScene(s, ctx) {
  const queue = s.askUserQueue;
  if (!Array.isArray(queue) || queue.length === 0) return 0;
  const turns = ctx.sceneId ? (s.turnsByScene?.[ctx.sceneId] ?? EMPTY) : EMPTY;
  let turnIds = null;
  let count = 0;
  for (const ask of queue) {
    if (ask?.status !== 'pending') continue;
    if (!turnIds && turns.length > 0) turnIds = new Set(turns.map((/** @type {any} */ t) => t?.turnId).filter(Boolean));
    if (isAskVisibleForScene(ask, { ...ctx, sceneTurnIds: turnIds })) count += 1;
  }
  return count;
}

/** @param {any} params */
function useCompanionHoverTimers({ phase, pendingAskCount, isParkedPinDraft, anchor, focusPinId, latestFreeDraftTextRef, hasPendingStylesToSend, placementSideRef, onDeleteDraftPin, dispatch }) {
  const timersRef = useRef(/** @type {{ arm: ReturnType<typeof setTimeout> | null, leave: ReturnType<typeof setTimeout> | null }} */ ({ arm: null, leave: null }));
  const clearArmTimer = useCallback(() => { if (timersRef.current.arm) clearTimeout(timersRef.current.arm); }, []);
  useEffect(() => {
    clearArmTimer();
    if (phase !== COMPANION_STATES.HOVER_ARMING) return undefined;
    void preloadCompanionSessionCard().catch((/** @type {unknown} */ err) => {
      console.debug?.('[companion-entry] 悬停预热会话卡失败', err);
    });
    const armId = setTimeout(() => dispatch({
      type: 'HOVER_ARM_TIMER_FIRED',
      targetPhase: pendingAskCount > 0 ? COMPANION_STATES.SESSION_CARD : COMPANION_STATES.COMPOSER,
      side: placementSideRef.current ?? 'bottom',
    }), HOVER_ARM_DELAY_MS);
    timersRef.current.arm = armId;
    return () => clearTimeout(armId);
  }, [phase, pendingAskCount, placementSideRef, clearArmTimer, dispatch]);
  useEffect(() => {
    if (timersRef.current.leave) clearTimeout(timersRef.current.leave);
    if (phase !== COMPANION_STATES.HOVER_LEAVING) return undefined;
    const leaveId = setTimeout(() => {
      if (isParkedPinDraft && anchor?.draftId && !String(latestFreeDraftTextRef.current ?? '').trim() && !hasPendingStylesToSend) {
        void onDeleteDraftPin?.({ anchor, pinId: focusPinId, autoReclaimEmpty: true });
      }
      dispatch({ type: 'LEAVE_TIMER_FIRED' });
    }, HOVER_LEAVE_DELAY_MS);
    timersRef.current.leave = leaveId;
    return () => clearTimeout(leaveId);
  }, [phase, isParkedPinDraft, anchor, focusPinId, latestFreeDraftTextRef, hasPendingStylesToSend, onDeleteDraftPin, dispatch]);
  return clearArmTimer;
}

/** @param {any} props */
function renderCompanionPortals(props) {
  const {
    state, ui, dispatchUi, isVisible, isPinPopover, isPill, isComposer, isCommentDraft, reduced,
    portalRef, morphInnerRef, placement, pinMorph, targetWidth, targetRadius, stageName,
    roundedX, roundedY, effectiveExpandDir, entryNonce, pendingAskCount, isPillVisualHover,
    canDragPill, pillInteraction, dragConstraints, glideX, glideY, shouldMeasureMorphHeight, measuredMorphHeight,
    ringStatus, ringVariant, focusPin, isParkedPinDraft, authorProfile, isHoverPreviewDraft,
    onLockFreeDraft, markInternalPointerDown, handleSurfaceEnter, handleSurfaceLeave, surfaceBody,
  } = props;
  const morphTransition = reduced ? { duration: MOTION_DURATION.reduced } : MORPH_SPRING;
  const entryMotion = isCommentDraft ? resolveCommentDraftMotion({ side: placement?.side, reduced }) : resolveCompanionEntryMotion({ side: placement?.side, reduced });
  const portalStyle = resolveCompanionPortalStyle({ roundedX, roundedY, targetWidth, effectiveExpandDir, isCommentDraft, growOrigin: placement?.growOrigin });
  const renderHoverBridge = (/** @type {any} */ rect) => (rect ? (
    <div className="companion-hover-bridge" data-testid="companion-hover-bridge" onPointerEnter={handleSurfaceEnter} onPointerLeave={handleSurfaceLeave}
      style={{ left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` }} />
  ) : null);

  return (
    <>
      {isVisible && isPinPopover && pinMorph?.hoverBridge && renderHoverBridge(pinMorph.hoverBridge)}
      <AnimatePresence>
        {isVisible && isPinPopover && pinMorph && renderPinMorphSurface({
          surfaceKey: `pin-popover-${state.focusPinId ?? 'active'}`, portalRef, innerRef: morphInnerRef,
          targetHeight: shouldMeasureMorphHeight ? measuredMorphHeight : null, phase: state.phase, stageName,
          pinMorph, targetRadius, reduced, hasAsk: pendingAskCount > 0, multiline: isComposer && ui.capsuleMultiline,
          morphing: !ui.pinMorphSettled, avatarNode: renderPinMorphAvatar({ isPinPopover, focusPin, isParkedPinDraft, authorProfile }),
          ringNode: <MiyooStatusRing status={ringStatus} variant={ringVariant} reduced={reduced} data-testid="companion-pill-brand-ring" />,
          onMorphStart: () => dispatchUi({ type: 'SET_FIELD', key: 'pinMorphSettled', value: false }),
          onMorphComplete: (/** @type {any} */ def) => { if (def === 'expanded') dispatchUi({ type: 'SET_FIELD', key: 'pinMorphSettled', value: true }); },
          onPointerEnter: handleSurfaceEnter, onPointerLeave: handleSurfaceLeave, onPointerDownCapture: markInternalPointerDown, children: surfaceBody,
        })}
      </AnimatePresence>
      <AnimatePresence mode="wait">
        {isVisible && !isPinPopover && placement && (
          <motion.div
            key={isCommentDraft ? `comment-draft-${state.anchor?.draftId ?? ''}-${roundedX}-${roundedY}` : `companion-portal-${entryNonce}`}
            ref={portalRef} className="companion-entry-portal" data-testid="companion-entry-portal"
            data-companion-phase={state.phase} data-companion-stage={stageName} data-companion-side={placement.side} data-expand-dir={effectiveExpandDir}
            initial={entryMotion.initial} animate={entryMotion.animate} exit={/** @type {any} */ (entryMotion.exit)} transition={/** @type {any} */ (entryMotion.transition)} style={portalStyle}
          >
            {!isPill && renderHoverBridge(placement.bridgeRect)}
            <motion.div className="companion-entry-glide" style={{ x: glideX, y: glideY }}>
              <motion.div
                className="companion-morph-surface ui-glass" data-testid="companion-morph-surface" data-stage={stageName} data-morphing={ui.morphing ? 'true' : undefined}
                data-multiline={isComposer && ui.capsuleMultiline ? 'true' : undefined} data-has-ask={pendingAskCount > 0 || undefined}
                data-pill-hovered={isPillVisualHover ? 'true' : undefined} data-dragging={pillInteraction.isDragging ? 'true' : undefined} data-draggable={canDragPill ? 'true' : undefined}
                drag={canDragPill} dragMomentum={canDragPill && !reduced} dragElastic={PILL_DRAG_ELASTIC} dragConstraints={dragConstraints} dragTransition={PILL_DRAG_TRANSITION}
                onDragStart={canDragPill ? pillInteraction.dragHandlers.onDragStart : undefined} onDrag={canDragPill ? pillInteraction.dragHandlers.onDrag : undefined}
                onDragEnd={canDragPill ? pillInteraction.dragHandlers.onDragEnd : undefined} onDragTransitionEnd={canDragPill ? pillInteraction.dragHandlers.onDragTransitionEnd : undefined}
                style={{ transformOrigin: effectiveExpandDir === 'left' ? 'right center' : 'left center', ...(canDragPill ? { x: pillInteraction.dragX, y: pillInteraction.dragY } : null) }}
                initial={false} animate={isPill
                  ? { width: COMPANION_PILL_SIZE, height: COMPANION_PILL_SIZE, borderRadius: COMPANION_PILL_SIZE / 2 }
                  : { width: targetWidth, height: shouldMeasureMorphHeight && measuredMorphHeight !== null ? measuredMorphHeight : 'auto', borderRadius: targetRadius }}
                transition={morphTransition} onAnimationComplete={() => dispatchUi({ type: 'SET_FIELD', key: 'morphing', value: false })}
                onPointerDown={isHoverPreviewDraft ? () => onLockFreeDraft?.() : undefined} onPointerDownCapture={markInternalPointerDown}
                onPointerEnter={isPill ? undefined : handleSurfaceEnter} onPointerLeave={handleSurfaceLeave}
              >
                {!isCommentDraft && <MiyooStatusRing status={ringStatus} variant={ringVariant} reduced={reduced} data-testid="companion-pill-brand-ring" />}
                <div ref={morphInnerRef} className="companion-morph-surface-inner">{surfaceBody}</div>
              </motion.div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}

/**
 * 随行 MiYoo AI 入口与头像钉容器双向形变统一渲染器。
 * @param {any} props
 */
export function CompanionEntrySurface(/** @type {any} */ {
  state, dispatch, sceneId, sceneTitle = '', sceneBoardIds = EMPTY, connected = true, canCollaborateAgent = true,
  agents = EMPTY, activeAgents = EMPTY, targetAgent = null, authorProfile = null, isSceneWorking = false, launchState = null, storage = null,
  changeItems = EMPTY, focusItems = EMPTY, focusPin = null, anchorStore = canvasAnchorStore,
  cameraStore = canvasCameraStore, bridges = null, voice = null, promptVoiceResult = null, restoreNotice = null,
  lastPointerPoint = null, layoutVersion = 0, layoutSnapshot = null, obstacles = null, viewportRect = null, inspectorRect = null,
  toolbarRect = null, leftPanelRect = null, bottomBarRect = null, selectedBot = undefined, onSelectBot = null, onSelectSession = null, onConfirmLaunch = null,
  onSubmitPrompt = null, onSendFollowUp = null, onRestoreAnchor = null, onVerifyItem = null, onDismissItem = null, onUndoPendingStyles = null,
  onDeleteDraftPin = null, onChangeFreeDraftText = null, onExpandPinToSessionCard = null,
  initialDraftText = '', onChangeDraftText = null, onDismissCommentDraft = null, onDismissSceneEntry = null, onOutsideDismiss = null, onDismissExpandIntent = null,
  isHoverPreviewDraft = false, onEnterFreeDraft = null, onLeaveFreeDraft = null, onLockFreeDraft = null,
  companionPillEnabled = true, store = companionStreamStore,
}) {
  const reduced = Boolean(useReducedMotion());
  const anchorMeta = deriveCompanionAnchorMeta({ anchor: state.anchor, focusPinId: state.focusPinId, initialDraftText });
  const { isCommentDraft, isPinAnchor, isParkedPinDraft, isExpandIntent, isPinDraftComposer, activeDraftId, resolvedInitialDraftText, isSceneEntryAnchor } = anchorMeta;

  const portalRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const submenuOpenRef = useRef(false);
  const slashOpenRef = useRef(false);
  const placementSideRef = useRef(state.placementSide ?? 'bottom');
  placementSideRef.current = state.placementSide ?? 'bottom';

  const effectivePhase = state.phase === COMPANION_STATES.HOVER_LEAVING ? (state.returnPhase || COMPANION_STATES.COMPOSER) : state.phase;
  const isCameraMoving = Boolean(state.gestureSuppressed || (isCommentDraft && layoutSnapshot?.cameraMoving));
  const { isPill, isCard, isComposer } = resolveCompanionSurfaceFlags({ effectivePhase, phase: state.phase, hasAnchor: Boolean(state.anchor), isCommentDraft, isCameraMoving });
  const isExpandedSurface = Boolean(isComposer || isCard);
  const isPinPopover = Boolean(isPinAnchor && isExpandedSurface);

  const selectPendingAskCount = useCallback((/** @type {any} */ s) => countPendingAsksForScene(s, { sceneId, sceneBoardIds, agentId: targetAgent?.agentId ?? null, focusTurnId: state.focusTurnId ?? null }), [sceneId, sceneBoardIds, targetAgent?.agentId, state.focusTurnId]);
  const pendingAskCount = useCompanionStreamStore(selectPendingAskCount, store);
  const needPinContext = Boolean(isPinPopover && isComposer && focusPin);
  const askQueue = useCompanionStreamStore(s => (needPinContext ? s.askUserQueue : EMPTY), store);
  const sceneTurns = useCompanionStreamStore(s => (isExpandedSurface && sceneId ? (s.turnsByScene?.[sceneId] ?? EMPTY) : EMPTY), store);
  const streamingByTurn = useCompanionStreamStore(s => (needPinContext ? s.streamingByTurn : EMPTY_OBJ), store);
  const capabilities = useCompanionStreamStore(s => (isExpandedSurface ? s.capabilities : null), store);

  const draft = useCompanionEntryDraft({
    state, dispatch, sceneId, voice, promptVoiceResult, activeDraftId, resolvedInitialDraftText,
    isCommentDraft, isParkedPinDraft, isPinPopover, isPinDraftComposer, isCard, pendingAskCount,
    submenuOpenRef, slashOpenRef, onChangeDraftText, onChangeFreeDraftText,
  });
  const { ui, dispatchUi, setText, setSubmitError, setCapsuleInputFocused, dirtyLockedRef, lastFailedSubmitRef, pendingSubmitRef, latestFreeDraftTextRef, composerCaptureIdPrefix, promptVoicePhase, isVoiceRecording, voiceReady, composerVoice, isUnlockedPinHover, anySubmenuOpen, selectedSlashIds } = draft;

  const isBotControlled = selectedBot !== undefined;
  const { defaultBot, onlineBotCount } = useDefaultBotTarget({ launchState, storage, sceneId, enabled: !isBotControlled });
  const activeSelectedBot = isBotControlled ? selectedBot : (ui.preferSessionTarget ? null : (ui.localSelectedBot ?? (targetAgent?.kind === 'bot' ? targetAgent : defaultBot)));
  const effectiveTargetAgent = ui.pendingLaunchConfig?.agent ? buildPendingLaunchDisplayAgent(ui.pendingLaunchConfig, launchState) : (activeSelectedBot ?? targetAgent);

  const trackLiveCamera = Boolean((isPinPopover || isCommentDraft) && state.phase !== COMPANION_STATES.HIDDEN);
  const liveCamera = useSyncExternalStore(trackLiveCamera && cameraStore ? cameraStore.subscribe : NOOP_SUBSCRIBE, () => (trackLiveCamera && cameraStore ? cameraStore.getSnapshot() : null), () => (trackLiveCamera && cameraStore ? cameraStore.getSnapshot() : null));
  const liveAnchorSnap = useSyncExternalStore(trackLiveCamera && anchorStore ? anchorStore.subscribe : NOOP_SUBSCRIBE, () => (trackLiveCamera && anchorStore ? anchorStore.getSnapshot() : null), () => null);
  const liveIsCameraMoving = Boolean(state.gestureSuppressed || (isCommentDraft && (liveCamera?.moving || layoutSnapshot?.cameraMoving)));
  const canPossiblyShow = Boolean(state.phase !== COMPANION_STATES.HIDDEN && state.anchor && !(isCommentDraft && liveIsCameraMoving) && (companionPillEnabled || !isPill));
  const hasPendingStylesToSend = Array.isArray(state.pendingStyleItemIds) && state.pendingStyleItemIds.length > 0;
  const clearArmTimer = useCompanionHoverTimers({
    phase: state.phase, pendingAskCount, isParkedPinDraft, anchor: state.anchor, focusPinId: state.focusPinId,
    latestFreeDraftTextRef, hasPendingStylesToSend, placementSideRef, onDeleteDraftPin, dispatch,
  });

  const motionState = useCompanionEntryMotion({
    state, dispatch, ui, dispatchUi, effectivePhase, isPill, isComposer, isCard, isCommentDraft, isPinPopover,
    isExpandIntent, canPossiblyShow, focusPin, anchorStore, liveCamera, liveAnchorSnap, bridges, layoutSnapshot,
    viewportRect, layoutVersion, obstacles, lastPointerPoint, inspectorRect, toolbarRect, leftPanelRect, bottomBarRect,
    reduced, placementSideRef, clearArmTimer,
  });
  const allowEmptySubmit = Boolean(state.anchor?.allowEmptySubmit);
  const canSubmitComposer = !ui.submitting && (allowEmptySubmit || Boolean(ui.text.trim()) || hasPendingStylesToSend || Boolean(composerVoice.isListening || composerVoice.hasContent));
  const actions = useCompanionSurfaceActions({
    ui, dispatchUi, state, dispatch, sceneId, sceneTitle, agents, launchState, onlineBotCount,
    activeSelectedBot, targetAgent, voice, isVoiceRecording, pendingAskCount, composerCaptureIdPrefix, activeDraftId,
    isCommentDraft, isPinAnchor, isParkedPinDraft, isExpandIntent, isPinPopover, isCard, isSceneEntryAnchor,
    focusPin, activeSide: motionState.activeSide, allowEmptySubmit, hasPendingStylesToSend, isHoverPreviewDraft,
    dirtyLockedRef, submenuOpenRef, slashOpenRef, pendingSubmitRef, lastFailedSubmitRef, latestFreeDraftTextRef,
    onSubmitPrompt, onConfirmLaunch, onSelectBot, onSelectSession, onChangeDraftText, onChangeFreeDraftText,
    onLockFreeDraft, onDismissCommentDraft, onDeleteDraftPin, onDismissSceneEntry, onDismissExpandIntent,
    onOutsideDismiss, onUndoPendingStyles, onExpandPinToSessionCard, setText, setSubmitError,
  });

  const dismissRef = useRef(actions.handleDismiss);
  dismissRef.current = actions.handleDismiss;
  const { markInternalPointerDown, handleCapsuleInputFocusChange } = useCapsuleBlurDismiss({
    isComposerActive: Boolean(isComposer && state.phase === COMPANION_STATES.COMPOSER),
    setCapsuleInputFocused, portalRef, submenuOpenRef, anySubmenuOpen, submitting: ui.submitting, composing: ui.composing,
    voiceActive: isVoiceRecording || promptVoicePhase === 'summarizing', dismissRef,
  });
  useCompanionOutsideDismiss({ isCommentDraft, isComposer, isPinPopover, isVisible: motionState.isVisible, isPill, portalRef, submenuOpenRef, slashOpenRef, dismissRef });

  const sceneSessions = useMemo(() => {
    if (!sceneId || String(sceneId).startsWith(':')) return agents;
    const bound = agents.filter((/** @type {any} */ item) => Array.isArray(item?.groupIds) && item.groupIds.includes(sceneId));
    return bound.length ? bound : agents;
  }, [agents, sceneId]);
  const pinContext = useMemo(() => (!needPinContext ? null : buildPinCapsuleContextModel(focusPin, {
    activeAgents, askUserQueue: askQueue, turnsByScene: sceneId ? { [sceneId]: sceneTurns } : EMPTY_OBJ, sceneId, streamingByTurn,
  })), [needPinContext, focusPin, activeAgents, askQueue, sceneTurns, sceneId, streamingByTurn]);

  if (!canCollaborateAgent || (isCommentDraft && liveIsCameraMoving)) return null;

  const isPillVisualHover = Boolean(isPill && !motionState.pillInteraction.isDragging && (state.phase === COMPANION_STATES.HOVER_ARMING || ui.pillHovered));
  const pillAvatarStatus = resolveCompanionPillAvatarStatus({ pendingAskCount, isSceneWorking, isHovering: isPillVisualHover, isDragging: motionState.pillInteraction.isDragging, voiceReady, isVoiceRecording });
  const ringStatus = resolveCompanionRingStatus({ connected, pendingAskCount, isSceneWorking, isHovering: isPillVisualHover, isDragging: motionState.pillInteraction.isDragging });
  const handleSurfaceEnter = () => { if (motionState.pillInteraction.isDragging) return; if (isHoverPreviewDraft) onEnterFreeDraft?.(); dispatch({ type: 'POINTER_ENTER_SURFACE' }); };
  const handleSurfaceLeave = (/** @type {any} */ event) => {
    if (motionState.pillInteraction.isDragging || submenuOpenRef.current || slashOpenRef.current || anySubmenuOpen || state.pinLocked) return;
    if (isCompanionPointerInside(event?.relatedTarget, portalRef.current)) return;
    if (isHoverPreviewDraft) { if (!event?.relatedTarget?.closest?.('[data-draft-pin]')) onLeaveFreeDraft?.(); return; }
    dispatch({ type: 'POINTER_LEAVE' });
  };
  const surfaceBody = renderCompanionSurfaceBody({
    isPill, isComposer, isCard, showCollapsePlusGhost: motionState.showCollapsePlusGhost, isReverseMorphToPill: motionState.isReverseMorphToPill,
    ui, dispatchUi, effectiveTargetAgent, pendingAskCount, connected, voiceReady, isVoiceRecording, voice, pillAvatarStatus,
    pillInteraction: motionState.pillInteraction, contentFadeTransition: { duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.fast, ease: MOTION_EASE.out },
    reduced, state, dispatch, activeSide: motionState.activeSide,
    composerPlaceholder: resolveCompanionPlaceholder({ anchor: state.anchor, styleSummary: state.styleSummary, styleDiffs: state.styleDiffs, pinContext }),
    canSubmitComposer, pinContext, isExpandIntent, selectedSlashIds,
    skills: capabilities?.skills ?? EMPTY, mcps: capabilities?.mcps ?? EMPTY, slashCandidates: capabilities?.slashCandidates ?? null,
    agents, sceneSessions, activeSelectedBot, launchState, sceneId, sceneTitle, sceneBoardIds, storage,
    promptVoicePhase, composerCaptureIdPrefix, composerVoice, activeDraftId, isHoverPreviewDraft,
    isUnlockedPinHover, isPinPopover, iconMorph: motionState.iconMorph, handleCapsuleInputFocusChange, lastFailedSubmitRef,
    focusItems, changeItems, isParkedPinDraft, targetAgent, canCollaborateAgent, promptVoiceResult,
    onConfirmLaunch, onSendFollowUp, isPinAnchor, hasPendingStylesToSend, latestFreeDraftTextRef,
    onRestoreAnchor, restoreNotice, onVerifyItem, onDismissItem, store, ...actions,
  });

  return renderCompanionPortals({
    state, ui, dispatchUi, isPill, isComposer, isCommentDraft, isPinPopover, reduced, portalRef,
    pendingAskCount, isPillVisualHover, ringStatus, ringVariant: isPill ? 'pill' : 'expanded',
    focusPin, isParkedPinDraft, authorProfile, isHoverPreviewDraft, onLockFreeDraft,
    markInternalPointerDown, handleSurfaceEnter, handleSurfaceLeave, surfaceBody, ...motionState,
  });
}

/**
 * 通过 `document.body` Portal 挂载随行 MiYoo AI 入口与气泡展开浮层（绝不挂在画布缩放层内部）。
 * @param {any} props
 */
export function CompanionEntryPortal(/** @type {any} */ { portal = true, ...props }) {
  const themeSnapshot = useSyncExternalStore(themeStore ? themeStore.subscribe : NOOP_SUBSCRIBE, themeStore ? themeStore.getSnapshot : () => ({ mode: 'light' }), () => ({ mode: 'light' }));
  const themeMode = themeSnapshot?.mode === 'dark' ? 'dark' : 'light';
  if (typeof document === 'undefined' || !props.canCollaborateAgent) return null;
  if (!portal) return <CompanionEntrySurface {...props} />;
  return createPortal(<MiYooProvider theme={canvasTheme} mode={themeMode}><CompanionEntrySurface {...props} /></MiYooProvider>, document.body);
}
