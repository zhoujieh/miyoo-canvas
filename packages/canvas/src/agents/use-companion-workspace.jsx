import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { subscribeAllBridgeInspections } from '../board/board-bridge';
import { waitForFrame } from '../review/canvas-review';
import { markerCameraShift } from '../review/review-geometry.mjs';
import { uploadAnchorCrop } from '../review/anchor-crop-uploader.mjs';
import { CompanionEntryPortal, CompanionOverlayPortal } from './companion-entry';
import { companionStreamStore, useCompanionStreamStore } from './companion-stream-store.mjs';
import {
  COMPANION_ANCHOR_KINDS, COMPANION_STATES, PIN_HOVER_SUPPRESS_RADIUS_PX,
  buildFreeCanvasPromptPayload, createCompanionEntryState, ensureAnchorCropAttached,
  reduceCompanionEntry, resolveChangeItemLocateAction, resolveRestoreTrustDomain, shouldRecordCompanionPointerEvent,
} from './companion-entry-model.mjs';
import {
  companionAnchorSignature, companionLayoutSnapshotSignature, isPointNearUnifiedPin,
  measureCompanionLayoutSnapshot, measureDomAnchor, measureSceneNavItemRect, observeCompanionPlaneLayout,
  projectWorldPointToScreen, shouldSyncCompanionAnchor,
} from './companion-anchor-dom.mjs';
import { UnifiedAvatarPinsPortal, clearDoneStyleRulesOnBridges, undoPendingStyleItems } from '../review/unified-avatar-pins';
export { buildFreeCanvasPromptPayload, ensureAnchorCropAttached, resolveChangeItemLocateAction, resolveRestoreTrustDomain, undoPendingStyleItems };
import { buildAnchorRestoreHint, deriveUnifiedAvatarPins, resolvePinInteractionPlan } from '../review/unified-avatar-pin-model.mjs';
import { selectElementDeliverableItemIds } from '../workspace/agent-selection-model.mjs';

/**
 * 跨路由点击现场还原闭环：
 * 首次下发 `RESTORE_ANCHOR_V2` 若返回 `{ navigating: true }`，通过 `waitForFrame` 等待新路由页面就绪后，
 * 自动二次下发 `RESTORE_ANCHOR_V2` 完成二级弹窗、Tab 或滚动现场回放。
 */
export async function restoreAnchorWithCrossRouteReplay({
  bridges,
  boardId,
  anchor,
  route = null,
  trustDomain = 'local',
  waitForFrameImpl = waitForFrame,
}) {
  if (!bridges || !boardId) return { ok: false, located: false };
  const targetRoute = anchor?.topology?.route ?? anchor?.route ?? route ?? undefined;
  let frame = bridges.get?.(boardId);
  if (!frame?.ready) {
    frame = await waitForFrameImpl(bridges, boardId);
  }
  if (!frame?.ready) return { ok: false, located: false };

  const previousKey = frame.documentKey;
  const first = await frame.request(BRIDGE_COMMANDS.RESTORE_ANCHOR_V2, {
    anchor,
    request: Date.now(),
    trustDomain,
  });
  if (first?.located) {
    return { ok: true, located: true, result: first };
  }
  if (first?.navigating) {
    const nextFrame = await waitForFrameImpl(bridges, boardId, targetRoute, previousKey);
    if (!nextFrame?.ready) {
      return { ok: false, located: false, navigating: true };
    }
    const second = await nextFrame.request(BRIDGE_COMMANDS.RESTORE_ANCHOR_V2, {
      anchor,
      request: Date.now(),
      trustDomain,
    });
    return { ok: Boolean(second?.located), located: Boolean(second?.located), replayedAfterNavigate: true, result: second };
  }
  return { ok: false, located: false, result: first };
}

/**
 * 工作区随行 MiYoo AI 入口 + 统一头像钉原地闭环 + 评论权限升级 + 属性落气泡编排 Hook。
 */
