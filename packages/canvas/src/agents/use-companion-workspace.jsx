// @ts-check
import React, { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useSyncExternalStore } from 'react';
import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { subscribeAllBridgeInspections } from '../board/board-bridge';
import { canvasAnchorStore } from '../canvas/canvas-anchor-store.mjs';
import { canvasCameraStore, worldToScreen } from '../canvas/canvas-camera-store.mjs';
import { uploadAnchorCrop } from '../review/anchor-crop-uploader.mjs';
import { WorldAvatarPinLayer, undoPendingStyleItems } from '../review/world-avatar-pins';
import { deriveUnifiedAvatarPins } from '../review/unified-avatar-pin-model.mjs';
import { preferencesStore } from '../workspace/preferences.mjs';
import { CompanionEntryPortal, preloadCompanionSessionCard } from './companion-entry';
import { submitExpandBoardIntent } from '../flow/expand-board-intent.mjs';
import { useExpandBoardCompanionSync } from '../flow/use-expand-board';
import { buildSelectedBotDisplayAgent, dismissCompanionItem, useDefaultBotTarget, useTerminalBatchStreamSync } from './companion-inline-error';
import { companionStreamStore, useCompanionStreamStore } from './companion-stream-store.mjs';
import { submitCompanionPromptAction, usePinVerifyAutoDismiss } from './use-companion-pill-interaction';
import {
  COMPANION_ANCHOR_KINDS, COMPANION_STATES,
  bindCompanionPointerTracker, buildFreeCanvasPromptPayload, createCompanionEntryState, ensureAnchorCropAttached,
  isExpandedCompanionPhase, reduceCompanionEntry, resolveChangeItemLocateAction, resolveRestoreTrustDomain, shouldDismissPinAfterVerify,
} from './companion-entry-model.mjs';
import {
  companionAnchorSignature, companionLayoutSnapshotSignature,
  measureCompanionLayoutSnapshot, measureDomAnchor,
  observeWorkspaceChrome, resolveActiveTargetPinSuppression, shouldSyncCompanionAnchor,
} from './companion-anchor-dom.mjs';
import {
  buildHotwordsContext,
  collectModelEntityIds,
  computeCachedPlaneRect,
  createCompanionWorkspaceUiState,
  filterAnchorByCompanionPillEnabled,
  reduceCompanionWorkspaceUi,
  resolveSceneBoundAgent,
  resolveSceneEntryTransition,
} from './companion-workspace-model.mjs';
import { restoreAnchorWithCrossRouteReplay, useCompanionWorkspacePins } from './use-companion-workspace-pins';

/** @public */
export { buildFreeCanvasPromptPayload, ensureAnchorCropAttached, filterAnchorByCompanionPillEnabled, resolveChangeItemLocateAction, resolveRestoreTrustDomain, restoreAnchorWithCrossRouteReplay, undoPendingStyleItems };

const subscribeCompanionPillPref = (/** @type {() => void} */ listener) => (preferencesStore ? preferencesStore.subscribe(listener) : () => {});
const getCompanionPillEnabled = () => Boolean(preferencesStore?.getSnapshot?.()?.companionPillEnabled);

/**
 * 工作区随行 MiYoo AI 入口 + 世界锚点层统一头像钉 + 评论权限升级编排 Hook。
 * @param {any} params
 */
