// @ts-check
import { useCallback, useEffect, useRef } from 'react';
import { deriveBoardPointFromAnchor } from '@miyoo/schema/element-anchor';
import { worldToScreen } from '../canvas/canvas-camera-store.mjs';
import { waitForFrame } from '../review/canvas-review';
import { PIN_SIZE, markerCameraShift } from '../review/review-geometry.mjs';
import { clearDoneStyleRulesOnBridges, undoPendingStyleItems } from '../review/world-avatar-pins';
import { buildAnchorRestoreHint } from '../review/unified-avatar-pin-model.mjs';
import {
  PIN_HOVER_ARM_DELAY_MS,
  resolvePinMatrixInteraction,
  restoreAnchorWithCrossRouteReplay as replayAnchorCrossRoute,
} from '../review/pin-interaction-matrix.mjs';
import { companionStreamStore } from './companion-stream-store.mjs';
import { isCompanionSessionCardLoaded, preloadCompanionSessionCard } from './companion-session-card-loader.mjs';
import { buildParkedBoardDraftAnchor, deleteCompanionDraftPin } from './use-companion-pill-interaction';
import {
  COMPANION_ANCHOR_KINDS,
  COMPANION_STATES,
  isCompanionPointerInside,
  resolveRestoreTrustDomain,
} from './companion-entry-model.mjs';
import { measureSceneNavItemRect, projectWorldPointToScreen } from './companion-anchor-dom.mjs';
import { buildFreeDraftPinAnchor } from './companion-workspace-model.mjs';

/**
 * @param {any} [options]
 */
export function restoreAnchorWithCrossRouteReplay(/** @type {any} */ options = {}) {
  return replayAnchorCrossRoute({ waitForFrameImpl: waitForFrame, ...options });
}

/**
 * 判断首次 hover 打开会话卡前是否需要等待预热（会话卡 chunk 或目标轮次/锚点数据尚未就绪）。
 * @param {any} params
 */
export function shouldWaitForPinPrewarm({
  openSessionCard = false,
  hasPrewarmPromise = false,
  cardLoaded = false,
  existingTurns = [],
  pin = null,
} = {}) {
  if (!openSessionCard || !hasPrewarmPromise) return false;
  if (!cardLoaded) return true;
  const turns = Array.isArray(existingTurns) ? existingTurns : [];
  if (!turns.length) return true;
  if (pin?.turnId && !turns.some((/** @type {any} */ t) => t?.turnId === pin.turnId)) return true;
  if (pin?.anchorId && !turns.some((/** @type {any} */ t) => t?.anchorId === pin.anchorId || (Array.isArray(t?.anchorIds) && t.anchorIds.includes(pin.anchorId)))) return true;
  return false;
}

/** @param {any} params */
function buildPinInteractionAnchor({ sceneId, pin, plan, screenPoint }) {
  return {
    kind: COMPANION_ANCHOR_KINDS.PIN,
    sceneId,
    boardId: pin.sceneId,
    route: pin.route ?? null,
    selector: pin.selector ?? null,
    anchor: pin.anchor ?? null,
    anchorId: pin.anchorId ?? null,
    normalizedPoint: pin.point ?? deriveBoardPointFromAnchor(pin.anchor) ?? null,
    point: screenPoint,
    isUnsentDraft: plan.isUnsentDraft,
    ...(plan.draftId ? { draftId: plan.draftId, draftText: plan.draftText } : {}),
    ...(plan.commentItemId ? { commentItemId: plan.commentItemId, commentAnnotationId: plan.commentAnnotationId } : {}),
  };
}