export function useCompanionWorkspace({
  canvasActive = true, overlays = true, connected = true, canCollaborateAgent = true, isPublicReview = false,
  mode = 'preview', current, scene, model, bridges, styles, review, changeSheet, mergedAgents = [],
  activeAgents = [], suppressedBoardIds = null, targetAgent = null, agentLaunch = null, storage = null,
  voice = null, selectedBoardIds = [], selectedSection = null, editingSceneId = null, isSceneWorking = false,
  settledSceneIds = null, dispatchTargetItems, handleSelectTargetAgent, handleLaunchedSession, handleVerifyItem,
  locateBoard, cameraControlRef = null, showTransientStatus,
}) {
  const [state, dispatch] = useReducer(reduceCompanionEntry, undefined, createCompanionEntryState);
  const [restoreNotice, setRestoreNotice] = useState(null);
  const [recentlyCreatedSceneId, setRecentlyCreatedSceneId] = useState(null);
  const [sceneEntryVisible, setSceneEntryVisible] = useState(false);
  const [promptVoiceResult, setPromptVoiceResult] = useState(null);
  const [lastPointerPoint, setLastPointerPoint] = useState(null);
  const [layoutVersion, setLayoutVersion] = useState(0);
  const [layoutSnapshot, setLayoutSnapshot] = useState(null);
  const [pinHoverSuppressed, setPinHoverSuppressed] = useState(false);
  const askUserQueue = useCompanionStreamStore(s => s.askUserQueue, companionStreamStore);
  const prevEditingSceneRef = useRef(editingSceneId);
  const prevSceneIdRef = useRef(current?.id ?? null);
  const prevWorkingRef = useRef({ sceneId: current?.id ?? null, working: isSceneWorking });
  const voiceNonceRef = useRef(0);
  const uploadedCropsRef = useRef(new Set());
  const stateRef = useRef(state);
  stateRef.current = state;
  const lastAnchorSigRef = useRef('');
  const lastLayoutSigRef = useRef('');
  const autoExpandedKeyRef = useRef('');
  const syncInputsRef = useRef(null);
  const syncAnchorRef = useRef(null);
  const hoveredPinIdRef = useRef(null);
  const suppressedPinPointRef = useRef(null);
  const pinCollapseCooldownRef = useRef(0);
  const prevFocusPinIdRef = useRef(null);
  const freeDraftLeaveTimerRef = useRef(null);
  const freeCanvasDraft = review?.draft?.targetKind === 'free-canvas' ? review.draft : null;
  const parkedFreeDrafts = useMemo(
    () => (review?.parked ?? []).filter(entry => entry?.targetKind === 'free-canvas'),
    [review?.parked],
  );
  const freeCanvasDraftRef = useRef(null);
  freeCanvasDraftRef.current = freeCanvasDraft;
  useEffect(() => () => clearTimeout(freeDraftLeaveTimerRef.current), []);

  const commitLayoutSnapshot = useCallback(nextSnapshot => {
    if (!nextSnapshot) return;
    const sig = companionLayoutSnapshotSignature(nextSnapshot);
    if (sig === lastLayoutSigRef.current) return;
    lastLayoutSigRef.current = sig;
    setLayoutSnapshot(nextSnapshot);
  }, []);

  // 仅在用户主动操作落点（pointerdown）更新 lastPointerPoint，严禁普通 pointermove 改写导致鼠标去 hover 入口时圆球逃跑
  useEffect(() => {
    if (!canCollaborateAgent || typeof window === 'undefined') return undefined;
    const recordPointer = event => {
      if (!shouldRecordCompanionPointerEvent(event)) return;
      setLastPointerPoint({ x: Math.round(event.clientX), y: Math.round(event.clientY) });
    };
    window.addEventListener('pointerdown', recordPointer, { capture: true, passive: true });
    return () => window.removeEventListener('pointerdown', recordPointer, { capture: true });
  }, [canCollaborateAgent]);

  useEffect(() => {
    hoveredPinIdRef.current = null;
    suppressedPinPointRef.current = null;
    setPinHoverSuppressed(false);
  }, [current?.id]);

  // 仅在刚操作/悬停过头像钉期间监听指针离开 48px 范围，避免在头像钉旁或收缩期冒出多余随行 AI 圆球
  useEffect(() => {
    const prev = prevFocusPinIdRef.current;
    prevFocusPinIdRef.current = state.focusPinId;
    if (prev && !state.focusPinId) {
      hoveredPinIdRef.current = null;
      pinCollapseCooldownRef.current = performance.now() + 450;
      setPinHoverSuppressed(true);
    }
  }, [state.focusPinId]);

  useEffect(() => {
    if (!pinHoverSuppressed || typeof window === 'undefined' || typeof document === 'undefined') return undefined;
    const onPointerMove = event => {
      if (hoveredPinIdRef.current || stateRef.current.focusPinId || performance.now() < pinCollapseCooldownRef.current) return;
      const pt = { x: event.clientX, y: event.clientY };
      if (event.target?.closest?.('[data-testid="unified-avatar-pin"], .unified-avatar-pin')) return;
      const pinPoints = [];
      if (suppressedPinPointRef.current) pinPoints.push(suppressedPinPointRef.current);
      for (const el of document.querySelectorAll('.unified-avatar-pin')) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) pinPoints.push(r);
      }
      if (!isPointNearUnifiedPin(pt, pinPoints, PIN_HOVER_SUPPRESS_RADIUS_PX)) {
        suppressedPinPointRef.current = null;
        setPinHoverSuppressed(false);
      }
    };
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    return () => window.removeEventListener('pointermove', onPointerMove);
  }, [pinHoverSuppressed]);

  const sceneBoundAgent = useMemo(() => {
    const sid = current?.id;
    if (targetAgent?.agentId) {
      if (!sid || String(sid).startsWith(':')) return targetAgent;
      if (Array.isArray(targetAgent.groupIds) && targetAgent.groupIds.includes(sid)) return targetAgent;
      if (selectedBoardIds.length > 0) return targetAgent;
    }
    if (!sid || String(sid).startsWith(':')) return targetAgent ?? null;
    return mergedAgents.find(a => Array.isArray(a?.groupIds) && a.groupIds.includes(sid)) ?? null;
  }, [current?.id, targetAgent, mergedAgents, selectedBoardIds.length]);

  useEffect(() => {
    if (!canCollaborateAgent || isPublicReview) return;
    void companionStreamStore.prewarmCapabilities({ isPublicReview: false });
  }, [canCollaborateAgent, isPublicReview]);

  useEffect(() => {
    if (!bridges || isPublicReview) return undefined;
    return subscribeAllBridgeInspections(bridges, (_boardId, _frame, message) => {
      if (message?.type !== BRIDGE_PAGE_TYPES.ANCHOR_CROP) return;
      const anchorId = typeof message.anchorId === 'string' ? message.anchorId.trim() : '';
      if (!anchorId || !message.crop || uploadedCropsRef.current.has(anchorId)) return;
      uploadedCropsRef.current.add(anchorId);
      void uploadAnchorCrop({ crop: message.crop }).then(cropRef => {
        if (!cropRef) {
          uploadedCropsRef.current.delete(anchorId);
          return;
        }
        companionStreamStore.setAnchorCrop(anchorId, cropRef);
        void changeSheet?.attachAnchorCrop?.({ anchorId, cropRef });
      }).catch(() => {
        uploadedCropsRef.current.delete(anchorId);
      });
    });
  }, [bridges, isPublicReview, changeSheet]);

  useEffect(() => {
    const sid = current?.id ?? null;
    const isRealScene = Boolean(sid && !String(sid).startsWith(':'));
    const prevEditing = prevEditingSceneRef.current;
    prevEditingSceneRef.current = editingSceneId;
    if (prevEditing && !editingSceneId && prevEditing === sid && isRealScene) {
      setRecentlyCreatedSceneId(prevEditing);
      setSceneEntryVisible(true);
    }
    if (prevSceneIdRef.current !== sid) {
      prevSceneIdRef.current = sid;
      setSceneEntryVisible(isRealScene);
    }
    const prevWork = prevWorkingRef.current;
    prevWorkingRef.current = { sceneId: sid, working: isSceneWorking };
    const settledNow = Boolean(isRealScene && (
      (prevWork.sceneId === sid && prevWork.working && !isSceneWorking)
      || (Array.isArray(settledSceneIds) && settledSceneIds.includes(sid))
    ));
    if (settledNow) setSceneEntryVisible(true);
  }, [editingSceneId, current?.id, isSceneWorking, settledSceneIds]);

  const activateSceneEntry = useCallback(sceneId => {
    const sid = sceneId ?? current?.id ?? null;
    if (!sid || String(sid).startsWith(':')) return;
    setPinHoverSuppressed(false);
    lastAnchorSigRef.current = '';
    setSceneEntryVisible(true);
  }, [current?.id]);

  const dismissSceneEntry = useCallback(() => {
    const curAnchor = stateRef.current?.anchor;
    const isSceneAnchor = curAnchor?.kind === COMPANION_ANCHOR_KINDS.EMPTY_SCENE || curAnchor?.kind === COMPANION_ANCHOR_KINDS.SCENE_CREATED;
    if (!sceneEntryVisible && !isSceneAnchor) return false;
    setSceneEntryVisible(false);
    setRecentlyCreatedSceneId(null);
    lastAnchorSigRef.current = '';
    if (isSceneAnchor) dispatch({ type: 'DISMISS', hideCompletely: true });
    return true;
  }, [sceneEntryVisible]);

  const sectionIds = useMemo(() => {
    const ids = new Set();
    for (const sec of model?.sections?.values?.() ?? []) {
      if (sec?.id) ids.add(sec.id);
    }
    return ids;
  }, [model]);

  const unifiedPins = useMemo(() => deriveUnifiedAvatarPins({
    changeItems: changeSheet?.state?.items ?? [], annotations: review?.stored ?? [], sectionIds,
    activeAgents, suppressedBoardIds, askUserQueue, currentSceneId: current?.id ?? null, isPublicReview,
  }), [changeSheet?.state?.items, review?.stored, sectionIds, activeAgents, suppressedBoardIds, askUserQueue, current?.id, isPublicReview]);

  const hasActiveElementPin = useMemo(() => {
    const boardId = styles?.selectedPage?.sceneId;
    const selector = styles?.element?.selector;
    if (!boardId || !selector) return false;
    const anchorId = styles?.element?.anchorId ?? styles?.element?.anchor?.anchorId ?? null;
    return unifiedPins.some(pin => (
      pin.sceneId === boardId
      && ((anchorId && pin.anchorId === anchorId) || (pin.selector && pin.selector === selector))
    ));
  }, [styles?.selectedPage?.sceneId, styles?.element?.selector, styles?.element?.anchorId, styles?.element?.anchor?.anchorId, unifiedPins]);

  syncInputsRef.current = {
    currentSceneId: current?.id ?? null, sceneBoards: scene?.boards ?? [], selectedBoardIds, selectedSection,
    styles, review, freeCanvasDraft, hasActiveElementPin, suppressForPinHover: pinHoverSuppressed,
    bridges, recentlyCreatedSceneId, sceneEntryVisible, canCollaborateAgent, mode,
  };

  useEffect(() => {
    if (mode !== 'comment' && review?.draft?.targetKind === 'free-canvas') {
      review.closeDraft?.();
    }
  }, [mode, review]);

  const openFreeCanvasChat = useCallback(({ worldPoint = null, clientPoint = null } = {}) => {
    if (!canCollaborateAgent || isPublicReview || (!worldPoint && !clientPoint)) return;
    clearTimeout(freeDraftLeaveTimerRef.current);
    const roundedWorld = worldPoint ? { x: Math.round(worldPoint.x), y: Math.round(worldPoint.y) } : null;
    const roundedClient = clientPoint ? { x: Math.round(clientPoint.x), y: Math.round(clientPoint.y) } : null;
    review?.openFreeDraft?.({ worldPoint: roundedWorld, clientPoint: roundedClient, sceneId: current?.id ?? ':overview' });
    if (typeof document === 'undefined') return;
    const plane = document.querySelector('.canvas-plane');
    const bounds = plane?.getBoundingClientRect?.();
    const screenPt = roundedClient ?? projectWorldPointToScreen(roundedWorld, plane);
    if (!bounds || bounds.width <= 0 || bounds.height <= 0 || !screenPt || !Number.isFinite(screenPt.x) || !Number.isFinite(screenPt.y)) return;
    const { dx, dy } = markerCameraShift(screenPt, bounds);
    if (dx || dy) {
      dispatch({ type: 'GESTURE_START' });
      (cameraControlRef?.current?.positionMarker ?? cameraControlRef?.current?.pan)?.(dx, dy);
    }
  }, [canCollaborateAgent, isPublicReview, review, current?.id, cameraControlRef]);

  const resumeFreeCanvasDraft = useCallback(entry => {
    if (!entry?.id || !canCollaborateAgent || isPublicReview) return;
    clearTimeout(freeDraftLeaveTimerRef.current);
    review?.resume?.(entry);
    lastAnchorSigRef.current = ''; autoExpandedKeyRef.current = '';
  }, [canCollaborateAgent, isPublicReview, review]);

  const hoverFreeCanvasDraft = useCallback(entry => {
    if (!entry?.id || !canCollaborateAgent || isPublicReview) return;
    clearTimeout(freeDraftLeaveTimerRef.current);
    if (freeCanvasDraftRef.current && !freeCanvasDraftRef.current.hoverPreview) return;
    review?.hoverFreeDraft?.(entry);
    lastAnchorSigRef.current = ''; autoExpandedKeyRef.current = '';
  }, [canCollaborateAgent, isPublicReview, review]);

  const enterFreeCanvasDraft = useCallback(() => { clearTimeout(freeDraftLeaveTimerRef.current); }, []);
  const lockFreeCanvasDraft = useCallback(() => {
    clearTimeout(freeDraftLeaveTimerRef.current);
    review?.lockFreeDraft?.();
  }, [review]);
  const leaveFreeCanvasDraft = useCallback(() => {
    clearTimeout(freeDraftLeaveTimerRef.current);
    freeDraftLeaveTimerRef.current = setTimeout(() => {
      const cur = freeCanvasDraftRef.current;
      if (!cur?.hoverPreview) return;
      review?.dismissFreeDraftHover?.();
      lastAnchorSigRef.current = ''; autoExpandedKeyRef.current = '';
      dispatch({ type: 'DISMISS', hideCompletely: true });
    }, 200);
  }, [review]);

  // 彻底稳定化的锚点同步回调（零外部对象依赖，仅在签名真正变化时派发一次，根治 React #185 死循环）
  const syncAnchor = useCallback(() => {
    const curState = stateRef.current;
    if (performance.now() < pinCollapseCooldownRef.current) return;
    if (curState.focusPinId && (
      curState.phase === COMPANION_STATES.SESSION_CARD
      || curState.phase === COMPANION_STATES.COMPOSER
      || curState.phase === COMPANION_STATES.HOVER_LEAVING
    )) {
      return;
    }
    const inputs = syncInputsRef.current;
    if (!inputs) return;
    const anchor = measureDomAnchor(inputs);
    const nextSig = companionAnchorSignature(anchor);
    const decision = shouldSyncCompanionAnchor({
      nextSig,
      lastSig: lastAnchorSigRef.current,
      anchor,
      recentlyCreatedSceneId: inputs.recentlyCreatedSceneId,
      currentSceneId: inputs.currentSceneId,
      lastAutoExpandedKey: autoExpandedKeyRef.current,
    });
    if (!decision.shouldDispatch) return;
    lastAnchorSigRef.current = nextSig;
    autoExpandedKeyRef.current = decision.nextAutoExpandedKey;
    dispatch({
      type: 'SET_ANCHOR',
      anchor,
      autoExpandComposer: decision.autoExpandComposer,
      forceClear: !anchor && curState.anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT,
    });
    if (decision.autoExpandComposer && inputs.recentlyCreatedSceneId === inputs.currentSceneId) {
      setRecentlyCreatedSceneId(null);
    }
  }, []);
  syncAnchorRef.current = syncAnchor;

  // 监听相机变换（含首屏 fitView）、ResizeObserver、画板移动结束与滚轮缩放，用单帧 rAF 重测 anchor.rect 与几何避障快照消除 Render 期 Reflow
  useEffect(() => {
    if (!canCollaborateAgent || !canvasActive || isPublicReview || typeof document === 'undefined') return undefined;
    const plane = document.querySelector('.canvas-plane');
    if (!plane) return undefined;
    return observeCompanionPlaneLayout({
      plane,
      bridges,
      getAnchor: () => stateRef.current.anchor,
      onGestureChange: busy => {
        if (busy) { dispatch({ type: 'GESTURE_START' }); return; }
        syncAnchorRef.current?.();
        dispatch({ type: 'GESTURE_END' });
        commitLayoutSnapshot(measureCompanionLayoutSnapshot(stateRef.current.anchor));
        setLayoutVersion(v => v + 1);
      },
      onRemeasure: ({ bumpLayout, snapshot }) => {
        syncAnchorRef.current?.();
        if (snapshot) commitLayoutSnapshot(snapshot);
        if (bumpLayout && stateRef.current.phase !== COMPANION_STATES.HOVER_ARMING) {
          setLayoutVersion(v => v + 1);
        }
      },
    });
  }, [canCollaborateAgent, canvasActive, isPublicReview, bridges, commitLayoutSnapshot]);

  useEffect(() => {
    if (!canCollaborateAgent || !canvasActive || isPublicReview || typeof document === 'undefined') return undefined;
    const raf = requestAnimationFrame(() => {
      commitLayoutSnapshot(measureCompanionLayoutSnapshot(stateRef.current.anchor));
    });
    return () => cancelAnimationFrame(raf);
  }, [canCollaborateAgent, canvasActive, isPublicReview, state.anchor, current?.id, commitLayoutSnapshot]);

  const selectedBoardsKey = Array.isArray(selectedBoardIds) ? selectedBoardIds.join(',') : '';
  const sceneBoardCount = scene?.boards?.length ?? 0;
  const styleSelector = styles?.element?.selector ?? '';
  const styleAnchorX = styles?.anchorRect?.x ?? null;
  const styleAnchorY = styles?.anchorRect?.y ?? null;
  const draftId = review?.draft?.id ?? '';
  const draftType = review?.draft?.type ?? '';
  const draftScene = review?.draft?.anchor?.scene ?? '';
  const draftPointX = review?.draft?.anchor?.point?.x ?? null;
  const draftPointY = review?.draft?.anchor?.point?.y ?? null;
  const freeDraftId = freeCanvasDraft?.id ?? '';

  useEffect(() => {
    if (!canCollaborateAgent || !canvasActive || isPublicReview) {
      if (lastAnchorSigRef.current !== '' || stateRef.current.anchor !== null) {
        lastAnchorSigRef.current = ''; autoExpandedKeyRef.current = '';
        dispatch({ type: 'SET_ANCHOR', anchor: null, forceClear: true });
      }
      return undefined;
    }
    syncAnchorRef.current?.();
    const raf = requestAnimationFrame(() => syncAnchorRef.current?.());
    return () => cancelAnimationFrame(raf);
  }, [
    canCollaborateAgent, canvasActive, isPublicReview, mode, current?.id, sceneBoardCount,
    selectedBoardsKey, selectedSection, styleSelector, styleAnchorX, styleAnchorY,
    hasActiveElementPin, draftId, draftType, draftScene, draftPointX, draftPointY,
    freeDraftId, recentlyCreatedSceneId, sceneEntryVisible, pinHoverSuppressed, state.focusPinId,
  ]);

  useEffect(() => {
    if (isPublicReview || !canCollaborateAgent) return;
    if (state.phase !== COMPANION_STATES.SESSION_CARD) return;
    void companionStreamStore.loadSceneThreads({
      sceneId: current?.id,
      agentId: sceneBoundAgent?.agentId ?? null,
      sessionId: sceneBoundAgent?.sessionId ?? null,
      turnId: state.focusTurnId ?? null,
      isPublicReview,
    });
  }, [state.phase, state.focusTurnId, current?.id, sceneBoundAgent?.agentId, sceneBoundAgent?.sessionId, canCollaborateAgent, isPublicReview]);

  const executeRestoreAnchor = useCallback(async (anchorOrItem, { boardId = null, route = null } = {}) => {
    const anchor = anchorOrItem?.anchor ?? anchorOrItem;
    const targetBoardId = boardId ?? anchorOrItem?.sceneId ?? anchor?.topology?.boardId ?? null;
    if (!targetBoardId) return false;
    locateBoard?.(targetBoardId, true);
    try {
      const outcome = await restoreAnchorWithCrossRouteReplay({
        bridges,
        boardId: targetBoardId,
        anchor,
        route: route ?? anchorOrItem?.route ?? null,
        trustDomain: resolveRestoreTrustDomain(anchorOrItem, { isPublicReview }),
      });
      if (outcome.located) {
        setRestoreNotice(null);
        return true;
      }
      const cachedCrop = anchor?.anchorId ? companionStreamStore.getAnchorCrop(anchor.anchorId) : null;
      const hintAnchor = cachedCrop && !anchor?.cropRef ? { ...anchor, cropRef: cachedCrop } : anchor;
      setRestoreNotice(buildAnchorRestoreHint(hintAnchor, route ?? anchorOrItem?.route));
      return false;
    } catch {
      const cachedCrop = anchor?.anchorId ? companionStreamStore.getAnchorCrop(anchor.anchorId) : null;
      const hintAnchor = cachedCrop && !anchor?.cropRef ? { ...anchor, cropRef: cachedCrop } : anchor;
      setRestoreNotice(buildAnchorRestoreHint(hintAnchor, route ?? anchorOrItem?.route));
      return false;
    }
  }, [bridges, locateBoard, isPublicReview]);

  const handlePinInteraction = useCallback((eventType, pin, screenPoint, anchorVisible) => {
    if (!pin) return;
    hoveredPinIdRef.current = pin.id;
    if (screenPoint && Number.isFinite(screenPoint.x) && Number.isFinite(screenPoint.y)) {
      suppressedPinPointRef.current = { x: screenPoint.x, y: screenPoint.y };
    }
    setPinHoverSuppressed(true);
    const currentRoute = pin.sceneId ? (bridges?.get?.(pin.sceneId)?.state?.route ?? null) : null;
    const plan = resolvePinInteractionPlan({
      eventType,
      pin,
      isPublicReview,
      canCollaborateAgent,
      currentRoute,
      anchorVisible,
    });

    if (plan.clearStyleItems.length > 0) {
      clearDoneStyleRulesOnBridges({ bridges, boards: model?.boards, items: plan.clearStyleItems });
    }

    const pinAnchor = {
      kind: COMPANION_ANCHOR_KINDS.PIN,
      sceneId: current?.id,
      boardId: pin.sceneId,
      route: pin.route ?? null,
      selector: pin.selector ?? null,
      anchor: pin.anchor ?? null,
      anchorId: pin.anchorId ?? null,
      point: screenPoint,
    };

    // 待发属性草稿头像气泡：Hover/点击直接走三态形变展开极简输入框，上方紧凑带出本次已改属性前后值明细与原地撤销
    if (plan.targetPhase === 'composer') {
      setRestoreNotice(null);
      dispatch({
        type: 'OPEN_COMPOSER',
        anchor: pinAnchor,
        pinId: pin.id,
        styleSummary: plan.styleSummary,
        styleDiffs: plan.styleDiffs,
        pendingStyleItemIds: plan.pendingStyleItemIds,
      });
      return;
    }

    if (!plan.openSessionCard) return;

    setRestoreNotice(plan.fallbackHint);
    dispatch({
      type: 'OPEN_SESSION_CARD',
      anchor: pinAnchor,
      turnId: plan.scrollToTurnId,
      pinId: pin.id,
    });
    void companionStreamStore.loadSceneThreads({
      sceneId: current?.id,
      agentId: pin.agentId ?? sceneBoundAgent?.agentId ?? null,
      turnId: plan.scrollToTurnId,
      anchorId: pin.anchorId,
      isPublicReview,
    });

    if (plan.shouldRestoreAnchor) {
      void executeRestoreAnchor(pin, { boardId: pin.sceneId, route: pin.route });
    }
  }, [bridges, model?.boards, isPublicReview, canCollaborateAgent, current?.id, sceneBoundAgent?.agentId, executeRestoreAnchor]);

  const handlePinLeave = useCallback((pin, screenPoint) => {
    if (hoveredPinIdRef.current === pin?.id) {
      hoveredPinIdRef.current = null;
    }
    if (screenPoint && Number.isFinite(screenPoint.x) && Number.isFinite(screenPoint.y)) {
      suppressedPinPointRef.current = { x: screenPoint.x, y: screenPoint.y };
    }
  }, []);

  // 点击修改单中的任意条目时，顺带聚焦对应头像气泡并展开对应三态卡片
  const focusChangeItem = useCallback(item => {
    if (!canCollaborateAgent || !item) return;
    const pin = unifiedPins.find(p => p.items?.some(entry => entry.id === item.id));
    if (!pin) return;
    const esc = pin.sceneId ? CSS.escape(pin.sceneId) : null;
    const boardRect = esc ? document.querySelector(`[data-board="${esc}"] .board-surface`)?.getBoundingClientRect() : null;
    const navRect = !boardRect && pin.sceneId ? measureSceneNavItemRect(pin.sceneId) : null;
    const pt = boardRect
      ? { x: Math.round(boardRect.right - 18), y: Math.round(boardRect.bottom + 14) }
      : navRect
        ? { x: Math.round(navRect.right + 22), y: Math.round(navRect.top + navRect.height / 2) }
        : { x: 640, y: 360 };
    handlePinInteraction('click', pin, pt, false);
  }, [canCollaborateAgent, unifiedPins, handlePinInteraction]);

  const handleSubmitPrompt = useCallback(async ({
    text = '',
    skills = [],
    preferredMcps = [],
    targetAgentId = null,
    anchor = null,
    pendingStyleItemIds = [],
  }) => {
    if (!canCollaborateAgent) return false;
    const trimmed = String(text ?? '').trim();

    // 1a) 按 C 画布空白处/画板外任意位置开聊：使用独立 worldPoint 与显式场景 ID / :overview 直发本场景热会话
    if (anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT && anchor.freeCanvas) {
      if (!trimmed) return false;
      const payload = buildFreeCanvasPromptPayload({
        text: trimmed,
        anchor,
        currentSceneId: current?.id ?? null,
        currentSceneTitle: current?.title ?? null,
        skills,
        preferredMcps,
      });
      let created = null;
      try {
        created = await changeSheet?.upsertPrompt?.(payload);
      } catch (err) {
        showTransientStatus?.(err?.message || '指令保存失败，请重试');
        return false;
      }
      if (!created?.id) { showTransientStatus?.('指令保存失败，请重试'); return false; }
      const ok = await dispatchTargetItems?.({
        itemIds: [created.id], boardId: null, refreshFirst: false,
        targetAgentId: targetAgentId ?? sceneBoundAgent?.agentId ?? targetAgent?.agentId ?? null,
      });
      clearTimeout(freeDraftLeaveTimerRef.current);
      review?.discardFreeDraft?.(); lastAnchorSigRef.current = ''; autoExpandedKeyRef.current = '';
      return ok !== false || Boolean(created.id);
    }

    // 1b) 按 C 画板内元素落点直发：唯一提交动作——直发本场景热会话，落同款统一气泡并清理草稿签名
    if (anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT && review?.submitDirect) {
      if (!trimmed) return false;
      const res = await review.submitDirect(trimmed, {
        targetAgentId: targetAgentId ?? sceneBoundAgent?.agentId ?? targetAgent?.agentId ?? null,
        skills,
        preferredMcps,
      });
      if (res?.ok !== false) {
        lastAnchorSigRef.current = '';
        autoExpandedKeyRef.current = '';
      }
      return Boolean(res?.ok !== false);
    }

    const boardId = anchor?.boardId ?? selectedBoardIds[0] ?? null;
    const isSectionTarget = anchor?.kind === COMPANION_ANCHOR_KINDS.SECTION;
    const isElementTarget = anchor?.kind === COMPANION_ANCHOR_KINDS.ELEMENT || anchor?.kind === COMPANION_ANCHOR_KINDS.PIN;
    const targetType = isElementTarget
      ? 'element'
      : isSectionTarget
        ? 'section'
        : boardId
          ? 'board'
          : 'scene';

    const itemIds = [...(Array.isArray(pendingStyleItemIds) ? pendingStyleItemIds.filter(Boolean) : [])];
    if (isElementTarget && boardId && anchor?.selector && !itemIds.length) {
      await styles?.flush?.();
      const latestItems = changeSheet?.getLatestItems?.() ?? [];
      itemIds.push(...selectElementDeliverableItemIds({
        items: latestItems,
        sceneId: boardId,
        selector: anchor.selector,
        route: anchor.route,
      }));
    }

    // 2) 属性草稿气泡纯回车直发（无附加文字）：直接把待发属性条目发给 AI，从修改单待办自动消退
    if (!trimmed && itemIds.length > 0) {
      const ok = await dispatchTargetItems?.({
        itemIds,
        boardId,
        refreshFirst: false,
        targetAgentId: targetAgentId ?? sceneBoundAgent?.agentId ?? targetAgent?.agentId ?? null,
      });
      return Boolean(ok);
    }

    if (!trimmed) return false;

    let fullAnchor = anchor?.anchor ?? null;
    const anchorId = anchor?.anchorId ?? fullAnchor?.anchorId ?? null;
    const cachedCrop = anchorId ? companionStreamStore.getAnchorCrop(anchorId) : null;
    if (fullAnchor && cachedCrop && !fullAnchor.cropRef) {
      fullAnchor = { ...fullAnchor, cropRef: cachedCrop };
    }

    let created = null;
    try {
      created = await changeSheet?.upsertPrompt?.({
        text: trimmed, sceneId: isSectionTarget ? anchor.sectionId : (boardId ?? current?.id ?? null),
        sceneTitle: boardId ? (model?.boards?.get?.(boardId)?.title ?? null) : (current?.title ?? null),
        route: anchor?.route ?? null, serviceId: anchor?.serviceId ?? null, selector: anchor?.selector ?? null,
        elementText: anchor?.elementText ?? null, tag: anchor?.tag ?? null,
        point: anchor?.point ?? fullAnchor?.element?.point ?? null,
        anchor: fullAnchor, anchorId, targetType, skills, preferredMcps,
      });
    } catch (err) {
      showTransientStatus?.(err?.message || '指令保存失败，请重试');
      return false;
    }
    if (!created?.id) { showTransientStatus?.('指令保存失败，请重试'); return false; }
    ensureAnchorCropAttached({ anchorId, created, store: companionStreamStore, attachAnchorCrop: changeSheet?.attachAnchorCrop });
    itemIds.push(created.id);

    const ok = await dispatchTargetItems?.({
      itemIds, boardId, refreshFirst: false,
      targetAgentId: targetAgentId ?? sceneBoundAgent?.agentId ?? targetAgent?.agentId ?? null,
    });
    return Boolean(ok);
  }, [
    canCollaborateAgent, review, selectedBoardIds, styles, changeSheet, current?.id,
    current?.title, scene?.boards, model?.boards, sceneBoundAgent, targetAgent,
    dispatchTargetItems, showTransientStatus,
  ]);

  const handlePromptVoiceResult = useCallback(({ snapshot, summary, transcript } = {}) => {
    const text = String(summary || transcript || '').trim();
    if (!text) return false;
    const target = String(snapshot?.id ?? '').startsWith('companion:followup:') ? 'followup' : 'composer';
    voiceNonceRef.current += 1;
    setPromptVoiceResult({ nonce: voiceNonceRef.current, target, text });
    return true;
  }, []);

  const handleResumeInterruptedBoard = useCallback(async targetBoard => {
    if (!canCollaborateAgent || !targetBoard?.id) return false;
    const ok = await handleSubmitPrompt({
      text: `请继续生成未完成的画板「${targetBoard.title || targetBoard.id}」（boardId: ${targetBoard.id}），完成后点亮真实路由。`,
      anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: targetBoard.id },
    });
    if (ok) showTransientStatus?.(`已唤醒会话继续生成「${targetBoard.title || targetBoard.id}」`);
    return ok;
  }, [canCollaborateAgent, handleSubmitPrompt, showTransientStatus]);

  const handleUndoPendingStyles = useCallback(async ({ itemIds = [], pinId = null } = {}) => {
    if (!canCollaborateAgent) return false;
    const res = await undoPendingStyleItems({ itemIds, pinId, changeSheet, styles, bridges, boards: model?.boards, unifiedPins });
    if (!res.ok) return false;
    hoveredPinIdRef.current = null;
    suppressedPinPointRef.current = null;
    setPinHoverSuppressed(false);
    setRestoreNotice(null);
    lastAnchorSigRef.current = '';
    dispatch({ type: 'DISMISS', hideCompletely: true });
    return true;
  }, [canCollaborateAgent, changeSheet, styles, bridges, model?.boards, unifiedPins]);

  const sceneBoardIds = useMemo(
    () => (scene?.boards ?? []).map(b => b?.id).filter(Boolean),
    [scene?.boards],
  );
  const activeFocusItems = useMemo(() => (state.focusPinId ? (unifiedPins.find(p => p.id === state.focusPinId)?.items ?? []) : []), [state.focusPinId, unifiedPins]);
  const visibleParkedFreeDrafts = useMemo(() => (
    !parkedFreeDrafts.length ? [] : (current?.id ? parkedFreeDrafts.filter(e => !e.sceneId || e.sceneId === current.id) : parkedFreeDrafts)
  ), [parkedFreeDrafts, current?.id]);
  const activeDraftInitialText = review?.draft?.type === 'add' ? (review.draft.text ?? '') : '';
  const handleChangeDraftText = useCallback(nextText => {
    if (review?.draft?.type === 'add') review.setContent?.(nextText);
  }, [review]);

  const expandedPinId = (
    state.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && state.focusPinId
    && (state.phase === COMPANION_STATES.SESSION_CARD || state.phase === COMPANION_STATES.COMPOSER || state.phase === COMPANION_STATES.HOVER_LEAVING)
  ) ? state.focusPinId : null;

  const overlay = (canCollaborateAgent && !isPublicReview) ? (
    <CompanionOverlayPortal id="miyoo-avatar-chat">
      <UnifiedAvatarPinsPortal
        portal={false}
        visible={canvasActive && overlays} bridges={bridges} pins={unifiedPins} suppressedBoardIds={suppressedBoardIds}
        activePinId={state.focusPinId} expandedPinId={expandedPinId} authorProfile={review?.authorProfile}
        onHoverPin={(pin, pt, visible) => handlePinInteraction('hover', pin, pt, visible)}
        onLeavePin={handlePinLeave}
        onClickPin={(pin, pt, visible) => handlePinInteraction('click', pin, pt, visible)}
        freeCanvasDraft={freeCanvasDraft} parkedFreeDrafts={visibleParkedFreeDrafts}
        onResumeFreeDraft={resumeFreeCanvasDraft} onHoverFreeDraft={hoverFreeCanvasDraft}
        onEnterFreeDraft={enterFreeCanvasDraft} onLeaveFreeDraft={leaveFreeCanvasDraft} onLockFreeDraft={lockFreeCanvasDraft}
      />
      <CompanionEntryPortal
        portal={false}
        state={state} dispatch={dispatch} sceneId={current?.id} sceneTitle={current?.title} sceneBoardIds={sceneBoardIds}
        connected={connected} canCollaborateAgent={canCollaborateAgent} agents={mergedAgents}
        targetAgent={sceneBoundAgent ?? targetAgent} isSceneWorking={isSceneWorking} launchState={agentLaunch}
        storage={storage} changeItems={changeSheet?.state?.items ?? []} focusItems={activeFocusItems}
        voice={voice} promptVoiceResult={promptVoiceResult} restoreNotice={restoreNotice}
        lastPointerPoint={lastPointerPoint} layoutVersion={layoutVersion} layoutSnapshot={layoutSnapshot}
        initialDraftText={activeDraftInitialText} onChangeDraftText={handleChangeDraftText}
        isHoverPreviewDraft={Boolean(freeCanvasDraft?.hoverPreview)}
        onEnterFreeDraft={enterFreeCanvasDraft} onLeaveFreeDraft={leaveFreeCanvasDraft} onLockFreeDraft={lockFreeCanvasDraft}
        onSelectSession={agent => handleSelectTargetAgent?.(agent, selectedBoardIds[0] ?? null)}
        onConfirmLaunch={agentLaunch?.launchSession ? async cfg => {
          const res = await agentLaunch.launchSession({ ...cfg, groupId: current?.id && !String(current.id).startsWith(':') ? current.id : null, groupTitle: current?.title ?? null });
          if (res?.ok) handleLaunchedSession?.(res, selectedBoardIds[0] ?? null);
          return res;
        } : null}
        onSubmitPrompt={handleSubmitPrompt}
        onDismissSceneEntry={dismissSceneEntry}
        onDismissCommentDraft={draftText => {
          clearTimeout(freeDraftLeaveTimerRef.current);
          lastAnchorSigRef.current = ''; autoExpandedKeyRef.current = '';
          if (review?.draft?.type === 'add') {
            if (typeof review.closeDraft === 'function') review.closeDraft({ text: draftText });
            else review.leave?.();
          } else review?.dismissExpanded?.();
        }}
        onSendFollowUp={(text, opts = {}) => handleSubmitPrompt({ text, skills: opts?.skills ?? [], preferredMcps: opts?.preferredMcps ?? [], anchor: state.anchor })}
        onRestoreAnchor={item => { void executeRestoreAnchor(item); }} onVerifyItem={item => handleVerifyItem?.(item.id)}
        onUndoPendingStyles={handleUndoPendingStyles}
      />
    </CompanionOverlayPortal>
  ) : null;

  return { overlay, unifiedPins, openFreeCanvasChat, focusChangeItem, handleResumeInterruptedBoard, handlePromptVoiceResult, activateSceneEntry, dismissSceneEntry };
}
