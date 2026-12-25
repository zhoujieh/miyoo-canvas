import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { canvasAnchorStore } from '../canvas/canvas-anchor-store.mjs';
import { canvasCameraStore, worldToScreen } from '../canvas/canvas-camera-store.mjs';
import { MiYooProvider, canvasTheme } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { MiyooStatusRing } from '../ui/miyoo-status-ring';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, motion, useReducedMotion } from '../ui/motion';
import { isImeComposingKeyEvent } from '../review/annotation-input';
import { PIN_SIZE } from '../review/review-geometry.mjs';
import { themeStore } from '../workspace/theme.mjs';
import { COMPANION_CHROME_SELECTORS, readCompanionChromeRects } from './companion-anchor-dom.mjs';
import { CAPSULE_EXPANDED_WIDTH, CAPSULE_SINGLE_ROW_HEIGHT, CompanionCapsule, resolveLeadingIconMorph } from './companion-capsule';
import { CompanionSessionCard } from './companion-session-card';
import { SlashCommandMenu, handleSlashKeyDown } from './slash-command-menu';
import { SLASH_ITEM_KINDS, applySlashSelection, clampActiveIndex, filterSlashItems, parseSlashTrigger } from './slash-command-model.mjs';
import { companionStreamStore, isAskVisibleForScene, useCompanionStreamStore } from './companion-stream-store.mjs';
import {
  CompanionPillButton, PILL_DRAG_ELASTIC, PILL_DRAG_TRANSITION,
  resolveCompanionPillAvatarStatus, resolveCompanionRingStatus, useCompanionEntryNonce, useCompanionPillInteraction,
} from './use-companion-pill-interaction';
import {
  COMPANION_ANCHOR_KINDS, COMPANION_CARD_WIDTH, COMPANION_PILL_SIZE,
  COMPANION_STATES, HOVER_ARM_DELAY_MS, HOVER_LEAVE_DELAY_MS, PIN_POPOVER_MOTION_DURATION_S,
  buildPinPopoverStyle, computeCompanionPlacement, computeCompanionSafeViewport,
  computeDraggedCompanionPlacement, computePillDragConstraints, computePinPopoverPlacement,
  isCompanionDirtyLocked, isCompanionPointerInside, resolveCommentDraftMotion,
  resolveCompanionEntryMotion, resolvePinPopoverMotion, shouldPromptAgentPickOnSubmit,
} from './companion-entry-model.mjs';
import '../ui/companion-entry.css';

const EMPTY = Object.freeze([]);
const NOOP_SUBSCRIBE = () => () => {};
const DEFAULT_VIEWPORT_RECT = Object.freeze({ left: 0, top: 0, width: 1280, height: 720 });
const MORPH_SPRING = { type: 'spring', stiffness: 420, damping: 34, mass: 0.75 };
const ICON_MORPH_SPRING = { type: 'spring', stiffness: 460, damping: 28, mass: 0.65 };

export { COMPANION_CHROME_SELECTORS, readCompanionChromeRects, resolveCompanionPillAvatarStatus, resolveCompanionRingStatus };

/**
 * 随行 MiYoo AI 入口与气泡上下文浮层统一渲染器：
 * - 待机微光球通道（BOARD / BOARDS / SECTION / ELEMENT / EMPTY_SCENE / COMMENT_DRAFT）：44×44 品牌球 ⇄ 368px 胶囊 ⇄ 420px 会话卡；
 * - 气泡展开浮层通道（PIN）：独立走 `computePinPopoverPlacement`，以 CSS `bottom` / `top` 锚边焊死 8px，动态指向气泡中心弹簧展开。
 */