/** @param {any} params */
function dispatchPinMatrixPlan({ pin, plan, pinAnchor, side, sceneId, sceneBoundAgent, isPublicReview, bridges, model, lastAnchorSigRef, setRestoreNotice, dispatch, prewarmPinThreads, executeRestoreAnchor }) {
  if (plan.openComposer) {
    lastAnchorSigRef.current = '';
    setRestoreNotice(null);
    dispatch({
      type: 'OPEN_COMPOSER', anchor: pinAnchor, pinId: pin.id, locked: false,
      ...(side ? { side } : null),
      styleSummary: plan.styleSummary, styleDiffs: plan.styleDiffs, pendingStyleItemIds: plan.pendingStyleItemIds,
    });
    prewarmPinThreads(pin);
    return;
  }
  if (!plan.openSessionCard) return;
  lastAnchorSigRef.current = '';
  if (plan.clearStyleItems.length > 0) clearDoneStyleRulesOnBridges({ bridges, boards: model?.boards, items: plan.clearStyleItems });
  setRestoreNotice(plan.fallbackHint);
  dispatch({
    type: 'OPEN_SESSION_CARD', anchor: pinAnchor, turnId: plan.scrollToTurnId, pinId: pin.id, locked: Boolean(plan.locked),
    ...(side ? { side } : null),
    styleSummary: plan.styleSummary, styleDiffs: plan.styleDiffs, pendingStyleItemIds: plan.pendingStyleItemIds,
  });
  void companionStreamStore.loadSceneThreads({ sceneId, agentId: pin.agentId ?? sceneBoundAgent?.agentId ?? null, turnId: plan.scrollToTurnId, anchorId: pin.anchorId, isPublicReview });
  if (plan.shouldRestoreAnchor) void executeRestoreAnchor(pin, { boardId: pin.sceneId, route: pin.route });
}

/**
 * 封装随行工作区的头像钉交互、锚点恢复、停靠草稿与撤销/删除动作编排。
 * @param {any} params
 */
