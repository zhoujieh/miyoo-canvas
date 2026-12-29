import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { canvasAnchorStore } from '../canvas/canvas-anchor-store.mjs';
import { canvasCameraStore } from '../canvas/canvas-camera-store.mjs';
import { COMPANION_PANEL_RADIUS, renderPinMorphSurface, useMeasuredMorphHeight } from '../ui/companion-composer';
import { MiYooProvider, canvasTheme } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { MiyooStatusRing } from '../ui/miyoo-status-ring';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, animateMotionValue, motion, useMotionValue, useReducedMotion } from '../ui/motion';
import { isImeComposingKeyEvent } from '../review/annotation-input';
import { buildPinCapsuleContextModel } from '../review/pin-interaction-matrix.mjs';
import { PIN_SIZE } from '../review/review-geometry.mjs';
import { PIN_LIFECYCLES } from '../review/unified-avatar-pin-model.mjs';
import { themeStore } from '../workspace/theme.mjs';
import { COMPANION_CHROME_SELECTORS, readCompanionChromeRects } from './companion-anchor-dom.mjs';
import { AgentTargetIcon } from './agent-status-pill';
import { isSameLaunchConfig, resolveInitialPickerView } from './agent-launch-model.mjs';
import { CAPSULE_EXPANDED_WIDTH, CompanionCapsule, resolveLeadingIconMorph } from './companion-capsule';
import { CompanionSessionCard } from './companion-session-card';
import { buildPendingLaunchDisplayAgent, buildSelectedBotDisplayAgent, launchPendingConfigIfNeeded, resolveSubmitOutcome, runCompanionFollowUpSubmit, useDefaultBotTarget } from './companion-inline-error';
import { SLASH_ITEM_KINDS } from './slash-command-model.mjs';
import { companionStreamStore, isAskVisibleForScene, useCompanionStreamStore } from './companion-stream-store.mjs';
import {
  CompanionPillButton, PILL_DRAG_ELASTIC, PILL_DRAG_TRANSITION,
  renderPinMorphAvatar, resolveCompanionPillAvatarStatus, resolveCompanionRingStatus,
  useCapsuleBlurDismiss, useCompanionEntryNonce, useCompanionPillInteraction, useCompanionPlacementSolver,
} from './use-companion-pill-interaction';
import {
  COMPANION_ANCHOR_KINDS, COMPANION_CARD_WIDTH, COMPANION_ENTRY_GLIDE_MAX_PX,
  COMPANION_ENTRY_GLIDE_TRANSITION, COMPANION_PILL_SIZE,
  COMPANION_STATES, HOVER_ARM_DELAY_MS, HOVER_LEAVE_DELAY_MS,
  computePillDragConstraints, isCompanionDirtyLocked, isCompanionPointerInside,
  resolveCommentDraftMotion, resolveCompanionEntryMotion, shouldPromptAgentPickOnSubmit,
} from './companion-entry-model.mjs';
import '../ui/companion-entry.css';

const EMPTY = Object.freeze([]);
const NOOP_SUBSCRIBE = () => () => {};
const MORPH_SPRING = { type: 'spring', stiffness: 420, damping: 34, mass: 0.75 };
const ICON_MORPH_SPRING = { type: 'spring', stiffness: 460, damping: 28, mass: 0.65 };

/** @public */
export { COMPANION_CHROME_SELECTORS, readCompanionChromeRects, resolveCompanionPillAvatarStatus, resolveCompanionRingStatus };

/**
 * 随行 MiYoo AI 入口与头像钉容器双向形变统一渲染器：
 * - 待机微光球通道（BOARD / BOARDS / SECTION / ELEMENT / EMPTY_SCENE / COMMENT_DRAFT）：44×44 品牌球 ⇄ 368px 胶囊 ⇄ 420px 会话卡；
 * - 头像钉本体形变通道（PIN）：锚定 34×34 头像圆形屏幕边界，Hover 原地形变为 368px 胶囊输入框，Click 形变为 420px 完整会话卡，收起镜像回缩回 34×34 圆形容器。
 */
