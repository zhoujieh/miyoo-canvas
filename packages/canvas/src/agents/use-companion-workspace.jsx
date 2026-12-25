import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { subscribeAllBridgeInspections } from '../board/board-bridge';
import { canvasAnchorStore } from '../canvas/canvas-anchor-store.mjs';
import { canvasCameraStore, worldToScreen } from '../canvas/canvas-camera-store.mjs';
import { waitForFrame } from '../review/canvas-review';
import { markerCameraShift } from '../review/review-geometry.mjs';
import { uploadAnchorCrop } from '../review/anchor-crop-uploader.mjs';
import { WorldAvatarPinLayer, clearDoneStyleRulesOnBridges, undoPendingStyleItems } from '../review/world-avatar-pins';
import { buildAnchorRestoreHint, deriveUnifiedAvatarPins } from '../review/unified-avatar-pin-model.mjs';
import { HOVER_PREVIEW_LEAVE_DELAY_MS, resolvePinMatrixInteraction } from '../review/pin-interaction-matrix.mjs';
import { PinHoverPreviewPortal, usePinHoverPreview } from '../review/pin-hover-preview';
import { selectElementDeliverableItemIds } from '../workspace/agent-selection-model.mjs';
import { CompanionEntryPortal } from './companion-entry';
import { companionStreamStore, useCompanionStreamStore } from './companion-stream-store.mjs';
import {
  COMPANION_ANCHOR_KINDS, COMPANION_STATES,
  bindCompanionPointerTracker, buildFreeCanvasPromptPayload, createCompanionEntryState, ensureAnchorCropAttached,
  reduceCompanionEntry, resolveChangeItemLocateAction, resolveRestoreTrustDomain,
} from './companion-entry-model.mjs';
import {
  companionAnchorSignature, companionLayoutSnapshotSignature,
  measureCompanionLayoutSnapshot, measureDomAnchor, measureSceneNavItemRect,
  observeWorkspaceChrome, projectWorldPointToScreen, shouldSyncCompanionAnchor,
} from './companion-anchor-dom.mjs';