export function useCompanionWorkspacePins(/** @type {any} */ {
  canCollaborateAgent,
  isPublicReview,
  current,
  model,
  bridges,
  styles,
  review,
  changeSheet,
  unifiedPins,
  sceneBoundAgent,
  cameraControlRef,
  anchorStore,
  cameraStore,
  planeRectRef,
  parkedDraftsRef,
  stateRef,
  lastAnchorSigRef,
  autoExpandedKeyRef,
  dispatch,
  setRestoreNotice,
  locateBoard,
}) {
  const pinHoverArmTimerRef = useRef(/** @type {ReturnType<typeof setTimeout> | null} */ (null));
  const pinHoverSeqRef = useRef(0);

  useEffect(() => () => {
    pinHoverSeqRef.current += 1;
    if (pinHoverArmTimerRef.current) clearTimeout(pinHoverArmTimerRef.current);
  }, []);

  const cancelPinHoverArm = useCallback(() => {
    pinHoverSeqRef.current += 1;
    if (pinHoverArmTimerRef.current) clearTimeout(pinHoverArmTimerRef.current);
    pinHoverArmTimerRef.current = null;
  }, []);

  const openFreeCanvasChat = useCallback((/** @type {any} */ { worldPoint = null, clientPoint = null } = {}) => {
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
  }, [canCollaborateAgent, isPublicReview, cancelPinHoverArm, review, current?.id, cameraControlRef, cameraStore, planeRectRef, dispatch]);

  const openParkedFreeDraftPin = useCallback((/** @type {string} */ eventType, /** @type {any} */ entry, /** @type {any} */ screenPoint = null) => {
    if (!entry?.id || !canCollaborateAgent || isPublicReview) return;
    cancelPinHoverArm();
    const latestEntry = parkedDraftsRef.current.find((/** @type {any} */ e) => e?.id === entry.id) ?? entry;
    const bounds = planeRectRef.current ?? cameraStore?.getPlane?.()?.getBoundingClientRect?.();
    const pinAnchor = buildFreeDraftPinAnchor({
      latestEntry,
      bounds,
      camera: cameraStore?.getSnapshot?.(),
      sceneId: current?.id ?? null,
      screenPoint,
    });
    setRestoreNotice(null);
    lastAnchorSigRef.current = '';
    autoExpandedKeyRef.current = '';
    dispatch({
      type: eventType === 'click' ? 'OPEN_SESSION_CARD' : 'OPEN_COMPOSER',
      anchor: pinAnchor,
      pinId: latestEntry.id,
      locked: eventType === 'click',
      styleSummary: null,
      styleDiffs: [],
      pendingStyleItemIds: [],
    });
  }, [canCollaborateAgent, isPublicReview, cancelPinHoverArm, parkedDraftsRef, planeRectRef, cameraStore, current?.id, setRestoreNotice, lastAnchorSigRef, autoExpandedKeyRef, dispatch]);

  const openParkedBoardDraftPin = useCallback((/** @type {string} */ eventType, /** @type {any} */ entry, /** @type {any} */ screenPoint = null) => {
    if (!entry?.id || !canCollaborateAgent || isPublicReview) return;
    cancelPinHoverArm();
    const latestEntry = parkedDraftsRef.current.find((/** @type {any} */ e) => e?.id === entry.id) ?? entry;
    const pinAnchor = buildParkedBoardDraftAnchor(latestEntry, screenPoint ?? entry, current?.id ?? null);
    setRestoreNotice(null);
    lastAnchorSigRef.current = '';
    autoExpandedKeyRef.current = '';
    dispatch({
      type: 'OPEN_COMPOSER',
      anchor: pinAnchor,
      pinId: latestEntry.id,
      locked: eventType === 'click',
      styleSummary: null,
      styleDiffs: [],
      pendingStyleItemIds: [],
    });
  }, [canCollaborateAgent, isPublicReview, cancelPinHoverArm, parkedDraftsRef, current?.id, setRestoreNotice, lastAnchorSigRef, autoExpandedKeyRef, dispatch]);

  const resumeFreeCanvasDraft = useCallback((/** @type {any} */ entry, /** @type {any} */ screenPoint = null) => openParkedFreeDraftPin('click', entry, screenPoint), [openParkedFreeDraftPin]);
  const clickBoardDraft = useCallback((/** @type {any} */ entry, /** @type {any} */ screenPoint = null) => openParkedBoardDraftPin('click', entry, screenPoint), [openParkedBoardDraftPin]);

  const scheduleParkedDraftHover = useCallback((/** @type {Function} */ opener, /** @type {any} */ entry, /** @type {any} */ screenPoint = null) => {
    if (!entry?.id || !canCollaborateAgent || isPublicReview) return;
    const cur = stateRef.current;
    if (cur.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && cur.focusPinId === entry.id) {
      cancelPinHoverArm();
      dispatch({ type: 'POINTER_ENTER_SURFACE' });
      return;
    }
    if (cur.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && cur.pinLocked) return;
    cancelPinHoverArm();
    pinHoverArmTimerRef.current = setTimeout(() => opener('hover', entry, screenPoint), PIN_HOVER_ARM_DELAY_MS);
  }, [canCollaborateAgent, isPublicReview, stateRef, cancelPinHoverArm, dispatch]);

  const hoverFreeCanvasDraft = useCallback((/** @type {any} */ entry, /** @type {any} */ screenPoint = null) => scheduleParkedDraftHover(openParkedFreeDraftPin, entry, screenPoint), [scheduleParkedDraftHover, openParkedFreeDraftPin]);
  const hoverBoardDraft = useCallback((/** @type {any} */ entry, /** @type {any} */ screenPoint = null) => scheduleParkedDraftHover(openParkedBoardDraftPin, entry, screenPoint), [scheduleParkedDraftHover, openParkedBoardDraftPin]);

  const leaveFreeCanvasDraft = useCallback((/** @type {any} */ entry = null, /** @type {any} */ event = null) => {
    cancelPinHoverArm();
    const cur = stateRef.current;
    if (!event?.relatedTarget && entry?.id && cur.focusPinId === entry.id) return;
    if (cur.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && !cur.pinLocked && !isCompanionPointerInside(event?.relatedTarget)) {
      dispatch({ type: 'POINTER_LEAVE' });
    }
  }, [cancelPinHoverArm, stateRef, dispatch]);

  const executeRestoreAnchor = useCallback(async (/** @type {any} */ anchorOrItem, /** @type {any} */ { boardId = null, route = null, stepMode = 'full' } = {}) => {
    const targetRoute = route ?? anchorOrItem?.route ?? null;
    const anchor = anchorOrItem?.anchor ?? (anchorOrItem?.topology || anchorOrItem?.element ? anchorOrItem : (targetRoute ? { route: targetRoute, topology: { route: targetRoute } } : null));
    const targetBoardId = boardId ?? anchorOrItem?.sceneId ?? anchor?.topology?.boardId ?? null;
    if (!targetBoardId) return false;
    locateBoard?.(targetBoardId, true);
    try {
      const outcome = await restoreAnchorWithCrossRouteReplay({
        bridges,
        boardId: targetBoardId,
        anchor,
        route: targetRoute,
        trustDomain: resolveRestoreTrustDomain(anchorOrItem, { isPublicReview }),
        stepMode,
      });
      if (outcome.located || outcome.stepped) {
        setRestoreNotice(null);
        return true;
      }
    } catch { /* fall through to restore hint */ }
    const cachedCrop = anchor?.anchorId ? companionStreamStore.getAnchorCrop(anchor.anchorId) : null;
    const hintAnchor = cachedCrop && !anchor?.cropRef ? { ...anchor, cropRef: cachedCrop } : anchor;
    setRestoreNotice(buildAnchorRestoreHint(hintAnchor, targetRoute));
    return false;
  }, [bridges, locateBoard, isPublicReview, setRestoreNotice]);

  const prewarmPinThreads = useCallback((/** @type {any} */ pin) => {
    if (isPublicReview || !canCollaborateAgent || !pin) return null;
    const cardPromise = preloadCompanionSessionCard().catch((/** @type {unknown} */ err) => {
      console.debug?.('[companion-pins] 预热会话卡失败', err);
      return null;
    });
    if (!current?.id) return cardPromise;
    const existingTurns = companionStreamStore.getSnapshot().turnsByScene?.[current.id] ?? [];
    const targetTurnId = pin.turnId ?? null;
    const needTurnFetch = Boolean(targetTurnId && !existingTurns.some((/** @type {any} */ t) => t?.turnId === targetTurnId));
    const needAnchorFetch = Boolean(pin.anchorId && !existingTurns.some((/** @type {any} */ t) => t?.anchorId === pin.anchorId || (Array.isArray(t?.anchorIds) && t.anchorIds.includes(pin.anchorId))));
    if (!existingTurns.length || needTurnFetch || needAnchorFetch) {
      const threadsPromise = companionStreamStore.loadSceneThreads({
        sceneId: current.id,
        agentId: pin.agentId ?? sceneBoundAgent?.agentId ?? null,
        turnId: needTurnFetch ? targetTurnId : null,
        anchorId: pin.anchorId ?? null,
        isPublicReview,
      }).catch((/** @type {unknown} */ err) => {
        console.debug?.('[companion-pins] 预热线程失败', err);
        return null;
      });
      return Promise.all([cardPromise, threadsPromise]);
    }
    return cardPromise;
  }, [isPublicReview, canCollaborateAgent, current?.id, sceneBoundAgent?.agentId]);

  const handlePinInteraction = useCallback((/** @type {string} */ eventType, /** @type {any} */ pin, /** @type {any} */ screenPoint, /** @type {any} */ anchorVisible, /** @type {any} */ { side = null } = {}) => {
    if (!pin) return;
    cancelPinHoverArm();
    const currentRoute = pin.sceneId ? (bridges?.get?.(pin.sceneId)?.state?.route ?? null) : null;
    const plan = resolvePinMatrixInteraction({ eventType, pin, isPublicReview, currentRoute, anchorVisible });
    const pinAnchor = buildPinInteractionAnchor({ sceneId: current?.id, pin, plan, screenPoint });
    dispatchPinMatrixPlan({ pin, plan, pinAnchor, side, sceneId: current?.id, sceneBoundAgent, isPublicReview, bridges, model, lastAnchorSigRef, setRestoreNotice, dispatch, prewarmPinThreads, executeRestoreAnchor });
  }, [cancelPinHoverArm, bridges, model, isPublicReview, current?.id, sceneBoundAgent, lastAnchorSigRef, setRestoreNotice, dispatch, prewarmPinThreads, executeRestoreAnchor]);

  const handleHoverPin = useCallback((/** @type {any} */ pin, /** @type {any} */ screenPoint, /** @type {any} */ visible) => {
    if (!pin || !canCollaborateAgent || isPublicReview) return;
    if (visible === false && pin.placement === 'element') return;
    const prewarmPromise = prewarmPinThreads(pin);
    const cur = stateRef.current;
    if (cur.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && cur.focusPinId === pin.id) {
      cancelPinHoverArm();
      dispatch({ type: 'POINTER_ENTER_SURFACE' });
      return;
    }
    if (cur.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && cur.pinLocked) return;
    cancelPinHoverArm();
    const seq = pinHoverSeqRef.current;
    pinHoverArmTimerRef.current = setTimeout(() => {
      pinHoverArmTimerRef.current = null;
      const currentRoute = pin.sceneId ? (bridges?.get?.(pin.sceneId)?.state?.route ?? null) : null;
      const plan = resolvePinMatrixInteraction({ eventType: 'hover', pin, isPublicReview, currentRoute, anchorVisible: visible });
      const existingTurns = current?.id ? (companionStreamStore.getSnapshot().turnsByScene?.[current.id] ?? []) : [];
      if (prewarmPromise && shouldWaitForPinPrewarm({
        openSessionCard: plan.openSessionCard,
        hasPrewarmPromise: true,
        cardLoaded: isCompanionSessionCardLoaded(),
        existingTurns,
        pin,
      })) {
        void prewarmPromise.then(() => {
          if (pinHoverSeqRef.current !== seq) return;
          handlePinInteraction('hover', pin, screenPoint, visible);
        });
        return;
      }
      handlePinInteraction('hover', pin, screenPoint, visible);
    }, PIN_HOVER_ARM_DELAY_MS);
  }, [canCollaborateAgent, isPublicReview, prewarmPinThreads, stateRef, cancelPinHoverArm, dispatch, bridges, current?.id, handlePinInteraction]);

  const handleClickPin = useCallback((/** @type {any} */ pin, /** @type {any} */ screenPoint, /** @type {any} */ visible) => {
    if (visible === false && pin?.placement === 'element' && !isPublicReview) {
      cancelPinHoverArm();
      if (stateRef.current.phase !== COMPANION_STATES.HIDDEN) dispatch({ type: 'DISMISS' });
      void executeRestoreAnchor(pin, { boardId: pin.sceneId, route: pin.route, stepMode: 'single' }).then(restored => {
        if (!restored) handlePinInteraction('click', pin, screenPoint, false);
      });
      return;
    }
    handlePinInteraction('click', pin, screenPoint, visible);
  }, [cancelPinHoverArm, stateRef, dispatch, executeRestoreAnchor, handlePinInteraction, isPublicReview]);

  const handlePinLeave = useCallback((/** @type {any} */ pin, /** @type {any} */ _screenPoint, /** @type {any} */ event) => {
    cancelPinHoverArm();
    const cur = stateRef.current;
    if (!event?.relatedTarget && pin?.id && cur.focusPinId === pin.id) return;
    if (cur.anchor?.kind === COMPANION_ANCHOR_KINDS.PIN && !cur.pinLocked && !isCompanionPointerInside(event?.relatedTarget)) {
      dispatch({ type: 'POINTER_LEAVE' });
    }
  }, [cancelPinHoverArm, stateRef, dispatch]);

  const focusChangeItem = useCallback((/** @type {any} */ item) => {
    if (!canCollaborateAgent || !item) return;
    const pin = unifiedPins.find((/** @type {any} */ p) => p.items?.some((/** @type {any} */ entry) => entry.id === item.id));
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
  }, [canCollaborateAgent, unifiedPins, anchorStore, cameraStore, planeRectRef, bridges, handlePinInteraction]);

  const handleUndoPendingStyles = useCallback(async (/** @type {any} */ { itemIds = [], pinId = null } = {}) => {
    if (!canCollaborateAgent) return false;
    const res = await undoPendingStyleItems({ itemIds, pinId, changeSheet, styles, bridges, boards: model?.boards, unifiedPins });
    if (!res.ok) return false;
    setRestoreNotice(null);
    cancelPinHoverArm();
    lastAnchorSigRef.current = '';
    dispatch({ type: 'DISMISS' });
    return true;
  }, [canCollaborateAgent, cancelPinHoverArm, changeSheet, styles, bridges, model?.boards, unifiedPins, setRestoreNotice, lastAnchorSigRef, dispatch]);

  const handleDeleteDraftPin = useCallback(async (/** @type {any} */ { anchor = null, pinId = null, autoReclaimEmpty = false } = {}) => {
    if (!canCollaborateAgent) return false;
    cancelPinHoverArm();
    setRestoreNotice(null);
    lastAnchorSigRef.current = '';
    autoExpandedKeyRef.current = '';
    return deleteCompanionDraftPin({
      anchor,
      pinId,
      autoReclaimEmpty,
      review,
      unifiedPins,
      changeSheet,
      styles,
      bridges,
      boards: model?.boards,
    });
  }, [canCollaborateAgent, cancelPinHoverArm, setRestoreNotice, lastAnchorSigRef, autoExpandedKeyRef, review, unifiedPins, changeSheet, styles, bridges, model?.boards]);

  return {
    cancelPinHoverArm,
    openFreeCanvasChat,
    resumeFreeCanvasDraft,
    clickBoardDraft,
    hoverFreeCanvasDraft,
    hoverBoardDraft,
    leaveFreeCanvasDraft,
    executeRestoreAnchor,
    handlePinInteraction,
    handleHoverPin,
    handleClickPin,
    handlePinLeave,
    focusChangeItem,
    handleUndoPendingStyles,
    handleDeleteDraftPin,
  };
}
