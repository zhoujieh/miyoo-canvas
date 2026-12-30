// @ts-check
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { canvasAnchorStore } from '../canvas/canvas-anchor-store.mjs';
import { canvasCameraStore } from '../canvas/canvas-camera-store.mjs';
import { renderPinMorphSurface, resolveCompanionSurfaceRadius, useMeasuredMorphHeight, useUiFontScale } from '../ui/companion-composer';
import { MiYooProvider, canvasTheme } from '../ui/controls';
import { MiyooStatusRing } from '../ui/miyoo-status-ring';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, animateMotionValue, motion, useMotionValue, useReducedMotion } from '../ui/motion';
import { buildPinCapsuleContextModel } from '../review/pin-interaction-matrix.mjs';
import { PIN_SIZE } from '../review/review-geometry.mjs';
import { themeStore } from '../workspace/theme.mjs';
import { COMPANION_CHROME_SELECTORS, readCompanionChromeRects } from './companion-anchor-dom.mjs';
import { CAPSULE_EXPANDED_WIDTH, resolveLeadingIconMorph } from './companion-capsule';
import { buildPendingLaunchDisplayAgent, useDefaultBotTarget } from './companion-inline-error';
import { SLASH_ITEM_KINDS } from './slash-command-model.mjs';
import { companionStreamStore, isAskVisibleForScene, useCompanionStreamStore } from './companion-stream-store.mjs';
import {
  PILL_DRAG_ELASTIC, PILL_DRAG_TRANSITION,
  renderPinMorphAvatar, resolveCompanionPillAvatarStatus, resolveCompanionRingStatus,
  useCapsuleBlurDismiss, useCompanionEntryNonce, useCompanionPillInteraction, useCompanionPlacementSolver,
} from './use-companion-pill-interaction';
import {
  COMPANION_CARD_WIDTH, COMPANION_ENTRY_GLIDE_MAX_PX,
  COMPANION_ENTRY_GLIDE_TRANSITION, COMPANION_PILL_SIZE,
  COMPANION_STATES, HOVER_ARM_DELAY_MS, HOVER_LEAVE_DELAY_MS,
  computePillDragConstraints, isCompanionDirtyLocked, isCompanionPointerInside,
  resolveCommentDraftMotion, resolveCompanionEntryMotion,
} from './companion-entry-model.mjs';
import {
  createCompanionSurfaceUiState,
  deriveCompanionAnchorMeta,
  reduceCompanionSurfaceUi,
  resolveCompanionPlaceholder,
  resolveCompanionPortalStyle,
  resolveCompanionSurfaceFlags,
} from './companion-entry-reducer.mjs';
import { matchesVoiceCapture, preloadCompanionSessionCard, renderCompanionSurfaceBody, useCompanionOutsideDismiss, useCompanionSurfaceActions, useInlineVoiceField } from './companion-entry-views';
import '../ui/companion-entry.css';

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
    const armId = setTimeout(() => dispatch({ type: 'HOVER_ARM_TIMER_FIRED', targetPhase: pendingAskCount > 0 ? COMPANION_STATES.SESSION_CARD : COMPANION_STATES.COMPOSER, side: placementSideRef.current ?? 'bottom' }), HOVER_ARM_DELAY_MS);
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
  companionPillEnabled = true,
  store = companionStreamStore,
}) {
  const reduced = Boolean(useReducedMotion());
  const {
    isCommentDraft, isPinAnchor, isParkedPinDraft, isExpandIntent,
    isPinDraftComposer, activeDraftId, resolvedInitialDraftText, isSceneEntryAnchor,
  } = deriveCompanionAnchorMeta({ anchor: state.anchor, focusPinId: state.focusPinId, initialDraftText });

  const [ui, dispatchUi] = useReducer(
    reduceCompanionSurfaceUi,
    resolvedInitialDraftText,
    draft => createCompanionSurfaceUiState({ initialDraftText: draft }),
  );
  const setText = useCallback((/** @type {any} */ value) => dispatchUi(typeof value === 'function' ? { type: 'SET_TEXT', updater: value } : { type: 'SET_TEXT', value }), []);
  const setSubmitError = useCallback((/** @type {any} */ err) => dispatchUi({ type: 'SET_FIELD', key: 'submitError', value: err }), []);
  const setCapsuleInputFocused = useCallback((/** @type {boolean} */ value) => dispatchUi({ type: 'SET_FIELD', key: 'capsuleInputFocused', value }), []);

  const isBotControlled = selectedBot !== undefined;
  const { defaultBot, onlineBotCount } = useDefaultBotTarget({ launchState, storage, sceneId, enabled: !isBotControlled });
  const activeSelectedBot = isBotControlled ? selectedBot : (ui.preferSessionTarget ? null : (ui.localSelectedBot ?? (targetAgent?.kind === 'bot' ? targetAgent : defaultBot)));
  const effectiveTargetAgent = ui.pendingLaunchConfig?.agent ? buildPendingLaunchDisplayAgent(ui.pendingLaunchConfig, launchState) : (activeSelectedBot ?? targetAgent);

  const portalRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const submenuOpenRef = useRef(false);
  const slashOpenRef = useRef(false);
  const prevPlacementRef = useRef(/** @type {any} */ (null));
  const lastFailedSubmitRef = useRef(/** @type {any} */ (null));
  const dirtyLockedRef = useRef(isCompanionDirtyLocked(state.dirty));
  dirtyLockedRef.current = isCompanionDirtyLocked(state.dirty);
  const placementSideRef = useRef(state.placementSide ?? 'bottom');
  placementSideRef.current = state.placementSide ?? 'bottom';
  const pinnedSideRef = useRef({ key: '', side: /** @type {string | null} */ (null), expandDir: /** @type {string | null} */ (null), layoutVersion: -1, pointerKey: '', draggedSeq: 0 });
  const prevDraftIdRef = useRef(activeDraftId);
  const pendingSubmitRef = useRef(/** @type {string | null} */ (null));
  const latestFreeDraftTextRef = useRef(resolvedInitialDraftText);
  const lastVoiceNonceRef = useRef(0);

  if (prevDraftIdRef.current !== activeDraftId) {
    prevDraftIdRef.current = activeDraftId;
    latestFreeDraftTextRef.current = resolvedInitialDraftText;
    dispatchUi({ type: 'SYNC_DRAFT_ID', initialDraftText: resolvedInitialDraftText });
  }
  if (isParkedPinDraft && prevDraftIdRef.current === activeDraftId && state.phase === COMPANION_STATES.SESSION_CARD
    && latestFreeDraftTextRef.current === '' && state.anchor.draftText) {
    latestFreeDraftTextRef.current = String(state.anchor.draftText);
  }

  const effectivePhase = state.phase === COMPANION_STATES.HOVER_LEAVING ? (state.returnPhase || COMPANION_STATES.COMPOSER) : state.phase;
  const isCameraMoving = Boolean(state.gestureSuppressed || (isCommentDraft && layoutSnapshot?.cameraMoving));
  const { isPill, isCard, isComposer } = resolveCompanionSurfaceFlags({ effectivePhase, phase: state.phase, hasAnchor: Boolean(state.anchor), isCommentDraft, isCameraMoving });
  const isExpandedSurface = Boolean(isComposer || isCard);
  const isPinPopover = Boolean(isPinAnchor && isExpandedSurface);

  const selectPendingAskCount = useCallback(
    (/** @type {any} */ s) => countPendingAsksForScene(s, { sceneId, sceneBoardIds, agentId: targetAgent?.agentId ?? null, focusTurnId: state.focusTurnId ?? null }),
    [sceneId, sceneBoardIds, targetAgent?.agentId, state.focusTurnId],
  );
  const pendingAskCount = useCompanionStreamStore(selectPendingAskCount, store);
  const needPinContext = Boolean(isPinPopover && isComposer && focusPin);
  const askQueue = useCompanionStreamStore(s => (needPinContext ? s.askUserQueue : EMPTY), store);
  const sceneTurns = useCompanionStreamStore(s => (isExpandedSurface && sceneId ? (s.turnsByScene?.[sceneId] ?? EMPTY) : EMPTY), store);
  const streamingByTurn = useCompanionStreamStore(s => (needPinContext ? s.streamingByTurn : EMPTY_OBJ), store);
  const capabilities = useCompanionStreamStore(s => (isExpandedSurface ? s.capabilities : null), store);
  const skills = capabilities?.skills ?? EMPTY;
  const mcps = capabilities?.mcps ?? EMPTY;
  const slashCandidates = capabilities?.slashCandidates ?? null;

  const composerCaptureIdPrefix = isCommentDraft && activeDraftId ? `comment:new:${activeDraftId}:` : 'companion:composer:';
  const activeVoiceCaptureId = voice?.live?.captureId ?? voice?.state?.captureId ?? voice?.state?.id ?? null;
  const isMyCommentDraftVoice = Boolean(isCommentDraft && activeDraftId && voice?.state?.targetKind === 'new' && matchesVoiceCapture(activeVoiceCaptureId, composerCaptureIdPrefix));
  const isPromptVoice = voice?.state?.targetKind === 'prompt';
  const promptVoicePhase = (isPromptVoice || isMyCommentDraftVoice) ? (voice?.state?.phase ?? 'idle') : 'idle';
  const isVoiceRecording = Boolean(voice?.state?.phase === 'recording' && (isPromptVoice || isMyCommentDraftVoice));
  const voiceReady = Boolean(voice?.commentDefaultInput === 'voice' && voice?.availability?.visible);

  const syncComposerVoiceText = useCallback((/** @type {string} */ synced) => { setText(synced); latestFreeDraftTextRef.current = synced; if (isCommentDraft) onChangeDraftText?.(synced); if (isParkedPinDraft && state.anchor?.draftId) onChangeFreeDraftText?.(state.anchor.draftId, synced); }, [isCommentDraft, isParkedPinDraft, state.anchor?.draftId, onChangeDraftText, onChangeFreeDraftText, setText]);
  const composerVoice = useInlineVoiceField({ voice, captureIdPrefix: composerCaptureIdPrefix, targetKind: isCommentDraft ? 'new' : 'prompt', anchor: isCommentDraft ? state.anchor : null, sceneTabId: sceneId, text: ui.text, onChangeText: syncComposerVoiceText, legacyVoicePhase: promptVoicePhase });

  useEffect(() => {
    if (!promptVoiceResult || promptVoiceResult.target !== 'composer' || !promptVoiceResult.nonce || promptVoiceResult.nonce === lastVoiceNonceRef.current || (promptVoiceResult.captureId && !matchesVoiceCapture(promptVoiceResult.captureId, composerCaptureIdPrefix))) return;
    lastVoiceNonceRef.current = promptVoiceResult.nonce;
    const incoming = String(promptVoiceResult.text ?? '').trim();
    if (!incoming) return;
    setText((/** @type {string} */ prev) => { const merged = prev.trim() ? `${prev.trim()} ${incoming}` : incoming; latestFreeDraftTextRef.current = merged; if (isCommentDraft) onChangeDraftText?.(merged); if (isParkedPinDraft && state.anchor?.draftId) onChangeFreeDraftText?.(state.anchor.draftId, merged); return merged; });
  }, [promptVoiceResult, composerCaptureIdPrefix, isCommentDraft, isParkedPinDraft, state.anchor?.draftId, onChangeDraftText, onChangeFreeDraftText, setText]);

  useEffect(() => {
    if (state.phase === COMPANION_STATES.PILL || state.phase === COMPANION_STATES.HIDDEN) {
      slashOpenRef.current = false;
      if (submenuOpenRef.current) submenuOpenRef.current = false;
      const shouldReset = state.phase === COMPANION_STATES.HIDDEN && !state.gestureSuppressed;
      dispatchUi({ type: 'RESET_ON_HIDDEN', clearText: shouldReset && !activeDraftId, resetVisuals: shouldReset });
    }
  }, [state.phase, state.gestureSuppressed, activeDraftId]);

  const isUnlockedPinHover = Boolean(isPinPopover && !state.pinLocked);
  const trackLiveCamera = Boolean((isPinPopover || isCommentDraft) && state.phase !== COMPANION_STATES.HIDDEN);
  const liveCamera = useSyncExternalStore(trackLiveCamera && cameraStore ? cameraStore.subscribe : NOOP_SUBSCRIBE, () => (trackLiveCamera && cameraStore ? cameraStore.getSnapshot() : null), () => (trackLiveCamera && cameraStore ? cameraStore.getSnapshot() : null));
  const liveAnchorSnap = useSyncExternalStore(trackLiveCamera && anchorStore ? anchorStore.subscribe : NOOP_SUBSCRIBE, () => (trackLiveCamera && anchorStore ? anchorStore.getSnapshot() : null), () => null);
  const liveIsCameraMoving = Boolean(state.gestureSuppressed || (isCommentDraft && (liveCamera?.moving || layoutSnapshot?.cameraMoving)));
  const canPossiblyShow = Boolean(state.phase !== COMPANION_STATES.HIDDEN && state.anchor && !(isCommentDraft && liveIsCameraMoving) && (companionPillEnabled || !isPill));
  const selectedSlashIds = useMemo(() => new Set([...ui.selectedSkills.map(id => `${SLASH_ITEM_KINDS.SKILL}:${id}`), ...ui.selectedMcps.map(id => `${SLASH_ITEM_KINDS.MCP}:${id}`)]), [ui.selectedSkills, ui.selectedMcps]);
  const anySubmenuOpen = Boolean(ui.submenuOpen || ui.agentPickerOpen);
  const hasUserEditedText = isUnlockedPinHover && isPinDraftComposer ? ui.text !== resolvedInitialDraftText : Boolean(ui.text.trim());
  const hasPendingAskLock = (!isPinPopover || isCard) && pendingAskCount > 0;
  const isVoiceBusy = Boolean(isVoiceRecording || composerVoice.isFinalizingAsr || composerVoice.isPolishing);
  const nextCapsuleDirtyLocked = Boolean(ui.capsuleInputFocused || hasUserEditedText || ui.composing || isVoiceBusy || anySubmenuOpen || hasPendingAskLock);

  useEffect(() => {
    if (isCard || (nextCapsuleDirtyLocked === dirtyLockedRef.current && state.phase !== COMPANION_STATES.HOVER_LEAVING) || (!nextCapsuleDirtyLocked && !dirtyLockedRef.current)) return;
    dirtyLockedRef.current = nextCapsuleDirtyLocked;
    dispatch({ type: 'SET_DIRTY', patch: { hasInputFocus: ui.capsuleInputFocused, hasText: hasUserEditedText, isComposing: ui.composing, isRecording: isVoiceBusy, hasOpenSubmenu: anySubmenuOpen, hasPendingAskUser: hasPendingAskLock } });
  }, [isCard, state.phase, nextCapsuleDirtyLocked, ui.capsuleInputFocused, hasUserEditedText, ui.composing, isVoiceBusy, anySubmenuOpen, hasPendingAskLock, dispatch]);

  const hasPendingStylesToSend = Array.isArray(state.pendingStyleItemIds) && state.pendingStyleItemIds.length > 0;
  const clearArmTimer = useCompanionHoverTimers({
    phase: state.phase, pendingAskCount, isParkedPinDraft, anchor: state.anchor,
    focusPinId: state.focusPinId, latestFreeDraftTextRef, hasPendingStylesToSend,
    placementSideRef, onDeleteDraftPin, dispatch,
  });

  const placementPhase = (effectivePhase === COMPANION_STATES.PILL || effectivePhase === COMPANION_STATES.HOVER_ARMING) ? COMPANION_STATES.PILL : effectivePhase;
  const anchorTargetKey = state.anchor ? `${state.anchor.kind}:${Array.isArray(state.anchor.boardIds) ? state.anchor.boardIds.join(',') : (state.anchor.boardId ?? '')}:${state.anchor.sectionId ?? ''}:${state.anchor.draftId ?? ''}:${state.anchor.selector ?? ''}:${state.anchor.sceneId ?? ''}:${state.focusPinId ?? state.anchor.anchorId ?? ''}` : '';
  const isHoverOrExpanded = state.phase === COMPANION_STATES.HOVER_ARMING || !isPill;
  const pointerKey = lastPointerPoint ? `${lastPointerPoint.x},${lastPointerPoint.y}` : '';
  const canDragPill = Boolean(isPill && canPossiblyShow && !isCommentDraft && !isPinPopover);

  const handleDragThresholdCrossed = useCallback(() => {
    clearArmTimer();
    dispatchUi({ type: 'SET_FIELD', key: 'pillHovered', value: false });
    dispatch({ type: 'POINTER_LEAVE' });
  }, [clearArmTimer, dispatch]);

  const pillInteraction = useCompanionPillInteraction({ isPill, isVisible: canPossiblyShow, canDragPill, anchorTargetKey, pointerKey, reduced, onDragThresholdCrossed: handleDragThresholdCrossed });
  const activeDraggedPos = (!isCommentDraft && !isPinPopover) ? pillInteraction.activeDraggedPos : null;
  const rawTargetWidth = isPill ? COMPANION_PILL_SIZE : isCard ? COMPANION_CARD_WIDTH : CAPSULE_EXPANDED_WIDTH;
  const prevMorphRef = useRef({ width: rawTargetWidth, nonce: 0 });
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
    const outOfView = livePinPoint.x < safeViewport.left - PIN_SIZE || livePinPoint.x > safeViewport.right + PIN_SIZE || livePinPoint.y < safeViewport.top - PIN_SIZE || livePinPoint.y > safeViewport.bottom + PIN_SIZE;
    if (outOfView) dispatch({ type: 'DISMISS', hideCompletely: true });
  }, [isPinPopover, liveCamera?.moving, livePinPoint, safeViewport, state.dirty, dispatch]);

  const targetWidth = pinMorph?.width ? Math.round(pinMorph.width) : (placement?.width ? Math.min(rawTargetWidth, Math.round(placement.width)) : rawTargetWidth);
  const isVisible = Boolean(canPossiblyShow && (isPinPopover ? pinMorph : placement));
  const stageName = isPill ? 'pill' : isCard ? 'session-card' : 'composer';
  const activeStageKey = isVisible ? stageName : 'hidden';
  const roundedX = Math.round(placement?.x ?? 0), roundedY = Math.round(placement?.y ?? 0);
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
  }, [targetWidth, entryNonce, reduced, isVisible, isPinPopover]);

  const glideX = useMotionValue(0), glideY = useMotionValue(0);
  const glidePrevRef = useRef({ x: roundedX, y: roundedY, nonce: entryNonce, visible: false, ready: false });
  const glideEnabled = Boolean(isVisible && !isPinPopover && !isCommentDraft && isPill && placement);
  const glideInstant = Boolean(liveCamera?.moving || layoutSnapshot?.cameraMoving || pillInteraction.isDragging || activeDraggedPos);
  useLayoutEffect(() => {
    const prev = glidePrevRef.current;
    if (!glideEnabled || reduced || glideInstant || !prev.ready || !prev.visible || prev.nonce !== entryNonce) {
      glideX.jump(0); glideY.jump(0); glidePrevRef.current = { x: roundedX, y: roundedY, nonce: entryNonce, visible: isVisible, ready: glideEnabled }; return undefined;
    }
    const dx = (prev.x + glideX.get()) - roundedX, dy = (prev.y + glideY.get()) - roundedY;
    glidePrevRef.current = { x: roundedX, y: roundedY, nonce: entryNonce, visible: true, ready: true };
    const dist = Math.hypot(dx, dy);
    if (dist < 1 || dist > COMPANION_ENTRY_GLIDE_MAX_PX) { glideX.jump(0); glideY.jump(0); return undefined; }
    glideX.jump(dx); glideY.jump(dy);
    const ax = animateMotionValue(glideX, 0, COMPANION_ENTRY_GLIDE_TRANSITION), ay = animateMotionValue(glideY, 0, COMPANION_ENTRY_GLIDE_TRANSITION);
    return () => { ax?.stop?.(); ay?.stop?.(); };
  }, [glideEnabled, isVisible, reduced, glideInstant, roundedX, roundedY, entryNonce, glideX, glideY]);

  const allowEmptySubmit = Boolean(state.anchor?.allowEmptySubmit);
  const canSubmitComposer = !ui.submitting && (allowEmptySubmit || Boolean(ui.text.trim()) || hasPendingStylesToSend || Boolean(composerVoice.isListening || composerVoice.hasContent));
  const actions = useCompanionSurfaceActions({
    ui, dispatchUi, state, dispatch, sceneId, sceneTitle, agents, launchState, onlineBotCount,
    activeSelectedBot, targetAgent, voice, isVoiceRecording, pendingAskCount, composerCaptureIdPrefix, activeDraftId,
    isCommentDraft, isPinAnchor, isParkedPinDraft, isExpandIntent, isPinPopover, isCard, isSceneEntryAnchor,
    focusPin, activeSide, allowEmptySubmit, hasPendingStylesToSend, isHoverPreviewDraft,
    dirtyLockedRef, submenuOpenRef, slashOpenRef, pendingSubmitRef, lastFailedSubmitRef, latestFreeDraftTextRef,
    onSubmitPrompt, onConfirmLaunch, onSelectBot, onSelectSession, onChangeDraftText, onChangeFreeDraftText,
    onLockFreeDraft, onDismissCommentDraft, onDeleteDraftPin, onDismissSceneEntry, onDismissExpandIntent,
    onOutsideDismiss, onUndoPendingStyles, onExpandPinToSessionCard, setText, setSubmitError,
  });

  const dismissRef = useRef(actions.handleDismiss); dismissRef.current = actions.handleDismiss;
  const { markInternalPointerDown, handleCapsuleInputFocusChange } = useCapsuleBlurDismiss({
    isComposerActive: Boolean(isComposer && state.phase === COMPANION_STATES.COMPOSER),
    setCapsuleInputFocused, portalRef, submenuOpenRef, anySubmenuOpen, submitting: ui.submitting, composing: ui.composing,
    voiceActive: isVoiceRecording || promptVoicePhase === 'summarizing', dismissRef,
  });
  useCompanionOutsideDismiss({ isCommentDraft, isComposer, isPinPopover, isVisible, isPill, portalRef, submenuOpenRef, slashOpenRef, dismissRef });

  const sceneSessions = useMemo(() => {
    if (!sceneId || String(sceneId).startsWith(':')) return agents;
    const bound = agents.filter((/** @type {any} */ item) => Array.isArray(item?.groupIds) && item.groupIds.includes(sceneId));
    return bound.length ? bound : agents;
  }, [agents, sceneId]);
  const pinContext = useMemo(() => (!needPinContext ? null : buildPinCapsuleContextModel(focusPin, {
    activeAgents, askUserQueue: askQueue, turnsByScene: sceneId ? { [sceneId]: sceneTurns } : EMPTY_OBJ, sceneId, streamingByTurn,
  })), [needPinContext, focusPin, activeAgents, askQueue, sceneTurns, sceneId, streamingByTurn]);

  const fontScale = useUiFontScale();
  const hasComposerContextBar = Boolean(
    state.styleSummary
    || (Array.isArray(state.styleDiffs) && state.styleDiffs.length > 0)
    || ui.selectedSkills.length > 0
    || ui.selectedMcps.length > 0
    || (isExpandIntent && state.anchor?.expandIntentLabel)
    || ui.submitError,
  );
  const morphInnerRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const isSteadyComposer = isComposer && (isPinPopover ? ui.pinMorphSettled : !ui.morphing);
  const shouldMeasureMorphHeight = isVisible && !reduced && !isCommentDraft && !isSteadyComposer && !isPill;
  const measuredMorphHeight = useMeasuredMorphHeight(morphInnerRef, { enabled: shouldMeasureMorphHeight, depsKey: `${isPinPopover ? state.focusPinId ?? '' : 'main'}:${stageName}:${ui.capsuleMultiline ? 'm' : 's'}` });
  const shouldMeasureComposerRadiusHeight = isVisible && isComposer && !ui.capsuleMultiline && !hasComposerContextBar;
  const measuredComposerRadiusHeight = useMeasuredMorphHeight(morphInnerRef, { enabled: shouldMeasureComposerRadiusHeight, depsKey: `${isPinPopover ? state.focusPinId ?? '' : 'main'}:r:${fontScale}:${stageName}:${ui.capsuleMultiline ? 'm' : 's'}` });
  if (!canCollaborateAgent) return null;

  const targetRadius = resolveCompanionSurfaceRadius({ isComposer, multiline: ui.capsuleMultiline, hasContextBar: hasComposerContextBar, measuredHeight: measuredComposerRadiusHeight ?? measuredMorphHeight, fontScale });
  const isPillVisualHover = Boolean(isPill && !pillInteraction.isDragging && (state.phase === COMPANION_STATES.HOVER_ARMING || ui.pillHovered));
  const pillAvatarStatus = resolveCompanionPillAvatarStatus({ pendingAskCount, isSceneWorking, isHovering: isPillVisualHover, isDragging: pillInteraction.isDragging, voiceReady, isVoiceRecording });
  const ringStatus = resolveCompanionRingStatus({ connected, pendingAskCount, isSceneWorking, isHovering: isPillVisualHover, isDragging: pillInteraction.isDragging });
  const ringVariant = isPill ? 'pill' : 'expanded';
  const handleSurfaceEnter = () => { if (pillInteraction.isDragging) return; if (isHoverPreviewDraft) onEnterFreeDraft?.(); dispatch({ type: 'POINTER_ENTER_SURFACE' }); };
  const handleSurfaceLeave = (/** @type {any} */ event) => {
    if (pillInteraction.isDragging || submenuOpenRef.current || slashOpenRef.current || anySubmenuOpen || state.pinLocked) return;
    if (isCompanionPointerInside(event?.relatedTarget, portalRef.current)) return;
    if (isHoverPreviewDraft) { if (!event?.relatedTarget?.closest?.('[data-draft-pin]')) onLeaveFreeDraft?.(); return; }
    dispatch({ type: 'POINTER_LEAVE' });
  };
  const morphTransition = reduced ? { duration: MOTION_DURATION.reduced } : MORPH_SPRING;
  const contentFadeTransition = { duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.fast, ease: MOTION_EASE.out };
  const composerPlaceholder = resolveCompanionPlaceholder({ anchor: state.anchor, styleSummary: state.styleSummary, styleDiffs: state.styleDiffs, pinContext });
  const surfaceBody = renderCompanionSurfaceBody({
    isPill, isComposer, isCard, showCollapsePlusGhost, isReverseMorphToPill, ui, dispatchUi, effectiveTargetAgent,
    pendingAskCount, connected, voiceReady, isVoiceRecording, voice, pillAvatarStatus, pillInteraction,
    contentFadeTransition, reduced, state, dispatch, activeSide, composerPlaceholder, canSubmitComposer, pinContext,
    isExpandIntent, selectedSlashIds, skills, mcps, slashCandidates, agents, sceneSessions, activeSelectedBot,
    launchState, sceneId, sceneTitle, sceneBoardIds, storage, promptVoicePhase, composerCaptureIdPrefix, composerVoice, activeDraftId, isHoverPreviewDraft,
    isUnlockedPinHover, isPinPopover, iconMorph, handleCapsuleInputFocusChange, lastFailedSubmitRef,
    focusItems, changeItems, isParkedPinDraft, targetAgent, canCollaborateAgent, promptVoiceResult,
    onConfirmLaunch, onSendFollowUp, isPinAnchor, hasPendingStylesToSend, latestFreeDraftTextRef,
    onRestoreAnchor, restoreNotice, onVerifyItem, onDismissItem, store, ...actions,
  });

  if (isCommentDraft && liveIsCameraMoving) return null;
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
          surfaceKey: `pin-popover-${state.focusPinId ?? 'active'}`, portalRef, innerRef: morphInnerRef, targetHeight: shouldMeasureMorphHeight ? measuredMorphHeight : null, phase: state.phase, stageName,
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
            key={isCommentDraft ? `comment-draft-${activeDraftId}-${roundedX}-${roundedY}` : `companion-portal-${entryNonce}`} ref={portalRef} className="companion-entry-portal"
            data-testid="companion-entry-portal" data-companion-phase={state.phase} data-companion-stage={stageName} data-companion-side={placement.side} data-expand-dir={effectiveExpandDir}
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