export { buildFreeCanvasPromptPayload, ensureAnchorCropAttached, resolveChangeItemLocateAction, resolveRestoreTrustDomain, undoPendingStyleItems };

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
  if (!frame?.ready) frame = await waitForFrameImpl(bridges, boardId);
  if (!frame?.ready) return { ok: false, located: false };

  const previousKey = frame.documentKey;
  const first = await frame.request(BRIDGE_COMMANDS.RESTORE_ANCHOR_V2, {
    anchor,
    request: Date.now(),
    trustDomain,
  });
  if (first?.located) return { ok: true, located: true, result: first };
  if (first?.navigating) {
    const nextFrame = await waitForFrameImpl(bridges, boardId, targetRoute, previousKey);
    if (!nextFrame?.ready) return { ok: false, located: false, navigating: true };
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
 * 工作区随行 MiYoo AI 入口 + 世界锚点层统一头像钉 + 评论权限升级 + 属性落气泡编排 Hook。
 */
export function useCompanionWorkspace({
  canvasActive = true, overlays = true, connected = true, canCollaborateAgent = true, isPublicReview = false,
  mode = 'preview', current, scene, model, bridges, styles, review, changeSheet, mergedAgents = [],
  activeAgents = [], suppressedBoardIds = null, targetAgent = null, agentLaunch = null, storage = null,
  voice = null, selectedBoardIds = [], selectedSection = null, editingSceneId = null, isSceneWorking = false,
  settledSceneIds = null, dispatchTargetItems, handleSelectTargetAgent, handleLaunchedSession, handleVerifyItem,
  locateBoard, cameraControlRef = null, showTransientStatus,
  anchorStore = canvasAnchorStore, cameraStore = canvasCameraStore,
}) {
  const [state, dispatch] = useReducer(reduceCompanionEntry, undefined, createCompanionEntryState);
  const [restoreNotice, setRestoreNotice] = useState(null);
  const [recentlyCreatedSceneId, setRecentlyCreatedSceneId] = useState(null);
  const [sceneEntryVisible, setSceneEntryVisible] = useState(false);
  const [promptVoiceResult, setPromptVoiceResult] = useState(null);
  const [lastPointerPoint, setLastPointerPoint] = useState(null);
  const [layoutVersion, setLayoutVersion] = useState(0);
  const [layoutSnapshot, setLayoutSnapshot] = useState(null);
  const askUserQueue = useCompanionStreamStore(s => s.askUserQueue, companionStreamStore);
  const turnsByScene = useCompanionStreamStore(s => s.turnsByScene, companionStreamStore);
  const streamingByTurn = useCompanionStreamStore(s => s.streamingByTurn, companionStreamStore);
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
  const freeDraftLeaveTimerRef = useRef(null);
  const pinPreviewRef = useRef(null);
  const freeCanvasDraft = review?.draft?.targetKind === 'free-canvas' ? review.draft : null;
  const parkedFreeDrafts = useMemo(
    () => (review?.parked ?? []).filter(entry => entry?.targetKind === 'free-canvas'),
    [review?.parked],
  );
  const freeCanvasDraftRef = useRef(null);
  freeCanvasDraftRef.current = freeCanvasDraft;
  useEffect(() => () => clearTimeout(freeDraftLeaveTimerRef.current), []);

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

  // 主动落点（pointerdown）及空格平移松手/松空格时更新 lastPointerPoint，严禁普通 pointermove 改写导致 hover 逃跑
  useEffect(() => {
    if (!canCollaborateAgent || typeof window === 'undefined') return undefined;
    return bindCompanionPointerTracker({
      getState: () => stateRef.current,
      onCommitPoint: (pt, meta) => { setLastPointerPoint(pt); if (meta?.fromSpacePan) setLayoutVersion(v => v + 1); },
    });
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
    return subscribeAllBridgeInspections(bridges, (_boardId, _frame, message) => {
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
    lastAnchorSigRef.current = '';
    setSceneEntryVisible(true);
  }, [current?.id]);

  const dismissSceneEntry = useCallback(() => {
    const curAnchor = stateRef.current?.anchor;
    if (curAnchor?.kind === COMPANION_ANCHOR_KINDS.PIN) return false;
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
    changeItems: changeSheet?.state?.items ?? [], changeBatches: changeSheet?.state?.batches ?? [],
    annotations: review?.stored ?? [], sectionIds,
    activeAgents, suppressedBoardIds, askUserQueue, currentSceneId: current?.id ?? null, isPublicReview,
  }), [changeSheet?.state?.items, changeSheet?.state?.batches, review?.stored, sectionIds, activeAgents, suppressedBoardIds, askUserQueue, current?.id, isPublicReview]);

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
    styles, review, freeCanvasDraft, hasActiveElementPin, bridges, recentlyCreatedSceneId, sceneEntryVisible,
    canCollaborateAgent, mode, anchorStore, cameraStore, planeRect: cachedPlaneRect,
  };

  useEffect(() => {
    if (mode !== 'comment' && review?.draft?.targetKind === 'free-canvas') review.closeDraft?.();
  }, [mode, review]);

  const openFreeCanvasChat = useCallback(({ worldPoint = null, clientPoint = null } = {}) => {
    if (!canCollaborateAgent || isPublicReview || (!worldPoint && !clientPoint)) return;
    clearTimeout(freeDraftLeaveTimerRef.current);
    const roundedWorld = worldPoint ? { x: Math.round(worldPoint.x), y: Math.round(worldPoint.y) } : null;
    const roundedClient = clientPoint ? { x: Math.round(clientPoint.x), y: Math.round(clientPoint.y) } : null;
    review?.openFreeDraft?.({ worldPoint: roundedWorld, clientPoint: roundedClient, sceneId: current?.id ?? ':overview' });
    if (typeof document === 'undefined') return;
    const plane = cameraStore?.getPlane?.() ?? document.querySelector('.canvas-plane');
    const bounds = planeRectRef.current ?? plane?.getBoundingClientRect?.();
    const screenPt = roundedClient
      ?? (roundedWorld && bounds ? worldToScreen(roundedWorld, cameraStore?.getSnapshot?.(), bounds) : null)
      ?? projectWorldPointToScreen(roundedWorld, plane);
    if (!bounds || bounds.width <= 0 || bounds.height <= 0 || !screenPt || !Number.isFinite(screenPt.x) || !Number.isFinite(screenPt.y)) return;
    const { dx, dy } = markerCameraShift(screenPt, bounds);
    if (dx || dy) {
      dispatch({ type: 'GESTURE_START' });
      (cameraControlRef?.current?.positionMarker ?? cameraControlRef?.current?.pan)?.(dx, dy);
    }
  }, [canCollaborateAgent, isPublicReview, review, current?.id, cameraControlRef, cameraStore]);

  const resumeFreeCanvasDraft = useCallback((entry, screenPoint = null) => {
    if (!entry?.id || !canCollaborateAgent || isPublicReview) return;
    clearTimeout(freeDraftLeaveTimerRef.current);
    pinPreviewRef.current?.clearPreview?.();
    const bounds = planeRectRef.current ?? cameraStore?.getPlane?.()?.getBoundingClientRect?.();
    const projected = entry.worldPoint && bounds ? worldToScreen(entry.worldPoint, cameraStore?.getSnapshot?.(), bounds) : null;
    const pt = screenPoint ?? projected ?? entry.clientPoint ?? (Number.isFinite(entry.x) && Number.isFinite(entry.y) ? { x: entry.x, y: entry.y } : { x: 640, y: 360 });
    const pinAnchor = {
      kind: COMPANION_ANCHOR_KINDS.PIN, sceneId: entry.sceneId ?? current?.id ?? null, boardId: null,
      freeCanvas: true, draftId: entry.id, draftText: String(entry.text ?? entry.draftText ?? ''),
      worldPoint: entry.worldPoint ?? null, point: { x: Math.round(pt.x), y: Math.round(pt.y) },
    };
    setRestoreNotice(null); lastAnchorSigRef.current = ''; autoExpandedKeyRef.current = '';
    dispatch({ type: 'OPEN_SESSION_CARD', anchor: pinAnchor, pinId: entry.id, locked: true, styleSummary: null, styleDiffs: [], pendingStyleItemIds: [] });
  }, [canCollaborateAgent, isPublicReview, cameraStore, current?.id]);

  const hoverFreeCanvasDraft = useCallback((entry, screenPoint = null) => {
    pinPreviewRef.current?.showParkedFreePreview?.(entry, screenPoint);
  }, []);

  const enterFreeCanvasDraft = useCallback(() => {
    clearTimeout(freeDraftLeaveTimerRef.current);
    pinPreviewRef.current?.cancelLeave?.();
  }, []);
  const lockFreeCanvasDraft = useCallback(() => {
    clearTimeout(freeDraftLeaveTimerRef.current);
    pinPreviewRef.current?.clearPreview?.();
    review?.lockFreeDraft?.();
  }, [review]);
  const leaveFreeCanvasDraft = useCallback((_entry = null, event = null) => {
    pinPreviewRef.current?.scheduleLeave?.(event);
    clearTimeout(freeDraftLeaveTimerRef.current);
    freeDraftLeaveTimerRef.current = setTimeout(() => {
      const cur = freeCanvasDraftRef.current;
      if (!cur?.hoverPreview) return;
      review?.dismissFreeDraftHover?.();
      lastAnchorSigRef.current = ''; autoExpandedKeyRef.current = '';
      dispatch({ type: 'DISMISS', hideCompletely: true });
    }, HOVER_PREVIEW_LEAVE_DELAY_MS);
  }, [review]);

  // 稳定化锚点同步（纯代数投影 + 签名防抖，仅在目标或坐标变化时派发一次，彻底规避 React #185）
  const syncAnchor = useCallback(() => {
    const curState = stateRef.current;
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
    // 收起 PIN 浮层或状态回落 HIDDEN 时强制清空旧签名，确保底层选区/场景对应的随行 AI 悬浮球立即恢复
    if (curState.phase === COMPANION_STATES.HIDDEN && !curState.anchor && !curState.gestureSuppressed && nextSig) {
      lastAnchorSigRef.current = '';
    }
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

  // 统一壳层 ResizeObserver + cameraStore/anchorStore 订阅（相机平移/缩放期 0 次 DOM 扫描与 0 次无谓重渲染）
  useEffect(() => {
    if (!canCollaborateAgent || !canvasActive || isPublicReview || typeof document === 'undefined') return undefined;
    const plane = cameraStore?.getPlane?.() ?? document.querySelector('.canvas-plane');
    if (!plane) return undefined;
    return observeWorkspaceChrome({
      plane,
      cameraStore,
      anchorStore,
      bridges,
      getAnchor: () => stateRef.current.anchor,
      onGestureChange: busy => {
        const cur = stateRef.current;
        if (busy) {
          if (cur.phase !== COMPANION_STATES.HIDDEN || cur.anchor) dispatch({ type: 'GESTURE_START' });
          return;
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
    freeDraftId, recentlyCreatedSceneId, sceneEntryVisible, state.focusPinId,
  ]);

  // 进入场景或绑定会话变化时即静默预热历史轮次，确保点击气泡展开 Chat 首帧同帧定高（严禁先挂空壳再异步撑高）
  useEffect(() => {
    if (isPublicReview || !canCollaborateAgent || !canvasActive || !current?.id) return;
    if (!sceneBoundAgent?.agentId && !sceneBoundAgent?.sessionId) return;
    void companionStreamStore.loadSceneThreads({
      sceneId: current.id,
      agentId: sceneBoundAgent?.agentId ?? null,
      sessionId: sceneBoundAgent?.sessionId ?? null,
      isPublicReview,
    });
  }, [canvasActive, current?.id, sceneBoundAgent?.agentId, sceneBoundAgent?.sessionId, canCollaborateAgent, isPublicReview]);

  useEffect(() => {
    if (isPublicReview || !canCollaborateAgent) return;
    if (state.phase !== COMPANION_STATES.SESSION_CARD) return;
    const anchorId = state.anchor?.anchorId ?? null;
    const isScopedPin = Boolean(state.focusTurnId || anchorId);
    void companionStreamStore.loadSceneThreads({
      sceneId: current?.id,
      agentId: sceneBoundAgent?.agentId ?? null,
      sessionId: isScopedPin ? null : (sceneBoundAgent?.sessionId ?? null),
      turnId: state.focusTurnId ?? null,
      anchorId,
      isPublicReview,
    });
  }, [state.phase, state.focusTurnId, state.anchor?.anchorId, current?.id, sceneBoundAgent?.agentId, sceneBoundAgent?.sessionId, canCollaborateAgent, isPublicReview]);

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
      if (outcome.located) { setRestoreNotice(null); return true; }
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
    const currentRoute = pin.sceneId ? (bridges?.get?.(pin.sceneId)?.state?.route ?? null) : null;
    const plan = resolvePinMatrixInteraction({
      eventType, pin, isPublicReview, canCollaborateAgent, currentRoute, anchorVisible,
    });
    if (plan.openHoverPreview) {
      pinPreviewRef.current?.showPinPreview?.(pin, screenPoint, anchorVisible);
      // Hover 气泡时顺带预热该气泡关联会话轮次，点击瞬间直接同帧满高渲染（查询参数与点击保持完全一致，绝不因 sessionId 过滤丢历史轮次）
      if (!isPublicReview && canCollaborateAgent && current?.id) {
        const snap = companionStreamStore.getSnapshot();
        const existingTurns = snap.turnsByScene?.[current.id] ?? [];
        const targetTurnId = plan.scrollToTurnId ?? pin.turnId ?? null;
        const needTurnFetch = Boolean(targetTurnId && !existingTurns.some(t => t?.turnId === targetTurnId));
        const needAnchorFetch = Boolean(pin.anchorId && !existingTurns.some(t => t?.anchorId === pin.anchorId || (Array.isArray(t?.anchorIds) && t.anchorIds.includes(pin.anchorId))));
        if (!existingTurns.length || needTurnFetch || needAnchorFetch) {
          void companionStreamStore.loadSceneThreads({
            sceneId: current.id,
            agentId: pin.agentId ?? sceneBoundAgent?.agentId ?? null,
            turnId: needTurnFetch ? targetTurnId : null,
            anchorId: pin.anchorId ?? null,
            isPublicReview,
          });
        }
      }
      return;
    }
    pinPreviewRef.current?.clearPreview?.();
    lastAnchorSigRef.current = '';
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
      normalizedPoint: pin.point ?? pin.anchor?.element?.point ?? null,
      point: screenPoint,
    };
    if (!plan.openSessionCard) return;
    setRestoreNotice(plan.fallbackHint);
    dispatch({
      type: 'OPEN_SESSION_CARD', anchor: pinAnchor, turnId: plan.scrollToTurnId, pinId: pin.id, locked: true,
      styleSummary: plan.styleSummary, styleDiffs: plan.styleDiffs, pendingStyleItemIds: plan.pendingStyleItemIds,
    });
    void companionStreamStore.loadSceneThreads({
      sceneId: current?.id, agentId: pin.agentId ?? sceneBoundAgent?.agentId ?? null,
      turnId: plan.scrollToTurnId, anchorId: pin.anchorId, isPublicReview,
    });
    if (plan.shouldRestoreAnchor) void executeRestoreAnchor(pin, { boardId: pin.sceneId, route: pin.route });
  }, [bridges, model?.boards, isPublicReview, canCollaborateAgent, current?.id, sceneBoundAgent?.agentId, executeRestoreAnchor]);

  const handleHoverPin = useCallback((pin, screenPoint, visible) => handlePinInteraction('hover', pin, screenPoint, visible), [handlePinInteraction]);
  const handleClickPin = useCallback((pin, screenPoint, visible) => handlePinInteraction('click', pin, screenPoint, visible), [handlePinInteraction]);
  const handlePinLeave = useCallback((_pin, _screenPoint, event) => { pinPreviewRef.current?.scheduleLeave?.(event); }, []);

  // 点击修改单中的任意条目时，直接通过 canvasAnchorStore 投影气泡并展开紧贴浮层
  const focusChangeItem = useCallback(item => {
    if (!canCollaborateAgent || !item) return;
    const pin = unifiedPins.find(p => p.items?.some(entry => entry.id === item.id));
    if (!pin) return;
    const projected = anchorStore?.projectPinToScreen?.(pin, cameraStore?.getSnapshot?.(), planeRectRef.current, bridges, {
      includeAvoidance: true,
      activeSceneOnly: true,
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
    text = '', skills = [], preferredMcps = [], targetAgentId = null, anchor = null, pendingStyleItemIds = [],
  }) => {
    if (!canCollaborateAgent) return false;
    const trimmed = String(text ?? '').trim();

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
      const ok = await dispatchTargetItems?.({
        itemIds: [created.id], boardId: null, refreshFirst: false,
        targetAgentId: targetAgentId ?? sceneBoundAgent?.agentId ?? targetAgent?.agentId ?? null,
      });
      clearTimeout(freeDraftLeaveTimerRef.current);
      review?.discardFreeDraft?.(anchor.draftId ?? null); lastAnchorSigRef.current = ''; autoExpandedKeyRef.current = '';
      return ok !== false || Boolean(created.id);
    }

    if (anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT && review?.submitDirect) {
      if (!trimmed) return false;
      const res = await review.submitDirect(trimmed, {
        targetAgentId: targetAgentId ?? sceneBoundAgent?.agentId ?? targetAgent?.agentId ?? null,
        skills, preferredMcps,
      });
      if (res?.ok !== false) { lastAnchorSigRef.current = ''; autoExpandedKeyRef.current = ''; }
      return Boolean(res?.ok !== false);
    }

    const hasExplicitNullBoard = anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && anchor.boardId === null;
    const boardId = hasExplicitNullBoard ? null : (anchor?.boardId ?? selectedBoardIds[0] ?? null);
    const isSectionTarget = anchor?.kind === COMPANION_ANCHOR_KINDS.SECTION;
    const isElementPin = anchor?.kind === COMPANION_ANCHOR_KINDS.PIN
      && Boolean(anchor?.selector || anchor?.anchorId || anchor?.anchor);
    const isElementTarget = anchor?.kind === COMPANION_ANCHOR_KINDS.ELEMENT || isElementPin;
    const targetType = isElementTarget ? 'element' : isSectionTarget ? 'section' : boardId ? 'board' : 'scene';

    const itemIds = [...(Array.isArray(pendingStyleItemIds) ? pendingStyleItemIds.filter(Boolean) : [])];
    if (isElementTarget && boardId && anchor?.selector && !itemIds.length) {
      await styles?.flush?.();
      const latestItems = changeSheet?.getLatestItems?.() ?? [];
      itemIds.push(...selectElementDeliverableItemIds({ items: latestItems, sceneId: boardId, selector: anchor.selector, route: anchor.route }));
    }

    if (!trimmed && itemIds.length > 0) {
      const ok = await dispatchTargetItems?.({
        itemIds, boardId, refreshFirst: false,
        targetAgentId: targetAgentId ?? sceneBoundAgent?.agentId ?? targetAgent?.agentId ?? null,
      });
      return Boolean(ok);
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
        sceneTitle: boardId ? (model?.boards?.get?.(boardId)?.title ?? null) : (current?.title ?? null),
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

    const ok = await dispatchTargetItems?.({
      itemIds, boardId, refreshFirst: false,
      targetAgentId: targetAgentId ?? sceneBoundAgent?.agentId ?? targetAgent?.agentId ?? null,
    });
    return Boolean(ok);
  }, [
    canCollaborateAgent, review, selectedBoardIds, styles, changeSheet, current?.id,
    current?.title, model?.boards, sceneBoundAgent, targetAgent, dispatchTargetItems, showTransientStatus,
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
    setRestoreNotice(null);
    pinPreviewRef.current?.clearPreview?.();
    lastAnchorSigRef.current = '';
    dispatch({ type: 'DISMISS' });
    return true;
  }, [canCollaborateAgent, changeSheet, styles, bridges, model?.boards, unifiedPins]);

  const sceneBoardIds = useMemo(() => (scene?.boards ?? []).map(b => b?.id).filter(Boolean), [scene?.boards]);
  const activeFocusPin = useMemo(
    () => (state.focusPinId ? (unifiedPins.find(p => p.id === state.focusPinId) ?? null) : null),
    [state.focusPinId, unifiedPins],
  );
  const activeFocusItems = activeFocusPin?.items ?? [];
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

  const showWorldPins = Boolean(canCollaborateAgent && !isPublicReview && canvasActive && overlays);
  const worldPinLayer = useMemo(() => (
    (canCollaborateAgent && !isPublicReview) ? (
      <WorldAvatarPinLayer
        visible={showWorldPins}
        anchorStore={anchorStore}
        cameraStore={cameraStore}
        bridges={bridges}
        planeRect={cachedPlaneRect}
        leftPanelRight={leftPanelRight}
        pins={unifiedPins}
        suppressedBoardIds={suppressedBoardIds}
        activePinId={state.focusPinId}
        expandedPinId={expandedPinId}
        authorProfile={review?.authorProfile}
        onHoverPin={handleHoverPin}
        onLeavePin={handlePinLeave}
        onClickPin={handleClickPin}
        freeCanvasDraft={freeCanvasDraft}
        parkedFreeDrafts={visibleParkedFreeDrafts}
        onResumeFreeDraft={resumeFreeCanvasDraft}
        onHoverFreeDraft={hoverFreeCanvasDraft}
        onEnterFreeDraft={enterFreeCanvasDraft}
        onLeaveFreeDraft={leaveFreeCanvasDraft}
        onLockFreeDraft={lockFreeCanvasDraft}
      />
    ) : null
  ), [
    canCollaborateAgent, isPublicReview, showWorldPins, anchorStore, cameraStore, bridges, cachedPlaneRect,
    leftPanelRight, unifiedPins, suppressedBoardIds, state.focusPinId, expandedPinId, review?.authorProfile,
    handleHoverPin, handlePinLeave, handleClickPin, freeCanvasDraft, visibleParkedFreeDrafts,
    resumeFreeCanvasDraft, hoverFreeCanvasDraft, enterFreeCanvasDraft, leaveFreeCanvasDraft, lockFreeCanvasDraft,
  ]);

  const pinPreview = usePinHoverPreview({
    canCollaborateAgent, isPublicReview, unifiedPins, expandedPinId,
    freeCanvasDraftId: freeCanvasDraft?.id ?? null,
    onClickPin: handleClickPin, onResumeFreeDraft: resumeFreeCanvasDraft,
  });
  pinPreviewRef.current = pinPreview;

  const overlay = (canCollaborateAgent && !isPublicReview) ? (
    <>
      <PinHoverPreviewPortal
        canCollaborateAgent={canCollaborateAgent} hovered={pinPreview.activeHovered}
        agents={mergedAgents} activeAgents={activeAgents} askUserQueue={askUserQueue}
        turnsByScene={turnsByScene} sceneId={current?.id} streamingByTurn={streamingByTurn}
        layoutSnapshot={layoutSnapshot} onEnterPreview={pinPreview.cancelLeave}
        onLeavePreview={pinPreview.scheduleLeave} onClickPreview={pinPreview.handleClickPreview}
      />
      <CompanionEntryPortal
        state={state} dispatch={dispatch} sceneId={current?.id} sceneTitle={current?.title} sceneBoardIds={sceneBoardIds}
        connected={connected} canCollaborateAgent={canCollaborateAgent} agents={mergedAgents}
        targetAgent={sceneBoundAgent ?? targetAgent} isSceneWorking={isSceneWorking} launchState={agentLaunch}
        storage={storage} changeItems={changeSheet?.state?.items ?? []} focusItems={activeFocusItems}
        focusPin={activeFocusPin} anchorStore={anchorStore} cameraStore={cameraStore} bridges={bridges}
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
        onSendFollowUp={(text, opts = {}) => handleSubmitPrompt({
          text, skills: opts?.skills ?? [], preferredMcps: opts?.preferredMcps ?? [],
          anchor: state.anchor, pendingStyleItemIds: opts?.pendingStyleItemIds ?? state.pendingStyleItemIds ?? [],
        })}
        onRestoreAnchor={item => { void executeRestoreAnchor(item); }} onVerifyItem={item => handleVerifyItem?.(item.id)}
        onUndoPendingStyles={handleUndoPendingStyles}
      />
    </>
  ) : null;

  return { worldPinLayer, overlay, unifiedPins, openFreeCanvasChat, focusChangeItem, handleResumeInterruptedBoard, handlePromptVoiceResult, activateSceneEntry, dismissSceneEntry };
}