export function CompanionEntrySurface({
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
  store = companionStreamStore,
}) {
  const reduced = Boolean(useReducedMotion());
  const isCommentDraft = state.anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT;
  const isPinAnchor = state.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN;
  const isParkedPinDraft = Boolean(isPinAnchor && (state.anchor?.freeCanvas || state.anchor?.parkedBoardDraft));
  const isExpandIntent = Boolean(state.anchor?.expandIntentId);
  const isPinDraftComposer = Boolean(isParkedPinDraft || (isPinAnchor && (state.anchor?.commentAnnotationId || state.anchor?.commentItemId)));
  const activeDraftId = isExpandIntent ? `expand:${state.anchor.expandIntentId}` : isCommentDraft ? (state.anchor.draftId ?? '') : (isPinDraftComposer ? `pin:${state.anchor.draftId ?? state.focusPinId ?? ''}` : '');
  const resolvedInitialDraftText = isCommentDraft ? String(initialDraftText ?? '') : (isPinDraftComposer ? String(state.anchor.draftText ?? initialDraftText ?? '') : '');

  const [text, setText] = useState(() => resolvedInitialDraftText);
  const [capsuleInputFocused, setCapsuleInputFocused] = useState(false);
  const [composing, setComposing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState(null);
  const [selectedSkills, setSelectedSkills] = useState([]);
  const [selectedMcps, setSelectedMcps] = useState([]);
  const [submenuOpen, setSubmenuOpen] = useState(false);
  const [agentPickerOpen, setAgentPickerOpen] = useState(false), [agentPickerView, setAgentPickerView] = useState('sessions');
  const [pendingLaunchConfig, setPendingLaunchConfig] = useState(null), [hasPendingSubmit, setHasPendingSubmit] = useState(false);
  const [localSelectedBot, setLocalSelectedBot] = useState(null), [preferSessionTarget, setPreferSessionTarget] = useState(false);
  const isBotControlled = selectedBot !== undefined;
  const { defaultBot, onlineBotCount } = useDefaultBotTarget({ launchState, storage, sceneId, enabled: !isBotControlled });
  const activeSelectedBot = isBotControlled ? selectedBot : (preferSessionTarget ? null : (localSelectedBot ?? (targetAgent?.kind === 'bot' ? targetAgent : defaultBot)));
  const effectiveTargetAgent = pendingLaunchConfig?.agent ? buildPendingLaunchDisplayAgent(pendingLaunchConfig, launchState) : (activeSelectedBot ?? targetAgent);
  const [pillHovered, setPillHovered] = useState(false), [capsuleMultiline, setCapsuleMultiline] = useState(false);
  const [morphing, setMorphing] = useState(false), [pinMorphSettled, setPinMorphSettled] = useState(false);

  const armTimerRef = useRef(null), leaveTimerRef = useRef(null), portalRef = useRef(null);
  const submenuOpenRef = useRef(false), slashOpenRef = useRef(false), prevPlacementRef = useRef(null);
  const lastFailedSubmitRef = useRef(null);
  const dirtyLockedRef = useRef(isCompanionDirtyLocked(state.dirty));
  dirtyLockedRef.current = isCompanionDirtyLocked(state.dirty);
  const placementSideRef = useRef(state.placementSide ?? 'bottom');
  placementSideRef.current = state.placementSide ?? 'bottom';
  const pinnedSideRef = useRef({ key: '', side: null, expandDir: null, layoutVersion: -1, pointerKey: '', draggedSeq: 0 });
  const prevDraftIdRef = useRef(activeDraftId), pendingSubmitRef = useRef(null), latestFreeDraftTextRef = useRef(resolvedInitialDraftText);

  if (prevDraftIdRef.current !== activeDraftId) {
    prevDraftIdRef.current = activeDraftId;
    latestFreeDraftTextRef.current = resolvedInitialDraftText;
    if (text !== resolvedInitialDraftText) setText(resolvedInitialDraftText);
    if (capsuleInputFocused) setCapsuleInputFocused(false);
  }
  if (isParkedPinDraft && prevDraftIdRef.current === activeDraftId && state.phase === COMPANION_STATES.SESSION_CARD
    && latestFreeDraftTextRef.current === '' && state.anchor.draftText) {
    latestFreeDraftTextRef.current = String(state.anchor.draftText);
  }

  const askQueue = useCompanionStreamStore(s => s.askUserQueue, store);
  const turnsByScene = useCompanionStreamStore(s => s.turnsByScene, store);
  const streamingByTurn = useCompanionStreamStore(s => s.streamingByTurn, store);
  const capabilities = useCompanionStreamStore(s => s.capabilities, store);
  const sceneTurns = turnsByScene?.[sceneId] ?? EMPTY;
  const sceneTurnIds = useMemo(() => new Set(sceneTurns.map(t => t?.turnId).filter(Boolean)), [sceneTurns]);
  const pendingAskCount = useMemo(() => askQueue.filter(ask => ask?.status === 'pending' && isAskVisibleForScene(ask, {
    sceneId, sceneBoardIds, agentId: targetAgent?.agentId ?? null, focusTurnId: state.focusTurnId ?? null, sceneTurnIds,
  })).length, [askQueue, sceneId, sceneBoardIds, targetAgent?.agentId, state.focusTurnId, sceneTurnIds]);
  const skills = capabilities?.skills ?? EMPTY;
  const mcps = capabilities?.mcps ?? EMPTY;
  const slashCandidates = capabilities?.slashCandidates ?? null;

  const isPromptVoice = voice?.state?.targetKind === 'prompt';
  const promptVoicePhase = isPromptVoice ? (voice?.state?.phase ?? 'idle') : 'idle';
  const isVoiceRecording = Boolean(voice?.state?.phase === 'recording');
  const voiceReady = Boolean(voice?.commentDefaultInput === 'voice' && voice?.availability?.visible);
  const lastVoiceNonceRef = useRef(0);
  useEffect(() => {
    if (!voice?.inlineVoiceEnabled || !voice?.live?.isListening) return;
    const synced = voice.live.finalText;
    if (typeof synced === 'string' && synced !== text && !voice.live.hasDraft) {
      setText(synced);
      latestFreeDraftTextRef.current = synced;
      if (isParkedPinDraft && state.anchor?.draftId) onChangeFreeDraftText?.(state.anchor.draftId, synced);
    }
  }, [voice?.inlineVoiceEnabled, voice?.live?.isListening, voice?.live?.finalText, voice?.live?.hasDraft, text, isParkedPinDraft, state.anchor?.draftId, onChangeFreeDraftText]);

  useEffect(() => {
    if (!promptVoiceResult || promptVoiceResult.target !== 'composer' || !promptVoiceResult.nonce) return;
    if (promptVoiceResult.nonce === lastVoiceNonceRef.current) return;
    lastVoiceNonceRef.current = promptVoiceResult.nonce;
    const incoming = String(promptVoiceResult.text ?? '').trim();
    if (!incoming) return;
    setText(prev => {
      const merged = prev.trim() ? `${prev.trim()} ${incoming}` : incoming;
      latestFreeDraftTextRef.current = merged;
      if (isParkedPinDraft && state.anchor?.draftId) {
        onChangeFreeDraftText?.(state.anchor.draftId, merged);
      }
      return merged;
    });
  }, [promptVoiceResult, isParkedPinDraft, state.anchor?.draftId, onChangeFreeDraftText]);

  useEffect(() => {
    if (state.phase === COMPANION_STATES.PILL || state.phase === COMPANION_STATES.HIDDEN) {
      slashOpenRef.current = false;
      if (submenuOpenRef.current) { submenuOpenRef.current = false; setSubmenuOpen(false); setAgentPickerOpen(false); }
      setCapsuleInputFocused(false);
      if (state.phase === COMPANION_STATES.HIDDEN && !state.gestureSuppressed) {
        if (!activeDraftId) setText(prev => (prev ? '' : prev));
        setPillHovered(false); setCapsuleMultiline(false);
      }
    }
  }, [state.phase, state.gestureSuppressed, activeDraftId]);

  const effectivePhase = state.phase === COMPANION_STATES.HOVER_LEAVING ? (state.returnPhase || COMPANION_STATES.COMPOSER) : state.phase;
  const isPill = effectivePhase === COMPANION_STATES.PILL || effectivePhase === COMPANION_STATES.HOVER_ARMING;
  const isCard = effectivePhase === COMPANION_STATES.SESSION_CARD;
  const isComposer = !isPill && !isCard && state.phase !== COMPANION_STATES.HIDDEN;
  const isPinPopover = Boolean(isPinAnchor && (isCard || isComposer));
  const isUnlockedPinHover = Boolean(isPinPopover && !state.pinLocked);
  const trackLiveCamera = Boolean((isPinPopover || isCommentDraft) && state.phase !== COMPANION_STATES.HIDDEN);
  const liveCamera = useSyncExternalStore(trackLiveCamera && cameraStore ? cameraStore.subscribe : NOOP_SUBSCRIBE, () => (trackLiveCamera && cameraStore ? cameraStore.getSnapshot() : null), () => (trackLiveCamera && cameraStore ? cameraStore.getSnapshot() : null));
  const liveAnchorSnap = useSyncExternalStore(trackLiveCamera && anchorStore ? anchorStore.subscribe : NOOP_SUBSCRIBE, () => (trackLiveCamera && anchorStore ? anchorStore.getSnapshot() : null), () => null);
  const selectedSlashIds = useMemo(() => new Set([...selectedSkills.map(id => `${SLASH_ITEM_KINDS.SKILL}:${id}`), ...selectedMcps.map(id => `${SLASH_ITEM_KINDS.MCP}:${id}`)]), [selectedSkills, selectedMcps]);
  const anySubmenuOpen = Boolean(submenuOpen || agentPickerOpen);
  const hasUserEditedText = isUnlockedPinHover && isPinDraftComposer ? text !== resolvedInitialDraftText : Boolean(text.trim());
  const hasPendingAskLock = (!isPinPopover || isCard) && pendingAskCount > 0;
  const nextCapsuleDirtyLocked = Boolean(capsuleInputFocused || hasUserEditedText || composing || isVoiceRecording || anySubmenuOpen || hasPendingAskLock);

  useEffect(() => {
    if (isCard) return;
    if (nextCapsuleDirtyLocked === dirtyLockedRef.current && state.phase !== COMPANION_STATES.HOVER_LEAVING) return;
    if (!nextCapsuleDirtyLocked && !dirtyLockedRef.current) return;
    dirtyLockedRef.current = nextCapsuleDirtyLocked;
    dispatch({
      type: 'SET_DIRTY',
      patch: { hasInputFocus: capsuleInputFocused, hasText: hasUserEditedText, isComposing: composing, isRecording: isVoiceRecording, hasOpenSubmenu: anySubmenuOpen, hasPendingAskUser: hasPendingAskLock },
    });
  }, [isCard, state.phase, nextCapsuleDirtyLocked, capsuleInputFocused, hasUserEditedText, composing, isVoiceRecording, anySubmenuOpen, hasPendingAskLock, dispatch]);

  useEffect(() => {
    clearTimeout(armTimerRef.current);
    if (state.phase !== COMPANION_STATES.HOVER_ARMING) return undefined;
    armTimerRef.current = setTimeout(() => {
      dispatch({ type: 'HOVER_ARM_TIMER_FIRED', targetPhase: pendingAskCount > 0 ? COMPANION_STATES.SESSION_CARD : COMPANION_STATES.COMPOSER, side: placementSideRef.current ?? 'bottom' });
    }, HOVER_ARM_DELAY_MS);
    return () => clearTimeout(armTimerRef.current);
  }, [state.phase, pendingAskCount, dispatch]);

  const hasPendingStylesToSend = Array.isArray(state.pendingStyleItemIds) && state.pendingStyleItemIds.length > 0;

  useEffect(() => {
    clearTimeout(leaveTimerRef.current);
    if (state.phase !== COMPANION_STATES.HOVER_LEAVING) return undefined;
    leaveTimerRef.current = setTimeout(() => {
      if (isParkedPinDraft && state.anchor?.draftId && !String(latestFreeDraftTextRef.current ?? '').trim() && !hasPendingStylesToSend) {
        void onDeleteDraftPin?.({ anchor: state.anchor, pinId: state.focusPinId, autoReclaimEmpty: true });
      }
      dispatch({ type: 'LEAVE_TIMER_FIRED' });
    }, HOVER_LEAVE_DELAY_MS);
    return () => clearTimeout(leaveTimerRef.current);
  }, [state.phase, isParkedPinDraft, state.anchor, state.focusPinId, hasPendingStylesToSend, onDeleteDraftPin, dispatch]);

  const placementPhase = (effectivePhase === COMPANION_STATES.PILL || effectivePhase === COMPANION_STATES.HOVER_ARMING) ? COMPANION_STATES.PILL : effectivePhase;
  const anchorTargetKey = state.anchor ? `${state.anchor.kind}:${Array.isArray(state.anchor.boardIds) ? state.anchor.boardIds.join(',') : (state.anchor.boardId ?? '')}:${state.anchor.sectionId ?? ''}:${state.anchor.draftId ?? ''}:${state.anchor.selector ?? ''}:${state.anchor.sceneId ?? ''}:${state.focusPinId ?? state.anchor.anchorId ?? ''}` : '';

  const isHoverOrExpanded = state.phase === COMPANION_STATES.HOVER_ARMING || !isPill;
  const pointerKey = lastPointerPoint ? `${lastPointerPoint.x},${lastPointerPoint.y}` : '';
  const isCameraMoving = Boolean(state.gestureSuppressed || (isCommentDraft && (liveCamera?.moving || layoutSnapshot?.cameraMoving)));
  const canPossiblyShow = Boolean(state.phase !== COMPANION_STATES.HIDDEN && state.anchor && !(isCommentDraft && isCameraMoving));
  const canDragPill = Boolean(isPill && canPossiblyShow && !isCommentDraft && !isPinPopover);

  const handleDragThresholdCrossed = useCallback(() => {
    clearTimeout(armTimerRef.current);
    setPillHovered(false);
    dispatch({ type: 'POINTER_LEAVE' });
  }, [dispatch]);

  const pillInteraction = useCompanionPillInteraction({
    isPill, isVisible: canPossiblyShow, canDragPill, anchorTargetKey, pointerKey, reduced,
    onDragThresholdCrossed: handleDragThresholdCrossed,
  });
  const activeDraggedPos = (!isCommentDraft && !isPinPopover) ? pillInteraction.activeDraggedPos : null;

  const rawTargetWidth = isPill ? COMPANION_PILL_SIZE : isCard ? COMPANION_CARD_WIDTH : CAPSULE_EXPANDED_WIDTH;
  const prevMorphRef = useRef({ width: rawTargetWidth, nonce: 0 });
  const keepExpandLock = isHoverOrExpanded || morphing;

  const { placement, pinMorph, safeViewport, livePinPoint, resolvedObstacles } = useCompanionPlacementSolver({
    state, isPinPopover, isCommentDraft, isPill, focusPin, anchorStore, liveCamera, liveAnchorSnap, bridges,
    anchorTargetKey, activeDraggedPos, layoutSnapshot, viewportRect, placementPhase, rawTargetWidth,
    keepExpandLock, layoutVersion, pointerKey, obstacles, lastPointerPoint,
    inspectorRect, toolbarRect, leftPanelRect, bottomBarRect, pinnedSideRef, prevPlacementRef,
  });

  const activeSide = pinMorph?.side ?? placement?.side ?? null;
  if (activeSide) placementSideRef.current = activeSide;
  useEffect(() => {
    if (activeSide) dispatch({ type: 'SYNC_PLACEMENT_SIDE', side: activeSide });
  }, [activeSide, dispatch]);

  useEffect(() => {
    if (!isPinPopover || !liveCamera?.moving || !livePinPoint || !safeViewport) return;
    if (isCompanionDirtyLocked(state.dirty)) return;
    const outOfView = livePinPoint.x < safeViewport.left - PIN_SIZE
      || livePinPoint.x > safeViewport.right + PIN_SIZE
      || livePinPoint.y < safeViewport.top - PIN_SIZE
      || livePinPoint.y > safeViewport.bottom + PIN_SIZE;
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
  const pillX = Number.isFinite(placement?.pillX) ? Math.round(placement.pillX) : roundedX;
  const pillY = Number.isFinite(placement?.pillY) ? Math.round(placement.pillY) : roundedY;
  const effectiveExpandDir = (keepExpandLock ? pinnedSideRef.current.expandDir : null)
    ?? placement?.expandDir ?? (placement?.side === 'left' ? 'left' : 'right');
  const anchorX = effectiveExpandDir === 'left' ? (roundedX + targetWidth) : roundedX;

  const entryNonce = useCompanionEntryNonce({
    isVisible: Boolean(isVisible && !isPinPopover), anchorTargetKey, stageName, anchorX, roundedY,
    pillX, pillY, side: placement?.side ?? null, hostRect: state.anchor?.rect ?? null, obstacles: resolvedObstacles,
    reduced, isPinSurfaceShared: isPinPopover, isCommentDraft, isMorphing: morphing,
    isDraggedOnCurrentTarget: Boolean(activeDraggedPos || liveCamera?.moving || layoutSnapshot?.cameraMoving),
  });

  const [stageTransition, setStageTransition] = useState(() => ({ nonce: entryNonce, prev: activeStageKey, current: activeStageKey, seq: 0 }));
  const [dismissedGhostSeq, setDismissedGhostSeq] = useState(0);
  if (stageTransition.nonce !== entryNonce) {
    setStageTransition(prev => ({ nonce: entryNonce, prev: activeStageKey, current: activeStageKey, seq: prev.seq + 1 }));
  } else if (stageTransition.current !== activeStageKey) {
    setStageTransition(prev => ({ nonce: entryNonce, prev: prev.current, current: activeStageKey, seq: prev.seq + 1 }));
  }
  const iconMorph = resolveLeadingIconMorph({ fromStage: stageTransition.prev, toStage: activeStageKey, reduced });
  const isReverseMorphToPill = iconMorph.direction === 'plus-to-pill';
  const showCollapsePlusGhost = isReverseMorphToPill && stageTransition.seq > dismissedGhostSeq;

  pillInteraction.syncGeometry({ baseX: roundedX, baseY: roundedY, safeViewport });
  const dragConstraints = canDragPill ? computePillDragConstraints({ pillX: roundedX, pillY: roundedY, safe: safeViewport }) : undefined;

  useEffect(() => {
    if (reduced || !isVisible || isPinPopover || prevMorphRef.current.nonce !== entryNonce) {
      prevMorphRef.current = { width: targetWidth, nonce: entryNonce };
      setMorphing(false);
      return undefined;
    }
    if (prevMorphRef.current.width === targetWidth) return undefined;
    prevMorphRef.current = { width: targetWidth, nonce: entryNonce };
    setMorphing(true);
    const timer = setTimeout(() => setMorphing(false), 420);
    return () => clearTimeout(timer);
  }, [targetWidth, entryNonce, reduced, isVisible, isPinPopover]);
  const glideX = useMotionValue(0);
  const glideY = useMotionValue(0);
  const glidePrevRef = useRef({ x: roundedX, y: roundedY, nonce: entryNonce, ready: false });
  const glideEnabled = Boolean(isVisible && !isPinPopover && !isCommentDraft && isPill && placement);
  const glideInstant = Boolean(liveCamera?.moving || layoutSnapshot?.cameraMoving || pillInteraction.isDragging || activeDraggedPos);
  useLayoutEffect(() => {
    const prev = glidePrevRef.current;
    if (!glideEnabled || reduced || glideInstant || !prev.ready || prev.nonce !== entryNonce) {
      glideX.jump(0); glideY.jump(0);
      glidePrevRef.current = { x: roundedX, y: roundedY, nonce: entryNonce, ready: glideEnabled };
      return undefined;
    }
    const dx = (prev.x + glideX.get()) - roundedX;
    const dy = (prev.y + glideY.get()) - roundedY;
    glidePrevRef.current = { x: roundedX, y: roundedY, nonce: entryNonce, ready: true };
    const dist = Math.hypot(dx, dy);
    if (dist < 1 || dist > COMPANION_ENTRY_GLIDE_MAX_PX) {
      glideX.jump(0); glideY.jump(0);
      return undefined;
    }
    glideX.jump(dx); glideY.jump(dy);
    const ax = animateMotionValue(glideX, 0, COMPANION_ENTRY_GLIDE_TRANSITION);
    const ay = animateMotionValue(glideY, 0, COMPANION_ENTRY_GLIDE_TRANSITION);
    return () => { ax?.stop?.(); ay?.stop?.(); };
  }, [glideEnabled, reduced, glideInstant, roundedX, roundedY, entryNonce, glideX, glideY]);

  const handleToggleSkill = useCallback(id => setSelectedSkills(p => (p.includes(id) ? p.filter(x => x !== id) : [...p, id])), []);
  const handleToggleMcp = useCallback(id => setSelectedMcps(p => (p.includes(id) ? p.filter(x => x !== id) : [...p, id])), []);
  const handleAddCapabilityItem = useCallback(item => {
    if (!item) return;
    (item.kind === SLASH_ITEM_KINDS.MCP ? setSelectedMcps : setSelectedSkills)(prev => (prev.includes(item.id) ? prev : [...prev, item.id]));
  }, []);
  const handleSlashOpenChange = useCallback(nextOpen => { slashOpenRef.current = Boolean(nextOpen); }, []);
  const handleAgentPickerOpenChange = useCallback((nextOpen, opts = null) => {
    const isOpen = Boolean(nextOpen);
    if (!isOpen) { pendingSubmitRef.current = null; setHasPendingSubmit(false); }
    else setAgentPickerView(opts?.view || resolveInitialPickerView({ agents, launchAvailable: Boolean(launchState?.available), pendingLaunchConfig, hasBots: onlineBotCount > 0 }));
    submenuOpenRef.current = isOpen; setAgentPickerOpen(isOpen); setSubmenuOpen(isOpen);
    if (isOpen && !dirtyLockedRef.current) { dirtyLockedRef.current = true; dispatch({ type: 'SET_DIRTY', patch: { hasOpenSubmenu: true } }); }
  }, [dispatch, agents, launchState?.available, onlineBotCount, pendingLaunchConfig]);
  const handleAgentPickerViewChange = useCallback(nextView => { if (nextView === 'sessions') setPendingLaunchConfig(null); setAgentPickerView(nextView); }, []);
  const handleLaunchSelectionChange = useCallback(cfg => { if (!cfg?.agent) return; setPreferSessionTarget(true); setLocalSelectedBot(null); setPendingLaunchConfig(prev => (isSameLaunchConfig(prev, cfg) ? prev : cfg)); }, []);
  const handleCardDirtyChange = useCallback(patch => {
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'hasOpenSubmenu')) submenuOpenRef.current = Boolean(patch.hasOpenSubmenu);
    const fullPatch = { hasInputFocus: false, isRecording: false, ...patch };
    const nextLocked = isCompanionDirtyLocked(fullPatch);
    if (nextLocked === dirtyLockedRef.current) return;
    dirtyLockedRef.current = nextLocked; dispatch({ type: 'SET_DIRTY', patch: fullPatch });
  }, [dispatch]);
  const handleTogglePromptVoice = useCallback((target, opts = null) => {
    if (!voice) return;
    const isListeningPrompt = voice.state?.phase === 'recording' && voice.state?.targetKind === 'prompt';
    if (isListeningPrompt && !opts?.forceStart) {
      if (voice.inlineVoiceEnabled) voice.pauseForManualEdit?.(latestFreeDraftTextRef.current || text);
      else void voice.stopAndSummarize?.();
      return;
    }
    if (isListeningPrompt) return;
    const seedText = target === 'composer' ? text : (latestFreeDraftTextRef.current || text || '');
    void voice.startCaptureSession?.({
      id: `companion:${target}:${Date.now()}`, targetKind: 'prompt', sceneTabId: sceneId,
      draftText: seedText, insertOffset: voice.live?.insertOffset ?? seedText.length,
      inlineMode: Boolean(voice.inlineVoiceEnabled),
    });
  }, [voice, sceneId, text]);

  const allowEmptySubmit = Boolean(state.anchor?.allowEmptySubmit);
  const canSubmitComposer = !submitting && (allowEmptySubmit || Boolean(text.trim()) || hasPendingStylesToSend || Boolean(voice?.inlineVoiceEnabled && isVoiceRecording));

  const handleSubmit = async (submittedValue = text, options = null) => {
    let resolvedText = String(submittedValue ?? text ?? '').trim();
    const shouldFinalizeVoice = Boolean(voice?.inlineVoiceEnabled && (isVoiceRecording || voice.live?.hasContent));
    if (submitting || (!allowEmptySubmit && !resolvedText && !hasPendingStylesToSend && !shouldFinalizeVoice) || !onSubmitPrompt) return;
    let overrideAgentId = options?.targetAgentId ?? null;
    const effectiveTarget = overrideAgentId ? { agentId: overrideAgentId } : (activeSelectedBot ?? targetAgent);
    if (!overrideAgentId && pendingLaunchConfig?.agent && onConfirmLaunch) {
      setSubmitting(true); setSubmitError(null);
      try {
        const launched = await launchPendingConfigIfNeeded({ pendingLaunchConfig, onConfirmLaunch, groupId: sceneId, groupTitle: sceneTitle });
        if (!launched.ok) { lastFailedSubmitRef.current = { kind: 'composer', value: resolvedText, options }; setSubmitError({ message: launched.message, code: launched.code }); setSubmitting(false); return; }
        overrideAgentId = launched.agentId; setPendingLaunchConfig(null); handleAgentPickerOpenChange(false);
      } catch (err) { setSubmitError({ message: err?.message || '拉起新会话失败，请重试', code: err?.code ?? null }); setSubmitting(false); return; }
    } else if (!overrideAgentId && shouldPromptAgentPickOnSubmit({ targetAgent: effectiveTarget, agents, launchState })) {
      pendingSubmitRef.current = resolvedText; setHasPendingSubmit(true);
      handleAgentPickerOpenChange(true, { view: Array.isArray(agents) && agents.some(a => Boolean(a?.canWake)) ? 'sessions' : 'create' }); return;
    }
    setSubmitting(true); setSubmitError(null); let capturedError = null;
    try {
      if (shouldFinalizeVoice) {
        const finalized = await voice.finalizeForSend?.(resolvedText);
        resolvedText = String(finalized?.text ?? resolvedText).trim();
      }
      if (!allowEmptySubmit && !resolvedText && !hasPendingStylesToSend) return;
      const result = await onSubmitPrompt({ text: resolvedText, skills: selectedSkills, preferredMcps: selectedMcps, targetAgentId: overrideAgentId ?? effectiveTarget?.agentId ?? null, anchor: state.anchor, pendingStyleItemIds: state.pendingStyleItemIds ?? EMPTY, onError: err => { capturedError = err; } });
      const outcome = resolveSubmitOutcome(result, capturedError);
      if (outcome.ok) {
        lastFailedSubmitRef.current = null; setSubmitError(null); setText(''); latestFreeDraftTextRef.current = '';
        if (pendingAskCount === 0) dispatch({ type: 'SUBMIT_SUCCESS', ...(isExpandIntent ? { hideAfterSubmit: true } : null) });
      } else { lastFailedSubmitRef.current = { kind: 'composer', value: resolvedText, options }; setSubmitError({ message: outcome.message, code: outcome.code }); }
    } catch (err) { lastFailedSubmitRef.current = { kind: 'composer', value: resolvedText, options }; setSubmitError({ message: err?.message || '发送失败，请稍后重试', code: err?.code ?? null }); } finally { setSubmitting(false); }
  };

  const handleCapsuleSelectBot = bot => {
    const normalizedBot = buildSelectedBotDisplayAgent(bot);
    setPendingLaunchConfig(null); setPreferSessionTarget(false); setLocalSelectedBot(normalizedBot); onSelectBot?.(bot);
    const pendingText = pendingSubmitRef.current; pendingSubmitRef.current = null; setHasPendingSubmit(false);
    if (pendingText !== null && normalizedBot?.agentId) void handleSubmit(pendingText, { targetAgentId: normalizedBot.agentId });
  };
  const handleCapsuleSelectSession = agent => {
    setPendingLaunchConfig(null); setPreferSessionTarget(true); setLocalSelectedBot(null); onSelectSession?.(agent);
    const pendingText = pendingSubmitRef.current; pendingSubmitRef.current = null; setHasPendingSubmit(false);
    if (pendingText !== null) void handleSubmit(pendingText, { targetAgentId: agent?.agentId ?? null });
  };
  const handleCapsuleConfirmLaunch = onConfirmLaunch ? async cfg => {
    const pendingText = pendingSubmitRef.current;
    const res = await onConfirmLaunch(cfg);
    if (res?.ok) { setPreferSessionTarget(true); setLocalSelectedBot(null); }
    if (res?.ok && pendingText !== null) { pendingSubmitRef.current = null; setHasPendingSubmit(false); void handleSubmit(pendingText, { targetAgentId: res.agentId ?? res.agent?.agentId ?? res.session?.agentId ?? null }); }
    return res;
  } : null;

  const handleChangeComposerText = useCallback(nextValue => {
    setText(nextValue); latestFreeDraftTextRef.current = nextValue;
    if (submitError) setSubmitError(null);
    if (isHoverPreviewDraft) onLockFreeDraft?.();
    if (isCommentDraft) onChangeDraftText?.(nextValue);
    if (isParkedPinDraft && state.anchor?.draftId) onChangeFreeDraftText?.(state.anchor.draftId, nextValue);
  }, [isCommentDraft, isHoverPreviewDraft, isParkedPinDraft, state.anchor?.draftId, submitError, onChangeDraftText, onChangeFreeDraftText, onLockFreeDraft]);

  const handleChangeCardFollowUpText = useCallback(nextValue => {
    latestFreeDraftTextRef.current = nextValue;
    if (submitError) setSubmitError(null);
    if (isParkedPinDraft && state.anchor?.draftId) onChangeFreeDraftText?.(state.anchor.draftId, nextValue);
  }, [isParkedPinDraft, state.anchor?.draftId, submitError, onChangeFreeDraftText]);

  const isSceneEntryAnchor = Boolean(
    state.anchor?.kind === COMPANION_ANCHOR_KINDS.EMPTY_SCENE || state.anchor?.kind === COMPANION_ANCHOR_KINDS.SCENE_CREATED,
  );
  const handleDismiss = useCallback((opts = null) => {
    if (isCommentDraft) onDismissCommentDraft?.(text);
    if (isParkedPinDraft && state.anchor?.draftId) {
      const currentFreeText = isCard ? latestFreeDraftTextRef.current : text;
      if (!String(currentFreeText ?? '').trim() && !hasPendingStylesToSend) {
        void onDeleteDraftPin?.({ anchor: state.anchor, pinId: state.focusPinId, autoReclaimEmpty: true });
      }
    }
    const hideSceneEntry = Boolean(isSceneEntryAnchor && state.anchor?.preferSceneNavDock);
    if (hideSceneEntry) onDismissSceneEntry?.();
    if (isExpandIntent) onDismissExpandIntent?.();
    if (opts?.fromOutside && !isPinPopover && !isCommentDraft) onOutsideDismiss?.();
    setText('');
    setCapsuleInputFocused(false);
    setAgentPickerOpen(false);
    setSubmenuOpen(false);
    submenuOpenRef.current = false;
    slashOpenRef.current = false;
    dispatch({ type: 'DISMISS', hideCompletely: Boolean(opts?.hideCompletely || isCommentDraft || hideSceneEntry || isExpandIntent) });
  }, [
    isCommentDraft, isExpandIntent, isParkedPinDraft, isPinPopover, isCard, state.anchor, state.focusPinId, hasPendingStylesToSend,
    isSceneEntryAnchor, onDismissCommentDraft, onDeleteDraftPin, onDismissSceneEntry, onDismissExpandIntent, onOutsideDismiss, text, dispatch,
  ]);

  const hasParkedDraftContent = Boolean(String(isCard ? (latestFreeDraftTextRef.current || state.anchor?.draftText || '') : text).trim());
  const canDeleteCurrentDraft = Boolean(onDeleteDraftPin && isPinAnchor && (
    isParkedPinDraft ? hasParkedDraftContent : (state.anchor?.isUnsentDraft || (focusPin?.lifecycle === PIN_LIFECYCLES.DRAFT && !focusPin?.hasDeliveryError))
  ));

  const handleDeleteDraft = canDeleteCurrentDraft ? async () => {
    if (submitting) return false;
    setSubmitting(true);
    try {
      const ok = await onDeleteDraftPin({ anchor: state.anchor, pinId: state.focusPinId ?? null });
      if (ok !== false) {
        setText(''); latestFreeDraftTextRef.current = ''; setCapsuleInputFocused(false);
        setAgentPickerOpen(false); setSubmenuOpen(false); submenuOpenRef.current = false;
        dispatch({ type: 'DISMISS', hideCompletely: !isPinPopover });
      }
      return ok;
    } finally { setSubmitting(false); }
  } : null;

  const handleUndoStyles = onUndoPendingStyles && (hasPendingStylesToSend || state.styleSummary || state.styleDiffs?.length) ? async () => {
    if (submitting) return false;
    setSubmitting(true);
    try {
      const ok = await onUndoPendingStyles({ itemIds: state.pendingStyleItemIds ?? EMPTY, pinId: state.focusPinId ?? null, anchor: state.anchor });
      if (ok !== false) { setText(''); setAgentPickerOpen(false); setSubmenuOpen(false); submenuOpenRef.current = false; dispatch({ type: 'DISMISS', hideCompletely: !isPinPopover }); }
      return ok;
    } finally { setSubmitting(false); }
  } : null;

  const handleExpandToCard = isPinPopover ? () => {
    if (onExpandPinToSessionCard) { onExpandPinToSessionCard({ currentDraftText: text, side: activeSide }); return; }
    const nextAnchor = isParkedPinDraft ? { ...state.anchor, draftText: text } : state.anchor;
    dispatch({ type: 'OPEN_SESSION_CARD', anchor: nextAnchor, pinId: state.focusPinId, turnId: state.focusTurnId, locked: true, side: activeSide });
  } : null;

  const dismissRef = useRef(handleDismiss); dismissRef.current = handleDismiss;
  const { markInternalPointerDown, handleCapsuleInputFocusChange } = useCapsuleBlurDismiss({
    isComposerActive: Boolean(isComposer && state.phase === COMPANION_STATES.COMPOSER),
    setCapsuleInputFocused, portalRef, submenuOpenRef, anySubmenuOpen, submitting, composing,
    voiceActive: isVoiceRecording || promptVoicePhase === 'summarizing', dismissRef,
  });

  useEffect(() => {
    const listenComment = isCommentDraft && isComposer;
    const listenPin = isPinPopover && isVisible;
    const listenExpanded = Boolean(isVisible && !isPill);
    if ((!listenComment && !listenPin && !listenExpanded) || typeof window === 'undefined') return undefined;
    const onOutsidePointerDown = event => {
      if (submenuOpenRef.current || slashOpenRef.current) return;
      const target = event?.target;
      if (!target || typeof target.closest !== 'function') return;
      if (isCompanionPointerInside(target, portalRef.current)) return;
      if (listenPin && target.closest('[data-testid="unified-avatar-pin"], .unified-avatar-pin, [data-testid="free-canvas-parked-pin"], [data-testid="inline-parked-pin"]')) return;
      if (listenComment && (target.closest('[data-draft-pin], [data-testid="inline-parked-pin"], [data-testid="free-canvas-parked-pin"]')
        || (target.closest('.canvas-plane[data-mode="comment"]') && !target.closest('[data-canvas-controls]')))) return;
      dismissRef.current?.({ hideCompletely: !isPinPopover, fromOutside: !isPinPopover });
    };
    const onKeyDown = event => {
      if (!(listenPin || listenExpanded) || submenuOpenRef.current || slashOpenRef.current || isImeComposingKeyEvent(event)) return;
      if (event.key === 'Escape' && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        dismissRef.current?.({ hideCompletely: false });
      }
    };
    window.addEventListener('pointerdown', onOutsidePointerDown, { capture: true });
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => {
      window.removeEventListener('pointerdown', onOutsidePointerDown, { capture: true });
      window.removeEventListener('keydown', onKeyDown, { capture: true });
    };
  }, [isCommentDraft, isComposer, isPinPopover, isVisible, isPill]);

  const sceneSessions = useMemo(() => {
    if (!sceneId || String(sceneId).startsWith(':')) return agents;
    const bound = agents.filter(item => Array.isArray(item?.groupIds) && item.groupIds.includes(sceneId));
    return bound.length ? bound : agents;
  }, [agents, sceneId]);

  const pinContext = useMemo(() => {
    if (!isPinPopover || !isComposer || !focusPin) return null;
    return buildPinCapsuleContextModel(focusPin, {
      activeAgents, askUserQueue: askQueue, turnsByScene, sceneId, streamingByTurn,
    });
  }, [isPinPopover, isComposer, focusPin, activeAgents, askQueue, turnsByScene, sceneId, streamingByTurn]);

  const morphInnerRef = useRef(null);
  const measuredMorphHeight = useMeasuredMorphHeight(morphInnerRef, { enabled: isVisible && !reduced && !isCommentDraft, depsKey: `${isPinPopover ? state.focusPinId ?? '' : 'main'}:${stageName}:${capsuleMultiline ? 'm' : 's'}` });

  if (!canCollaborateAgent) return null;

  const targetRadius = COMPANION_PANEL_RADIUS;
  const isPillVisualHover = Boolean(isPill && !pillInteraction.isDragging && (state.phase === COMPANION_STATES.HOVER_ARMING || pillHovered));
  const pillAvatarStatus = resolveCompanionPillAvatarStatus({ pendingAskCount, isSceneWorking, isHovering: isPillVisualHover, isDragging: pillInteraction.isDragging, voiceReady, isVoiceRecording });
  const ringStatus = resolveCompanionRingStatus({ connected, pendingAskCount, isSceneWorking, isHovering: isPillVisualHover, isDragging: pillInteraction.isDragging });
  const ringVariant = isPill ? 'pill' : 'expanded';

  const handleSurfaceEnter = () => {
    if (pillInteraction.isDragging) return;
    if (isHoverPreviewDraft) onEnterFreeDraft?.();
    dispatch({ type: 'POINTER_ENTER_SURFACE' });
  };
  const handleSurfaceLeave = event => {
    if (pillInteraction.isDragging || submenuOpenRef.current || slashOpenRef.current || anySubmenuOpen || state.pinLocked) return;
    if (isCompanionPointerInside(event?.relatedTarget, portalRef.current)) return;
    if (isHoverPreviewDraft) {
      if (!event?.relatedTarget?.closest?.('[data-draft-pin]')) onLeaveFreeDraft?.();
      return;
    }
    dispatch({ type: 'POINTER_LEAVE' });
  };

  const morphTransition = reduced ? { duration: MOTION_DURATION.reduced } : MORPH_SPRING;
  const contentFadeTransition = { duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.fast, ease: MOTION_EASE.out };

  const composerPlaceholder = state.anchor?.expandPlaceholder || ((state.styleSummary || state.styleDiffs?.length)
    ? '补充说明，或回车直发'
    : pinContext
      ? '继续追问，/ 选工具'
      : (state.anchor?.kind === COMPANION_ANCHOR_KINDS.EMPTY_SCENE || state.anchor?.kind === COMPANION_ANCHOR_KINDS.SCENE_CREATED)
        ? (state.anchor?.preferSceneNavDock ? '告诉 AI 怎么改，/ 选工具' : '描述想生成的页面，回车建板')
        : '告诉 AI 怎么改，/ 选工具');

  const surfaceBody = (
    <>
      {isPill && (
        <div className="companion-pill-morph-wrap">
          {showCollapsePlusGhost && (
            <motion.span
              key={`plus-ghost-${stageTransition.seq}`}
              className="companion-morph-ghost-icon" data-testid="companion-morph-ghost-plus" aria-hidden="true"
              initial={{ opacity: 1, scale: 1, rotate: 0 }} animate={{ opacity: 0, scale: 0.32, rotate: 90 }}
              transition={{ duration: 0.2, ease: MOTION_EASE.out }}
              onAnimationComplete={() => setDismissedGhostSeq(stageTransition.seq)}
            >
              {effectiveTargetAgent ? <AgentTargetIcon agent={effectiveTargetAgent} size={16} fallback={<Glyph name="Plus" size={16} />} /> : <Glyph name="Plus" size={16} />}
            </motion.span>
          )}
          <motion.div
            key={isReverseMorphToPill ? `pill-return-${stageTransition.seq}` : 'pill-steady'}
            initial={isReverseMorphToPill ? { opacity: 0, scale: 0.38, rotate: -90 } : false}
            animate={{ opacity: 1, scale: 1, rotate: 0 }} transition={reduced ? { duration: 0 } : ICON_MORPH_SPRING}
          >
            <CompanionPillButton
              pendingAskCount={pendingAskCount} connected={connected} voiceReady={voiceReady}
              isVoiceRecording={isVoiceRecording} voiceLevels={voice?.levels ?? null}
              pillAvatarStatus={pillAvatarStatus} lookOffset={pillInteraction.lookOffset}
              dragTilt={pillInteraction.dragTilt} settleBlinkNonce={pillInteraction.settleBlinkNonce}
              contentFadeTransition={contentFadeTransition}
              onPointerEnter={() => { if (!pillInteraction.isDragging) { setPillHovered(true); dispatch({ type: 'POINTER_ENTER_PILL' }); } }}
              onPointerMove={() => { if (!pillInteraction.isDragging && state.phase === COMPANION_STATES.PILL) dispatch({ type: 'POINTER_ENTER_PILL' }); }}
              onPointerLeave={() => setPillHovered(false)}
              onClick={() => {
                if (pillInteraction.consumeSuppressedClick()) return;
                if (pendingAskCount > 0) { dispatch({ type: 'OPEN_SESSION_CARD', side: activeSide }); return; }
                dispatch({ type: 'OPEN_COMPOSER', side: activeSide });
                if (voiceReady) handleTogglePromptVoice('composer', { forceStart: true });
              }}
            />
          </motion.div>
        </div>
      )}

      {isComposer && (
        <CompanionCapsule
          text={text} onChangeText={handleChangeComposerText} placeholder={composerPlaceholder}
          submitting={submitting} canSubmit={canSubmitComposer}
          pinContext={pinContext} onExpandSession={handleExpandToCard}
          styleSummary={state.styleSummary} styleDiffs={state.styleDiffs} expandContext={isExpandIntent ? { id: state.anchor.expandIntentId, label: state.anchor.expandIntentLabel, onCancel: () => handleDismiss({ hideCompletely: true }) } : null}
          onUndoPendingStyles={handleUndoStyles} onDeleteDraft={handleDeleteDraft}
          selectedSkills={selectedSkills} selectedMcps={selectedMcps} selectedSlashIds={selectedSlashIds}
          skills={skills} mcps={mcps} slashCandidates={slashCandidates} agents={agents} sceneSessions={sceneSessions} targetAgent={effectiveTargetAgent}
          selectedBotId={pendingLaunchConfig?.agent ? null : (activeSelectedBot?.botId ?? null)}
          launchState={launchState} sceneId={sceneId} sceneTitle={sceneTitle} storage={storage}
          voice={voice} promptVoicePhase={promptVoicePhase} activeDraftId={activeDraftId}
          autoFocus={!isHoverPreviewDraft && !isUnlockedPinHover} reduced={reduced}
          morphFromPill={!isPinPopover && iconMorph.direction === 'pill-to-plus'} morphSeq={stageTransition.seq}
          agentPickerOpen={agentPickerOpen} agentPickerView={agentPickerView} hasPendingSubmit={hasPendingSubmit} selectedLaunchConfig={pendingLaunchConfig}
          onAgentPickerViewChange={handleAgentPickerViewChange} onAgentPickerOpenChange={handleAgentPickerOpenChange} onSelectionChange={handleLaunchSelectionChange}
          onSlashOpenChange={handleSlashOpenChange} onMultilineChange={setCapsuleMultiline}
          onComposingChange={setComposing} onInputFocusChange={handleCapsuleInputFocusChange}
          onSelectBot={handleCapsuleSelectBot}
          onSelectSession={handleCapsuleSelectSession} onConfirmLaunch={handleCapsuleConfirmLaunch}
          onToggleSkill={handleToggleSkill} onToggleMcp={handleToggleMcp} onSelectSlashItem={handleAddCapabilityItem}
          onToggleVoice={() => handleTogglePromptVoice('composer')} onSubmit={val => { void handleSubmit(val); }} onDismiss={handleDismiss}
          submitError={submitError?.message || ''} submitErrorCode={submitError?.code ?? null}
          onRetrySubmit={() => { const last = lastFailedSubmitRef.current; void handleSubmit(last?.kind === 'composer' ? last.value : text, last?.kind === 'composer' ? last.options : null); }}
          onClearSubmitError={() => { lastFailedSubmitRef.current = null; setSubmitError(null); }}
        />
      )}

      {isCard && (
        <div className="companion-card-content">
          <CompanionSessionCard
            sceneId={sceneId} sceneTitle={sceneTitle} sceneBoardIds={sceneBoardIds} focusTurnId={state.focusTurnId} focusItems={focusItems} changeItems={changeItems}
            styleSummary={state.styleSummary} styleDiffs={state.styleDiffs} pendingStyleItemIds={state.pendingStyleItemIds}
            onUndoPendingStyles={handleUndoStyles} onDeleteDraft={handleDeleteDraft}
            initialFollowUpText={isParkedPinDraft ? (state.anchor.draftText ?? '') : (voice?.live?.hasContent ? voice.live.combinedText : text)}
            initialFollowUpKey={isParkedPinDraft ? (state.anchor.draftId ?? state.focusPinId ?? '') : ''}
            onChangeFollowUpText={nextVal => { setText(nextVal); handleChangeCardFollowUpText(nextVal); }}
            agents={agents} activeSession={activeSelectedBot ?? targetAgent} selectedBot={activeSelectedBot} launchState={launchState} storage={storage}
            canCollaborateAgent={canCollaborateAgent} voice={voice} voiceVisible={Boolean(voice?.availability?.visible)}
            voicePhase={promptVoicePhase} voiceElapsedMs={voice?.state?.elapsedMs ?? 0} promptVoiceResult={promptVoiceResult}
            onToggleVoice={voice ? () => handleTogglePromptVoice('followup') : null} onSelectBot={handleCapsuleSelectBot} onSelectSession={handleCapsuleSelectSession} onCreateSession={onConfirmLaunch}
            submitError={submitError?.message || ''} submitErrorCode={submitError?.code ?? null}
            onRetrySubmit={() => { const last = lastFailedSubmitRef.current; if (last?.kind === 'followup' && onSendFollowUp) void runCompanionFollowUpSubmit({ followText: last.value, onSendFollowUp, selectedSkills, selectedMcps, state, isPinAnchor, isParkedPinDraft, pendingAskCount, lastFailedSubmitRef, setSubmitError, latestFreeDraftTextRef, dispatch, emptyList: EMPTY }); }}
            onClearSubmitError={() => { lastFailedSubmitRef.current = null; setSubmitError(null); }}
            onAskUserAnswered={(askId, _res, visibleAsks) => { if (!visibleAsks?.some?.(a => a?.askId && a.askId !== askId && a.status === 'pending')) dispatch({ type: 'SUBMIT_SUCCESS' }); }}
            onSendFollowUp={onSendFollowUp ? async (followText, extra) => {
              let sendText = String(followText ?? '').trim();
              if (voice?.inlineVoiceEnabled && (isVoiceRecording || voice.live?.hasContent)) {
                const fin = await voice.finalizeForSend?.(sendText);
                sendText = String(fin?.text ?? sendText).trim();
              }
              if (!sendText && !hasPendingStylesToSend) return false;
              const ok = await runCompanionFollowUpSubmit({
                followText: sendText, targetAgentId: extra?.targetAgentId ?? null,
                onSendFollowUp, selectedSkills, selectedMcps, state, isPinAnchor, isParkedPinDraft,
                pendingAskCount, lastFailedSubmitRef, setSubmitError, latestFreeDraftTextRef, dispatch, emptyList: EMPTY,
              });
              if (ok !== false) setText('');
              return ok;
            } : null}
            onRestoreAnchor={onRestoreAnchor} restoreNotice={restoreNotice} onVerifyItem={onVerifyItem} onDismissItem={onDismissItem}
            onCollapseToComposer={() => {
              const carry = voice?.live?.hasContent ? voice.live.combinedText : latestFreeDraftTextRef.current;
              setText(carry);
              const nextAnchor = isParkedPinDraft ? { ...state.anchor, draftText: carry } : state.anchor;
              dispatch({ type: 'OPEN_COMPOSER', anchor: nextAnchor, side: activeSide, locked: true });
            }}
            onClose={handleDismiss} onDirtyChange={handleCardDirtyChange}
            selectedSkills={selectedSkills} selectedMcps={selectedMcps} selectedSlashIds={selectedSlashIds}
            skills={skills} mcps={mcps} slashCandidates={slashCandidates}
            onRemoveSkill={handleToggleSkill} onRemoveMcp={handleToggleMcp}
            onSelectSlashItem={handleAddCapabilityItem} onSlashOpenChange={handleSlashOpenChange}
            store={store}
          />
        </div>
      )}
    </>
  );

  if (isCommentDraft && isCameraMoving) return null;

  const entryMotion = isCommentDraft
    ? resolveCommentDraftMotion({ side: placement?.side, reduced })
    : resolveCompanionEntryMotion({ side: placement?.side, reduced });
  const portalStyle = {
    left: `${roundedX}px`, top: `${roundedY}px`,
    ...(effectiveExpandDir === 'left' ? { width: `${targetWidth}px` } : null),
    ...(isCommentDraft ? { transformOrigin: placement?.growOrigin || (effectiveExpandDir === 'left' ? 'right center' : 'left center') } : null),
  };
  const renderHoverBridge = rect => (rect ? (
    <div className="companion-hover-bridge" data-testid="companion-hover-bridge"
      onPointerEnter={handleSurfaceEnter} onPointerLeave={handleSurfaceLeave}
      style={{ left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` }} />
  ) : null);

  return (
    <>
      {isVisible && isPinPopover && pinMorph?.hoverBridge && renderHoverBridge(pinMorph.hoverBridge)}
      <AnimatePresence>
        {isVisible && isPinPopover && pinMorph && renderPinMorphSurface({
          surfaceKey: `pin-popover-${state.focusPinId ?? 'active'}`, portalRef, innerRef: morphInnerRef, targetHeight: measuredMorphHeight, phase: state.phase, stageName,
          pinMorph, targetRadius, reduced, hasAsk: pendingAskCount > 0, multiline: isComposer && capsuleMultiline,
          morphing: !pinMorphSettled, avatarNode: renderPinMorphAvatar({ isPinPopover, focusPin, isParkedPinDraft, authorProfile }),
          ringNode: <MiyooStatusRing status={ringStatus} variant={ringVariant} reduced={reduced} data-testid="companion-pill-brand-ring" />,
          onMorphStart: () => setPinMorphSettled(false),
          onMorphComplete: def => { if (def === 'expanded') setPinMorphSettled(true); },
          onPointerEnter: handleSurfaceEnter, onPointerLeave: handleSurfaceLeave, onPointerDownCapture: markInternalPointerDown,
          children: surfaceBody,
        })}
      </AnimatePresence>

      <AnimatePresence mode="wait">
        {isVisible && !isPinPopover && placement && (
          <motion.div
            key={isCommentDraft ? `comment-draft-${activeDraftId}-${roundedX}-${roundedY}` : `companion-portal-${entryNonce}`} ref={portalRef} className="companion-entry-portal"
            data-testid="companion-entry-portal" data-companion-phase={state.phase}
            data-companion-stage={stageName} data-companion-side={placement.side} data-expand-dir={effectiveExpandDir}
            initial={entryMotion.initial} animate={entryMotion.animate} exit={entryMotion.exit}
            transition={entryMotion.transition} style={portalStyle}
          >
            {!isPill && renderHoverBridge(placement.bridgeRect)}

            <motion.div className="companion-entry-glide" style={{ x: glideX, y: glideY }}>
              <motion.div
                className="companion-morph-surface ui-glass" data-testid="companion-morph-surface"
                data-stage={stageName} data-morphing={morphing ? 'true' : undefined}
                data-multiline={isComposer && capsuleMultiline ? 'true' : undefined}
                data-has-ask={pendingAskCount > 0 || undefined} data-pill-hovered={isPillVisualHover ? 'true' : undefined}
                data-dragging={pillInteraction.isDragging ? 'true' : undefined} data-draggable={canDragPill ? 'true' : undefined}
                drag={canDragPill} dragMomentum={canDragPill && !reduced} dragElastic={PILL_DRAG_ELASTIC}
                dragConstraints={dragConstraints} dragTransition={PILL_DRAG_TRANSITION}
                onDragStart={canDragPill ? pillInteraction.dragHandlers.onDragStart : undefined}
                onDrag={canDragPill ? pillInteraction.dragHandlers.onDrag : undefined}
                onDragEnd={canDragPill ? pillInteraction.dragHandlers.onDragEnd : undefined}
                onDragTransitionEnd={canDragPill ? pillInteraction.dragHandlers.onDragTransitionEnd : undefined}
                style={{
                  transformOrigin: effectiveExpandDir === 'left' ? 'right center' : 'left center',
                  ...(canDragPill ? { x: pillInteraction.dragX, y: pillInteraction.dragY } : null),
                }}
                initial={false} animate={{ width: targetWidth, ...(measuredMorphHeight !== null ? { height: measuredMorphHeight } : null), borderRadius: targetRadius }}
                transition={morphTransition} onAnimationComplete={() => setMorphing(false)}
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
 */
export function CompanionEntryPortal({ portal = true, ...props }) {
  const themeSnapshot = useSyncExternalStore(themeStore ? themeStore.subscribe : NOOP_SUBSCRIBE, themeStore ? themeStore.getSnapshot : () => ({ mode: 'light' }), () => ({ mode: 'light' }));
  const themeMode = themeSnapshot?.mode === 'dark' ? 'dark' : 'light';
  if (typeof document === 'undefined' || !props.canCollaborateAgent) return null;
  if (!portal) return <CompanionEntrySurface {...props} />;
  return createPortal(<MiYooProvider theme={canvasTheme} mode={themeMode}><CompanionEntrySurface {...props} /></MiYooProvider>, document.body);
}