export function CompanionEntrySurface({
  state, dispatch, sceneId, sceneTitle = '', sceneBoardIds = EMPTY, connected = true, canCollaborateAgent = true,
  agents = EMPTY, targetAgent = null, isSceneWorking = false, launchState = null, storage = null,
  changeItems = EMPTY, focusItems = EMPTY, focusPin = null, anchorStore = canvasAnchorStore,
  cameraStore = canvasCameraStore, bridges = null, voice = null, promptVoiceResult = null, restoreNotice = null,
  lastPointerPoint = null, layoutVersion = 0, layoutSnapshot = null, obstacles = null, viewportRect = null, inspectorRect = null,
  toolbarRect = null, leftPanelRect = null, bottomBarRect = null, onSelectSession = null, onConfirmLaunch = null,
  onSubmitPrompt = null, onSendFollowUp = null, onRestoreAnchor = null, onVerifyItem = null, onUndoPendingStyles = null,
  initialDraftText = '', onChangeDraftText = null, onDismissCommentDraft = null, onDismissSceneEntry = null,
  isHoverPreviewDraft = false, onEnterFreeDraft = null, onLeaveFreeDraft = null, onLockFreeDraft = null,
  store = companionStreamStore,
}) {
  const reduced = Boolean(useReducedMotion());
  const [text, setText] = useState('');
  const [composing, setComposing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [selectedSkills, setSelectedSkills] = useState([]);
  const [selectedMcps, setSelectedMcps] = useState([]);
  const [submenuOpen, setSubmenuOpen] = useState(false);
  const [agentPickerOpen, setAgentPickerOpen] = useState(false);
  const [agentPickerView, setAgentPickerView] = useState('sessions');
  const [capsuleSlashOpen, setCapsuleSlashOpen] = useState(false);
  const [pillHovered, setPillHovered] = useState(false);
  const [capsuleMultiline, setCapsuleMultiline] = useState(false);
  const [morphing, setMorphing] = useState(false);

  // 会话卡追问框 `/` 斜杠命令状态
  const [cardSlashText, setCardSlashText] = useState('');
  const [cardSlashCaret, setCardSlashCaret] = useState(0);
  const [cardSlashDismissedSig, setCardSlashDismissedSig] = useState('');
  const [cardSlashIndex, setCardSlashIndex] = useState(0);
  const cardSlashSetterRef = useRef(null);

  const armTimerRef = useRef(null);
  const leaveTimerRef = useRef(null);
  const portalRef = useRef(null);
  const submenuOpenRef = useRef(false);
  const placementSideRef = useRef(state.placementSide ?? 'bottom');
  placementSideRef.current = state.placementSide ?? 'bottom';
  const prevPlacementRef = useRef(null);
  const pinnedSideRef = useRef({ key: '', side: null, layoutVersion: -1, pointerKey: '' });
  const prevDraftIdRef = useRef('');
  const pendingSubmitRef = useRef(null);

  const askQueue = useCompanionStreamStore(s => s.askUserQueue, store);
  const sceneTurns = useCompanionStreamStore(s => s.turnsByScene[sceneId] ?? EMPTY, store);
  const capabilities = useCompanionStreamStore(s => s.capabilities, store);
  const sceneTurnIds = useMemo(() => new Set(sceneTurns.map(t => t?.turnId).filter(Boolean)), [sceneTurns]);
  const pendingAskCount = useMemo(() => askQueue.filter(ask => ask?.status === 'pending' && isAskVisibleForScene(ask, {
    sceneId, sceneBoardIds, agentId: targetAgent?.agentId ?? null, focusTurnId: state.focusTurnId ?? null, sceneTurnIds,
  })).length, [askQueue, sceneId, sceneBoardIds, targetAgent?.agentId, state.focusTurnId, sceneTurnIds]);
  const skills = capabilities?.skills ?? EMPTY;
  const mcps = capabilities?.mcps ?? EMPTY;

  const isPromptVoice = voice?.state?.targetKind === 'prompt';
  const promptVoicePhase = isPromptVoice ? (voice?.state?.phase ?? 'idle') : 'idle';
  const isVoiceRecording = Boolean(voice?.state?.phase === 'recording');
  const lastVoiceNonceRef = useRef(0);

  useEffect(() => {
    if (!promptVoiceResult || promptVoiceResult.target !== 'composer' || !promptVoiceResult.nonce) return;
    if (promptVoiceResult.nonce === lastVoiceNonceRef.current) return;
    lastVoiceNonceRef.current = promptVoiceResult.nonce;
    const incoming = String(promptVoiceResult.text ?? '').trim();
    if (!incoming) return;
    setText(prev => (prev.trim() ? `${prev.trim()} ${incoming}` : incoming));
  }, [promptVoiceResult]);

  const activeDraftId = state.anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT ? (state.anchor.draftId ?? '') : '';
  useEffect(() => {
    if (state.phase === COMPANION_STATES.PILL || state.phase === COMPANION_STATES.HIDDEN) {
      if (submenuOpenRef.current) {
        submenuOpenRef.current = false;
        setSubmenuOpen(false);
        setAgentPickerOpen(false);
      }
      if (state.phase === COMPANION_STATES.HIDDEN) {
        if (!activeDraftId) setText(prev => (prev ? '' : prev));
        setPillHovered(false);
        setCapsuleMultiline(false);
      }
    }
  }, [state.phase, activeDraftId]);

  useEffect(() => {
    if (prevDraftIdRef.current !== activeDraftId) {
      prevDraftIdRef.current = activeDraftId;
      const nextInitial = activeDraftId ? String(initialDraftText ?? '') : '';
      setText(prev => (prev === nextInitial ? prev : nextInitial));
    }
  }, [activeDraftId, initialDraftText]);

  const effectivePhase = state.phase === COMPANION_STATES.HOVER_LEAVING
    ? (state.returnPhase || COMPANION_STATES.COMPOSER)
    : state.phase;
  const isPill = effectivePhase === COMPANION_STATES.PILL || effectivePhase === COMPANION_STATES.HOVER_ARMING;
  const isCard = effectivePhase === COMPANION_STATES.SESSION_CARD;
  const isComposer = !isPill && !isCard && state.phase !== COMPANION_STATES.HIDDEN;
  const isCommentDraft = state.anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT;
  const isPinPopover = Boolean(state.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && (isCard || isComposer));

  // 仅在气泡展开浮层或评论落点可见期间按需轻量订阅相机与锚点，其余场景 0 订阅 0 开销
  const trackLiveCamera = Boolean((isPinPopover || isCommentDraft) && state.phase !== COMPANION_STATES.HIDDEN);
  const liveCamera = useSyncExternalStore(
    trackLiveCamera && cameraStore ? cameraStore.subscribe : NOOP_SUBSCRIBE,
    () => (trackLiveCamera && cameraStore ? cameraStore.getSnapshot() : null),
    () => null,
  );
  const liveAnchorSnap = useSyncExternalStore(
    trackLiveCamera && anchorStore ? anchorStore.subscribe : NOOP_SUBSCRIBE,
    () => (trackLiveCamera && anchorStore ? anchorStore.getSnapshot() : null),
    () => null,
  );

  const cardSlashTrigger = useMemo(
    () => (isCard ? parseSlashTrigger(cardSlashText, cardSlashCaret) : null),
    [isCard, cardSlashText, cardSlashCaret],
  );
  const cardSlashSig = cardSlashTrigger ? `${cardSlashTrigger.start}:${cardSlashTrigger.query}` : '';
  const cardSlashOpen = Boolean(cardSlashTrigger && cardSlashSig !== cardSlashDismissedSig);
  const cardSlashItems = useMemo(
    () => (cardSlashOpen ? filterSlashItems({ skills, mcps, query: cardSlashTrigger.query }) : EMPTY),
    [cardSlashOpen, skills, mcps, cardSlashTrigger?.query],
  );

  useEffect(() => { setCardSlashIndex(0); }, [cardSlashSig]);

  const selectedSlashIds = useMemo(() => new Set([
    ...selectedSkills.map(id => `${SLASH_ITEM_KINDS.SKILL}:${id}`),
    ...selectedMcps.map(id => `${SLASH_ITEM_KINDS.MCP}:${id}`),
  ]), [selectedSkills, selectedMcps]);

  const anySubmenuOpen = Boolean(submenuOpen || agentPickerOpen || capsuleSlashOpen || cardSlashOpen);
  const hasText = Boolean(text.trim());
  const hasPendingAsk = pendingAskCount > 0;
  useEffect(() => {
    dispatch({
      type: 'SET_DIRTY',
      patch: { hasText, isComposing: composing, isRecording: isVoiceRecording, hasOpenSubmenu: anySubmenuOpen, hasPendingAskUser: hasPendingAsk },
    });
  }, [hasText, composing, isVoiceRecording, anySubmenuOpen, hasPendingAsk, dispatch]);

  useEffect(() => {
    clearTimeout(armTimerRef.current);
    if (state.phase !== COMPANION_STATES.HOVER_ARMING) return undefined;
    armTimerRef.current = setTimeout(() => {
      dispatch({
        type: 'HOVER_ARM_TIMER_FIRED',
        targetPhase: pendingAskCount > 0 ? COMPANION_STATES.SESSION_CARD : COMPANION_STATES.COMPOSER,
        side: placementSideRef.current ?? 'bottom',
      });
    }, HOVER_ARM_DELAY_MS);
    return () => clearTimeout(armTimerRef.current);
  }, [state.phase, pendingAskCount, dispatch]);

  useEffect(() => {
    clearTimeout(leaveTimerRef.current);
    if (state.phase !== COMPANION_STATES.HOVER_LEAVING) return undefined;
    leaveTimerRef.current = setTimeout(() => { dispatch({ type: 'LEAVE_TIMER_FIRED' }); }, HOVER_LEAVE_DELAY_MS);
    return () => clearTimeout(leaveTimerRef.current);
  }, [state.phase, dispatch]);

  const placementPhase = (effectivePhase === COMPANION_STATES.PILL || effectivePhase === COMPANION_STATES.HOVER_ARMING)
    ? COMPANION_STATES.PILL
    : effectivePhase;

  const anchorTargetKey = state.anchor
    ? `${state.anchor.kind}:${Array.isArray(state.anchor.boardIds) ? state.anchor.boardIds.join(',') : (state.anchor.boardId ?? '')}:${state.anchor.sectionId ?? ''}:${state.anchor.draftId ?? ''}:${state.anchor.selector ?? ''}:${state.anchor.sceneId ?? ''}:${state.focusPinId ?? state.anchor.anchorId ?? ''}`
    : '';

  const isHoverOrExpanded = state.phase === COMPANION_STATES.HOVER_ARMING || !isPill;
  const pointerKey = lastPointerPoint ? `${lastPointerPoint.x},${lastPointerPoint.y}` : '';
  const isCameraMoving = Boolean(state.gestureSuppressed || (isCommentDraft && layoutSnapshot?.cameraMoving));
  const canPossiblyShow = Boolean(state.phase !== COMPANION_STATES.HIDDEN && state.anchor && !(isCommentDraft && isCameraMoving));
  const canDragPill = Boolean(isPill && canPossiblyShow && !isCommentDraft && !isPinPopover);

  const handleDragThresholdCrossed = useCallback(() => {
    clearTimeout(armTimerRef.current);
    setPillHovered(false);
    dispatch({ type: 'POINTER_LEAVE' });
  }, [dispatch]);

  const pillInteraction = useCompanionPillInteraction({
    isPill, isVisible: canPossiblyShow, canDragPill, anchorTargetKey, reduced,
    onDragThresholdCrossed: handleDragThresholdCrossed,
  });
  const activeDraggedPos = (!isCommentDraft && !isPinPopover) ? pillInteraction.activeDraggedPos : null;

  const rawTargetWidth = isPill ? COMPANION_PILL_SIZE : isCard ? COMPANION_CARD_WIDTH : CAPSULE_EXPANDED_WIDTH;
  const prevMorphWidthRef = useRef(rawTargetWidth);
  const keepExpandLock = isHoverOrExpanded || morphing || (isPill && prevMorphWidthRef.current > COMPANION_PILL_SIZE);

  const { placement, pinPopover, safeViewport, livePinPoint } = useMemo(() => {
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
      return { placement: null, pinPopover: null, safeViewport: safe, livePinPoint: null };
    }

    // 独立 PIN 上下文浮层通道：直接消费 computePinPopoverPlacement，焊死 8px 锚边与 --companion-max-h
    if (isPinPopover) {
      const planeRect = layoutSnapshot?.planeRect ?? null;
      const projected = (focusPin && anchorStore && liveCamera && planeRect)
        ? anchorStore.projectPinToScreen(focusPin, liveCamera, planeRect, bridges, { includeAvoidance: true, activeSceneOnly: true })
        : null;
      const screenPoint = (projected && Number.isFinite(projected.x) && Number.isFinite(projected.y))
        ? { x: projected.x, y: projected.y }
        : (state.anchor.point ?? null);
      if (pinnedSideRef.current.key !== anchorTargetKey) {
        pinnedSideRef.current = { key: anchorTargetKey, side: null, expandDir: null, layoutVersion, pointerKey: '', draggedSeq: 0 };
      }
      const solved = computePinPopoverPlacement({
        pinScreenPoint: screenPoint, pinSize: PIN_SIZE, viewport: vp, safe,
        phase: placementPhase, width: rawTargetWidth, lockedSide: state.lockedSide ?? pinnedSideRef.current.side,
      });
      if (solved && !pinnedSideRef.current.side && solved.side) {
        pinnedSideRef.current = { key: anchorTargetKey, side: solved.side, expandDir: null, layoutVersion, pointerKey: '', draggedSeq: 0 };
      }
      return { placement: null, pinPopover: solved, safeViewport: safe, livePinPoint: screenPoint };
    }

    const hasStyleContext = Boolean(state.styleSummary || state.styleDiffs?.length);
    const composerSurfaceSize = placementPhase === COMPANION_STATES.COMPOSER
      ? { surfaceWidth: CAPSULE_EXPANDED_WIDTH, surfaceHeight: CAPSULE_SINGLE_ROW_HEIGHT + (hasStyleContext ? 36 : 0) }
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
        pinnedSideRef.current = {
          key: anchorTargetKey, side: draggedResolved.side ?? null, expandDir: nextExpandDir,
          layoutVersion, pointerKey, draggedSeq,
        };
      }
      return { placement: draggedResolved, pinPopover: null, safeViewport: safe, livePinPoint: null };
    }

    let effectiveAnchor = state.anchor;
    if (isCommentDraft && state.anchor.freeCanvas && state.anchor.worldPoint && liveCamera && layoutSnapshot?.planeRect) {
      const projected = worldToScreen(state.anchor.worldPoint, liveCamera, layoutSnapshot.planeRect);
      if (projected) effectiveAnchor = { ...state.anchor, point: { x: Math.round(projected.x), y: Math.round(projected.y) } };
    }

    const effectiveLockedSide = state.lockedSide ?? (keepExpandLock ? pinnedSideRef.current.side : null);
    const resolved = computeCompanionPlacement({
      anchor: effectiveAnchor, viewport: vp, phase: placementPhase, ...composerSurfaceSize,
      obstacles: obstacles ?? layoutSnapshot?.liveObstacles ?? EMPTY, lastPointerPoint,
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
    return { placement: resolved, pinPopover: null, safeViewport: safe, livePinPoint: null };
  }, [
    state.anchor, isPinPopover, isCommentDraft, focusPin, anchorStore, liveCamera, liveAnchorSnap, bridges,
    anchorTargetKey, activeDraggedPos, layoutSnapshot, viewportRect, placementPhase, rawTargetWidth,
    keepExpandLock, isPill, layoutVersion, pointerKey, obstacles, lastPointerPoint, inspectorRect, toolbarRect,
    leftPanelRect, bottomBarRect, state.placementSide, state.lockedSide, state.styleSummary, state.styleDiffs,
  ]);

  const activeSide = pinPopover?.side ?? placement?.side ?? null;
  if (activeSide) placementSideRef.current = activeSide;
  useEffect(() => {
    if (activeSide) dispatch({ type: 'SYNC_PLACEMENT_SIDE', side: activeSide });
  }, [activeSide, dispatch]);

  // 气泡展开浮层：平移/缩放导致锚点完全滑出安全视口且非 Dirty Lock 时平滑自动收起
  useEffect(() => {
    if (!isPinPopover || !liveCamera?.moving || !livePinPoint || !safeViewport) return;
    if (isCompanionDirtyLocked(state.dirty)) return;
    const outOfView = livePinPoint.x < safeViewport.left - PIN_SIZE
      || livePinPoint.x > safeViewport.right + PIN_SIZE
      || livePinPoint.y < safeViewport.top - PIN_SIZE
      || livePinPoint.y > safeViewport.bottom + PIN_SIZE;
    if (outOfView) dispatch({ type: 'DISMISS', hideCompletely: true });
  }, [isPinPopover, liveCamera?.moving, livePinPoint, safeViewport, state.dirty, dispatch]);

  const targetWidth = pinPopover?.width
    ? Math.round(pinPopover.width)
    : (placement?.width ? Math.min(rawTargetWidth, Math.round(placement.width)) : rawTargetWidth);
  const isVisible = Boolean(canPossiblyShow && (isPinPopover ? pinPopover : placement));
  const stageName = isPill ? 'pill' : isCard ? 'session-card' : 'composer';
  const activeStageKey = isVisible ? stageName : 'hidden';
  const [stageTransition, setStageTransition] = useState(() => ({ prev: activeStageKey, current: activeStageKey, seq: 0 }));
  const [dismissedGhostSeq, setDismissedGhostSeq] = useState(0);
  if (stageTransition.current !== activeStageKey) {
    setStageTransition(prev => ({ prev: prev.current, current: activeStageKey, seq: prev.seq + 1 }));
  }
  const iconMorph = resolveLeadingIconMorph({ fromStage: stageTransition.prev, toStage: activeStageKey, reduced });
  const isReverseMorphToPill = iconMorph.direction === 'plus-to-pill';
  const showCollapsePlusGhost = isReverseMorphToPill && stageTransition.seq > dismissedGhostSeq;
  const roundedX = Math.round(placement?.x ?? 0);
  const roundedY = Math.round(placement?.y ?? 0);
  const effectiveExpandDir = (keepExpandLock ? pinnedSideRef.current.expandDir : null)
    ?? placement?.expandDir ?? (placement?.side === 'left' ? 'left' : 'right');
  const anchorX = effectiveExpandDir === 'left' ? (roundedX + targetWidth) : roundedX;

  pillInteraction.syncGeometry({ baseX: roundedX, baseY: roundedY, safeViewport });
  const dragConstraints = canDragPill ? computePillDragConstraints({ pillX: roundedX, pillY: roundedY, safe: safeViewport }) : undefined;

  useEffect(() => {
    if (reduced || !isVisible || isPinPopover) {
      prevMorphWidthRef.current = targetWidth;
      setMorphing(false);
      return undefined;
    }
    if (prevMorphWidthRef.current === targetWidth) return undefined;
    prevMorphWidthRef.current = targetWidth;
    setMorphing(true);
    const timer = setTimeout(() => setMorphing(false), 420);
    return () => clearTimeout(timer);
  }, [targetWidth, reduced, isVisible, isPinPopover]);

  const entryNonce = useCompanionEntryNonce({
    isVisible: Boolean(isVisible && !isPinPopover), anchorTargetKey, stageName, anchorX, roundedY,
    reduced, isPinSurfaceShared: isPinPopover, isCommentDraft, isDraggedOnCurrentTarget: Boolean(activeDraggedPos),
  });

  const handleToggleSkill = useCallback(id => setSelectedSkills(p => (p.includes(id) ? p.filter(x => x !== id) : [...p, id])), []);
  const handleToggleMcp = useCallback(id => setSelectedMcps(p => (p.includes(id) ? p.filter(x => x !== id) : [...p, id])), []);
  const handleAddCapabilityItem = useCallback(item => {
    if (!item) return;
    const setter = item.kind === SLASH_ITEM_KINDS.MCP ? setSelectedMcps : setSelectedSkills;
    setter(prev => (prev.includes(item.id) ? prev : [...prev, item.id]));
  }, []);
  const handleSelectCardSlashItem = useCallback((item, triggerOverride = null, textOverride = null, setterOverride = null) => {
    handleAddCapabilityItem(item);
    const activeTrigger = triggerOverride ?? cardSlashTrigger;
    if (!activeTrigger) return;
    const { nextText, nextCaret } = applySlashSelection(textOverride ?? cardSlashText, activeTrigger, item);
    (setterOverride ?? cardSlashSetterRef.current)?.(nextText);
    setCardSlashText(nextText); setCardSlashCaret(nextCaret); setCardSlashDismissedSig('');
  }, [handleAddCapabilityItem, cardSlashTrigger, cardSlashText]);
  const handleAgentPickerOpenChange = useCallback(nextOpen => {
    const isOpen = Boolean(nextOpen);
    if (!isOpen) pendingSubmitRef.current = null;
    submenuOpenRef.current = isOpen; setAgentPickerOpen(isOpen); setSubmenuOpen(isOpen);
    dispatch({ type: 'SET_DIRTY', patch: { hasOpenSubmenu: isOpen } });
  }, [dispatch]);
  const handleCardDirtyChange = useCallback(patch => {
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'hasOpenSubmenu')) submenuOpenRef.current = Boolean(patch.hasOpenSubmenu);
    dispatch({ type: 'SET_DIRTY', patch });
  }, [dispatch]);
  const handleTogglePromptVoice = useCallback(target => {
    if (!voice) return;
    if (voice.state?.phase === 'recording' && voice.state?.targetKind === 'prompt') { void voice.stopAndSummarize?.(); return; }
    void voice.startCaptureSession?.({ id: `companion:${target}:${Date.now()}`, targetKind: 'prompt', sceneTabId: sceneId, draftText: target === 'composer' ? text : '' });
  }, [voice, sceneId, text]);

  const hasPendingStylesToSend = Array.isArray(state.pendingStyleItemIds) && state.pendingStyleItemIds.length > 0;
  const canSubmitComposer = !submitting && (Boolean(text.trim()) || hasPendingStylesToSend);

  const handleSubmit = async (submittedValue = text, options = null) => {
    const resolvedText = String(submittedValue ?? text ?? '').trim();
    if (submitting || (!resolvedText && !hasPendingStylesToSend) || !onSubmitPrompt) return;
    const overrideAgentId = options?.targetAgentId ?? null;
    const effectiveTarget = overrideAgentId ? { agentId: overrideAgentId } : targetAgent;
    if (!overrideAgentId && shouldPromptAgentPickOnSubmit({ targetAgent: effectiveTarget, agents, launchState })) {
      pendingSubmitRef.current = resolvedText;
      setAgentPickerView(Array.isArray(agents) && agents.some(a => Boolean(a?.canWake)) ? 'sessions' : 'create');
      handleAgentPickerOpenChange(true);
      return;
    }
    setSubmitting(true);
    try {
      const ok = await onSubmitPrompt({
        text: resolvedText, skills: selectedSkills, preferredMcps: selectedMcps,
        targetAgentId: overrideAgentId ?? targetAgent?.agentId ?? null, anchor: state.anchor,
        pendingStyleItemIds: state.pendingStyleItemIds ?? EMPTY,
      });
      if (ok !== false) { setText(''); dispatch({ type: 'SUBMIT_SUCCESS' }); }
    } catch { /* 错误提示由上层 onSubmitPrompt 统一展示 */ } finally { setSubmitting(false); }
  };

  const handleCapsuleSelectSession = agent => {
    onSelectSession?.(agent);
    const pendingText = pendingSubmitRef.current;
    pendingSubmitRef.current = null;
    if (pendingText !== null) void handleSubmit(pendingText, { targetAgentId: agent?.agentId ?? null });
  };

  const handleCapsuleConfirmLaunch = onConfirmLaunch
    ? async cfg => {
      const pendingText = pendingSubmitRef.current;
      const res = await onConfirmLaunch(cfg);
      if (res?.ok && pendingText !== null) {
        pendingSubmitRef.current = null;
        const launchedAgentId = res.agentId ?? res.agent?.agentId ?? res.session?.agentId ?? null;
        void handleSubmit(pendingText, { targetAgentId: launchedAgentId });
      }
      return res;
    }
    : null;

  const handleChangeComposerText = useCallback(nextValue => {
    setText(nextValue);
    if (isHoverPreviewDraft) onLockFreeDraft?.();
    if (isCommentDraft) onChangeDraftText?.(nextValue);
  }, [isCommentDraft, isHoverPreviewDraft, onChangeDraftText, onLockFreeDraft]);

  const isSceneEntryAnchor = Boolean(
    state.anchor?.kind === COMPANION_ANCHOR_KINDS.EMPTY_SCENE || state.anchor?.kind === COMPANION_ANCHOR_KINDS.SCENE_CREATED,
  );
  const handleDismiss = useCallback(() => {
    if (isCommentDraft) onDismissCommentDraft?.(text);
    const hideSceneEntry = Boolean(isSceneEntryAnchor && state.anchor?.preferSceneNavDock);
    if (hideSceneEntry) onDismissSceneEntry?.();
    setText('');
    setAgentPickerOpen(false);
    setSubmenuOpen(false);
    submenuOpenRef.current = false;
    dispatch({ type: 'DISMISS', hideCompletely: isCommentDraft || hideSceneEntry });
  }, [isCommentDraft, isSceneEntryAnchor, state.anchor?.preferSceneNavDock, onDismissCommentDraft, onDismissSceneEntry, text, dispatch]);

  const handleUndoStyles = onUndoPendingStyles && (hasPendingStylesToSend || state.styleSummary || state.styleDiffs?.length)
    ? async () => {
      if (submitting) return false;
      setSubmitting(true);
      try {
        const ok = await onUndoPendingStyles({ itemIds: state.pendingStyleItemIds ?? EMPTY, pinId: state.focusPinId ?? null, anchor: state.anchor });
        if (ok !== false) { setText(''); setAgentPickerOpen(false); setSubmenuOpen(false); submenuOpenRef.current = false; dispatch({ type: 'DISMISS', hideCompletely: !isPinPopover }); }
        return ok;
      } finally { setSubmitting(false); }
    }
    : null;

  const dismissRef = useRef(handleDismiss);
  dismissRef.current = handleDismiss;

  useEffect(() => {
    const listenComment = isCommentDraft && isComposer;
    const listenPin = isPinPopover && isVisible;
    const listenLockedSurface = Boolean(state.pinLocked && isVisible && !isPill);
    if ((!listenComment && !listenPin && !listenLockedSurface) || typeof window === 'undefined') return undefined;
    const onOutsidePointerDown = event => {
      if (submenuOpenRef.current) return;
      const target = event?.target;
      if (!target || typeof target.closest !== 'function') return;
      if (isCompanionPointerInside(target, portalRef.current)) return;
      if (listenPin && target.closest('[data-testid="unified-avatar-pin"], .unified-avatar-pin, [data-testid="free-canvas-parked-pin"]')) return;
      if (listenComment && (target.closest('[data-draft-pin], [data-testid="inline-parked-pin"], [data-testid="free-canvas-parked-pin"]')
        || (target.closest('.canvas-plane[data-mode="comment"]') && !target.closest('[data-canvas-controls]')))) return;
      dismissRef.current?.();
    };
    const onKeyDown = event => {
      if (!(listenPin || listenLockedSurface) || submenuOpenRef.current || isImeComposingKeyEvent(event)) return;
      if (event.key === 'Escape' && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        dismissRef.current?.();
      }
    };
    window.addEventListener('pointerdown', onOutsidePointerDown, { capture: true });
    if (listenPin || listenLockedSurface) window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => {
      window.removeEventListener('pointerdown', onOutsidePointerDown, { capture: true });
      if (listenPin || listenLockedSurface) window.removeEventListener('keydown', onKeyDown, { capture: true });
    };
  }, [isCommentDraft, isComposer, isPinPopover, isVisible, isPill, state.pinLocked]);

  const sceneSessions = useMemo(() => {
    if (!sceneId || String(sceneId).startsWith(':')) return agents;
    const bound = agents.filter(item => Array.isArray(item?.groupIds) && item.groupIds.includes(sceneId));
    return bound.length ? bound : agents;
  }, [agents, sceneId]);

  if (!canCollaborateAgent) return null;

  const targetRadius = isPill ? (COMPANION_PILL_SIZE / 2) : isCard ? 16 : (capsuleMultiline ? 18 : CAPSULE_SINGLE_ROW_HEIGHT / 2);
  const isPillVisualHover = Boolean(isPill && !pillInteraction.isDragging && (state.phase === COMPANION_STATES.HOVER_ARMING || pillHovered));
  const pillAvatarStatus = resolveCompanionPillAvatarStatus({ pendingAskCount, isSceneWorking, isHovering: isPillVisualHover, isDragging: pillInteraction.isDragging });
  const ringStatus = resolveCompanionRingStatus({ connected, pendingAskCount, isSceneWorking, isHovering: isPillVisualHover, isDragging: pillInteraction.isDragging });
  const ringVariant = isPill ? 'pill' : 'expanded';

  const handleSurfaceEnter = () => {
    if (pillInteraction.isDragging) return;
    if (isHoverPreviewDraft) onEnterFreeDraft?.();
    dispatch({ type: 'POINTER_ENTER_SURFACE' });
  };
  const handleSurfaceLeave = event => {
    if (pillInteraction.isDragging || submenuOpenRef.current || anySubmenuOpen || state.pinLocked) return;
    if (isCompanionPointerInside(event?.relatedTarget, portalRef.current)) return;
    if (isHoverPreviewDraft) {
      if (!event?.relatedTarget?.closest?.('[data-draft-pin]')) onLeaveFreeDraft?.();
      return;
    }
    dispatch({ type: 'POINTER_LEAVE' });
  };

  const morphTransition = reduced ? { duration: MOTION_DURATION.reduced } : MORPH_SPRING;
  const contentFadeTransition = { duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.fast, ease: MOTION_EASE.out };

  const composerPlaceholder = (state.styleSummary || state.styleDiffs?.length)
    ? '补充说明，或回车直发'
    : (state.anchor?.kind === COMPANION_ANCHOR_KINDS.EMPTY_SCENE || state.anchor?.kind === COMPANION_ANCHOR_KINDS.SCENE_CREATED)
      ? (state.anchor?.preferSceneNavDock ? '告诉 AI 怎么改，/ 选工具' : '描述想生成的页面，回车建板')
      : '告诉 AI 怎么改，/ 选工具';

  const handleCardInputKeyDown = event => {
    if (isImeComposingKeyEvent(event)) return;
    if (cardSlashOpen) {
      const handled = handleSlashKeyDown(event, {
        items: cardSlashItems,
        activeIndex: clampActiveIndex(cardSlashIndex, cardSlashItems.length),
        onMove: setCardSlashIndex,
        onSelect: item => handleSelectCardSlashItem(item),
        onClose: () => setCardSlashDismissedSig(cardSlashSig),
      });
      if (handled) event.stopPropagation?.();
    }
  };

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
              <Glyph name="Plus" size={16} />
            </motion.span>
          )}
          <motion.div
            key={isReverseMorphToPill ? `pill-return-${stageTransition.seq}` : 'pill-steady'}
            initial={isReverseMorphToPill ? { opacity: 0, scale: 0.38, rotate: -90 } : false}
            animate={{ opacity: 1, scale: 1, rotate: 0 }} transition={reduced ? { duration: 0 } : ICON_MORPH_SPRING}
          >
            <CompanionPillButton
              pendingAskCount={pendingAskCount} connected={connected}
              pillAvatarStatus={pillAvatarStatus} lookOffset={pillInteraction.lookOffset}
              dragTilt={pillInteraction.dragTilt} settleBlinkNonce={pillInteraction.settleBlinkNonce}
              contentFadeTransition={contentFadeTransition}
              onPointerEnter={() => { if (!pillInteraction.isDragging) { setPillHovered(true); dispatch({ type: 'POINTER_ENTER_PILL' }); } }}
              onPointerMove={() => { if (!pillInteraction.isDragging && state.phase === COMPANION_STATES.PILL) dispatch({ type: 'POINTER_ENTER_PILL' }); }}
              onPointerLeave={() => setPillHovered(false)}
              onClick={() => {
                if (pillInteraction.consumeSuppressedClick()) return;
                if (pendingAskCount > 0) dispatch({ type: 'OPEN_SESSION_CARD', side: activeSide });
                else dispatch({ type: 'OPEN_COMPOSER', side: activeSide });
              }}
            />
          </motion.div>
        </div>
      )}

      {isComposer && (
        <CompanionCapsule
          text={text} onChangeText={handleChangeComposerText} placeholder={composerPlaceholder}
          submitting={submitting} canSubmit={canSubmitComposer} styleSummary={state.styleSummary} styleDiffs={state.styleDiffs} onUndoPendingStyles={handleUndoStyles}
          selectedSkills={selectedSkills} selectedMcps={selectedMcps} selectedSlashIds={selectedSlashIds}
          skills={skills} mcps={mcps} agents={agents} sceneSessions={sceneSessions} targetAgent={targetAgent}
          launchState={launchState} sceneId={sceneId} sceneTitle={sceneTitle} storage={storage}
          voice={voice} promptVoicePhase={promptVoicePhase} activeDraftId={activeDraftId}
          autoFocus={!isHoverPreviewDraft} reduced={reduced}
          morphFromPill={!isPinPopover && iconMorph.direction === 'pill-to-plus'} morphSeq={stageTransition.seq}
          agentPickerOpen={agentPickerOpen} agentPickerView={agentPickerView}
          onAgentPickerViewChange={setAgentPickerView} onAgentPickerOpenChange={handleAgentPickerOpenChange}
          onSlashOpenChange={setCapsuleSlashOpen} onMultilineChange={setCapsuleMultiline} onComposingChange={setComposing}
          onSelectSession={handleCapsuleSelectSession} onConfirmLaunch={handleCapsuleConfirmLaunch}
          onToggleSkill={handleToggleSkill} onToggleMcp={handleToggleMcp} onSelectSlashItem={handleAddCapabilityItem}
          onToggleVoice={() => handleTogglePromptVoice('composer')} onSubmit={val => { void handleSubmit(val); }} onDismiss={handleDismiss}
        />
      )}

      {isCard && (
        <div className="companion-card-content">
          <CompanionSessionCard
            sceneId={sceneId} sceneTitle={sceneTitle} sceneBoardIds={sceneBoardIds} focusTurnId={state.focusTurnId} focusItems={focusItems} changeItems={changeItems}
            styleSummary={state.styleSummary} styleDiffs={state.styleDiffs} pendingStyleItemIds={state.pendingStyleItemIds} onUndoPendingStyles={handleUndoStyles}
            initialFollowUpText={state.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && state.anchor?.freeCanvas ? (state.anchor.draftText ?? '') : ''}
            initialFollowUpKey={state.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && state.anchor?.freeCanvas ? (state.anchor.draftId ?? state.focusPinId ?? '') : ''}
            agents={agents} activeSession={targetAgent} launchState={launchState} storage={storage}
            canCollaborateAgent={canCollaborateAgent} voice={voice} voiceVisible={Boolean(voice?.availability?.visible)}
            voicePhase={promptVoicePhase} voiceElapsedMs={voice?.state?.elapsedMs ?? 0} promptVoiceResult={promptVoiceResult}
            onToggleVoice={voice ? () => handleTogglePromptVoice('followup') : null} onSelectSession={onSelectSession} onCreateSession={onConfirmLaunch}
            onSendFollowUp={onSendFollowUp ? async followText => {
              const ok = await onSendFollowUp(followText, { skills: selectedSkills, preferredMcps: selectedMcps, pendingStyleItemIds: state.pendingStyleItemIds ?? EMPTY });
              const isParkedFree = Boolean(state.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && state.anchor?.freeCanvas);
              if (ok !== false && (isParkedFree || state.styleSummary || state.styleDiffs?.length || state.pendingStyleItemIds?.length)) {
                const { freeCanvas: _fc, draftId: _did, draftText: _dt, ...restAnchor } = state.anchor ?? {};
                dispatch({ type: 'OPEN_SESSION_CARD', ...(isParkedFree ? { anchor: restAnchor, pinId: state.focusPinId, turnId: state.focusTurnId, locked: state.pinLocked, side: state.lockedSide } : null), styleSummary: null, styleDiffs: [], pendingStyleItemIds: [] });
              }
              return ok;
            } : null}
            onRestoreAnchor={onRestoreAnchor} restoreNotice={restoreNotice} onVerifyItem={onVerifyItem}
            onCollapseToComposer={() => dispatch({ type: 'OPEN_COMPOSER', side: activeSide, locked: true })} onClose={handleDismiss} onDirtyChange={handleCardDirtyChange}
            selectedSkills={selectedSkills} selectedMcps={selectedMcps} onRemoveSkill={handleToggleSkill} onRemoveMcp={handleToggleMcp}
            onInputKeyDown={handleCardInputKeyDown}
            inputCaretChange={(caret, value) => { setCardSlashText(value); setCardSlashCaret(caret); setCardSlashDismissedSig(''); }}
            renderSlashMenu={({ value, setValue, anchorRef }) => {
              cardSlashSetterRef.current = setValue;
              if (value !== cardSlashText && !cardSlashOpen) {
                const probe = parseSlashTrigger(value, value.length);
                if (probe && `${probe.start}:${probe.query}` !== cardSlashDismissedSig) {
                  const liveItems = filterSlashItems({ skills, mcps, query: probe.query });
                  return <SlashCommandMenu anchorRef={anchorRef} items={liveItems} activeIndex={cardSlashIndex} selectedIds={selectedSlashIds} query={probe.query} placement="top" onHoverIndex={setCardSlashIndex} onSelect={item => handleSelectCardSlashItem(item, probe, value, setValue)} onClose={() => setCardSlashDismissedSig(`${probe.start}:${probe.query}`)} />;
                }
              }
              if (!cardSlashOpen) return null;
              return <SlashCommandMenu anchorRef={anchorRef} items={cardSlashItems} activeIndex={cardSlashIndex} selectedIds={selectedSlashIds} query={cardSlashTrigger?.query ?? ''} placement="top" onHoverIndex={setCardSlashIndex} onSelect={item => handleSelectCardSlashItem(item)} onClose={() => setCardSlashDismissedSig(cardSlashSig)} />;
            }}
            store={store}
          />
        </div>
      )}
    </>
  );

  // 按 C 落点触发拉镜头期间直接瞬隐（零半透明拖影），镜头停稳后由原位弹簧展开
  if (isCommentDraft && isCameraMoving) return null;

  const rawPinPopoverStyle = isPinPopover && pinPopover ? buildPinPopoverStyle(pinPopover) : null;
  const pinPopoverStyle = rawPinPopoverStyle
    ? { top: rawPinPopoverStyle.top, bottom: rawPinPopoverStyle.bottom, transformOrigin: rawPinPopoverStyle.transformOrigin, '--companion-max-h': rawPinPopoverStyle['--companion-max-h'] }
    : null;
  const pinPopoverMotion = isPinPopover ? resolvePinPopoverMotion({ side: pinPopover?.side, reduced }) : null;
  const pinPopoverTransition = pinPopoverMotion
    ? (reduced ? pinPopoverMotion.transition : { ...pinPopoverMotion.transition, layout: MORPH_SPRING })
    : null;

  const entryMotion = isCommentDraft
    ? resolveCommentDraftMotion({ side: placement?.side, reduced })
    : resolveCompanionEntryMotion({ side: placement?.side, reduced });
  const portalStyle = {
    left: `${roundedX}px`,
    top: `${roundedY}px`,
    ...(effectiveExpandDir === 'left' ? { width: `${targetWidth}px` } : null),
    ...(isCommentDraft ? { transformOrigin: placement?.growOrigin || (effectiveExpandDir === 'left' ? 'right center' : 'left center') } : null),
  };

  const renderHoverBridge = rect => (rect ? (
    <div className="companion-hover-bridge" data-testid="companion-hover-bridge"
      onPointerEnter={handleSurfaceEnter} onPointerLeave={handleSurfaceLeave}
      style={{ left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` }} />
  ) : null);

  return (
    <AnimatePresence>
      {isVisible && isPinPopover && pinPopover && pinPopoverStyle && (
        <motion.div
          key={`pin-popover-${state.focusPinId ?? 'active'}`} ref={portalRef}
          className="companion-entry-portal companion-entry-portal--pin-popover" data-testid="companion-entry-portal"
          data-companion-phase={state.phase} data-companion-stage={stageName}
          data-companion-side={pinPopover.side} data-anchor-edge={pinPopover.anchorEdge}
          initial={false} animate={{ opacity: 1 }}
          exit={{ opacity: 1, transition: { duration: reduced ? MOTION_DURATION.reduced : PIN_POPOVER_MOTION_DURATION_S } }}
        >
          {renderHoverBridge(pinPopover.hoverBridge)}
          <motion.div
            layout={!reduced && !liveCamera?.moving}
            className="companion-morph-surface ui-glass" data-testid="companion-morph-surface"
            data-stage={stageName} data-anchor-edge={pinPopover.anchorEdge}
            data-multiline={isComposer && capsuleMultiline ? 'true' : undefined}
            data-has-ask={pendingAskCount > 0 || undefined}
            initial={{ ...pinPopoverMotion.initial, width: pinPopover.width, left: pinPopover.left }}
            animate={{ ...pinPopoverMotion.animate, width: pinPopover.width, left: pinPopover.left, borderRadius: targetRadius }}
            exit={pinPopoverMotion.exit} transition={pinPopoverTransition}
            style={pinPopoverStyle} onPointerEnter={handleSurfaceEnter} onPointerLeave={handleSurfaceLeave}
          >
            <MiyooStatusRing status={ringStatus} variant={ringVariant} reduced={reduced} data-testid="companion-pill-brand-ring" />
            {surfaceBody}
          </motion.div>
        </motion.div>
      )}

      {isVisible && !isPinPopover && placement && (
        <motion.div
          key={`companion-portal-${entryNonce}`} ref={portalRef} className="companion-entry-portal"
          data-testid="companion-entry-portal" data-companion-phase={state.phase}
          data-companion-stage={stageName} data-companion-side={placement.side} data-expand-dir={effectiveExpandDir}
          initial={entryMotion.initial} animate={entryMotion.animate} exit={entryMotion.exit}
          transition={entryMotion.transition} style={portalStyle}
        >
          {!isPill && renderHoverBridge(placement.bridgeRect)}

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
            initial={false} animate={{ width: targetWidth, borderRadius: targetRadius }}
            transition={morphTransition} onAnimationComplete={() => setMorphing(false)}
            onPointerDown={isHoverPreviewDraft ? () => onLockFreeDraft?.() : undefined}
            onPointerEnter={isPill ? undefined : handleSurfaceEnter} onPointerLeave={handleSurfaceLeave}
          >
            {!isCommentDraft && <MiyooStatusRing status={ringStatus} variant={ringVariant} reduced={reduced} data-testid="companion-pill-brand-ring" />}
            {surfaceBody}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/**
 * 通过 `document.body` Portal 挂载随行 MiYoo AI 入口与气泡展开浮层（绝不挂在画布缩放层内部）。
 */
export function CompanionEntryPortal({ portal = true, ...props }) {
  const themeSnapshot = useSyncExternalStore(
    themeStore ? themeStore.subscribe : NOOP_SUBSCRIBE,
    themeStore ? themeStore.getSnapshot : () => ({ mode: 'light' }),
    () => ({ mode: 'light' }),
  );
  const themeMode = themeSnapshot?.mode === 'dark' ? 'dark' : 'light';
  if (typeof document === 'undefined' || !props.canCollaborateAgent) return null;
  if (!portal) return <CompanionEntrySurface {...props} />;
  return createPortal(<MiYooProvider theme={canvasTheme} mode={themeMode}><CompanionEntrySurface {...props} /></MiYooProvider>, document.body);
}