export function useCompanionWorkspace(/** @type {any} */ {
  canvasActive = true, overlays = true, connected = true, canCollaborateAgent = true, isPublicReview = false,
  mode = 'preview', current, scene, model, bridges, styles, review, changeSheet, mergedAgents = [],
  activeAgents = [], suppressedBoardIds = null, targetAgent = null, agentLaunch = null, storage = null,
  voice = null, selectedBoardIds = [], selectedSection = null, editingSceneId = null, isSceneWorking = false,
  suppressEmptySceneEntry = false, settledSceneIds = null, expandBoard = null,
  dispatchTargetItems, handleSelectTargetAgent, handleLaunchedSession, handleVerifyItem,
  locateBoard, cameraControlRef = null, showTransientStatus,
  anchorStore = canvasAnchorStore, cameraStore = canvasCameraStore,
}) {
  const [state, dispatch] = useReducer(reduceCompanionEntry, undefined, createCompanionEntryState);
  const [ui, dispatchUi] = useReducer(reduceCompanionWorkspaceUi, undefined, createCompanionWorkspaceUiState);
  const companionPillEnabled = useSyncExternalStore(subscribeCompanionPillPref, getCompanionPillEnabled, () => false);
  const companionPillEnabledRef = useRef(companionPillEnabled);
  companionPillEnabledRef.current = companionPillEnabled;
  const prevCompanionPillEnabledRef = useRef(companionPillEnabled);
  const setRestoreNotice = useCallback((/** @type {any} */ notice) => dispatchUi({ type: 'SET_RESTORE_NOTICE', notice }), []);

  const { defaultBot } = useDefaultBotTarget({ launchState: agentLaunch, storage, sceneId: current?.id ?? null });
  const effectiveSelectedBot = ui.preferSessionTarget ? null : (ui.selectedBot ?? defaultBot);
  const handleSelectBot = useCallback((/** @type {any} */ bot) => dispatchUi({ type: 'SELECT_BOT', bot: buildSelectedBotDisplayAgent(bot) }), []);
  const handleSelectSessionTarget = useCallback((/** @type {any} */ agent, /** @type {string | null} */ boardId = null) => {
    dispatchUi({ type: 'SELECT_SESSION_TARGET' });
    handleSelectTargetAgent?.(agent, boardId);
  }, [handleSelectTargetAgent]);

  const askUserQueue = useCompanionStreamStore(s => s.askUserQueue);
  const prevEditingSceneRef = useRef(editingSceneId);
  const prevSceneIdRef = useRef(current?.id ?? null);
  const prevWorkingRef = useRef({ sceneId: current?.id ?? null, working: isSceneWorking });
  const voiceNonceRef = useRef(0);
  const uploadedCropsRef = useRef(/** @type {Set<any>} */ (new Set()));
  const stateRef = useRef(state); stateRef.current = state;
  const lastAnchorSigRef = useRef('');
  const lastLayoutSigRef = useRef('');
  const autoExpandedKeyRef = useRef('');
  const syncInputsRef = useRef(/** @type {any} */ (null));
  const syncAnchorRef = useRef(/** @type {(() => void) | null} */ (null));
  const planeRectRef = useRef(/** @type {any} */ (null));
  const pointerTrackerRef = useRef(/** @type {any} */ (null));
  const pendingPointerRef = useRef(/** @type {{ x: number, y: number } | null} */ (null));
  const outsideDismissSigRef = useRef(/** @type {string | null} */ (null));
  const parkedDraftsRef = useRef(/** @type {any[]} */ ([]));
  parkedDraftsRef.current = review?.parked ?? [];
  const pendingParkedTextRef = useRef(/** @type {Map<any, any>} */ (new Map()));

  const freeCanvasDraft = review?.draft?.targetKind === 'free-canvas' ? review.draft : null;
  const parkedFreeDrafts = useMemo(
    () => (review?.parked ?? []).filter((/** @type {any} */ entry) => entry?.targetKind === 'free-canvas'),
    [review?.parked],
  );
  const cachedPlaneRect = useMemo(() => computeCachedPlaneRect(ui.layoutSnapshot), [ui.layoutSnapshot]);
  planeRectRef.current = cachedPlaneRect;
  const leftPanelRight = Math.round(ui.layoutSnapshot?.chromeRects?.leftPanelRect?.right ?? 0);

  const commitLayoutSnapshot = useCallback((/** @type {any} */ nextSnapshot) => {
    if (!nextSnapshot) return;
    const sig = companionLayoutSnapshotSignature(nextSnapshot);
    if (sig === lastLayoutSigRef.current) return;
    lastLayoutSigRef.current = sig;
    dispatchUi({ type: 'SET_LAYOUT_SNAPSHOT', snapshot: nextSnapshot });
  }, []);

  useEffect(() => {
    if (!canCollaborateAgent || typeof window === 'undefined') return undefined;
    const tracker = bindCompanionPointerTracker({
      getState: () => stateRef.current,
      onCommitPoint: (/** @type {any} */ pt, /** @type {any} */ meta) => {
        if (meta?.fromSpacePan) {
          outsideDismissSigRef.current = null;
          pendingPointerRef.current = pt;
          dispatchUi({ type: 'COMMIT_SPACE_PAN_POINT', point: pt });
          return;
        }
        if (meta?.eventType === 'pointerdown') {
          pendingPointerRef.current = pt;
          return;
        }
        if (meta?.eventType === 'click') {
          outsideDismissSigRef.current = null;
          if (!isExpandedCompanionPhase(stateRef.current.phase)) {
            if (stateRef.current.anchor) {
              pendingPointerRef.current = pt;
              dispatchUi({ type: 'SET_POINTER_POINT', point: pt });
            } else {
              startTransition(() => {
                syncAnchorRef.current?.();
              });
            }
          }
        }
      },
    });
    pointerTrackerRef.current = tracker;
    return () => { pointerTrackerRef.current = null; tracker(); };
  }, [canCollaborateAgent]);

  const sceneBoundAgent = useMemo(
    () => resolveSceneBoundAgent({ sceneId: current?.id, targetAgent, mergedAgents, selectedBoardIds }),
    [current?.id, targetAgent, mergedAgents, selectedBoardIds],
  );

  useEffect(() => {
    if (!canCollaborateAgent || isPublicReview) return;
    void companionStreamStore.prewarmCapabilities({ isPublicReview: false });
    void preloadCompanionSessionCard().catch((/** @type {unknown} */ err) => {
      console.debug?.('[companion] 预热会话卡失败', err);
    });
  }, [canCollaborateAgent, isPublicReview]);

  useEffect(() => {
    if (!bridges || isPublicReview) return undefined;
    return subscribeAllBridgeInspections(bridges, (/** @type {string} */ boardId, /** @type {any} */ _frame, /** @type {any} */ message) => {
      if (message?.type === BRIDGE_PAGE_TYPES.CANVAS_POINTER) {
        const pt = { x: message.x, y: message.y };
        pointerTrackerRef.current?.setLatestCursor?.(pt);
        const cur = stateRef.current;
        if (message.phase === 'down') {
          pendingPointerRef.current = pt;
          if (isExpandedCompanionPhase(cur.phase) && cur.anchor?.kind !== COMPANION_ANCHOR_KINDS.COMMENT_DRAFT) {
            const isPin = cur.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN;
            if (!isPin && syncInputsRef.current) outsideDismissSigRef.current = companionAnchorSignature(filterAnchorByCompanionPillEnabled(measureDomAnchor(syncInputsRef.current), companionPillEnabledRef.current));
            dispatch({ type: 'DISMISS', hideCompletely: !isPin });
          }
          return;
        }
        outsideDismissSigRef.current = null;
        if (!isExpandedCompanionPhase(cur.phase)) {
          if (cur.anchor) {
            pendingPointerRef.current = pt;
            dispatchUi({ type: 'SET_POINTER_POINT', point: pt });
          } else {
            lastAnchorSigRef.current = '';
            syncAnchorRef.current?.();
          }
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
          pendingPointerRef.current = rounded;
          dispatchUi({ type: 'SET_POINTER_POINT', point: rounded });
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
    const transition = resolveSceneEntryTransition({
      prevEditing: prevEditingSceneRef.current,
      editingSceneId,
      prevSceneId: prevSceneIdRef.current,
      currentSceneId: current?.id ?? null,
      prevWorking: prevWorkingRef.current,
      isSceneWorking,
      settledSceneIds,
    });
    prevEditingSceneRef.current = editingSceneId;
    prevSceneIdRef.current = current?.id ?? null;
    prevWorkingRef.current = { sceneId: current?.id ?? null, working: isSceneWorking };
    dispatchUi({ type: 'APPLY_SCENE_ENTRY_TRANSITION', ...transition });
  }, [editingSceneId, current?.id, isSceneWorking, settledSceneIds]);

  const activateSceneEntry = useCallback((/** @type {string | null} */ sceneId) => {
    if (!companionPillEnabledRef.current) return;
    const sid = sceneId ?? current?.id ?? null;
    if (!sid || String(sid).startsWith(':')) return;
    lastAnchorSigRef.current = '';
    dispatchUi({ type: 'SET_SCENE_ENTRY_VISIBLE', visible: true });
  }, [current?.id]);

  const dismissSceneEntry = useCallback(() => {
    const curAnchor = stateRef.current?.anchor;
    if (curAnchor?.kind === COMPANION_ANCHOR_KINDS.PIN) return false;
    const isSceneAnchor = curAnchor?.kind === COMPANION_ANCHOR_KINDS.EMPTY_SCENE || curAnchor?.kind === COMPANION_ANCHOR_KINDS.SCENE_CREATED;
    if (!ui.sceneEntryVisible && !isSceneAnchor) return false;
    dispatchUi({ type: 'APPLY_SCENE_ENTRY_TRANSITION', sceneEntryVisible: false, recentlyCreatedSceneId: null });
    lastAnchorSigRef.current = '';
    if (isSceneAnchor) dispatch({ type: 'DISMISS', hideCompletely: true });
    return true;
  }, [ui.sceneEntryVisible]);

  const { sectionIds, boardIds, sceneGroupIds } = useMemo(() => collectModelEntityIds(model), [model]);
  const unifiedPins = useMemo(() => deriveUnifiedAvatarPins({
    changeItems: changeSheet?.state?.items ?? [], changeBatches: changeSheet?.state?.batches ?? [],
    annotations: review?.stored ?? [], sectionIds, boardIds, sceneGroupIds,
    activeAgents, suppressedBoardIds, askUserQueue, currentSceneId: current?.id ?? null, isPublicReview,
  }), [changeSheet?.state?.items, changeSheet?.state?.batches, review?.stored, sectionIds, boardIds, sceneGroupIds, activeAgents, suppressedBoardIds, askUserQueue, current?.id, isPublicReview]);

  const {
    hasActiveElementPin, hasActiveElementBoardPin, hasActiveSectionPin, hasActiveBoardPin, hasActiveScenePin,
  } = useMemo(() => resolveActiveTargetPinSuppression({
    unifiedPins, currentSceneId: current?.id ?? null, selectedBoardIds, selectedSection, styles,
  }), [unifiedPins, current?.id, selectedBoardIds, selectedSection, styles]);

  syncInputsRef.current = {
    currentSceneId: current?.id ?? null, sceneBoards: scene?.boards ?? [], selectedBoardIds, selectedSection,
    styles, review, freeCanvasDraft, hasActiveElementPin, hasActiveElementBoardPin, hasActiveSectionPin, hasActiveBoardPin, hasActiveScenePin,
    bridges, recentlyCreatedSceneId: ui.recentlyCreatedSceneId, sceneEntryVisible: ui.sceneEntryVisible, suppressEmptySceneEntry,
    canCollaborateAgent, mode, anchorStore, cameraStore, planeRect: cachedPlaneRect,
  };

  const reviewDraftTargetKind = review?.draft?.targetKind, closeReviewDraft = review?.closeDraft;
  useEffect(() => { if (mode !== 'comment' && reviewDraftTargetKind === 'free-canvas') closeReviewDraft?.(); }, [mode, reviewDraftTargetKind, closeReviewDraft]);

  const pinsApi = useCompanionWorkspacePins({
    canCollaborateAgent, isPublicReview, current, model, bridges, styles, review, changeSheet, unifiedPins,
    sceneBoundAgent, cameraControlRef, anchorStore, cameraStore, planeRectRef, parkedDraftsRef, stateRef,
    lastAnchorSigRef, autoExpandedKeyRef, dispatch, setRestoreNotice, locateBoard,
  });

  const syncAnchor = useCallback(() => {
    const curState = stateRef.current;
    if ((curState.focusPinId || curState.anchor?.expandIntentId) && (
      curState.phase === COMPANION_STATES.SESSION_CARD || curState.phase === COMPANION_STATES.COMPOSER || curState.phase === COMPANION_STATES.HOVER_LEAVING
    )) return;
    const inputs = syncInputsRef.current;
    if (!inputs) return;
    const anchor = filterAnchorByCompanionPillEnabled(measureDomAnchor(inputs), companionPillEnabledRef.current);
    const nextSig = companionAnchorSignature(anchor);
    if (outsideDismissSigRef.current !== null) {
      if (nextSig === outsideDismissSigRef.current) return;
      outsideDismissSigRef.current = null;
    }
    if (curState.phase === COMPANION_STATES.HIDDEN && !curState.anchor && !curState.gestureSuppressed && nextSig) lastAnchorSigRef.current = '';
    const decision = shouldSyncCompanionAnchor({
      nextSig, lastSig: lastAnchorSigRef.current, anchor, hasCurrentAnchor: Boolean(curState.anchor),
      recentlyCreatedSceneId: inputs.recentlyCreatedSceneId, currentSceneId: inputs.currentSceneId, lastAutoExpandedKey: autoExpandedKeyRef.current,
    });
    if (!decision.shouldDispatch) return;
    lastAnchorSigRef.current = nextSig; autoExpandedKeyRef.current = decision.nextAutoExpandedKey;
    const sceneChanged = Boolean(curState.anchor?.sceneId && inputs.currentSceneId && curState.anchor.sceneId !== inputs.currentSceneId);
    if (!anchor) {
      pendingPointerRef.current = null;
    } else if (pendingPointerRef.current && !isExpandedCompanionPhase(curState.phase)) {
      dispatchUi({ type: 'SET_POINTER_POINT', point: pendingPointerRef.current });
    }
    dispatch({ type: 'SET_ANCHOR', anchor, autoExpandComposer: decision.autoExpandComposer, forceClear: !anchor && (curState.anchor?.kind === COMPANION_ANCHOR_KINDS.COMMENT_DRAFT || sceneChanged) });
    if (decision.autoExpandComposer && inputs.recentlyCreatedSceneId === inputs.currentSceneId) {
      dispatchUi({ type: 'SET_RECENTLY_CREATED_SCENE', sceneId: null });
    }
  }, []);
  syncAnchorRef.current = syncAnchor;

  useEffect(() => {
    if (prevCompanionPillEnabledRef.current === companionPillEnabled) return;
    const turnedOff = prevCompanionPillEnabledRef.current && !companionPillEnabled;
    prevCompanionPillEnabledRef.current = companionPillEnabled;
    lastAnchorSigRef.current = '';
    outsideDismissSigRef.current = null;
    const curAnchor = stateRef.current?.anchor;
    if (turnedOff) {
      dispatchUi({ type: 'APPLY_SCENE_ENTRY_TRANSITION', sceneEntryVisible: false, recentlyCreatedSceneId: null });
      if (curAnchor && !filterAnchorByCompanionPillEnabled(curAnchor, false)) {
        autoExpandedKeyRef.current = '';
        dispatch({ type: 'SET_ANCHOR', anchor: null, forceClear: true });
      }
    }
    syncAnchor();
  }, [companionPillEnabled, syncAnchor]);

  useEffect(() => {
    if (!canCollaborateAgent || !canvasActive || isPublicReview || typeof document === 'undefined') return undefined;
    const plane = cameraStore?.getPlane?.() ?? document.querySelector('.canvas-plane');
    if (!plane) return undefined;
    return observeWorkspaceChrome({
      plane, cameraStore, anchorStore, bridges,
      getAnchor: () => stateRef.current.anchor,
      onGestureChange: (/** @type {boolean} */ busy) => {
        const cur = stateRef.current;
        if (busy) {
          outsideDismissSigRef.current = null;
          if (cur.phase !== COMPANION_STATES.HIDDEN || cur.anchor) dispatch({ type: 'GESTURE_START' });
          return;
        }
        const latestCursor = pointerTrackerRef.current?.getLatestCursor?.();
        if (latestCursor && (cur.gestureSuppressed || !isExpandedCompanionPhase(cur.phase))) dispatchUi({ type: 'SET_POINTER_POINT', point: latestCursor });
        syncAnchorRef.current?.();
        if (cur.gestureSuppressed) dispatch({ type: 'GESTURE_END' });
        if (stateRef.current.anchor || !planeRectRef.current) {
          commitLayoutSnapshot(measureCompanionLayoutSnapshot(stateRef.current.anchor, { plane, planeRect: planeRectRef.current, anchorStore, cameraStore }));
          if (stateRef.current.anchor && stateRef.current.anchor.kind !== COMPANION_ANCHOR_KINDS.PIN) dispatchUi({ type: 'BUMP_LAYOUT' });
        }
      },
      onRemeasure: (/** @type {any} */ { bumpLayout, snapshot }) => {
        syncAnchorRef.current?.();
        if (snapshot && (stateRef.current.anchor || !planeRectRef.current || snapshot.planeRect !== planeRectRef.current)) commitLayoutSnapshot(snapshot);
        if (bumpLayout && stateRef.current.anchor && stateRef.current.anchor.kind !== COMPANION_ANCHOR_KINDS.PIN && stateRef.current.phase !== COMPANION_STATES.HOVER_ARMING) {
          dispatchUi({ type: 'BUMP_LAYOUT' });
        }
      },
    });
  }, [canCollaborateAgent, canvasActive, isPublicReview, bridges, anchorStore, cameraStore, commitLayoutSnapshot]);

  useEffect(() => {
    if (!canCollaborateAgent || !canvasActive || isPublicReview || typeof document === 'undefined') return undefined;
    if (!state.anchor && planeRectRef.current) return undefined;
    const raf = requestAnimationFrame(() => {
      commitLayoutSnapshot(measureCompanionLayoutSnapshot(stateRef.current.anchor, { planeRect: planeRectRef.current, anchorStore, cameraStore }));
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
    freeDraftId, ui.recentlyCreatedSceneId, ui.sceneEntryVisible, suppressEmptySceneEntry, state.focusPinId,
  ]);

  useEffect(() => {
    if (isPublicReview || !canCollaborateAgent || !canvasActive || !current?.id) return;
    if (!sceneBoundAgent?.agentId && !sceneBoundAgent?.sessionId) return;
    void companionStreamStore.loadSceneThreads({ sceneId: current.id, agentId: sceneBoundAgent?.agentId ?? null, sessionId: sceneBoundAgent?.sessionId ?? null, isPublicReview });
  }, [canvasActive, current?.id, sceneBoundAgent?.agentId, sceneBoundAgent?.sessionId, canCollaborateAgent, isPublicReview]);

  useEffect(() => {
    if (isPublicReview || !canCollaborateAgent || state.phase !== COMPANION_STATES.SESSION_CARD) return;
    const anchorId = state.anchor?.anchorId ?? null;
    const isScopedPin = Boolean(state.focusTurnId || anchorId);
    void companionStreamStore.loadSceneThreads({ sceneId: current?.id, agentId: sceneBoundAgent?.agentId ?? null, sessionId: isScopedPin ? null : (sceneBoundAgent?.sessionId ?? null), turnId: state.focusTurnId ?? null, anchorId, isPublicReview });
  }, [state.phase, state.focusTurnId, state.anchor?.anchorId, current?.id, sceneBoundAgent?.agentId, sceneBoundAgent?.sessionId, canCollaborateAgent, isPublicReview]);

  useTerminalBatchStreamSync({ batches: changeSheet?.state?.batches, sceneId: current?.id, agentId: sceneBoundAgent?.agentId ?? null, isPublicReview, canCollaborateAgent });

  const handleSubmitPrompt = useCallback(async (/** @type {any} */ { text = '', skills = [], preferredMcps = [], targetAgentId = null, anchor = null, pendingStyleItemIds = [], onError = null }) => {
    if (!canCollaborateAgent) return false;
    const args = { text, skills, preferredMcps, targetAgentId, anchor, pendingStyleItemIds, onError };
    const regular = (/** @type {any} */ next) => submitCompanionPromptAction({ ...next, targetAgentId: next.targetAgentId ?? effectiveSelectedBot?.agentId ?? null, current, review, selectedBoardIds, styles, changeSheet, boards: model?.boards, sceneBoundAgent, targetAgent: effectiveSelectedBot ?? targetAgent, dispatchTargetItems, showTransientStatus, onResetFreeDraft: () => { pinsApi.cancelPinHoverArm(); lastAnchorSigRef.current = ''; autoExpandedKeyRef.current = ''; } });
    return expandBoard?.intent && anchor?.expandIntentId === expandBoard.intent.id ? submitExpandBoardIntent({ intent: expandBoard.intent, args, expandBoard, submitRegular: regular }) : regular(args);
  }, [canCollaborateAgent, expandBoard, pinsApi, review, selectedBoardIds, styles, changeSheet, current, model?.boards, sceneBoundAgent, effectiveSelectedBot, targetAgent, dispatchTargetItems, showTransientStatus]);
  useExpandBoardCompanionSync({ expandBoard, currentSceneId: current?.id ?? null, anchorStore, cameraStore, bridges, planeRectRef, state, dispatch, lastAnchorSigRef, setRestoreNotice });

  const handlePromptVoiceResult = useCallback((/** @type {any} */ { snapshot, summary, transcript } = /** @type {any} */ ({})) => {
    const text = String(summary || transcript || '').trim(), captureId = String(snapshot?.captureId ?? snapshot?.id ?? '');
    if (!text) return false;
    voiceNonceRef.current += 1;
    dispatchUi({ type: 'SET_PROMPT_VOICE_RESULT', result: { nonce: voiceNonceRef.current, captureId, target: captureId.startsWith('companion:followup:') || captureId.includes(':card:') ? 'followup' : 'composer', text } });
    return true;
  }, []);

  const handleResumeInterruptedBoard = useCallback(async (/** @type {any} */ targetBoard) => {
    if (!canCollaborateAgent || !targetBoard?.id) return false;
    const ok = await handleSubmitPrompt({ text: `请继续生成未完成的画板「${targetBoard.title || targetBoard.id}」（boardId: ${targetBoard.id}），完成后点亮真实路由。`, anchor: { kind: COMPANION_ANCHOR_KINDS.BOARD, boardId: targetBoard.id } });
    if (ok) showTransientStatus?.(`已唤醒会话继续生成「${targetBoard.title || targetBoard.id}」`);
    return ok;
  }, [canCollaborateAgent, handleSubmitPrompt, showTransientStatus]);

  const sceneBoardIds = useMemo(() => (scene?.boards ?? []).map((/** @type {any} */ b) => b?.id).filter(Boolean), [scene?.boards]);
  const activeFocusPin = useMemo(() => (state.focusPinId ? (unifiedPins.find((/** @type {any} */ p) => p.id === state.focusPinId) ?? null) : null), [state.focusPinId, unifiedPins]);
  const handleVerifyCompanionItem = usePinVerifyAutoDismiss({ state, stateRef, activeFocusPin, handleVerifyItem, cancelPinHoverArm: pinsApi.cancelPinHoverArm, setRestoreNotice, lastAnchorSigRef, dispatch, showTransientStatus, getLastError: () => changeSheet?.getLastError?.() || '' });
  const handleDismissCompanionItem = useCallback((/** @type {any} */ item) => dismissCompanionItem(item, { review, changeSheet, stateRef, activeFocusPin, shouldDismissAfterVerify: shouldDismissPinAfterVerify, onDismissPin: () => { pinsApi.cancelPinHoverArm(); setRestoreNotice(null); lastAnchorSigRef.current = ''; dispatch({ type: 'DISMISS' }); }, onFallbackVerify: handleVerifyCompanionItem }), [review, changeSheet, activeFocusPin, pinsApi, setRestoreNotice, handleVerifyCompanionItem]);
  const activeFocusItems = activeFocusPin?.items ?? [];
  const visibleParkedFreeDrafts = useMemo(() => (!parkedFreeDrafts.length ? [] : (current?.id ? parkedFreeDrafts.filter((/** @type {any} */ e) => !e.sceneId || e.sceneId === current.id) : parkedFreeDrafts)), [parkedFreeDrafts, current?.id]);
  const flushPendingParkedText = useCallback(() => { for (const [id, val] of pendingParkedTextRef.current.entries()) review?.updateParkedDraftText?.(id, val); pendingParkedTextRef.current.clear(); }, [review]);
  const activeDraftInitialText = review?.draft?.type === 'add' ? (review.draft.text ?? '') : '';
  const handleChangeDraftText = useCallback((/** @type {string} */ nextText) => { if (review?.draft?.type !== 'add') return; if (typeof review.syncDraftText === 'function') review.syncDraftText(review.draft.id, nextText); else review.setContent?.(nextText); }, [review]);
  const handleChangeFreeDraftText = useCallback((/** @type {string} */ id, /** @type {string} */ nextText) => { if (id) pendingParkedTextRef.current.set(id, nextText); }, []);
  const expandedPinId = (state.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && state.focusPinId && (state.phase === COMPANION_STATES.SESSION_CARD || state.phase === COMPANION_STATES.COMPOSER || state.phase === COMPANION_STATES.HOVER_LEAVING)) ? state.focusPinId : null;
  const handleExpandPinToSessionCard = useCallback((/** @type {any} */ { currentDraftText = '', side = null } = {}) => {
    const cur = stateRef.current;
    if (cur.anchor?.freeCanvas || cur.anchor?.parkedBoardDraft) { flushPendingParkedText(); dispatch({ type: 'OPEN_SESSION_CARD', anchor: { ...cur.anchor, draftText: currentDraftText }, pinId: cur.focusPinId, locked: true, side }); return; }
    if (activeFocusPin) pinsApi.handlePinInteraction('click', activeFocusPin, cur.anchor?.point ?? { x: 640, y: 360 }, true, { side });
  }, [activeFocusPin, pinsApi, flushPendingParkedText]);

  const parkedDraftHandlers = useMemo(() => (canCollaborateAgent && !isPublicReview) ? { expandedPinId, morphedPinId: expandedPinId, onPointerDown: pinsApi.cancelPinHoverArm, onHover: pinsApi.hoverBoardDraft, onLeave: pinsApi.leaveFreeCanvasDraft, onClick: pinsApi.clickBoardDraft } : null, [canCollaborateAgent, isPublicReview, expandedPinId, pinsApi]);
  const showWorldPins = Boolean(canCollaborateAgent && !isPublicReview && canvasActive && overlays);
  const worldPinLayer = useMemo(() => (canCollaborateAgent && !isPublicReview) ? (
    <WorldAvatarPinLayer
      visible={showWorldPins} anchorStore={anchorStore} cameraStore={cameraStore} bridges={bridges} planeRect={cachedPlaneRect} leftPanelRight={leftPanelRight}
      pins={unifiedPins} suppressedBoardIds={suppressedBoardIds} activePinId={state.focusPinId} expandedPinId={expandedPinId} morphedPinId={expandedPinId} authorProfile={review?.authorProfile}
      onPointerDownPin={pinsApi.cancelPinHoverArm} onHoverPin={pinsApi.handleHoverPin} onLeavePin={pinsApi.handlePinLeave} onClickPin={pinsApi.handleClickPin}
      freeCanvasDraft={freeCanvasDraft} parkedFreeDrafts={visibleParkedFreeDrafts}
      onResumeFreeDraft={pinsApi.resumeFreeCanvasDraft} onHoverFreeDraft={pinsApi.hoverFreeCanvasDraft} onLeaveFreeDraft={pinsApi.leaveFreeCanvasDraft}
    />
  ) : null, [canCollaborateAgent, isPublicReview, showWorldPins, anchorStore, cameraStore, bridges, cachedPlaneRect, leftPanelRight, unifiedPins, suppressedBoardIds, state.focusPinId, expandedPinId, review?.authorProfile, pinsApi, freeCanvasDraft, visibleParkedFreeDrafts]);

  const setHotwordsContextProvider = voice?.setHotwordsContextProvider;
  useEffect(() => {
    if (!setHotwordsContextProvider) return undefined;
    setHotwordsContextProvider(() => buildHotwordsContext({ current, scene, styles, mergedAgents, activeAgents }));
    return () => setHotwordsContextProvider(null);
  }, [setHotwordsContextProvider, current, scene, styles, mergedAgents, activeAgents]);

  const overlay = (canCollaborateAgent && !isPublicReview) ? (
    <CompanionEntryPortal
      state={state} dispatch={dispatch} sceneId={current?.id} sceneTitle={current?.title} sceneBoardIds={sceneBoardIds}
      connected={connected} canCollaborateAgent={canCollaborateAgent} companionPillEnabled={companionPillEnabled} agents={mergedAgents} activeAgents={activeAgents}
      targetAgent={effectiveSelectedBot ?? sceneBoundAgent ?? targetAgent} selectedBot={effectiveSelectedBot} authorProfile={review?.authorProfile} isSceneWorking={isSceneWorking} launchState={agentLaunch}
      storage={storage} changeItems={changeSheet?.state?.items ?? []} focusItems={activeFocusItems} focusPin={activeFocusPin} anchorStore={anchorStore} cameraStore={cameraStore} bridges={bridges}
      voice={voice} promptVoiceResult={ui.promptVoiceResult} restoreNotice={ui.restoreNotice} lastPointerPoint={ui.lastPointerPoint} layoutVersion={ui.layoutVersion} layoutSnapshot={ui.layoutSnapshot}
      initialDraftText={activeDraftInitialText} onChangeDraftText={handleChangeDraftText} onChangeFreeDraftText={handleChangeFreeDraftText} onDeleteDraftPin={pinsApi.handleDeleteDraftPin}
      onExpandPinToSessionCard={handleExpandPinToSessionCard} onSelectBot={handleSelectBot}
      onSelectSession={(/** @type {any} */ agent) => handleSelectSessionTarget(agent, state.anchor?.boardId ?? selectedBoardIds[0] ?? null)}
      onConfirmLaunch={agentLaunch?.launchSession ? async (/** @type {any} */ cfg) => {
        const targetBoardId = state.anchor?.boardId ?? selectedBoardIds[0] ?? null;
        const res = await agentLaunch.launchSession({ ...cfg, boardId: targetBoardId, groupId: current?.id && !String(current.id).startsWith(':') ? current.id : null, groupTitle: current?.title ?? null });
        if (res?.ok) { dispatchUi({ type: 'SELECT_SESSION_TARGET' }); handleLaunchedSession?.(res, targetBoardId); }
        return res;
      } : null}
      onSubmitPrompt={handleSubmitPrompt} onDismissSceneEntry={dismissSceneEntry} onDismissExpandIntent={expandBoard?.clearIntent}
      onOutsideDismiss={() => { flushPendingParkedText(); if (syncInputsRef.current) outsideDismissSigRef.current = companionAnchorSignature(filterAnchorByCompanionPillEnabled(measureDomAnchor(syncInputsRef.current), companionPillEnabledRef.current)); }}
      onDismissCommentDraft={(/** @type {string} */ draftText) => {
        pinsApi.cancelPinHoverArm(); lastAnchorSigRef.current = ''; autoExpandedKeyRef.current = '';
        if (review?.draft?.type === 'add') (typeof review.closeDraft === 'function' ? review.closeDraft({ text: draftText }) : review.leave?.());
        else review?.dismissExpanded?.();
      }}
      onSendFollowUp={(/** @type {string} */ text, opts = /** @type {any} */ ({})) => handleSubmitPrompt({ text, skills: opts?.skills ?? [], preferredMcps: opts?.preferredMcps ?? [], targetAgentId: opts?.targetAgentId ?? null, anchor: state.anchor, pendingStyleItemIds: opts?.pendingStyleItemIds ?? state.pendingStyleItemIds ?? [], onError: opts?.onError ?? null })}
      onRestoreAnchor={(/** @type {any} */ item) => { void pinsApi.executeRestoreAnchor(item); }} onVerifyItem={handleVerifyCompanionItem} onDismissItem={handleDismissCompanionItem} onUndoPendingStyles={pinsApi.handleUndoPendingStyles}
    />
  ) : null;

  return { worldPinLayer, parkedDraftHandlers, overlay, unifiedPins, openFreeCanvasChat: pinsApi.openFreeCanvasChat, focusChangeItem: pinsApi.focusChangeItem, handleResumeInterruptedBoard, handlePromptVoiceResult, activateSceneEntry, dismissSceneEntry, handleSubmitPrompt, sceneBoundAgent, promptVoiceResult: ui.promptVoiceResult, selectedBot: effectiveSelectedBot, handleSelectBot, handleSelectSession: handleSelectSessionTarget };
}
