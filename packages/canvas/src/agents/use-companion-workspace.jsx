import React, { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { deriveBoardPointFromAnchor } from '@miyoo/schema/element-anchor';
import { subscribeAllBridgeInspections } from '../board/board-bridge';
import { canvasAnchorStore } from '../canvas/canvas-anchor-store.mjs';
import { canvasCameraStore, worldToScreen } from '../canvas/canvas-camera-store.mjs';
import { waitForFrame } from '../review/canvas-review';
import { PIN_SIZE, markerCameraShift } from '../review/review-geometry.mjs';
import { uploadAnchorCrop } from '../review/anchor-crop-uploader.mjs';
import { WorldAvatarPinLayer, clearDoneStyleRulesOnBridges, undoPendingStyleItems } from '../review/world-avatar-pins';
import { buildAnchorRestoreHint, deriveUnifiedAvatarPins } from '../review/unified-avatar-pin-model.mjs';
import { PIN_HOVER_ARM_DELAY_MS, resolvePinMatrixInteraction, restoreAnchorWithCrossRouteReplay as replayAnchorCrossRoute } from '../review/pin-interaction-matrix.mjs';
import { CompanionEntryPortal } from './companion-entry';
import { submitExpandBoardIntent } from '../flow/expand-board-intent.mjs';
import { useExpandBoardCompanionSync } from '../flow/use-expand-board';
import { buildSelectedBotDisplayAgent, dismissCompanionItem, useDefaultBotTarget, useTerminalBatchStreamSync } from './companion-inline-error';
import { companionStreamStore, useCompanionStreamStore } from './companion-stream-store.mjs';
import { buildParkedBoardDraftAnchor, deleteCompanionDraftPin, submitCompanionPromptAction, usePinVerifyAutoDismiss } from './use-companion-pill-interaction';
import {
  COMPANION_ANCHOR_KINDS, COMPANION_STATES,
  bindCompanionPointerTracker, buildFreeCanvasPromptPayload, createCompanionEntryState, ensureAnchorCropAttached,
  isCompanionPointerInside, isExpandedCompanionPhase, reduceCompanionEntry, resolveChangeItemLocateAction, resolveRestoreTrustDomain, shouldDismissPinAfterVerify,
} from './companion-entry-model.mjs';
import {
  companionAnchorSignature, companionLayoutSnapshotSignature,
  measureCompanionLayoutSnapshot, measureDomAnchor, measureSceneNavItemRect,
  observeWorkspaceChrome, projectWorldPointToScreen, resolveActiveTargetPinSuppression, shouldSyncCompanionAnchor,
} from './companion-anchor-dom.mjs';

/** @public */
export { buildFreeCanvasPromptPayload, ensureAnchorCropAttached, resolveChangeItemLocateAction, resolveRestoreTrustDomain, undoPendingStyleItems };

export function restoreAnchorWithCrossRouteReplay(options = {}) {
  return replayAnchorCrossRoute({ waitForFrameImpl: waitForFrame, ...options });
}

/**
 * 工作区随行 MiYoo AI 入口 + 世界锚点层统一头像钉（Hover→胶囊 / Click→会话卡双向容器形变）+ 评论权限升级编排 Hook。
 */
export function useCompanionWorkspace({
  canvasActive = true, overlays = true, connected = true, canCollaborateAgent = true, isPublicReview = false,
  mode = 'preview', current, scene, model, bridges, styles, review, changeSheet, mergedAgents = [],
  activeAgents = [], suppressedBoardIds = null, targetAgent = null, agentLaunch = null, storage = null,
  voice = null, selectedBoardIds = [], selectedSection = null, editingSceneId = null, isSceneWorking = false,
  suppressEmptySceneEntry = false,
  settledSceneIds = null, expandBoard = null, dispatchTargetItems, handleSelectTargetAgent, handleLaunchedSession, handleVerifyItem,
  locateBoard, cameraControlRef = null, showTransientStatus,
  anchorStore = canvasAnchorStore, cameraStore = canvasCameraStore,
}) {
  const [state, dispatch] = useReducer(reduceCompanionEntry, undefined, createCompanionEntryState);
  const [selectedBot, setSelectedBot] = useState(null), [preferSessionTarget, setPreferSessionTarget] = useState(false);
  const { defaultBot } = useDefaultBotTarget({ launchState: agentLaunch, storage, sceneId: current?.id ?? null });
  const effectiveSelectedBot = preferSessionTarget ? null : (selectedBot ?? defaultBot);
  const handleSelectBot = useCallback(bot => { setPreferSessionTarget(false); setSelectedBot(buildSelectedBotDisplayAgent(bot)); }, []);
  const handleSelectSessionTarget = useCallback((agent, boardId = null) => { setPreferSessionTarget(true); setSelectedBot(null); handleSelectTargetAgent?.(agent, boardId); }, [handleSelectTargetAgent]);
  const [restoreNotice, setRestoreNotice] = useState(null), [recentlyCreatedSceneId, setRecentlyCreatedSceneId] = useState(null), [sceneEntryVisible, setSceneEntryVisible] = useState(false), [promptVoiceResult, setPromptVoiceResult] = useState(null), [lastPointerPoint, setLastPointerPoint] = useState(null), [layoutVersion, setLayoutVersion] = useState(0), [layoutSnapshot, setLayoutSnapshot] = useState(null);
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
  const planeRectRef = useRef(null);
  const pinHoverArmTimerRef = useRef(null);

  const freeCanvasDraft = review?.draft?.targetKind === 'free-canvas' ? review.draft : null;
  const parkedDraftsRef = useRef([]);
  parkedDraftsRef.current = review?.parked ?? [];
  const parkedFreeDrafts = useMemo(
    () => (review?.parked ?? []).filter(entry => entry?.targetKind === 'free-canvas'),
    [review?.parked],
  );

  useEffect(() => () => {
    clearTimeout(pinHoverArmTimerRef.current);
  }, []);

  const cancelPinHoverArm = useCallback(() => {
    clearTimeout(pinHoverArmTimerRef.current);
    pinHoverArmTimerRef.current = null;
  }, []);

  const planeLeft = layoutSnapshot?.planeRect?.left ?? null;
  const planeTop = layoutSnapshot?.planeRect?.top ?? null;
  const planeWidth = layoutSnapshot?.planeRect?.width ?? null;
  const planeHeight = layoutSnapshot?.planeRect?.height ?? null;
  const cachedPlaneRect = useMemo(() => (
    planeWidth > 0 && planeHeight > 0
      ? { left: planeLeft, top: planeTop, right: planeLeft + planeWidth, bottom: planeTop + planeHeight, width: planeWidth, height: planeHeight }
      : null
  ), [planeLeft, planeTop, planeWidth, planeHeight]);
  planeRectRef.current = cachedPlaneRect;
  const leftPanelRight = Math.round(layoutSnapshot?.chromeRects?.leftPanelRect?.right ?? 0);

  const commitLayoutSnapshot = useCallback(nextSnapshot => {
    if (!nextSnapshot) return;
    const sig = companionLayoutSnapshotSignature(nextSnapshot);
    if (sig === lastLayoutSigRef.current) return;
    lastLayoutSigRef.current = sig;
    setLayoutSnapshot(nextSnapshot);
  }, []);

  const pointerTrackerRef = useRef(null);
  const outsideDismissSigRef = useRef(null);

  useEffect(() => {
    if (!canCollaborateAgent || typeof window === 'undefined') return undefined;
    const tracker = bindCompanionPointerTracker({
      getState: () => stateRef.current,
      onCommitPoint: (pt, meta) => {
        if (meta?.fromSpacePan) {
          outsideDismissSigRef.current = null;
          setLastPointerPoint(pt);
          setLayoutVersion(v => v + 1);
          return;
        }
        if (meta?.eventType === 'click') {
          outsideDismissSigRef.current = null;
          if (!isExpandedCompanionPhase(stateRef.current.phase)) {
            startTransition(() => {
              setLastPointerPoint(pt);
              if (!stateRef.current.anchor) syncAnchorRef.current?.();
            });
          }
        }
      },
    });
    pointerTrackerRef.current = tracker;
    return () => {
      pointerTrackerRef.current = null;
      tracker();
    };
  }, [canCollaborateAgent]);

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
    return subscribeAllBridgeInspections(bridges, (boardId, _frame, message) => {
      if (message?.type === BRIDGE_PAGE_TYPES.CANVAS_POINTER) {
        const pt = { x: message.x, y: message.y };
        pointerTrackerRef.current?.setLatestCursor?.(pt);
        const cur = stateRef.current;
        if (message.phase === 'down') {
          if (isExpandedCompanionPhase(cur.phase) && cur.anchor?.kind !== COMPANION_ANCHOR_KINDS.COMMENT_DRAFT) {
            const isPin = cur.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN;
            if (!isPin && syncInputsRef.current) {
              outsideDismissSigRef.current = companionAnchorSignature(measureDomAnchor(syncInputsRef.current));
            }
            dispatch({ type: 'DISMISS', hideCompletely: !isPin });
          }
          return;
        }
        outsideDismissSigRef.current = null;
        if (!isExpandedCompanionPhase(cur.phase)) {
          setLastPointerPoint(pt);
          if (!cur.anchor) { lastAnchorSigRef.current = ''; syncAnchorRef.current?.(); }
        }
        return;
      }
      if (message?.type === BRIDGE_PAGE_TYPES.INSPECT_SELECT && boardId && message.element?.rect) {
        outsideDismissSigRef.current = null;
        const vp = bridges.get?.(boardId)?.state?.viewport;
        const cam = cameraStore?.getSnapshot?.();
        const box = (vp?.w > 0 && vp?.h > 0 && cam && planeRectRef.current)
          ? anchorStore?.resolveElementWorldBox?.({ boardId, elementRect: message.element.rect, viewport: vp, bridges })
          : null;
        const pt = box ? worldToScreen({ x: box.x + box.w / 2, y: box.y + box.h / 2 }, cam, planeRectRef.current) : null;
        if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
          const rounded = { x: Math.round(pt.x), y: Math.round(pt.y) };
          pointerTrackerRef.current?.setLatestCursor?.(rounded);
          setLastPointerPoint(rounded);
        }
        return;
      }
      if (message?.type !== BRIDGE_PAGE_TYPES.ANCHOR_CROP) return;
      const anchorId = typeof message.anchorId === 'string' ? message.anchorId.trim() : '';
      if (!anchorId || !message.crop || uploadedCropsRef.current.has(anchorId)) return;
      uploadedCropsRef.current.add(anchorId);
      void uploadAnchorCrop({ crop: message.crop }).then(cropRef => {
        if (!cropRef) { uploadedCropsRef.current.delete(anchorId); return; }
        companionStreamStore.setAnchorCrop(anchorId, cropRef);
        void changeSheet?.attachAnchorCrop?.({ anchorId, cropRef });
      }).catch(() => { uploadedCropsRef.current.delete(anchorId); });
    });
  }, [bridges, isPublicReview, changeSheet, anchorStore, cameraStore]);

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
    lastAnchorSigRef.current = ''; setSceneEntryVisible(true);
  }, [current?.id]);
  const dismissSceneEntry = useCallback(() => {
    const curAnchor = stateRef.current?.anchor;
    if (curAnchor?.kind === COMPANION_ANCHOR_KINDS.PIN) return false;
    const isSceneAnchor = curAnchor?.kind === COMPANION_ANCHOR_KINDS.EMPTY_SCENE || curAnchor?.kind === COMPANION_ANCHOR_KINDS.SCENE_CREATED;
    if (!sceneEntryVisible && !isSceneAnchor) return false;
    setSceneEntryVisible(false); setRecentlyCreatedSceneId(null); lastAnchorSigRef.current = '';
    if (isSceneAnchor) dispatch({ type: 'DISMISS', hideCompletely: true });
    return true;
  }, [sceneEntryVisible]);
  const { sectionIds, boardIds, sceneGroupIds } = useMemo(() => {
    const sIds = new Set(); for (const sec of model?.sections?.values?.() ?? []) if (sec?.id) sIds.add(sec.id);
    const bIds = new Set(); for (const bId of model?.boards?.keys?.() ?? []) if (bId) bIds.add(bId);
    const gIds = new Set();
    for (const nav of model?.navigation ?? []) {
      if (nav?.id) gIds.add(nav.id);
      for (const item of nav?.items ?? []) if (item?.id) gIds.add(item.id);
    }
    return { sectionIds: sIds, boardIds: bIds, sceneGroupIds: gIds };
  }, [model]);

  const unifiedPins = useMemo(() => deriveUnifiedAvatarPins({
    changeItems: changeSheet?.state?.items ?? [], changeBatches: changeSheet?.state?.batches ?? [],
    annotations: review?.stored ?? [], sectionIds, boardIds, sceneGroupIds,
    activeAgents, suppressedBoardIds, askUserQueue, currentSceneId: current?.id ?? null, isPublicReview,
  }), [changeSheet?.state?.items, changeSheet?.state?.batches, review?.stored, sectionIds, boardIds, sceneGroupIds, activeAgents, suppressedBoardIds, askUserQueue, current?.id, isPublicReview]);

  const {
    hasActiveElementPin,
    hasActiveElementBoardPin,
    hasActiveSectionPin,
    hasActiveBoardPin,
    hasActiveScenePin,
  } = useMemo(() => resolveActiveTargetPinSuppression({
    unifiedPins, currentSceneId: current?.id ?? null, selectedBoardIds, selectedSection, styles,
  }), [unifiedPins, current?.id, selectedBoardIds, selectedSection, styles]);

  syncInputsRef.current = {
    currentSceneId: current?.id ?? null, sceneBoards: scene?.boards ?? [], selectedBoardIds, selectedSection,
    styles, review, freeCanvasDraft, hasActiveElementPin, hasActiveElementBoardPin, hasActiveSectionPin, hasActiveBoardPin, hasActiveScenePin,
    bridges, recentlyCreatedSceneId, sceneEntryVisible, suppressEmptySceneEntry,
    canCollaborateAgent, mode, anchorStore, cameraStore, planeRect: cachedPlaneRect,
  };

  useEffect(() => {
    if (mode !== 'comment' && review?.draft?.targetKind === 'free-canvas') review.closeDraft?.();
  }, [mode, review]);

  const openFreeCanvasChat = useCallback(({ worldPoint = null, clientPoint = null } = {}) => {
    if (!canCollaborateAgent || isPublicReview || (!worldPoint && !clientPoint)) return;
    cancelPinHoverArm();
    const preciseWorld = worldPoint ? { x: Math.round(worldPoint.x * 100) / 100, y: Math.round(worldPoint.y * 100) / 100 } : null;
    const roundedClient = clientPoint ? { x: Math.round(clientPoint.x), y: Math.round(clientPoint.y) } : null;
    review?.openFreeDraft?.({ worldPoint: preciseWorld, clientPoint: roundedClient, sceneId: current?.id ?? ':overview' });
    if (typeof document === 'undefined') return;
    const plane = cameraStore?.getPlane?.() ?? document.querySelector('.canvas-plane');
    const bounds = planeRectRef.current ?? plane?.getBoundingClientRect?.();
    const screenPt = roundedClient
      ?? (preciseWorld && bounds ? worldToScreen(preciseWorld, cameraStore?.getSnapshot?.(), bounds) : null)
      ?? projectWorldPointToScreen(preciseWorld, plane);
    if (!bounds || bounds.width <= 0 || bounds.height <= 0 || !screenPt || !Number.isFinite(screenPt.x) || !Number.isFinite(screenPt.y)) return;
    const { dx, dy } = markerCameraShift({ x: screenPt.x + PIN_SIZE / 2, y: screenPt.y - PIN_SIZE / 2 }, bounds);
    if (dx || dy) {
      dispatch({ type: 'GESTURE_START' });
      (cameraControlRef?.current?.positionMarker ?? cameraControlRef?.current?.pan)?.(dx, dy);
    }
  }, [canCollaborateAgent, isPublicReview, cancelPinHoverArm, review, current?.id, cameraControlRef, cameraStore]);

  const openParkedFreeDraftPin = useCallback((eventType, entry, screenPoint = null) => {
    if (!entry?.id || !canCollaborateAgent || isPublicReview) return;
    cancelPinHoverArm();
    const latestEntry = parkedDraftsRef.current.find(e => e?.id === entry.id) ?? entry;
    const bounds = planeRectRef.current ?? cameraStore?.getPlane?.()?.getBoundingClientRect?.();
    const projectedRaw = latestEntry.worldPoint && bounds ? worldToScreen(latestEntry.worldPoint, cameraStore?.getSnapshot?.(), bounds) : null;
    const fallbackRaw = projectedRaw ?? latestEntry.clientPoint ?? (Number.isFinite(latestEntry.x) && Number.isFinite(latestEntry.y) ? { x: latestEntry.x, y: latestEntry.y } : null);
    const pt = screenPoint ?? (fallbackRaw ? { x: fallbackRaw.x + PIN_SIZE / 2, y: fallbackRaw.y - PIN_SIZE / 2 } : { x: 640, y: 360 });
    const pinAnchor = {
      kind: COMPANION_ANCHOR_KINDS.PIN, sceneId: latestEntry.sceneId ?? current?.id ?? null, boardId: null,
      freeCanvas: true, isUnsentDraft: true, draftId: latestEntry.id,
      draftText: String(latestEntry.text ?? latestEntry.draftText ?? ''),
      worldPoint: latestEntry.worldPoint ?? null, point: { x: Math.round(pt.x), y: Math.round(pt.y) },
    };
    setRestoreNotice(null); lastAnchorSigRef.current = ''; autoExpandedKeyRef.current = '';
    dispatch({ type: eventType === 'click' ? 'OPEN_SESSION_CARD' : 'OPEN_COMPOSER', anchor: pinAnchor, pinId: latestEntry.id, locked: eventType === 'click', styleSummary: null, styleDiffs: [], pendingStyleItemIds: [] });
  }, [canCollaborateAgent, isPublicReview, cancelPinHoverArm, cameraStore, current?.id]);

  const openParkedBoardDraftPin = useCallback((eventType, entry, screenPoint = null) => {
    if (!entry?.id || !canCollaborateAgent || isPublicReview) return;
    cancelPinHoverArm();
    const latestEntry = parkedDraftsRef.current.find(e => e?.id === entry.id) ?? entry;
    const pinAnchor = buildParkedBoardDraftAnchor(latestEntry, screenPoint ?? entry, current?.id ?? null);
    setRestoreNotice(null); lastAnchorSigRef.current = ''; autoExpandedKeyRef.current = '';
    dispatch({ type: 'OPEN_COMPOSER', anchor: pinAnchor, pinId: latestEntry.id, locked: eventType === 'click', styleSummary: null, styleDiffs: [], pendingStyleItemIds: [] });
  }, [canCollaborateAgent, isPublicReview, cancelPinHoverArm, current?.id]);

  const resumeFreeCanvasDraft = useCallback((entry, screenPoint = null) => openParkedFreeDraftPin('click', entry, screenPoint), [openParkedFreeDraftPin]);
  const clickBoardDraft = useCallback((entry, screenPoint = null) => openParkedBoardDraftPin('click', entry, screenPoint), [openParkedBoardDraftPin]);

  const scheduleParkedDraftHover = useCallback((opener, entry, screenPoint = null) => {
    if (!entry?.id || !canCollaborateAgent || isPublicReview) return;
    const cur = stateRef.current;
    if (cur.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && cur.focusPinId === entry.id) { cancelPinHoverArm(); dispatch({ type: 'POINTER_ENTER_SURFACE' }); return; }
    if (cur.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && cur.pinLocked) return;
    cancelPinHoverArm();
    pinHoverArmTimerRef.current = setTimeout(() => opener('hover', entry, screenPoint), PIN_HOVER_ARM_DELAY_MS);
  }, [canCollaborateAgent, isPublicReview, cancelPinHoverArm]);
  const hoverFreeCanvasDraft = useCallback((entry, screenPoint = null) => scheduleParkedDraftHover(openParkedFreeDraftPin, entry, screenPoint), [scheduleParkedDraftHover, openParkedFreeDraftPin]);
  const hoverBoardDraft = useCallback((entry, screenPoint = null) => scheduleParkedDraftHover(openParkedBoardDraftPin, entry, screenPoint), [scheduleParkedDraftHover, openParkedBoardDraftPin]);

  const leaveFreeCanvasDraft = useCallback((entry = null, event = null) => {
    cancelPinHoverArm();
    const cur = stateRef.current;
    if (!event?.relatedTarget && entry?.id && cur.focusPinId === entry.id) return;
    if (cur.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && !cur.pinLocked && !isCompanionPointerInside(event?.relatedTarget)) {
      dispatch({ type: 'POINTER_LEAVE' });
    }
  }, [cancelPinHoverArm]);

  const syncAnchor = useCallback(() => {
    const curState = stateRef.current;
    if ((curState.focusPinId || curState.anchor?.expandIntentId) && (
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
    if (outsideDismissSigRef.current !== null) {
      if (nextSig === outsideDismissSigRef.current) return;
      outsideDismissSigRef.current = null;
    }
    if (curState.phase === COMPANION_STATES.HIDDEN && !curState.anchor && !curState.gestureSuppressed && nextSig) {
      lastAnchorSigRef.current = '';
    }
    const decision = shouldSyncCompanionAnchor({
      nextSig,
      lastSig: lastAnchorSigRef.current,
      anchor,
      hasCurrentAnchor: Boolean(curState.anchor),
      recentlyCreatedSceneId: inputs.recentlyCreatedSceneId,
      currentSceneId: inputs.currentSceneId,
      lastAutoExpandedKey: autoExpandedKeyRef.current,
    });
    if (!decision.shouldDispatch) return;
    lastAnchorSigRef.current = nextSig;
    autoExpandedKeyRef.current = decision.nextAutoExpandedKey;
    const sceneChanged = Boolean(curState.anchor?.sceneId && inputs.currentSceneId && curState.anchor.sceneId !== inputs.currentSceneId);
    dispatch({
      type: 'SET_ANCHOR',
      anchor,
      autoExpandComposer: decision.autoExpandComposer,
      forceClear: !anchor && (curState.anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT || sceneChanged),
    });
    if (decision.autoExpandComposer && inputs.recentlyCreatedSceneId === inputs.currentSceneId) {
      setRecentlyCreatedSceneId(null);
    }
  }, []);
  syncAnchorRef.current = syncAnchor;

  useEffect(() => {
    if (!canCollaborateAgent || !canvasActive || isPublicReview || typeof document === 'undefined') return undefined;
    const plane = cameraStore?.getPlane?.() ?? document.querySelector('.canvas-plane');
    if (!plane) return undefined;
    return observeWorkspaceChrome({
      plane, cameraStore, anchorStore, bridges,
      getAnchor: () => stateRef.current.anchor,
      onGestureChange: busy => {
        const cur = stateRef.current;
        if (busy) {
          outsideDismissSigRef.current = null;
          if (cur.phase !== COMPANION_STATES.HIDDEN || cur.anchor) dispatch({ type: 'GESTURE_START' });
          return;
        }
        const latestCursor = pointerTrackerRef.current?.getLatestCursor?.();
        if (latestCursor && (cur.gestureSuppressed || !isExpandedCompanionPhase(cur.phase))) {
          setLastPointerPoint(latestCursor);
        }
        syncAnchorRef.current?.();
        if (cur.gestureSuppressed) dispatch({ type: 'GESTURE_END' });
        if (stateRef.current.anchor || !planeRectRef.current) {
          commitLayoutSnapshot(measureCompanionLayoutSnapshot(stateRef.current.anchor, {
            plane, planeRect: planeRectRef.current, anchorStore, cameraStore,
          }));
          if (stateRef.current.anchor && stateRef.current.anchor.kind !== COMPANION_ANCHOR_KINDS.PIN) {
            setLayoutVersion(v => v + 1);
          }
        }
      },
      onRemeasure: ({ bumpLayout, snapshot }) => {
        syncAnchorRef.current?.();
        if (snapshot && (stateRef.current.anchor || !planeRectRef.current || snapshot.planeRect !== planeRectRef.current)) {
          commitLayoutSnapshot(snapshot);
        }
        if (bumpLayout && stateRef.current.anchor && stateRef.current.anchor.kind !== COMPANION_ANCHOR_KINDS.PIN && stateRef.current.phase !== COMPANION_STATES.HOVER_ARMING) {
          setLayoutVersion(v => v + 1);
        }
      },
    });
  }, [canCollaborateAgent, canvasActive, isPublicReview, bridges, anchorStore, cameraStore, commitLayoutSnapshot]);

  useEffect(() => {
    if (!canCollaborateAgent || !canvasActive || isPublicReview || typeof document === 'undefined') return undefined;
    if (!state.anchor && planeRectRef.current) return undefined;
    const raf = requestAnimationFrame(() => {
      commitLayoutSnapshot(measureCompanionLayoutSnapshot(stateRef.current.anchor, {
        planeRect: planeRectRef.current, anchorStore, cameraStore,
      }));
    });
    return () => cancelAnimationFrame(raf);
  }, [canCollaborateAgent, canvasActive, isPublicReview, state.anchor, current?.id, anchorStore, cameraStore, commitLayoutSnapshot]);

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

  useLayoutEffect(() => {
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
    hasActiveElementPin, hasActiveElementBoardPin, hasActiveSectionPin, hasActiveBoardPin, hasActiveScenePin,
    draftId, draftType, draftScene, draftPointX, draftPointY,
    freeDraftId, recentlyCreatedSceneId, sceneEntryVisible, suppressEmptySceneEntry, state.focusPinId,
  ]);

  useEffect(() => {
    if (isPublicReview || !canCollaborateAgent || !canvasActive || !current?.id) return;
    if (!sceneBoundAgent?.agentId && !sceneBoundAgent?.sessionId) return;
    void companionStreamStore.loadSceneThreads({
      sceneId: current.id, agentId: sceneBoundAgent?.agentId ?? null, sessionId: sceneBoundAgent?.sessionId ?? null, isPublicReview,
    });
  }, [canvasActive, current?.id, sceneBoundAgent?.agentId, sceneBoundAgent?.sessionId, canCollaborateAgent, isPublicReview]);

  useEffect(() => {
    if (isPublicReview || !canCollaborateAgent || state.phase !== COMPANION_STATES.SESSION_CARD) return;
    const anchorId = state.anchor?.anchorId ?? null;
    const isScopedPin = Boolean(state.focusTurnId || anchorId);
    void companionStreamStore.loadSceneThreads({
      sceneId: current?.id, agentId: sceneBoundAgent?.agentId ?? null,
      sessionId: isScopedPin ? null : (sceneBoundAgent?.sessionId ?? null),
      turnId: state.focusTurnId ?? null, anchorId, isPublicReview,
    });
  }, [state.phase, state.focusTurnId, state.anchor?.anchorId, current?.id, sceneBoundAgent?.agentId, sceneBoundAgent?.sessionId, canCollaborateAgent, isPublicReview]);

  useTerminalBatchStreamSync({ batches: changeSheet?.state?.batches, sceneId: current?.id, agentId: sceneBoundAgent?.agentId ?? null, isPublicReview, canCollaborateAgent });

  const executeRestoreAnchor = useCallback(async (anchorOrItem, { boardId = null, route = null, stepMode = 'full' } = {}) => {
    const targetRoute = route ?? anchorOrItem?.route ?? null;
    const anchor = anchorOrItem?.anchor ?? (anchorOrItem?.topology || anchorOrItem?.element ? anchorOrItem : (targetRoute ? { route: targetRoute, topology: { route: targetRoute } } : null));
    const targetBoardId = boardId ?? anchorOrItem?.sceneId ?? anchor?.topology?.boardId ?? null;
    if (!targetBoardId) return false;
    locateBoard?.(targetBoardId, true);
    try {
      const outcome = await restoreAnchorWithCrossRouteReplay({
        bridges, boardId: targetBoardId, anchor, route: targetRoute,
        trustDomain: resolveRestoreTrustDomain(anchorOrItem, { isPublicReview }), stepMode,
      });
      if (outcome.located || outcome.stepped) { setRestoreNotice(null); return true; }
    } catch { /* fall through to restore hint */ }
    const cachedCrop = anchor?.anchorId ? companionStreamStore.getAnchorCrop(anchor.anchorId) : null;
    const hintAnchor = cachedCrop && !anchor?.cropRef ? { ...anchor, cropRef: cachedCrop } : anchor;
    setRestoreNotice(buildAnchorRestoreHint(hintAnchor, targetRoute));
    return false;
  }, [bridges, locateBoard, isPublicReview]);

  const prewarmPinThreads = useCallback(pin => {
    if (isPublicReview || !canCollaborateAgent || !current?.id || !pin) return;
    const existingTurns = companionStreamStore.getSnapshot().turnsByScene?.[current.id] ?? [];
    const targetTurnId = pin.turnId ?? null;
    const needTurnFetch = Boolean(targetTurnId && !existingTurns.some(t => t?.turnId === targetTurnId));
    const needAnchorFetch = Boolean(pin.anchorId && !existingTurns.some(t => t?.anchorId === pin.anchorId || (Array.isArray(t?.anchorIds) && t.anchorIds.includes(pin.anchorId))));
    if (!existingTurns.length || needTurnFetch || needAnchorFetch) {
      void companionStreamStore.loadSceneThreads({
        sceneId: current.id, agentId: pin.agentId ?? sceneBoundAgent?.agentId ?? null,
        turnId: needTurnFetch ? targetTurnId : null, anchorId: pin.anchorId ?? null, isPublicReview,
      });
    }
  }, [isPublicReview, canCollaborateAgent, current?.id, sceneBoundAgent?.agentId]);

  const handlePinInteraction = useCallback((eventType, pin, screenPoint, anchorVisible, { side = null } = {}) => {
    if (!pin) return;
    cancelPinHoverArm();
    const currentRoute = pin.sceneId ? (bridges?.get?.(pin.sceneId)?.state?.route ?? null) : null;
    const plan = resolvePinMatrixInteraction({ eventType, pin, isPublicReview, currentRoute, anchorVisible });
    const pinAnchor = {
      kind: COMPANION_ANCHOR_KINDS.PIN, sceneId: current?.id, boardId: pin.sceneId,
      route: pin.route ?? null, selector: pin.selector ?? null, anchor: pin.anchor ?? null, anchorId: pin.anchorId ?? null,
      normalizedPoint: pin.point ?? deriveBoardPointFromAnchor(pin.anchor) ?? null,
      point: screenPoint, isUnsentDraft: plan.isUnsentDraft,
      ...(plan.draftId ? { draftId: plan.draftId, draftText: plan.draftText } : {}),
      ...(plan.commentItemId ? { commentItemId: plan.commentItemId, commentAnnotationId: plan.commentAnnotationId } : {}),
    };
    if (plan.openComposer) {
      lastAnchorSigRef.current = '';
      setRestoreNotice(null);
      dispatch({
        type: 'OPEN_COMPOSER', anchor: pinAnchor, pinId: pin.id, locked: false, ...(side ? { side } : null),
        styleSummary: plan.styleSummary, styleDiffs: plan.styleDiffs, pendingStyleItemIds: plan.pendingStyleItemIds,
      });
      prewarmPinThreads(pin);
      return;
    }
    if (!plan.openSessionCard) return;
    lastAnchorSigRef.current = '';
    if (plan.clearStyleItems.length > 0) {
      clearDoneStyleRulesOnBridges({ bridges, boards: model?.boards, items: plan.clearStyleItems });
    }
    setRestoreNotice(plan.fallbackHint);
    dispatch({
      type: 'OPEN_SESSION_CARD', anchor: pinAnchor, turnId: plan.scrollToTurnId, pinId: pin.id, locked: Boolean(plan.locked), ...(side ? { side } : null),
      styleSummary: plan.styleSummary, styleDiffs: plan.styleDiffs, pendingStyleItemIds: plan.pendingStyleItemIds,
    });
    void companionStreamStore.loadSceneThreads({
      sceneId: current?.id, agentId: pin.agentId ?? sceneBoundAgent?.agentId ?? null,
      turnId: plan.scrollToTurnId, anchorId: pin.anchorId, isPublicReview,
    });
    if (plan.shouldRestoreAnchor) void executeRestoreAnchor(pin, { boardId: pin.sceneId, route: pin.route });
  }, [cancelPinHoverArm, bridges, model?.boards, isPublicReview, current?.id, sceneBoundAgent?.agentId, prewarmPinThreads, executeRestoreAnchor]);

  const handleHoverPin = useCallback((pin, screenPoint, visible) => {
    if (!pin || !canCollaborateAgent || isPublicReview) return;
    if (visible === false && pin.placement === 'element') return;
    prewarmPinThreads(pin);
    const cur = stateRef.current;
    if (cur.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && cur.focusPinId === pin.id) {
      cancelPinHoverArm();
      dispatch({ type: 'POINTER_ENTER_SURFACE' });
      return;
    }
    if (cur.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && cur.pinLocked) return;
    cancelPinHoverArm();
    pinHoverArmTimerRef.current = setTimeout(() => {
      handlePinInteraction('hover', pin, screenPoint, visible);
    }, PIN_HOVER_ARM_DELAY_MS);
  }, [canCollaborateAgent, isPublicReview, prewarmPinThreads, cancelPinHoverArm, handlePinInteraction]);

  const handleClickPin = useCallback((pin, screenPoint, visible) => {
    if (visible === false && pin?.placement === 'element' && !isPublicReview) {
      cancelPinHoverArm();
      if (stateRef.current.phase !== COMPANION_STATES.HIDDEN) dispatch({ type: 'DISMISS' });
      void executeRestoreAnchor(pin, { boardId: pin.sceneId, route: pin.route, stepMode: 'single' }).then(restored => {
        if (!restored) handlePinInteraction('click', pin, screenPoint, false);
      });
      return;
    }
    handlePinInteraction('click', pin, screenPoint, visible);
  }, [cancelPinHoverArm, executeRestoreAnchor, handlePinInteraction, isPublicReview]);
  const handlePinLeave = useCallback((pin, _screenPoint, event) => {
    cancelPinHoverArm();
    const cur = stateRef.current;
    if (!event?.relatedTarget && pin?.id && cur.focusPinId === pin.id) return;
    if (cur.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && !cur.pinLocked && !isCompanionPointerInside(event?.relatedTarget)) {
      dispatch({ type: 'POINTER_LEAVE' });
    }
  }, [cancelPinHoverArm]);

  const focusChangeItem = useCallback(item => {
    if (!canCollaborateAgent || !item) return;
    const pin = unifiedPins.find(p => p.items?.some(entry => entry.id === item.id));
    if (!pin) return;
    const projected = anchorStore?.projectPinToScreen?.(pin, cameraStore?.getSnapshot?.(), planeRectRef.current, bridges, {
      includeAvoidance: true, activeSceneOnly: true,
    });
    const navRect = !projected && pin.sceneId ? measureSceneNavItemRect(pin.sceneId) : null;
    const pt = projected
      ? { x: Math.round(projected.x), y: Math.round(projected.y) }
      : navRect
        ? { x: Math.round(navRect.right + 22), y: Math.round(navRect.top + navRect.height / 2) }
        : { x: 640, y: 360 };
    handlePinInteraction('click', pin, pt, Boolean(projected?.anchorVisible));
  }, [canCollaborateAgent, unifiedPins, anchorStore, cameraStore, bridges, handlePinInteraction]);

  const handleSubmitPrompt = useCallback(async ({
    text = '', skills = [], preferredMcps = [], targetAgentId = null, anchor = null, pendingStyleItemIds = [], onError = null,
  }) => {
    if (!canCollaborateAgent) return false;
    const args = { text, skills, preferredMcps, targetAgentId, anchor, pendingStyleItemIds, onError };
    const regular = next => submitCompanionPromptAction({ ...next, targetAgentId: next.targetAgentId ?? effectiveSelectedBot?.agentId ?? null, current, review, selectedBoardIds, styles, changeSheet, boards: model?.boards, sceneBoundAgent, targetAgent: effectiveSelectedBot ?? targetAgent, dispatchTargetItems, showTransientStatus, onResetFreeDraft: () => { cancelPinHoverArm(); lastAnchorSigRef.current = ''; autoExpandedKeyRef.current = ''; } });
    return expandBoard?.intent && anchor?.expandIntentId === expandBoard.intent.id ? submitExpandBoardIntent({ intent: expandBoard.intent, args, expandBoard, submitRegular: regular }) : regular(args);
  }, [canCollaborateAgent, expandBoard, cancelPinHoverArm, review, selectedBoardIds, styles, changeSheet, current, model?.boards, sceneBoundAgent, effectiveSelectedBot, targetAgent, dispatchTargetItems, showTransientStatus]);
  useExpandBoardCompanionSync({ expandBoard, currentSceneId: current?.id ?? null, anchorStore, cameraStore, bridges, planeRectRef, state, dispatch, lastAnchorSigRef, setRestoreNotice });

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
    setRestoreNotice(null);
    cancelPinHoverArm();
    lastAnchorSigRef.current = '';
    dispatch({ type: 'DISMISS' });
    return true;
  }, [canCollaborateAgent, cancelPinHoverArm, changeSheet, styles, bridges, model?.boards, unifiedPins]);

  const handleDeleteDraftPin = useCallback(async ({ anchor = null, pinId = null, autoReclaimEmpty = false } = {}) => {
    if (!canCollaborateAgent) return false;
    cancelPinHoverArm();
    setRestoreNotice(null);
    lastAnchorSigRef.current = '';
    autoExpandedKeyRef.current = '';
    return deleteCompanionDraftPin({
      anchor, pinId, autoReclaimEmpty, review, unifiedPins, changeSheet, styles, bridges, boards: model?.boards,
    });
  }, [canCollaborateAgent, cancelPinHoverArm, review, unifiedPins, changeSheet, styles, bridges, model?.boards]);

  const sceneBoardIds = useMemo(() => (scene?.boards ?? []).map(b => b?.id).filter(Boolean), [scene?.boards]);
  const activeFocusPin = useMemo(
    () => (state.focusPinId ? (unifiedPins.find(p => p.id === state.focusPinId) ?? null) : null),
    [state.focusPinId, unifiedPins],
  );
  const handleVerifyCompanionItem = usePinVerifyAutoDismiss({
    state, stateRef, activeFocusPin, handleVerifyItem, cancelPinHoverArm, setRestoreNotice, lastAnchorSigRef, dispatch,
    showTransientStatus, getLastError: () => changeSheet?.getLastError?.() || '',
  });
  const handleDismissCompanionItem = useCallback(item => dismissCompanionItem(item, {
    review, changeSheet, stateRef, activeFocusPin, shouldDismissAfterVerify: shouldDismissPinAfterVerify,
    onDismissPin: () => { cancelPinHoverArm(); setRestoreNotice(null); lastAnchorSigRef.current = ''; dispatch({ type: 'DISMISS' }); },
    onFallbackVerify: handleVerifyCompanionItem,
  }), [review, changeSheet, activeFocusPin, cancelPinHoverArm, handleVerifyCompanionItem]);
  const activeFocusItems = activeFocusPin?.items ?? [];
  const visibleParkedFreeDrafts = useMemo(() => (
    !parkedFreeDrafts.length ? [] : (current?.id ? parkedFreeDrafts.filter(e => !e.sceneId || e.sceneId === current.id) : parkedFreeDrafts)
  ), [parkedFreeDrafts, current?.id]);
  const pendingParkedTextRef = useRef(new Map());
  const flushPendingParkedText = useCallback(() => {
    for (const [id, val] of pendingParkedTextRef.current.entries()) review?.updateParkedDraftText?.(id, val);
    pendingParkedTextRef.current.clear();
  }, [review]);
  const activeDraftInitialText = review?.draft?.type === 'add' ? (review.draft.text ?? '') : '';
  const handleChangeDraftText = useCallback(nextText => {
    if (review?.draft?.type !== 'add') return;
    if (typeof review.syncDraftText === 'function') review.syncDraftText(review.draft.id, nextText);
    else review.setContent?.(nextText);
  }, [review]);
  const handleChangeFreeDraftText = useCallback((id, nextText) => { if (id) pendingParkedTextRef.current.set(id, nextText); }, []);

  const expandedPinId = (
    state.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && state.focusPinId
    && (state.phase === COMPANION_STATES.SESSION_CARD || state.phase === COMPANION_STATES.COMPOSER || state.phase === COMPANION_STATES.HOVER_LEAVING)
  ) ? state.focusPinId : null;

  const handleExpandPinToSessionCard = useCallback(({ currentDraftText = '', side = null } = {}) => {
    const cur = stateRef.current;
    if (cur.anchor?.freeCanvas || cur.anchor?.parkedBoardDraft) {
      flushPendingParkedText();
      dispatch({ type: 'OPEN_SESSION_CARD', anchor: { ...cur.anchor, draftText: currentDraftText }, pinId: cur.focusPinId, locked: true, side });
      return;
    }
    if (activeFocusPin) handlePinInteraction('click', activeFocusPin, cur.anchor?.point ?? { x: 640, y: 360 }, true, { side });
  }, [activeFocusPin, handlePinInteraction, flushPendingParkedText]);

  const parkedDraftHandlers = useMemo(() => (
    (canCollaborateAgent && !isPublicReview)
      ? { expandedPinId, morphedPinId: expandedPinId, onPointerDown: cancelPinHoverArm, onHover: hoverBoardDraft, onLeave: leaveFreeCanvasDraft, onClick: clickBoardDraft }
      : null
  ), [canCollaborateAgent, isPublicReview, expandedPinId, cancelPinHoverArm, hoverBoardDraft, leaveFreeCanvasDraft, clickBoardDraft]);
  const showWorldPins = Boolean(canCollaborateAgent && !isPublicReview && canvasActive && overlays);
  const worldPinLayer = useMemo(() => (
    (canCollaborateAgent && !isPublicReview) ? (
      <WorldAvatarPinLayer
        visible={showWorldPins} anchorStore={anchorStore} cameraStore={cameraStore} bridges={bridges}
        planeRect={cachedPlaneRect} leftPanelRight={leftPanelRight} pins={unifiedPins} suppressedBoardIds={suppressedBoardIds}
        activePinId={state.focusPinId} expandedPinId={expandedPinId} morphedPinId={expandedPinId} authorProfile={review?.authorProfile}
        onPointerDownPin={cancelPinHoverArm} onHoverPin={handleHoverPin} onLeavePin={handlePinLeave} onClickPin={handleClickPin}
        freeCanvasDraft={freeCanvasDraft} parkedFreeDrafts={visibleParkedFreeDrafts}
        onResumeFreeDraft={resumeFreeCanvasDraft} onHoverFreeDraft={hoverFreeCanvasDraft} onLeaveFreeDraft={leaveFreeCanvasDraft}
      />
    ) : null
  ), [
    canCollaborateAgent, isPublicReview, showWorldPins, anchorStore, cameraStore, bridges, cachedPlaneRect,
    leftPanelRight, unifiedPins, suppressedBoardIds, state.focusPinId, expandedPinId, review?.authorProfile,
    cancelPinHoverArm, handleHoverPin, handlePinLeave, handleClickPin, freeCanvasDraft, visibleParkedFreeDrafts,
    resumeFreeCanvasDraft, hoverFreeCanvasDraft, leaveFreeCanvasDraft,
  ]);

  useEffect(() => {
    if (!voice?.setHotwordsContextProvider) return undefined;
    voice.setHotwordsContextProvider(() => ({
      sceneTitle: current?.title ?? '', visibleBoardTitles: (scene?.boards ?? []).map(b => b?.title).filter(Boolean),
      selectedText: styles?.element?.text ?? '', activeBotNames: mergedAgents.map(a => a?.displayName || a?.name).filter(Boolean),
      sessionNames: activeAgents.map(a => a?.sessionTitle || a?.name).filter(Boolean),
    }));
    return () => voice.setHotwordsContextProvider(null);
  }, [voice, current?.title, scene?.boards, styles?.element?.text, mergedAgents, activeAgents]);

  const overlay = (canCollaborateAgent && !isPublicReview) ? (
    <CompanionEntryPortal
      state={state} dispatch={dispatch} sceneId={current?.id} sceneTitle={current?.title} sceneBoardIds={sceneBoardIds}
      connected={connected} canCollaborateAgent={canCollaborateAgent} agents={mergedAgents} activeAgents={activeAgents}
      targetAgent={effectiveSelectedBot ?? sceneBoundAgent ?? targetAgent} selectedBot={effectiveSelectedBot} authorProfile={review?.authorProfile} isSceneWorking={isSceneWorking} launchState={agentLaunch}
      storage={storage} changeItems={changeSheet?.state?.items ?? []} focusItems={activeFocusItems}
      focusPin={activeFocusPin} anchorStore={anchorStore} cameraStore={cameraStore} bridges={bridges}
      voice={voice} promptVoiceResult={promptVoiceResult} restoreNotice={restoreNotice}
      lastPointerPoint={lastPointerPoint} layoutVersion={layoutVersion} layoutSnapshot={layoutSnapshot}
      initialDraftText={activeDraftInitialText} onChangeDraftText={handleChangeDraftText}
      onChangeFreeDraftText={handleChangeFreeDraftText} onDeleteDraftPin={handleDeleteDraftPin}
      onExpandPinToSessionCard={handleExpandPinToSessionCard}
      onSelectBot={handleSelectBot}
      onSelectSession={agent => handleSelectSessionTarget(agent, state.anchor?.boardId ?? selectedBoardIds[0] ?? null)}
      onConfirmLaunch={agentLaunch?.launchSession ? async cfg => {
        const targetBoardId = state.anchor?.boardId ?? selectedBoardIds[0] ?? null;
        const res = await agentLaunch.launchSession({ ...cfg, boardId: targetBoardId, groupId: current?.id && !String(current.id).startsWith(':') ? current.id : null, groupTitle: current?.title ?? null });
        if (res?.ok) { setPreferSessionTarget(true); setSelectedBot(null); handleLaunchedSession?.(res, targetBoardId); }
        return res;
      } : null}
      onSubmitPrompt={handleSubmitPrompt}
      onDismissSceneEntry={dismissSceneEntry} onDismissExpandIntent={expandBoard?.clearIntent}
      onOutsideDismiss={() => {
        flushPendingParkedText();
        if (syncInputsRef.current) outsideDismissSigRef.current = companionAnchorSignature(measureDomAnchor(syncInputsRef.current));
      }}
      onDismissCommentDraft={draftText => {
        cancelPinHoverArm(); lastAnchorSigRef.current = ''; autoExpandedKeyRef.current = '';
        if (review?.draft?.type === 'add') (typeof review.closeDraft === 'function' ? review.closeDraft({ text: draftText }) : review.leave?.());
        else review?.dismissExpanded?.();
      }}
      onSendFollowUp={(text, opts = {}) => handleSubmitPrompt({ text, skills: opts?.skills ?? [], preferredMcps: opts?.preferredMcps ?? [], targetAgentId: opts?.targetAgentId ?? null, anchor: state.anchor, pendingStyleItemIds: opts?.pendingStyleItemIds ?? state.pendingStyleItemIds ?? [], onError: opts?.onError ?? null })}
      onRestoreAnchor={item => { void executeRestoreAnchor(item); }} onVerifyItem={handleVerifyCompanionItem} onDismissItem={handleDismissCompanionItem}
      onUndoPendingStyles={handleUndoPendingStyles}
    />
  ) : null;

  return { worldPinLayer, parkedDraftHandlers, overlay, unifiedPins, openFreeCanvasChat, focusChangeItem, handleResumeInterruptedBoard, handlePromptVoiceResult, activateSceneEntry, dismissSceneEntry, handleSubmitPrompt, sceneBoundAgent, promptVoiceResult, selectedBot: effectiveSelectedBot, handleSelectBot, handleSelectSession: handleSelectSessionTarget };
}
